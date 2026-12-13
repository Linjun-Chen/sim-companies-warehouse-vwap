import './dates.js';
import './preferences.js';

export const GAME_ORIGIN = 'https://www.simcompanies.com';
export const REQUEST_INTERVAL_MS = 5 * 60_000;
export const INTRADAY_PRICE_REFRESH_MS = 2 * 60 * 60_000;
export const { DAY_MS, tradingDay } = globalThis.scwvDates;
const { DAY_SECONDS, isoDate, utcTimestamp } = globalThis.scwvDates;
const { readPreferences } = globalThis.scwvPreferences;
const ERROR_RETRY_MS = 30 * 60_000;
const CANDLE_RECHECK_MS = 10 * 60_000;
const CANDLE_CONFIRM_MS = 30 * 60_000;
const LATE_CANDLE_RECHECK_MS = 60 * 60_000;
const INTRADAY_RECHECK_MS = 60 * 60_000;
const INTRADAY_LATE_RECHECK_MS = 4 * INTRADAY_RECHECK_MS;
const INTRADAY_MISSING_LIMIT = 3;
const DISPATCH_WINDOW_MS = 5_000;
const CACHE_FORMAT = 7;
const SESSION_CHART_LIMIT = 128;
const SESSION_POINT_LIMIT = 365;
const MAX_DATE_MS = 8_640_000_000_000_000;
const gradeKey = /^[01]\/[1-9]\d*\/(?:[0-9]|1[0-2])$/;
const savedSources = ['automatic', 'native'];
const isTime = value => Number.isFinite(value) && value >= 0 && value <= MAX_DATE_MS;
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const lateCandleCheck = day => day.nextDay - DAY_MS + LATE_CANDLE_RECHECK_MS;

function numberValue(value) {
  return typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
}

export function decodeDailySeries(data, timestamp, earliest = timestamp - DAY_SECONDS) {
  if (data?.interval !== '1d' || !Array.isArray(data.candles)) return null;

  const candles = new Map();
  const invalidDates = new Set();
  let unknownDate = false;
  for (const candle of data.candles) {
    const time = Array.isArray(candle) ? numberValue(candle[0]) : undefined;
    if (!Number.isSafeInteger(time) || time % DAY_SECONDS !== 0) {
      unknownDate = true;
      continue;
    }
    if (time < earliest || time > timestamp || invalidDates.has(time)) continue;

    // Official chart tuple: epoch seconds, open, high, low, close, volume, VWAP.
    const volume = numberValue(candle[5]);
    const vwap = volume === 0 ? null : numberValue(candle[6]);
    const prior = candles.get(time);
    if (!Number.isFinite(volume) || volume < 0 ||
        (volume > 0 && (!Number.isFinite(vwap) || vwap <= 0)) ||
        (prior && (prior[1] !== volume || prior[2] !== vwap))) {
      candles.delete(time);
      invalidDates.add(time);
    } else {
      candles.set(time, [time, volume, vwap]);
    }
  }
  return { series: [...candles.values()], invalidDates, unknownDate };
}

const damagedDate = (decoded, date) => decoded.invalidDates.has(utcTimestamp(date));

function dailyQuote(volume, vwap, source) {
  return volume === 0 ? { status: 'no-trades', volume, source } : { status: 'price', vwap, volume, source };
}

function readDaily(quote) {
  const { status, vwap, volume, source } = record(quote);
  if (status === 'no-trades' && volume === 0) {
    return dailyQuote(volume, null, savedSources.includes(source) ? source : undefined);
  }
  if (status === 'price' && Number.isFinite(vwap) && vwap > 0 &&
      (volume === undefined || (Number.isFinite(volume) && volume > 0))) {
    return dailyQuote(volume, vwap, savedSources.includes(source) ? source : undefined);
  }
}

function intradayEntries(stored, date) {
  return stored?.date === date ? record(stored.entries) : {};
}

function readIntraday(entry) {
  const { checkedAt, observedAt, attempts, quote, invalid } = record(entry);
  return {
    checkedAt: isTime(checkedAt) ? checkedAt : undefined,
    observedAt: isTime(observedAt) ? observedAt : 0,
    attempts: Number.isInteger(attempts) && attempts >= 0 && attempts <= INTRADAY_MISSING_LIMIT ? attempts : 0,
    quote: readDaily(quote),
    invalid: invalid === true,
  };
}

