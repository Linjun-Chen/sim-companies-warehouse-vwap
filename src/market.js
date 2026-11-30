import './dates.js';

export const GAME_ORIGIN = 'https://www.simcompanies.com';
export const REQUEST_INTERVAL_MS = 5 * 60_000;
export const { DAY_MS, tradingDay } = globalThis.scwvDates;
const { DAY_SECONDS, isoDate } = globalThis.scwvDates;
const ERROR_RETRY_MS = 30 * 60_000;
const DISPATCH_WINDOW_MS = 5_000;
const CACHE_FORMAT = 5;

function numberValue(value) {
  return typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
}

export function decodeDailySeries(data, timestamp) {
  if (data?.interval !== '1d' || !Array.isArray(data.candles)) return null;

  const earliest = timestamp - DAY_SECONDS;
  const dates = new Set();
  const series = [];
  for (const candle of data.candles) {
    if (!Array.isArray(candle)) return null;
    const time = numberValue(candle[0]);
    if (!Number.isSafeInteger(time) || time % DAY_SECONDS !== 0) return null;
    if (time < earliest || time > timestamp) continue;
    if (dates.has(time)) return null;
    dates.add(time);

    // Official chart tuple: epoch seconds, open, high, low, close, volume, VWAP.
    const volume = numberValue(candle[5]);
    const vwap = numberValue(candle[6]);
    if (volume === 0) {
      series.push([time, 0, null]);
      continue;
    }
    if (!Number.isFinite(volume) || volume <= 0 || !Number.isFinite(vwap) || vwap <= 0) return null;
    series.push([time, volume, vwap]);
  }
  return series;
}

function saveCandles(daily, series, day, source) {
  let added = false;
  for (const [time, volume, vwap] of series) {
    if (time !== day.timestamp && time !== day.timestamp - DAY_SECONDS) continue;
    const date = isoDate(time);
    if (daily[date]) continue;
    daily[date] = volume === 0 ? { status: 'no-trades', volume, source }
      : { status: 'price', vwap, volume, source };
    added = true;
  }
  return added;
}

function readCache(stored, day) {
  if (stored?.format === CACHE_FORMAT && stored.date === day.date) return stored;
  const cache = { format: CACHE_FORMAT, date: day.date, entries: {} };
  if (![2, 3, 4, CACHE_FORMAT].includes(stored?.format)) return cache;

  const dates = [day.date, day.previousDate];
  for (const [key, entry] of Object.entries(stored.entries ?? {})) {
    const daily = {};
    if (stored.format === CACHE_FORMAT) {
      for (const date of dates) {
        if (entry.daily[date]) daily[date] = entry.daily[date];
      }
    } else {
      const saved = stored.format === 4 ? entry.saved : { ...entry, date: stored.date };
      if (saved?.series) {
        // Older metadata could name a candle that was absent. Keep only its actual dates.
        saveCandles(daily, saved.series, day, saved.source);
      } else if (saved?.status === 'price' && dates.includes(saved.date)) {
        daily[saved.date] = { status: 'price', vwap: saved.vwap, source: saved.source };
      }
    }
    const failure = stored.format === 4 && entry.failure?.date === day.date ? entry.failure : undefined;
    if (Object.keys(daily).length || failure) cache.entries[key] = { daily, failure };
  }
  return cache;
}

function retryAfter(header, now) {
  if (!header) return 0;
  const date = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(date) ? date : 0;
}

function validToken(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= 2048 &&
    token !== '.' && token !== '..' && /^[\x21-\x7e]+$/.test(token) && !/[/\\]/.test(token);
}

function quoteError(stage, result, issue = result.issue) {
  let status = 'unavailable';
  if (result.status === 401 || issue === 'redirect') status = 'sign-in';
  if (result.status === 403) status = 'forbidden';
  if (result.status === 429) status = 'rate-limited';
  return { status, detail: { stage, issue, httpStatus: result.status || undefined } };
}