// A request that started before midnight can only confirm days that were already closed at dispatch.
function readChart(data, day) {
  const today = day.timestamp + DAY_SECONDS;
  const decoded = decodeDailySeries(data, today, 0);
  if (!decoded) return;
  return {
    ...decoded,
    today: decoded.series.find(([time]) => time === today),
    series: decoded.series.filter(([time]) => time < today),
  };
}

function saveCandles(daily, series, day, source) {
  let added = false;
  for (const candle of series) {
    if (!Array.isArray(candle)) continue;
    const [time, volume, vwap] = candle;
    if (time !== day.timestamp && time !== day.timestamp - DAY_SECONDS) continue;
    const date = isoDate(time);
    if (daily[date]) continue;
    const quote = readDaily(dailyQuote(volume, vwap, source));
    if (!quote || volume === undefined) continue;
    daily[date] = quote;
    added = true;
  }
  return added;
}

function readPoint(point, source) {
  if (!Array.isArray(point)) return;
  const [volume, vwap, origin = source] = point;
  if (volume !== undefined) return readDaily(dailyQuote(volume, vwap, origin));
}

function saveContractChart(charts, key, decoded, { day, source, requestedDates = [], retryAt }) {
  // Merge candles by UTC date. Older contract prices stay in session storage.
  const existing = record(charts[key]);
  const points = {};
  for (const [date, point] of Object.entries(record(existing.points))) {
    if (date > day.date || !Number.isFinite(utcTimestamp(date))) continue;
    const quote = readPoint(point, existing.source);
    if (quote) points[date] = [quote.volume, quote.vwap ?? null, quote.source ?? null];
  }
  for (const [time, volume, vwap] of decoded.series) {
    points[isoDate(time)] ??= [volume, vwap, source];
  }
  const sameDay = existing.date === day.date;
  const absent = new Set(sameDay && Array.isArray(existing.absent) ? existing.absent : []);
  const invalidDates = new Map(sameDay ? Object.entries(record(existing.invalidDates)) : []);
  for (const date of requestedDates) {
    if (points[date] || date >= day.previousDate || retryAt === undefined) continue;
    if (damagedDate(decoded, date) || (decoded.unknownDate && !absent.has(date))) {
      absent.delete(date);
      invalidDates.set(date, retryAt);
    } else {
      invalidDates.delete(date);
      absent.add(date);
    }
  }
  // The exact contract day can be older than the most recent 365 points.
  const pinned = new Set([...requestedDates, ...(Array.isArray(existing.pinned) ? existing.pinned : [])]);
  const dates = [...new Set([day.date, day.previousDate, ...pinned,
    ...Object.keys(points).sort().reverse()])].filter(date => Object.hasOwn(points, date)).slice(0, SESSION_POINT_LIMIT);
  const unresolved = date => !points[date] && Number.isFinite(utcTimestamp(date));
  return Object.fromEntries([
    ...Object.entries(charts).filter(([entryKey]) => gradeKey.test(entryKey) && entryKey !== key)
      .slice(1 - SESSION_CHART_LIMIT),
    [key, {
      date: day.date,
      points: Object.fromEntries(dates.map(date => [date, points[date]])),
      pinned: dates.filter(date => pinned.has(date)),
      absent: [...absent].filter(unresolved).slice(-SESSION_POINT_LIMIT),
      invalidDates: Object.fromEntries([...invalidDates].filter(([date, retry]) => unresolved(date) && isTime(retry))
        .slice(-SESSION_POINT_LIMIT)),
    }],
  ]);
}

function readFailure(value) {
  const failure = record(value);
  if (!['missing', 'queued', 'unavailable', 'sign-in', 'forbidden', 'rate-limited'].includes(failure.status)) return;
  if (failure.retryAt === undefined) {
    if (['queued', 'rate-limited'].includes(failure.status) ||
        (failure.status === 'unavailable' && failure.detail?.httpStatus !== 404)) return;
  } else if (!isTime(failure.retryAt)) return;
  return failure;
}

function readCache(stored, day) {
  const cache = { format: CACHE_FORMAT, date: day.date, entries: {} };
  if (![2, 3, 4, 5, 6, CACHE_FORMAT].includes(stored?.format)) return cache;

  const dates = [day.date, day.previousDate];
  for (const [key, value] of Object.entries(record(stored.entries))) {
    if (!gradeKey.test(key)) continue;
    const entry = record(value);
    const daily = {};
    if (stored.format >= 5) {
      for (const date of dates) {
        const quote = readDaily(entry.daily?.[date]);
        if (quote) daily[date] = quote;
      }
    } else {
      const saved = stored.format === 4 ? entry.saved : { ...entry, date: stored.date };
      if (Array.isArray(saved?.series)) {
        // Older metadata could name a candle that was absent. Keep only its actual dates.
        saveCandles(daily, saved.series, day, saved.source);
      } else if (dates.includes(saved?.date)) {
        const quote = readDaily(saved);
        if (quote) daily[saved.date] = quote;
      }
    }
    const failureDate = stored.format >= 5 ? stored.date : entry.failure?.date;
    let failure = failureDate === day.date ? readFailure(entry.failure) : undefined;
    const missing = {};
    const invalidDates = {};
    if (stored.date === day.date) {
      for (const date of dates) {
        if (daily[date]) continue;
        const retryAt = entry.missing?.[date];
        if (retryAt === null || isTime(retryAt)) missing[date] = retryAt;
        if (isTime(entry.invalidDates?.[date])) invalidDates[date] = entry.invalidDates[date];
      }
    }
    if (failure?.status === 'missing') {
      // Older caches kept one failure for the next missing date in the grade.
      const date = dates.find(date => !daily[date]);
      if (date && !Object.hasOwn(missing, date)) missing[date] = failure.retryAt ?? null;
      failure = undefined;
    }
    if (stored.format < CACHE_FORMAT && missing[day.date] === null) {
      missing[day.date] = lateCandleCheck(day);
    }
    if (Object.keys(daily).length || failure || Object.keys(missing).length || Object.keys(invalidDates).length) {
      cache.entries[key] = { daily };
      if (isTime(missing[day.date]) && isTime(entry.confirmAt) && entry.confirmAt < day.nextDay) {
        cache.entries[key].confirmAt = entry.confirmAt;
      }
      if (failure) cache.entries[key].failure = failure;
      if (Object.keys(missing).length) cache.entries[key].missing = missing;
      if (Object.keys(invalidDates).length) cache.entries[key].invalidDates = invalidDates;
    }
  }
  return cache;
}