export function createQuoteService({ local, session, clock = Date.now }) {
  let pending = Promise.resolve();

  async function reserveRequest(request, operation, previousLimit) {
    // Persist the shared reservation before dispatch, even if the worker stops.
    const dispatchBy = clock() + DISPATCH_WINDOW_MS;
    await local.set({ nextRequestAt: dispatchBy + REQUEST_INTERVAL_MS });
    const startedAt = clock();
    const result = await request(operation, dispatchBy);
    const finishedAt = clock();
    const nextRequestAt = result.skipped
      ? previousLimit
      : Math.max(finishedAt + REQUEST_INTERVAL_MS, retryAfter(result.retryAfter, finishedAt));
    await local.set({ nextRequestAt });
    return { ...result, nextRequestAt, startedAt };
  }

  async function load(context) {
    const { realm, request, autoFetch = Boolean(request), products = [context], latestOnly = false } = context;
    const targets = products.flatMap(({ resource, qualities }) => qualities.map(quality => ({ resource, quality })));
    const now = clock();
    const day = tradingDay(now);
    const dates = [day.date, day.previousDate];
    if (realm === 2) {
      return {
        date: day.date,
        refreshAt: day.nextDay,
        quotes: targets.flatMap(target => dates.map(date => ({ ...target, date, status: 'unsupported' }))),
      };
    }

    const [storage, sessionData] = await Promise.all([
      local.get(['quoteCache', 'nextRequestAt']),
      session.get(['chartToken', 'tokenError']),
    ]);
    const cache = readCache(storage.quoteCache, day);
    const key = ({ resource, quality }) => `${realm}/${resource}/${quality}`;
    const entryFor = target => cache.entries[key(target)] ?? { daily: {} };
    const hasGap = daily => !daily[day.date] || (!latestOnly && !daily[day.previousDate]);
    let nextRequestAt = storage.nextRequestAt ?? 0;
    let { chartToken, tokenError } = sessionData;
    let tokenRetryAt = tokenError?.retryAt ?? 0;
    const ready = targets.filter(pair => {
      const { daily, failure } = entryFor(pair);
      return hasGap(daily) && (!failure || failure.retryAt <= now);
    });
    const target = ready.find(pair => !entryFor(pair).daily[day.date]) ?? ready[0];

    if (request && target && now >= Math.max(nextRequestAt, tokenRetryAt)) {
      const stage = chartToken ? 'chart' : 'token';
      const operation = chartToken ? { stage, token: chartToken, quality: target.quality } : { stage };
      const result = await reserveRequest(
        (operation, deadline) => request(operation, deadline, target.resource), operation, nextRequestAt,
      );
      nextRequestAt = result.nextRequestAt;
      const keepResult = !result.skipped && !result.needsWarehouse;

      if (keepResult && stage === 'token') {
        const token = result.data?.token;
        if (result.status === 200 && validToken(token)) {
          chartToken = token;
          await session.set({ chartToken: token });
          await session.remove('tokenError');
          tokenError = undefined;
          tokenRetryAt = 0;
        } else {
          tokenRetryAt = Math.max(nextRequestAt, now + ERROR_RETRY_MS);
          tokenError = {
            ...quoteError(stage, result, result.issue ?? (result.status === 200 ? 'schema' : undefined)),
            retryAt: tokenRetryAt,
            startedAt: result.startedAt,
          };
          await session.set({ tokenError });
        }
      }

      if (keepResult && stage === 'chart') {
        const existing = entryFor(target);
        const series = result.status === 200 && !result.issue ? decodeDailySeries(result.data, day.timestamp) : null;
        const { daily } = existing;
        let failure;
        if (series) {
          saveCandles(daily, series, day, 'automatic');
          if (hasGap(daily)) {
            failure = { status: 'missing' };
            if (existing.failure?.status !== 'missing') {
              failure.retryAt = Math.max(nextRequestAt, now + ERROR_RETRY_MS);
            }
          }
        } else if (result.status === 404 && !existing.failure?.refreshToken) {
          chartToken = undefined;
          await session.remove('chartToken');
          failure = { status: 'queued', retryAt: nextRequestAt, refreshToken: true, detail: { issue: 'renew-token' } };
        } else if (result.status === 404) {
          failure = quoteError(stage, result);
        } else {
          failure = {
            ...quoteError(stage, result, result.issue ?? (result.status === 200 ? 'schema' : undefined)),
            retryAt: Math.max(nextRequestAt, now + ERROR_RETRY_MS),
            startedAt: result.startedAt,
          };
        }
        cache.entries[key(target)] = { daily, failure };
        await local.set({ quoteCache: readCache(cache, tradingDay(clock())) });
      }
    }

    let refreshAt = day.nextDay;
    const quotes = targets.flatMap(target => {
      const { daily, failure } = entryFor(target);
      const open = hasGap(daily) && (!failure || failure.retryAt !== undefined);
      const retryAt = autoFetch && open
        ? Math.max(nextRequestAt, tokenRetryAt, failure?.retryAt ?? 0)
        : undefined;
      if (autoFetch && open) refreshAt = Math.min(refreshAt, retryAt);
      const status = open && now < tokenRetryAt ? tokenError : failure;
      return dates.map(date => ({
        ...target,
        date,
        ...(daily[date] ?? {
          status: status?.status ?? (autoFetch ? 'queued' : 'cache-only'),
          detail: status?.detail,
          retryAt,
        }),
      }));
    });
    return { date: day.date, refreshAt, stage: chartToken ? 'chart' : 'token', quotes };
  }

  async function rememberNative({ realm, resource, quality, data }, requestDay) {
    const series = decodeDailySeries(data, requestDay.timestamp);
    if (!series?.length) return false;
    const stored = await local.get(['quoteCache']);
    const day = tradingDay(clock());
    const cache = readCache(stored.quoteCache, day);
    const key = `${realm}/${resource}/${quality}`;
    const entry = cache.entries[key] ?? { daily: {} };
    if (!saveCandles(entry.daily, series, day, 'native')) return false;
    if (entry.daily[day.date] && entry.daily[day.previousDate]) delete entry.failure;
    cache.entries[key] = entry;
    await local.set({ quoteCache: cache });
    return true;
  }

  async function resumeAfterSignIn(observedAt) {
    const [{ tokenError }, { quoteCache }] = await Promise.all([
      session.get(['tokenError']), local.get(['quoteCache']),
    ]);
    const recovered = failure => failure?.status === 'sign-in' &&
      observedAt > (failure.startedAt ?? failure.retryAt - ERROR_RETRY_MS);
    const tokenRecovered = recovered(tokenError);
    const chartEntries = Object.values(quoteCache?.entries ?? {}).filter(entry => recovered(entry.failure));
    if (tokenRecovered) await session.remove('tokenError');
    if (chartEntries.length) {
      for (const entry of chartEntries) delete entry.failure;
      await local.set({ quoteCache });
    }
    return tokenRecovered || chartEntries.length > 0;
  }

  // Tabs and scheduled refreshes share the cache and request reservations.
  function serialize(next) {
    const response = pending.then(next);
    pending = response.catch(() => {});
    return response;
  }

  return {
    getQuotes: context => context.request ? serialize(() => load(context)) : load(context),
    resumeAfterSignIn: observedAt => serialize(() => resumeAfterSignIn(observedAt)),
    pruneCache: () => serialize(async () => {
      const { quoteCache } = await local.get(['quoteCache']);
      if (!quoteCache) return;
      const cache = readCache(quoteCache, tradingDay(clock()));
      if (cache !== quoteCache) await local.set({ quoteCache: cache });
    }),
    rememberNative: chart => {
      const now = clock();
      const { startedAt } = chart;
      const day = tradingDay(Number.isFinite(startedAt) && startedAt > 0 ? Math.min(startedAt, now) : now);
      return serialize(() => rememberNative(chart, day));
    },
  };
}