function retryAfter(header, now) {
  if (!header) return 0;
  const date = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return isTime(date) ? date : 0;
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

function requestFailure(stage, result, recoverInWorker) {
  return {
    ...quoteError(stage, result, result.issue ?? (result.status === 200 ? 'schema' : undefined)),
    retryAt: recoverInWorker ? result.nextRequestAt : Math.max(result.nextRequestAt, result.startedAt + ERROR_RETRY_MS),
    startedAt: result.startedAt,
    recoverInWorker,
  };
}

export function createQuoteService({ local, session, clock = Date.now }) {
  let pending = Promise.resolve();
  let pendingReservation;
  const unsavedCharts = {};

  async function flushSessionCharts() {
    const changes = { ...unsavedCharts };
    if (!Object.keys(changes).length) return;
    // Keep usable data and retry accounting during a temporary session write failure.
    try {
      await session.set(changes);
    } catch {
      return;
    }
    for (const key of Object.keys(changes)) delete unsavedCharts[key];
  }

  async function readSession(keys) {
    return { ...await session.get(keys), ...unsavedCharts };
  }

  function writeContractCharts(contractCharts) {
    unsavedCharts.contractCharts = contractCharts;
    return flushSessionCharts();
  }

  async function saveIntraday(entries, key, { day, startedAt, decoded, source, checkAvailability = true }) {
    if (day.todayDate !== tradingDay(clock()).todayDate) return entries;
    const previous = readIntraday(entries[key]);
    const found = decoded?.today;
    const invalid = !decoded || damagedDate(decoded, day.todayDate) || decoded.unknownDate;
    if (!found && !checkAvailability) return entries;
    if (source === 'native' && !found && !invalid) return entries;
    const replace = found && startedAt >= previous.observedAt;
    if (!replace && startedAt < previous.checkedAt) return entries;
    const quote = replace ? dailyQuote(found[1], found[2], source) : previous.quote;
    const checkedAvailability = source === 'automatic' && (found || !invalid);
    const attempts = quote?.status === 'price' ? 0
      : Math.min(INTRADAY_MISSING_LIMIT, previous.attempts + Number(Boolean(checkedAvailability)));
    const updated = {
      ...entries,
      [key]: {
        quote, checkedAt: Math.max(startedAt, previous.checkedAt ?? 0),
        observedAt: replace ? startedAt : previous.observedAt,
        attempts, invalid: !quote && Boolean(invalid),
      },
    };
    unsavedCharts.intradayQuotes = { date: day.todayDate, entries: updated };
    await flushSessionCharts();
    return updated;
  }

  async function preserveContractMatches(charts, matches) {
    const day = tradingDay(clock());
    let updated = charts;
    for (const [key, points] of matches) {
      const entry = record(updated[key]);
      const pinned = Array.isArray(entry.pinned) ? entry.pinned : [];
      const requestedDates = Object.keys(points).filter(date => !pinned.includes(date));
      if (!requestedDates.length) continue;
      // A chart may have rolled forward while the cache-only reply was sent.
      const merged = { ...updated, [key]: { ...entry, points: { ...points, ...record(entry.points) } } };
      updated = saveContractChart(merged, key, { series: [] }, { day, requestedDates });
    }
    if (updated !== charts) await writeContractCharts(updated);
  }

  async function flushReservation() {
    if (!pendingReservation) return;
    await local.set(pendingReservation);
    pendingReservation = undefined;
  }

  async function reserveRequest(request, operation, previousLimit, background) {
    // Persist the shared reservation before dispatch, even if the worker stops.
    const dispatchBy = clock() + DISPATCH_WINDOW_MS;
    await background?.schedule(dispatchBy + REQUEST_INTERVAL_MS);
    const realm = operation.stage === 'chart' ? background?.realm : undefined;
    const reservation = { nextRequestAt: dispatchBy + REQUEST_INTERVAL_MS };
    if (realm !== undefined) reservation.lastBackgroundRealm = realm;
    await local.set(reservation);
    const startedAt = clock();
    const result = await request(operation, dispatchBy);
    const finishedAt = clock();
    const nextRequestAt = result.skipped
      ? previousLimit
      : Math.max(finishedAt + REQUEST_INTERVAL_MS, retryAfter(result.retryAfter, finishedAt));
    pendingReservation = { nextRequestAt };
    if (result.skipped && realm !== undefined) pendingReservation.lastBackgroundRealm = background.previousRealm ?? null;
    // Retain a server's longer limit if the storage write fails temporarily.
    await flushReservation().catch(flushReservation);
    return { startedAt, ...result, nextRequestAt };
  }

  async function load(context) {
    const {
      realm, request, recover, background, autoFetch = Boolean(request), products = [context], contracts, includeToday,
      intradayPriceRefreshMs = INTRADAY_PRICE_REFRESH_MS,
    } = context;
    const localKeys = ['quoteSettings'];
    if (realm !== 2) localKeys.push('quoteCache', 'nextRequestAt', 'lastBackgroundRealm');
    if (request && realm !== 2) {
      await flushReservation();
      await flushSessionCharts();
    }
    const sessionKeys = ['chartToken', 'tokenError'];
    if (request || contracts) sessionKeys.push('contractCharts');
    if (request || contracts || includeToday) sessionKeys.push('intradayQuotes');
    const [storage, sessionData] = await Promise.all([
      local.get(localKeys),
      realm === 2 ? {} : readSession(sessionKeys),
    ]);
    const todayEnabled = readPreferences(storage).display.today;
    const grades = products.flatMap(({ resource, qualities }) => qualities.map(quality => ({ resource, quality })));
    const targets = day => contracts ?? grades.flatMap(grade =>
      (includeToday && todayEnabled ? [day.todayDate, day.date, day.previousDate] : [day.date, day.previousDate])
        .map(date => ({ ...grade, date })));
    if (realm === 2) {
      const day = tradingDay(clock());
      return {
        date: day.date,
        refreshAt: day.nextDay,
        latestRefreshAt: day.nextDay,
        backfillRefreshAt: day.nextDay,
        intradayRefreshAt: day.nextDay,
        intradayDueAt: day.nextDay,
        quotes: targets(day).map(target => ({ ...target, status: 'unsupported' })),
      };
    }

    const now = clock();
    let day = tradingDay(now);
    let liveDate = day.todayDate;
    let intraday = intradayEntries(sessionData.intradayQuotes, liveDate);
    let cache = readCache(storage.quoteCache, day);
    const key = ({ resource, quality }) => `${realm}/${resource}/${quality}`;
    const entryFor = target => cache.entries[key(target)] ?? { daily: {} };
    let nextRequestAt = Math.max(pendingReservation?.nextRequestAt ?? 0,
      isTime(storage.nextRequestAt) ? storage.nextRequestAt : 0);
    let chartToken = validToken(sessionData.chartToken) ? sessionData.chartToken : undefined;
    let tokenError = readFailure(sessionData.tokenError);
    let contractCharts = record(sessionData.contractCharts);
    let tokenRetryAt = tokenError?.retryAt ?? 0;
    function historyFor(target) {
      return contracts && contractCharts[key(target)];
    }
    function liveFor(target) {
      return readIntraday(day.todayDate === liveDate ? intraday[key(target)] : undefined);
    }
    function savedQuote(target, entry) {
      if (target.date === day.todayDate) return liveFor(target).quote;
      if (entry.daily[target.date]) return entry.daily[target.date];
      const chart = historyFor(target);
      return readPoint(chart?.points?.[target.date], chart?.source);
    }
    function exhausted(target, entry) {
      const chart = historyFor(target);
      return entry.missing?.[target.date] === null || (chart?.date === day.date &&
        Array.isArray(chart.absent) && chart.absent.includes(target.date));
    }
    function invalidRetryAt(target, entry) {
      const chart = historyFor(target);
      const retryAt = chart?.date === day.date ? chart.invalidDates?.[target.date] : undefined;
      return entry.invalidDates?.[target.date] ?? (isTime(retryAt) ? retryAt : undefined);
    }
    function scheduleFor(target, entry) {
      const { failure, missing } = entry;
      if (target.date > day.todayDate || tokenError?.status === 'sign-in' || (failure && failure.retryAt === undefined)) return;
      if (target.date === day.todayDate) {
        if (!todayEnabled) return;
        const live = liveFor(target);
        const priced = live.quote?.status === 'price';
        if (!priced && live.attempts >= INTRADAY_MISSING_LIMIT) return;
        const lateCheck = !priced && live.attempts === INTRADAY_MISSING_LIMIT - 1;
        const interval = priced ? intradayPriceRefreshMs : lateCheck ? INTRADAY_LATE_RECHECK_MS : INTRADAY_RECHECK_MS;
        const afterNoon = lateCheck ? day.nextDay - DAY_MS / 2 : 0;
        const dueAt = Math.max(live.checkedAt === undefined ? 0 : live.checkedAt + interval,
          failure?.retryAt ?? 0, afterNoon);
        if (dueAt >= day.nextDay) return;
        return { priority: 3, dueAt, retryAt: Math.max(nextRequestAt, tokenRetryAt, dueAt) };
      }
      if (savedQuote(target, entry) || exhausted(target, entry)) return;
      const recheckAt = missing?.[target.date];
      const invalidAt = invalidRetryAt(target, entry);
      const priority = failure || recheckAt !== undefined || invalidAt !== undefined ? 2 : target.date === day.date ? 0 : 1;
      const dueAt = Math.max(recheckAt ?? 0, invalidAt ?? 0, failure?.retryAt ?? 0);
      return { priority, dueAt, retryAt: Math.max(nextRequestAt, tokenRetryAt, dueAt) };
    }
    const candidates = targets(day);
    let target;
    let best;
    if (request) {
      for (const candidate of candidates) {
        const schedule = scheduleFor(candidate, entryFor(candidate));
        if (!schedule || schedule.retryAt > now) continue;
        if (!best || schedule.priority < best.priority ||
            (schedule.priority === best.priority && schedule.dueAt < best.dueAt)) {
          best = schedule;
          target = candidate;
        }
      }
    }

    if (target) {
      const stage = chartToken ? 'chart' : 'token';
      const operation = chartToken ? { stage, token: chartToken, quality: target.quality } : { stage };
      const priorFailure = stage === 'token' ? tokenError : entryFor(target).failure;
      const usingRecovery = recover && priorFailure?.recoverInWorker;
      const dispatch = usingRecovery ? recover : request;
      const result = await reserveRequest(
        (operation, deadline) => dispatch(operation, deadline, target.resource), operation, nextRequestAt,
        background && { schedule: background, realm, previousRealm: storage.lastBackgroundRealm },
      );
      nextRequestAt = result.nextRequestAt;
      const keepResult = !result.skipped;
      const retryInWorker = Boolean(recover && !usingRecovery && ['network', 'timeout'].includes(result.issue));
      function failureFor() {
        const failure = requestFailure(stage, result, retryInWorker);
        if (usingRecovery && ['sign-in', 'forbidden'].includes(failure.status)) {
          return {
            ...priorFailure,
            detail: { ...priorFailure.detail, fallback: failure.status },
            retryAt: failure.retryAt,
            startedAt: result.startedAt,
            recoverInWorker: false,
          };
        }
        if (failure.status === 'sign-in' || (stage === 'chart' && failure.status === 'forbidden')) {
          delete failure.retryAt;
        }
        return failure;
      }

      if (keepResult && stage === 'token') {
        const token = result.data?.token;
        if (result.status === 200 && validToken(token)) {
          chartToken = token;
          await session.set({ chartToken: token });
          await session.remove('tokenError');
          tokenError = undefined;
          tokenRetryAt = 0;
        } else {
          tokenError = failureFor();
          tokenRetryAt = tokenError.retryAt ?? 0;
          await session.set({ tokenError });
        }
      }

      if (keepResult && stage === 'chart') {
        day = tradingDay(result.startedAt);
        cache = readCache(cache, day);
        const existing = entryFor(target);
        const chartAvailable = result.status === 200 && !result.issue;
        const decoded = chartAvailable ? readChart(result.data, day) : undefined;
        if (day.todayDate !== liveDate) {
          liveDate = day.todayDate;
          intraday = {};
        }
        if (chartAvailable) {
          const checkAvailability = todayEnabled && candidates.some(candidate =>
            candidate.date === day.todayDate && key(candidate) === key(target));
          intraday = await saveIntraday(intraday, key(target), {
            day, startedAt: result.startedAt, decoded, source: 'automatic', checkAvailability,
          });
        }
        const { daily, missing = {}, invalidDates = {} } = existing;
        let { confirmAt } = existing;
        const retryAt = Math.max(nextRequestAt, result.startedAt + ERROR_RETRY_MS);
        let failure;
        if (decoded) {
          saveCandles(daily, decoded.series, day, 'automatic');
          const currentDay = tradingDay(clock());
          const requestedDates = contracts ? [target.date,
            ...candidates.filter(candidate => candidate !== target && key(candidate) === key(target))
              .map(candidate => candidate.date)] : [];
          if (decoded.series.length || requestedDates.some(date => date < currentDay.previousDate)) {
            contractCharts = saveContractChart(contractCharts, key(target), decoded, {
              day: currentDay, source: 'automatic', requestedDates,
              retryAt: currentDay.date === day.date ? retryAt : undefined,
            });
            await writeContractCharts(contractCharts);
          }
          // A time is the next check. Null marks a candle still missing after its last check.
          for (const date of [day.date, day.previousDate]) {
            if (!daily[date] && (damagedDate(decoded, date) || (decoded.unknownDate && missing[date] !== null))) {
              if (missing[date] === null) delete missing[date];
              invalidDates[date] = retryAt;
              continue;
            }
            delete invalidDates[date];
            if (daily[date]) delete missing[date];
            else if (missing[date] === undefined) {
              // Check yesterday promptly, even if the first read was late in the day.
              // Keep the original confirmation deadline across worker restarts and
              // unrelated chart reads. One chart can also settle the prior day.
              if (date === day.date) {
                confirmAt = Math.max(result.startedAt + CANDLE_CONFIRM_MS, lateCandleCheck(day));
                missing[date] = Math.max(nextRequestAt, result.startedAt + CANDLE_RECHECK_MS);
              } else {
                missing[date] = Math.max(nextRequestAt, result.startedAt + CANDLE_CONFIRM_MS);
              }
            } else if (missing[date] !== null && missing[date] <= result.startedAt) {
              const deadline = confirmAt ?? lateCandleCheck(day);
              missing[date] = date === day.date && result.startedAt < deadline && deadline < day.nextDay
                ? Math.max(nextRequestAt, deadline) : null;
            }
          }
        } else if (result.status === 404 && !existing.failure?.refreshToken) {
          chartToken = undefined;
          await session.remove('chartToken');
          failure = { status: 'queued', retryAt: nextRequestAt, refreshToken: true, detail: { issue: 'renew-token' } };
        } else if (result.status === 404) {
          failure = quoteError(stage, result);
        } else {
          failure = failureFor();
          if (existing.failure?.refreshToken) failure.refreshToken = true;
        }
        if (failure?.status === 'sign-in') {
          chartToken = undefined;
          await session.remove('chartToken');
          tokenError = failure;
          await session.set({ tokenError });
        }
        cache.entries[key(target)] = { daily, failure, missing, invalidDates, confirmAt };
        cache = readCache(cache, tradingDay(clock()));
        await local.set({ quoteCache: cache });
      }
    }

    const snapshotAt = clock();
    day = tradingDay(snapshotAt);
    cache = readCache(cache, day);
    let latestRefreshAt = day.nextDay;
    let backfillRefreshAt = day.nextDay;
    let retryDueAt = day.nextDay;
    let intradayRefreshAt = day.nextDay;
    let intradayDueAt = day.nextDay;
    let refreshAt = day.nextDay;
    const waiting = autoFetch ? 'queued' : 'cache-only';
    const matches = new Map();
    const quotes = targets(day).map(target => {
      const entry = entryFor(target);
      const { date } = target;
      if (date > day.todayDate) return { ...target, status: 'await-close' };
      const saved = savedQuote(target, entry);
      const schedule = scheduleFor(target, entry);
      const retryAt = autoFetch ? schedule?.retryAt : undefined;
      if (retryAt !== undefined) {
        if (schedule.priority === 0) latestRefreshAt = Math.min(latestRefreshAt, retryAt);
        if (schedule.priority === 1) backfillRefreshAt = Math.min(backfillRefreshAt, retryAt);
        if (schedule.priority === 2) retryDueAt = Math.min(retryDueAt, schedule.dueAt);
        if (schedule.priority === 3) {
          intradayRefreshAt = Math.min(intradayRefreshAt, retryAt);
          if (retryAt <= snapshotAt) intradayDueAt = Math.min(intradayDueAt, schedule.dueAt);
        }
        refreshAt = Math.min(refreshAt, retryAt);
      }
      if (saved) {
        const pinned = historyFor(target)?.pinned;
        if (contracts && date < day.previousDate && !(Array.isArray(pinned) && pinned.includes(date))) {
          const id = key(target);
          if (!matches.has(id)) matches.set(id, {});
          matches.get(id)[date] = [saved.volume, saved.vwap ?? null, saved.source ?? null];
        }
        return date === day.todayDate ? { ...target, ...saved, provisional: true } : { ...target, ...saved };
      }
      let error = tokenError?.status === 'sign-in' || (schedule && snapshotAt < tokenRetryAt) ? tokenError : entry.failure;
      if (date === day.todayDate) {
        if (!error && liveFor(target).invalid) error = quoteError('chart', { status: 200 }, 'schema');
        return { ...target, status: error?.status ?? 'await-close', detail: error?.detail, retryAt };
      }
      if (!error && invalidRetryAt(target, entry) !== undefined) error = quoteError('chart', { status: 200 }, 'schema');
      const status = exhausted(target, entry) ? 'missing'
        : error?.status ?? (entry.missing?.[date] === undefined ? waiting : 'missing');
      return { ...target, status, detail: status === 'missing' ? undefined : error?.detail, retryAt };
    });
    if (matches.size) {
      if (request) await preserveContractMatches(contractCharts, matches);
      else void serialize(async () => {
        const { contractCharts } = await readSession(['contractCharts']);
        await preserveContractMatches(record(contractCharts), matches);
      });
    }
    return {
      date: day.date, refreshAt, latestRefreshAt, backfillRefreshAt, retryDueAt, intradayRefreshAt, intradayDueAt,
      stage: chartToken ? 'chart' : 'token', quotes,
    };
  }

  async function rememberNative({ realm, resource, quality, data, startedAt }, requestDay) {
    const decoded = readChart(data, requestDay);
    if (!decoded || (!decoded.series.length && !decoded.today && !decoded.invalidDates.size && !decoded.unknownDate)) return false;
    const [stored, { contractCharts = {}, intradayQuotes }] = await Promise.all([
      local.get(['quoteCache']), readSession(['contractCharts', 'intradayQuotes']),
    ]);
    const day = tradingDay(clock());
    const cache = readCache(stored.quoteCache, day);
    const key = `${realm}/${resource}/${quality}`;
    const entry = cache.entries[key] ?? { daily: {} };
    const intraday = intradayEntries(intradayQuotes, requestDay.todayDate);
    const live = await saveIntraday(intraday, key, { day: requestDay, startedAt, decoded, source: 'native' });
    let changed = saveCandles(entry.daily, decoded.series, day, 'native');
    if (decoded.series.length) {
      await writeContractCharts(saveContractChart(record(contractCharts), key, decoded, { day, source: 'native' }));
    }
    if (requestDay.date === day.date) {
      for (const date of [day.date, day.previousDate]) {
        if (entry.daily[date] || entry.invalidDates?.[date] !== undefined || !damagedDate(decoded, date)) continue;
        if (entry.missing?.[date] === null) delete entry.missing[date];
        entry.invalidDates ??= {};
        entry.invalidDates[date] = clock() + ERROR_RETRY_MS;
        changed = true;
      }
    }
    if (!changed) return live !== intraday;
    for (const date of Object.keys(entry.missing ?? {})) {
      if (entry.daily[date]) delete entry.missing[date];
    }
    for (const date of Object.keys(entry.invalidDates ?? {})) {
      if (entry.daily[date]) delete entry.invalidDates[date];
    }
    if (entry.daily[day.date]) delete entry.confirmAt;
    if (entry.daily[day.date] && entry.daily[day.previousDate]) delete entry.failure;
    cache.entries[key] = entry;
    await local.set({ quoteCache: cache });
    return true;
  }

  async function resumeAfterSignIn(observedAt, accountChanged) {
    const [{ tokenError }, { quoteCache }] = await Promise.all([
      session.get(['tokenError']), local.get(['quoteCache']),
    ]);
    const recovered = failure => {
      return failure && (accountChanged || (failure.status === 'sign-in' &&
        observedAt > (failure.startedAt ?? failure.retryAt - ERROR_RETRY_MS)));
    };
    const tokenRecovered = accountChanged || recovered(tokenError);
    const cache = readCache(quoteCache, tradingDay(clock()));
    const chartEntries = Object.values(cache.entries).filter(entry => recovered(entry.failure));
    if (accountChanged) await session.remove('chartToken');
    if (tokenRecovered) await session.remove('tokenError');
    if (chartEntries.length) {
      for (const entry of chartEntries) delete entry.failure;
      await local.set({ quoteCache: cache });
    }
    return accountChanged || tokenRecovered || chartEntries.length > 0;
  }

  // Tabs and scheduled refreshes share the cache and request reservations.
  function serialize(next) {
    const response = pending.then(next);
    pending = response.catch(() => {});
    return response;
  }

  return {
    getQuotes: context => context.request ? serialize(() => load(context)) : load(context),
    resumeAfterSignIn: (observedAt, accountChanged) => serialize(() => resumeAfterSignIn(observedAt, accountChanged)),
    pruneCache: () => serialize(async () => {
      await flushReservation();
      await flushSessionCharts();
      const { quoteCache } = await local.get(['quoteCache']);
      const day = tradingDay(clock());
      if (quoteCache) {
        const cache = readCache(quoteCache, day);
        if (JSON.stringify(cache) !== JSON.stringify(quoteCache)) await local.set({ quoteCache: cache });
      }
    }),
    rememberNative: chart => {
      const now = clock();
      const startedAt = Number.isFinite(chart.startedAt) && chart.startedAt > 0 ? Math.min(chart.startedAt, now) : now;
      return serialize(() => rememberNative({ ...chart, startedAt }, tradingDay(startedAt)));
    },
  };
}
