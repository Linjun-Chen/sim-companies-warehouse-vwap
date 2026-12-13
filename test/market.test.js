import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createQuoteService, decodeDailySeries, DAY_MS, REQUEST_INTERVAL_MS, tradingDay,
} from '../src/market.js';

const GAME_DAY = Date.parse('2026-11-25T12:00:00Z');
const DAY_SECONDS = 86_400;
const HOUR_MS = 60 * 60_000;
const { timestamp: yesterday } = tradingDay(GAME_DAY);
const stock = { realm: 0, resource: 16, qualities: [5, 6, 7] };

function candles(...points) {
  return { interval: '1d', candles: points };
}

function daily(timestamp, vwap, volume = 250) {
  return [timestamp, 7.5, 9.5, 7, 8, volume, vwap];
}

function bothDays(timestamp, vwap) {
  return candles(daily(timestamp - DAY_SECONDS, Number((vwap - 1).toFixed(3)), 100), daily(timestamp, vwap, 300));
}

function quotesFor(snapshot, quality, resource = 16) {
  return snapshot.quotes.filter(quote => quote.resource === resource && quote.quality === quality);
}

function storage() {
  const values = {};
  return {
    values,
    async get(keys) { return structuredClone(Object.fromEntries(keys.map(key => [key, values[key]]))); },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
    async remove(key) { delete values[key]; },
  };
}

function scenario(respond) {
  const local = storage();
  const session = storage();
  const calls = [];
  let time = GAME_DAY;
  const dependencies = { local, session, clock: () => time };
  const restart = () => {
    const { getQuotes, rememberNative, pruneCache } = createQuoteService(dependencies);
    const service = context => getQuotes({
      async request(operation, deadline, resource) {
        assert.ok(deadline > time);
        const call = { realm: context.realm, resource, ...operation, time };
        calls.push(call);
        return respond(call, calls.length);
      },
      ...context,
    });
    return Object.assign(service, { rememberNative, pruneCache });
  };
  return {
    local,
    session,
    calls,
    service: restart(),
    restart,
    advance: (milliseconds = REQUEST_INTERVAL_MS) => { time += milliseconds; },
  };
}

test('selects two exact completed UTC dates across day and year boundaries', () => {
  assert.equal(tradingDay(Date.parse('2026-11-25T07:59:59+08:00')).date, '2026-11-23');
  assert.equal(tradingDay(Date.parse('2026-11-25T08:00:00+08:00')).date, '2026-11-24');
  const day = tradingDay(Date.parse('2027-01-02T00:00:00Z'));
  assert.equal(day.todayDate, '2027-01-02');
  const { selectedDates } = globalThis.scwvDates;
  const first = { date: '2027-01-01', label: 'yesterday' };
  const second = { date: '2026-12-31', label: 'dayBefore' };
  assert.deepEqual(selectedDates(day, 'yesterday'), [first]);
  assert.deepEqual(selectedDates(day, 'day-before'), [second]);
  assert.deepEqual(selectedDates(day, 'both'), [first, second]);
});

test('decodes official VWAP and volume for the two completed UTC dates', () => {
  const older = yesterday - DAY_SECONDS;
  const points = candles(
    daily(older - DAY_SECONDS, 200),
    daily(older, 8, 100),
    daily(yesterday, '10.50321', '300').map(String),
    daily(yesterday + DAY_SECONDS, 999),
  );
  assert.deepEqual(decodeDailySeries(points, yesterday), {
    series: [[older, 100, 8], [yesterday, 300, 10.50321]], invalidDates: new Set(), unknownDate: false,
  });
});

test('distinguishes absent candles, zero volume and incompatible data', () => {
  assert.deepEqual(decodeDailySeries(candles(), yesterday).series, []);
  assert.deepEqual(decodeDailySeries(candles(daily(yesterday, null, 0)), yesterday).series, [[yesterday, 0, null]]);
  const invalid = decodeDailySeries(candles(daily(yesterday, null), [yesterday - DAY_SECONDS]), yesterday);
  assert.deepEqual(invalid.invalidDates, new Set([yesterday, yesterday - DAY_SECONDS]));
  const unknown = decodeDailySeries(candles(daily(yesterday * 1000 + 1, 8)), yesterday);
  assert.equal(unknown.unknownDate, true);
  assert.equal(unknown.invalidDates.size, 0);
  assert.equal(decodeDailySeries({ ...candles(), interval: '1h' }, yesterday), null);
  const conflict = decodeDailySeries(candles(daily(yesterday, 8), daily(yesterday, 9), daily(yesterday, 8)), yesterday);
  assert.deepEqual(conflict.series, []);
  assert.deepEqual(conflict.invalidDates, new Set([yesterday]));
});

test('saves valid candles and retries only the damaged dates in a partial chart', async () => {
  const { date, previousDate } = tradingDay(GAME_DAY);
  const dates = [date, previousDate, '2026-11-22', '2026-11-21', '2026-11-20', '2026-11-19'];
  const contracts = dates.map(date => ({ resource: 44, quality: 7, date }));
  const older = yesterday - 3 * DAY_SECONDS;
  const restored = [daily(yesterday - DAY_SECONDS, 1.8), daily(older - DAY_SECONDS, 1.7)];
  const sim = scenario((_operation, count) => ({ status: 200, data: count === 1 ? candles(
    daily(yesterday, 2.1), daily(yesterday, 2.1),
    daily(yesterday - DAY_SECONDS, 1.8), daily(yesterday - DAY_SECONDS, 1.81),
    daily(yesterday - 2 * DAY_SECONDS, 1.9), daily(older, null, 0),
    daily(older - DAY_SECONDS, null),
  ) : candles(daily(yesterday, 99), ...restored) }));
  sim.session.values.chartToken = 'fixture';
  const incoming = { realm: 0, resource: 44, qualities: [7], contracts };
  const first = await sim.service(incoming);
  assert.deepEqual(first.quotes.map(quote => quote.status), [
    'price', 'unavailable', 'price', 'no-trades', 'unavailable', 'missing',
  ]);
  for (const index of [1, 4]) {
    assert.equal(first.quotes[index].detail.issue, 'schema');
    assert.equal(first.quotes[index].retryAt, GAME_DAY + 30 * 60_000);
  }
  assert.equal(first.quotes.at(-1).retryAt, undefined);
  assert.deepEqual(Object.keys(sim.local.values.quoteCache.entries['0/44/7'].daily), [date]);

  sim.advance(30 * 60_000 - 1);
  const restarted = sim.restart();
  assert.deepEqual((await restarted(incoming)).quotes, first.quotes);
  assert.equal(sim.calls.length, 1);
  sim.advance(1);
  const repaired = await restarted(incoming);
  assert.deepEqual(repaired.quotes.map(quote => quote.status), [
    'price', 'price', 'price', 'no-trades', 'price', 'missing',
  ]);
  assert.deepEqual(repaired.quotes.map(quote => quote.vwap), [2.1, 1.8, 1.9, undefined, 1.7, undefined]);
  assert.equal(sim.calls.length, 2);
  sim.advance();
  await restarted(incoming);
  assert.equal(sim.calls.length, 2);
});

test('a native partial chart replaces an exhausted miss with a retryable schema error', async () => {
  const { date, previousDate } = tradingDay(GAME_DAY);
  const sim = scenario(() => assert.fail('Native chart observation must add zero requests'));
  sim.local.values.quoteCache = { format: 6, date, entries: {
    '0/16/5': { daily: {}, missing: { [date]: null } },
  } };
  const native = { realm: 0, resource: 16, quality: 5 };
  assert.equal(await sim.service.rememberNative({ ...native, data: candles(
    daily(yesterday, 8), daily(yesterday, 9), daily(yesterday - DAY_SECONDS, 7),
  ) }), true);
  const snapshot = await sim.restart()({ ...stock, qualities: [5], request: undefined, autoFetch: true });
  assert.equal(snapshot.quotes[0].detail.issue, 'schema');
  assert.equal(snapshot.quotes[0].retryAt, GAME_DAY + 30 * 60_000);
  assert.equal(snapshot.quotes[1].date, previousDate);
  assert.equal(snapshot.quotes[1].vwap, 7);
});

test('reuses exact native prices independently and stores each finished day once', async () => {
  const sim = scenario(() => assert.fail('Complete cache reads must add zero requests'));
  sim.local.values.nextRequestAt = GAME_DAY + REQUEST_INTERVAL_MS;
  const native = { realm: 0, resource: 16, quality: 5 };
  const data = candles(
    daily(yesterday - 2 * DAY_SECONDS, 99),
    daily(yesterday - DAY_SECONDS, 8, 100),
    daily(yesterday, 10, 300),
    daily(yesterday + DAY_SECONDS, 9999),
  );
  assert.equal(await sim.service.rememberNative({ ...native, data }), true);
  assert.equal(await sim.service.rememberNative({ ...native, data: bothDays(yesterday, 20) }), false);
  assert.equal(sim.local.values.nextRequestAt, GAME_DAY + REQUEST_INTERVAL_MS);
  assert.equal(sim.session.values.chartToken, undefined);
  const snapshot = await sim.restart()({ ...stock, qualities: [5] });
  assert.deepEqual(quotesFor(snapshot, 5).map(({ date, vwap, volume, source }) => [date, vwap, volume, source]), [
    ['2026-11-24', 10, 300, 'native'], ['2026-11-23', 8, 100, 'native'],
  ]);
  assert.equal(snapshot.refreshAt, tradingDay(GAME_DAY).nextDay);
  assert.equal(sim.calls.length, 0);
});

test('migrates older caches using candle dates and persists only two days', async () => {
  const date = tradingDay(GAME_DAY).date;
  const price = { status: 'price', vwap: 8.5 };
  const series = { series: [[yesterday - 2 * DAY_SECONDS, 200, 90], [yesterday, 300, 9]], source: 'automatic' };
  for (const [format, entries] of [
    [2, { '0/16/5': price }],
    [3, { '0/16/5': series }],
    [4, { '0/16/5': { saved: { ...series, date: '2026-11-23',
      series: [null, [yesterday, -10, 200], ...series.series] } } }],
  ]) {
    const sim = scenario(() => assert.fail('Cache migration must add zero requests'));
    sim.local.values.quoteCache = { date, format, entries };
    const restarted = sim.restart();
    await restarted.pruneCache();
    const persisted = sim.local.values.quoteCache;
    assert.equal(persisted.format, 7);
    assert.deepEqual(Object.keys(persisted.entries['0/16/5'].daily), [date]);
    const [first, second] = quotesFor(await restarted({ ...stock, request: undefined }), 5);
    assert.equal(first.vwap, format === 2 ? 8.5 : 9);
    assert.equal(second.status, 'cache-only');
  }
});

test('repairs corrupt cache entries independently and still queues a new UTC day', async () => {
  const { date, previousDate, nextDay } = tradingDay(GAME_DAY);
  const priced = { status: 'price', vwap: 8.5, volume: 250 };
  const sim = scenario(({ time }) => ({ status: 200, data: bothDays(tradingDay(time).timestamp, 9.5) }));
  sim.local.values.quoteCache = { date, format: 6, entries: {
    '0/16/5': null,
    '0/16/6': {
      daily: { [date]: priced, [previousDate]: { ...priced, volume: -1 }, 'invalid-date': priced },
      failure: { status: 'queued', retryAt: 'invalid' },
      missing: { [previousDate]: { retryAt: 12 } },
    },
    '0/16/7': {
      daily: { [previousDate]: { status: 'no-trades', volume: 0 } },
      failure: { status: 'unavailable', retryAt: Number.MAX_VALUE },
    },
    '1/16/6': { daily: { [date]: { ...priced, vwap: 11 } } },
    'invalid-grade': { daily: { [date]: priced } },
  } };
  sim.local.values.nextRequestAt = Number.MAX_VALUE;
  sim.session.values.chartToken = 'test-token';

  await sim.service.pruneCache();
  const { entries } = sim.local.values.quoteCache;
  assert.deepEqual(Object.keys(entries), ['0/16/6', '0/16/7', '1/16/6']);
  assert.deepEqual(Object.keys(entries['0/16/6'].daily), [date]);
  assert.equal(entries['0/16/6'].failure, undefined);
  assert.equal(entries['0/16/6'].missing, undefined);
  assert.equal(entries['0/16/7'].failure, undefined);
  const prior = await sim.service({ ...stock, request: undefined });
  assert.equal(quotesFor(prior, 6)[0].vwap, 8.5);
  assert.equal(quotesFor(prior, 7)[1].status, 'no-trades');
  assert.equal(sim.calls.length, 0);

  sim.advance(nextDay - GAME_DAY);
  const refreshed = await sim.restart()({ ...stock, qualities: [6] });
  assert.deepEqual(refreshed.quotes.map(quote => quote.vwap), [9.5, 8.5]);
  const otherRealm = await sim.service({ ...stock, realm: 1, request: undefined });
  assert.equal(quotesFor(otherRealm, 6)[1].vwap, 11);
});

test('six continuously failing grades cannot starve new daily prices for Q6 and Q7', async () => {
  const sim = scenario(({ quality, time }) => quality < 6
    ? { status: 503 }
    : { status: 200, data: bothDays(tradingDay(time).timestamp, 8 + quality / 10) });
  sim.session.values.chartToken = 'test-token';
  const batch = { ...stock, qualities: [0, 1, 2, 3, 4, 5, 6, 7] };
  let snapshot;
  for (let slot = 0; slot < 20; slot += 1) {
    snapshot = await sim.service(batch);
    sim.advance();
  }
  assert.deepEqual(sim.calls.slice(0, 8).map(call => call.quality), batch.qualities);
  assert.equal(quotesFor(snapshot, 6)[0].vwap, 8.6);
  assert.equal(quotesFor(snapshot, 7)[0].vwap, 8.7);
  assert.equal(sim.calls.filter(({ quality }) => quality >= 6).length, 2);
  assert.equal(sim.calls.length, 20);
});

test('queues separate grades, shares the limit across tabs, and preserves it across worker restarts', async () => {
  const sim = scenario(({ stage, time, quality }) => {
    if (stage === 'token') return { status: 200, data: { token: 'chart-session:a=' } };
    return { status: 200, data: bothDays(tradingDay(time).timestamp, 8 + quality / 10) };
  });
  const [first, second] = await Promise.all([sim.service(stock), sim.service(stock)]);
  assert.equal(first.quotes.length, 6);
  assert.ok(first.quotes.every(quote => quote.status === 'queued'));
  assert.deepEqual(first, second);
  assert.equal(sim.calls.length, 1);
  assert.equal(sim.local.values.chartToken, undefined);
  assert.equal(sim.session.values.chartToken, 'chart-session:a=');

  sim.advance(REQUEST_INTERVAL_MS - 1);
  const restarted = sim.restart();
  assert.deepEqual(await restarted(stock), first);
  sim.advance(1);
  const [q5, cachedQ5] = await Promise.all([restarted(stock), restarted(stock)]);
  assert.deepEqual(quotesFor(q5, 5).map(q => q.vwap), [8.5, 7.5]);
  assert.deepEqual(q5, cachedQ5);
  assert.equal(sim.calls.length, 2);
  sim.advance();
  assert.deepEqual(quotesFor(await restarted(stock), 6).map(q => q.vwap), [8.6, 7.6]);
  sim.advance();
  assert.deepEqual(quotesFor(await restarted(stock), 7).map(q => q.vwap), [8.7, 7.7]);
  sim.advance();
  assert.ok((await restarted(stock)).quotes.every(quote => quote.status === 'price'));
  assert.deepEqual(sim.calls.map(call => [call.stage, call.quality]), [
    ['token', undefined], ['chart', 5], ['chart', 6], ['chart', 7],
  ]);
  assert.ok(sim.calls.slice(1).every((call, index) => call.time - sim.calls[index].time >= REQUEST_INTERVAL_MS));
});

test('a warehouse batch reads only missing grades across products', async () => {
  const sim = scenario(({ resource, quality }) => ({ status: 200, data: bothDays(yesterday, resource + quality) }));
  sim.session.values.chartToken = 'market-token';
  await sim.service.rememberNative({ realm: 0, resource: 1, quality: 0, data: candles(
    daily(yesterday, 0.27), daily(yesterday - DAY_SECONDS, null, 0),
  ) });
  const warehouse = { realm: 0, products: [
    { resource: 1, qualities: [0] },
    { resource: 16, qualities: [5, 7] },
    { resource: 44, qualities: [12] },
  ] };
  const result = await sim.service(warehouse);
  assert.deepEqual(quotesFor(result, 0, 1).map(quote => quote.status), ['price', 'no-trades']);
  assert.deepEqual(quotesFor(result, 5).map(quote => quote.vwap), [21, 20]);
  assert.deepEqual(quotesFor(result, 7).map(quote => quote.status), ['queued', 'queued']);
  assert.deepEqual((await sim.service(warehouse)).quotes, result.quotes);
  sim.advance();
  await sim.service(warehouse);
  sim.advance();
  await sim.service(warehouse);
  assert.deepEqual(sim.calls.map(({ resource, quality }) => [resource, quality]), [[16, 5], [16, 7], [44, 12]]);
  sim.advance();
  assert.ok((await sim.restart()(warehouse)).quotes.every(quote => ['price', 'no-trades'].includes(quote.status)));
  assert.equal(sim.calls.length, 3);
});

test('isolates realms and products and prunes older dates globally at UTC rollover', async () => {
  const sim = scenario(({ time, realm, resource, quality }) => ({
    status: 200, data: bothDays(tradingDay(time).timestamp, realm * 100 + resource + quality),
  }));
  sim.session.values.chartToken = 'market-token';
  assert.deepEqual(quotesFor(await sim.service(stock), 5).map(q => q.vwap), [21, 20]);
  const other = { ...stock, realm: 1 };
  assert.equal((await sim.service(other)).quotes[0].status, 'queued');
  assert.equal((await sim.service({ ...stock, resource: 17 })).quotes[0].status, 'queued');
  assert.ok((await sim.service({ ...stock, realm: 2 })).quotes.every(q => q.status === 'unsupported'));
  sim.advance();
  assert.deepEqual(quotesFor(await sim.service(other), 5).map(q => q.vwap), [121, 120]);
  assert.equal((await sim.service(stock)).quotes[0].vwap, 21);

  sim.advance(tradingDay(GAME_DAY).nextDay - GAME_DAY - REQUEST_INTERVAL_MS);
  await sim.restart().pruneCache();
  const crossed = await sim.service({ ...stock, request: undefined });
  assert.deepEqual(quotesFor(crossed, 5).map(({ date, status, vwap }) => [date, status, vwap]), [
    ['2026-11-25', 'cache-only', undefined], ['2026-11-24', 'price', 21],
  ]);
  const { entries } = sim.local.values.quoteCache;
  assert.deepEqual(Object.keys(entries['0/16/5'].daily), ['2026-11-24']);
  assert.deepEqual(Object.keys(entries['1/16/5'].daily), ['2026-11-24']);
  assert.equal(entries['1/16/5'].daily['2026-11-24'].vwap, 121);
  sim.advance(DAY_MS);
  await sim.restart().pruneCache();
  assert.deepEqual(sim.local.values.quoteCache.entries, {});
  assert.equal(sim.calls.length, 2);
});

test('keeps the previous date through a failed rollover and refreshes grades independently', async () => {
  const sim = scenario(({ stage, time, quality }, count) => {
    assert.equal(stage, 'chart');
    if (count === 1) return { status: 503 };
    const { timestamp } = tradingDay(time);
    return { status: 200, data: candles(daily(timestamp, quality === 6 ? null : 9 + quality / 10, quality === 6 ? 0 : 250)) };
  });
  sim.local.values.quoteCache = {
    format: 4,
    entries: Object.fromEntries([5, 6, 7].map(quality => [
      `0/16/${quality}`, { saved: { date: tradingDay(GAME_DAY).date, series: [[yesterday, 250, 8 + quality / 10]] } },
    ])),
  };
  sim.session.values.chartToken = 'test-token';
  const midnight = tradingDay(GAME_DAY).nextDay;
  sim.advance(midnight - GAME_DAY);
  const failed = await sim.service(stock);
  assert.deepEqual(quotesFor(failed, 5).map(q => q.status), ['unavailable', 'price']);
  assert.equal(quotesFor(failed, 5)[1].vwap, 8.5);
  assert.equal(sim.calls[0].time, midnight);
  assert.deepEqual(await sim.restart()(stock), failed);
  assert.equal(sim.calls.length, 1);

  sim.advance();
  const empty = await sim.service(stock);
  assert.deepEqual(quotesFor(empty, 6).map(q => q.status), ['no-trades', 'price']);
  assert.equal(quotesFor(empty, 6)[1].vwap, 8.6);
  sim.advance();
  const updated = await sim.service(stock);
  assert.deepEqual(quotesFor(updated, 7).map(q => q.vwap), [9.7, 8.7]);
  sim.advance(4 * REQUEST_INTERVAL_MS);
  const finished = await sim.service(stock);
  assert.deepEqual(quotesFor(finished, 5).map(q => q.vwap), [9.5, 8.5]);
  await sim.restart()(stock);
  assert.deepEqual(sim.calls.map(call => call.quality), [5, 6, 7, 5]);
});

test('retries a missing yesterday and keeps the confirmed prior date unchanged', async () => {
  const midnight = tradingDay(GAME_DAY).nextDay;
  const latest = yesterday + DAY_SECONDS;
  const sim = scenario(({ stage }, count) => {
    assert.equal(stage, 'chart');
    return { status: 200, data: count === 1
      ? candles(daily(yesterday, 9.5, 200), daily(latest + DAY_SECONDS, 99))
      : candles(daily(latest, 10, 300)) };
  });
  sim.session.values.chartToken = 'test-token';
  await sim.service.rememberNative({ realm: 0, resource: 16, quality: 5, data: candles(daily(yesterday, 8.5, 100)) });
  const q5 = { ...stock, qualities: [5] };
  sim.advance(midnight - GAME_DAY);
  const next = await sim.service(q5);
  assert.deepEqual(quotesFor(next, 5).map(q => [q.status, q.vwap]), [['missing', undefined], ['price', 8.5]]);
  assert.equal(next.refreshAt, midnight + 10 * 60_000);

  sim.advance(10 * 60_000 - 1);
  assert.deepEqual(await sim.restart()(q5), next);
  assert.equal(sim.calls.length, 1);
  sim.advance(1);
  const updated = await sim.restart()(q5);
  assert.deepEqual(quotesFor(updated, 5).map(q => [q.vwap, q.volume]), [[10, 300], [8.5, 100]]);
  sim.advance();
  assert.deepEqual(await sim.restart()(q5), updated);
  assert.equal(sim.calls.length, 2);
});

test('an incoming offer first opened at noon retries a missing yesterday at 10 and 30 minutes across restarts', async () => {
  const { date, previousDate } = tradingDay(GAME_DAY);
  const sand = { resource: 44, quality: 7 };
  const incoming = { realm: 0, resource: 44, qualities: [7],
    contracts: [date, previousDate, '2026-11-05'].map(date => ({ ...sand, date })) };
  const sim = scenario(({ stage, quality, resource }, count) => {
    assert.deepEqual([stage, quality, resource], ['chart', 7, 44]);
    return { status: 200, data: count < 3
      ? candles(daily(yesterday - DAY_SECONDS, 1.686), daily(yesterday + DAY_SECONDS, 99))
      : candles(daily(yesterday, 1.7)) };
  });
  sim.session.values.chartToken = 'fixture';
  for (const [index, minutes] of [10, 30].entries()) {
    const snapshot = await sim.restart()(incoming);
    assert.deepEqual(snapshot.quotes.map(q => [q.status, q.vwap]), [
      ['missing', undefined], ['price', 1.686], ['missing', undefined],
    ]);
    assert.equal(snapshot.refreshAt, GAME_DAY + minutes * 60_000);
    assert.equal(snapshot.quotes[0].retryAt, snapshot.refreshAt);
    sim.advance((index ? 20 : 10) * 60_000 - 1);
    assert.deepEqual(await sim.restart()(incoming), snapshot);
    assert.equal(sim.calls.length, index + 1);
    sim.advance(1);
  }
  const updated = await sim.restart()(incoming);
  assert.deepEqual(updated.quotes.map(q => q.vwap), [1.7, 1.686, undefined]);
  assert.equal(sim.calls.length, 3);
  assert.equal(sim.local.values.quoteCache.entries['0/44/7'].confirmAt, undefined);
});

test('a delayed confirmation respects rate limits and can still be filled by a native chart', async () => {
  const q5 = { ...stock, qualities: [5] };
  const sim = scenario((_, count) => count === 2
    ? { status: 429, retryAfter: '2400' }
    : { status: 200, data: candles(daily(yesterday - DAY_SECONDS, 8)) });
  sim.session.values.chartToken = 'fixture';
  await sim.service(q5);
  sim.advance(10 * 60_000);
  assert.equal((await sim.restart()(q5)).refreshAt, GAME_DAY + 50 * 60_000);
  sim.advance(20 * 60_000);
  await sim.restart()(q5);
  assert.equal(sim.calls.length, 2);
  sim.advance(20 * 60_000);
  const exhausted = await sim.restart()(q5);
  assert.equal(exhausted.refreshAt, tradingDay(GAME_DAY).nextDay);
  assert.equal(exhausted.quotes[0].status, 'missing');
  await sim.service.rememberNative({ realm: 0, resource: 16, quality: 5, data: candles(daily(yesterday, 8.5)) });
  assert.deepEqual((await sim.restart()(q5)).quotes.map(q => q.vwap), [8.5, 8]);
  assert.equal(sim.calls.length, 3);
});

test('rechecks yesterday once when an older cache exhausted it before the late publication window', async () => {
  const midnight = tradingDay(GAME_DAY).nextDay;
  const { date, previousDate, nextDay } = tradingDay(midnight);
  const lateCheck = midnight + 60 * 60_000;
  const sim = scenario(() => ({ status: 200, data: candles() }));
  sim.session.values.chartToken = 'fixture';
  sim.local.values.quoteCache = { format: 6, date, entries: {
    '0/16/5': { daily: {}, missing: { [date]: null, [previousDate]: null } },
  } };
  sim.advance(lateCheck - GAME_DAY - 1);

  const q5 = { ...stock, qualities: [5] };
  await sim.service.pruneCache();
  const waiting = await sim.restart()(q5);
  assert.deepEqual(waiting.quotes.map(quote => quote.retryAt), [lateCheck, undefined]);
  assert.equal(sim.calls.length, 0);

  sim.advance(1);
  const exhausted = await sim.restart()(q5);
  assert.equal(exhausted.refreshAt, nextDay);
  assert.deepEqual(exhausted.quotes.map(quote => [quote.status, quote.retryAt]), [
    ['missing', undefined], ['missing', undefined],
  ]);
  sim.advance(30 * 60_000);
  assert.deepEqual(await sim.restart()(q5), exhausted);
  assert.equal(sim.calls.length, 1);
});

test('uses the actual UTC day of dispatch when reserving a request across midnight', async t => {
  const midnight = tradingDay(GAME_DAY).nextDay;
  const day = tradingDay(midnight);
  const sim = scenario(({ time }) => {
    assert.equal(time, midnight);
    return { status: 200, data: candles(daily(day.timestamp, 9.5), daily(day.timestamp + DAY_SECONDS, 99)) };
  });
  sim.session.values.chartToken = 'fixture';
  sim.advance(midnight - GAME_DAY - 1);
  const set = sim.local.set;
  t.mock.method(sim.local, 'set', async changes => {
    await set(changes);
    if (changes.nextRequestAt === midnight + REQUEST_INTERVAL_MS + 4999) sim.advance(1);
  });

  const result = await sim.service({ ...stock, qualities: [5] });
  assert.equal(result.date, day.date);
  assert.equal(result.quotes[0].vwap, 9.5);
  assert.deepEqual(Object.keys(sim.local.values.quoteCache.entries['0/16/5'].daily), [day.date]);
  assert.equal(sim.local.values.nextRequestAt, midnight + REQUEST_INTERVAL_MS);
});

test('excludes a candle that was open when an automatic read started before midnight', async () => {
  const midnight = tradingDay(GAME_DAY).nextDay;
  const day = tradingDay(midnight);
  const sim = scenario(({ time }) => {
    assert.equal(time, midnight - 1);
    sim.advance(1);
    return { status: 200, data: candles(daily(day.timestamp - DAY_SECONDS, 8.5), daily(day.timestamp, 99)) };
  });
  sim.session.values.chartToken = 'fixture';
  sim.advance(midnight - GAME_DAY - 1);

  const result = await sim.service({ ...stock, qualities: [5] });
  assert.equal(result.date, day.date);
  assert.deepEqual(result.quotes.map(q => [q.status, q.vwap]), [['queued', undefined], ['price', 8.5]]);
  assert.equal(result.refreshAt, midnight + REQUEST_INTERVAL_MS);
});

test('provisional quotes never serve an exact old contract date at UTC rollover', async () => {
  const { todayDate, nextDay } = tradingDay(GAME_DAY);
  const todayTimestamp = yesterday + DAY_SECONDS;
  const grade = { realm: 0, resource: 44, quality: 7 };
  const incoming = { ...grade, qualities: [7], contracts: [{ resource: 44, quality: 7, date: todayDate }] };
  const sim = scenario(({ time }) => {
    if (time === nextDay - 1) {
      sim.advance(1);
      return { status: 200, data: candles(daily(todayTimestamp, 99)) };
    }
    return { status: 200, data: candles(daily(todayTimestamp, 1.8)) };
  });
  sim.session.values.chartToken = 'fixture';
  sim.local.values.quoteSettings = { display: { today: true } };
  await sim.service.rememberNative({ ...grade, data: candles(daily(todayTimestamp, 1.7)) });
  assert.equal((await sim.service({ ...incoming, request: undefined })).quotes[0].provisional, true);

  sim.advance(nextDay - GAME_DAY - 1);
  const crossed = await sim.service(incoming);
  assert.equal(crossed.quotes[0].status, 'queued');
  assert.equal(crossed.quotes[0].vwap, undefined);
  assert.equal(sim.session.values.contractCharts?.['0/44/7']?.points[todayDate], undefined);
  assert.equal(sim.local.values.quoteCache.entries['0/44/7']?.daily[todayDate], undefined);

  sim.advance(REQUEST_INTERVAL_MS);
  const confirmed = await sim.service(incoming);
  assert.equal(confirmed.quotes[0].vwap, 1.8);
  assert.equal(confirmed.quotes[0].provisional, undefined);
  assert.equal(sim.local.values.quoteCache.entries['0/44/7'].daily[todayDate].vwap, 1.8);
});

test('an unpublished today gets one late recheck after early attempts and then waits for rollover', async () => {
  const { todayDate, nextDay } = tradingDay(GAME_DAY);
  const timestamp = yesterday + DAY_SECONDS;
  const firstAt = GAME_DAY - 11.5 * HOUR_MS;
  const sim = scenario((_operation, count) => ({ status: 200, data: count === 1
    ? candles(daily(yesterday, 8.5), daily(yesterday - DAY_SECONDS, 7.5), daily(timestamp + DAY_SECONDS, 99))
    : candles(daily(timestamp, null, 0)) }));
  sim.session.values.chartToken = 'fixture';
  sim.local.values.quoteSettings = { display: { today: true } };
  sim.advance(firstAt - GAME_DAY);
  const q5 = { ...stock, qualities: [5], includeToday: true };
  const first = await sim.service(q5);
  assert.equal(first.quotes[0].date, todayDate);
  assert.equal(first.quotes[0].status, 'await-close');
  assert.equal(first.intradayRefreshAt, firstAt + HOUR_MS);
  assert.equal(first.quotes[1].vwap, 8.5);
  sim.advance(HOUR_MS - 1);
  await sim.restart()(q5);
  assert.equal(sim.calls.length, 1);
  sim.advance(1);
  const zero = await sim.restart()(q5);
  assert.equal(zero.quotes[0].status, 'no-trades');
  assert.equal(zero.quotes[0].provisional, true);
  assert.equal(zero.intradayRefreshAt, GAME_DAY);
  assert.equal(sim.local.values.quoteCache.entries['0/16/5'].daily[todayDate], undefined);
  sim.advance(GAME_DAY - firstAt - HOUR_MS - 1);
  await sim.service(q5);
  assert.equal(sim.calls.length, 2);
  sim.advance(1);
  assert.equal((await sim.restart()(q5)).intradayRefreshAt, nextDay);
  assert.equal(sim.calls.length, 3);
  sim.advance(4 * HOUR_MS);
  assert.equal((await sim.restart()(q5)).intradayRefreshAt, nextDay);
  assert.equal(sim.calls.length, 3);
});

test('the sparse midday recheck finds an official candle that was absent at both early checks', async () => {
  const firstAt = GAME_DAY - 11.5 * HOUR_MS;
  const sim = scenario(({ time }) => ({ status: 200, data: time < GAME_DAY ? bothDays(yesterday, 8.5)
    : candles(daily(yesterday + DAY_SECONDS, 8.8)) }));
  sim.session.values.chartToken = 'fixture';
  sim.local.values.quoteSettings = { display: { today: true } };
  const q5 = { ...stock, qualities: [5], includeToday: true };
  sim.advance(firstAt - GAME_DAY);
  assert.equal((await sim.service(q5)).quotes[0].status, 'await-close');
  sim.advance(HOUR_MS);
  assert.equal((await sim.service(q5)).intradayRefreshAt, GAME_DAY);
  sim.advance(GAME_DAY - firstAt - HOUR_MS);
  const late = await sim.restart()(q5);
  assert.equal(late.quotes[0].vwap, 8.8);
  assert.equal(late.quotes[0].provisional, true);
  assert.equal(late.intradayRefreshAt, GAME_DAY + 2 * HOUR_MS);
  assert.deepEqual(sim.calls.map(({ time }) => time), [firstAt, firstAt + HOUR_MS, GAME_DAY]);
});

test('intraday preserves the newest actual candle and refreshes a positive price after two hours', async () => {
  const todayTimestamp = yesterday + DAY_SECONDS;
  const grade = { realm: 0, resource: 16, quality: 5 };
  const sim = scenario((_operation, count) => ({ status: 200, data: count === 1
    ? bothDays(yesterday, 8.5) : candles(daily(todayTimestamp, 8.75)) }));
  sim.session.values.chartToken = 'fixture';
  sim.local.values.quoteSettings = { display: { today: true } };
  const q5 = { ...stock, qualities: [5], includeToday: true };
  await sim.service(q5);
  await sim.service.rememberNative({ ...grade, startedAt: GAME_DAY - 1, data: candles(daily(todayTimestamp, 9.1)) });
  await sim.service.rememberNative({ ...grade, startedAt: GAME_DAY - 100, data: candles(daily(todayTimestamp, 99)) });
  assert.equal((await sim.service({ ...q5, request: undefined })).quotes[0].vwap, 9.1);
  sim.advance(2 * HOUR_MS - 1);
  await sim.service(q5);
  assert.equal(sim.calls.length, 1);
  sim.advance(1);
  const refreshed = await sim.service(q5);
  assert.equal(refreshed.quotes[0].vwap, 8.75);
  assert.equal(refreshed.quotes[0].provisional, true);
  assert.equal(refreshed.quotes[1].vwap, 8.5);
  assert.equal(refreshed.intradayRefreshAt, GAME_DAY + 4 * HOUR_MS);
  assert.equal(sim.calls.length, 2);
});

test('intraday-only retries honor the shared Retry-After without spending a missing-candle check', async () => {
  const sim = scenario((_operation, count) => count === 1
    ? { status: 429, retryAfter: '7200' } : { status: 200, data: bothDays(yesterday, 8.5) });
  sim.session.values.chartToken = 'fixture';
  sim.local.values.quoteSettings = { display: { today: true } };
  const q5 = { ...stock, qualities: [5], includeToday: true };
  await sim.service.rememberNative({ realm: 0, resource: 16, quality: 5, data: bothDays(yesterday, 8.5) });
  assert.equal((await sim.service(q5)).quotes[0].status, 'rate-limited');
  sim.advance(2 * HOUR_MS - 1);
  await sim.service(q5);
  assert.equal(sim.calls.length, 1);
  sim.advance(1);
  const next = await sim.service(q5);
  assert.equal(next.quotes[0].status, 'await-close');
  assert.equal(next.intradayRefreshAt, GAME_DAY + 3 * HOUR_MS);
  assert.equal(sim.calls.length, 2);
});

test('malformed intraday responses leave room to recover the same UTC day', async () => {
  const today = yesterday + DAY_SECONDS;
  const sim = scenario((_operation, count) => ({ status: 200, data: [
    { candles: [] }, candles(daily(today, 8.75), daily(today, 8.8)), candles(daily(today, 8.9)),
  ][count - 1] }));
  sim.session.values.chartToken = 'fixture';
  sim.local.values.quoteSettings = { display: { today: true } };
  const q5 = { ...stock, qualities: [5], includeToday: true };
  for (let i = 1; i <= 2; i++) {
    const result = await sim.service(q5);
    assert.equal(result.quotes[0].detail.issue, 'schema');
    assert.equal(result.intradayRefreshAt, GAME_DAY + i * HOUR_MS);
    sim.advance(HOUR_MS);
  }
  const result = await sim.service(q5);
  assert.equal(result.quotes[0].vwap, 8.9);
  assert.equal(result.quotes[0].provisional, true);
  assert.equal(sim.calls.length, 3);
});

test('disabled Today ignores stale demand without spending an attempt, then resumes using saved settings', async () => {
  const { todayDate, nextDay } = tradingDay(GAME_DAY);
  const sim = scenario((_operation, count) => ({ status: 200, data: [
    candles(daily(yesterday - 2 * DAY_SECONDS, 7)),
    bothDays(yesterday, 8.5),
    candles(daily(yesterday + DAY_SECONDS, 9.1)),
    candles(daily(yesterday + DAY_SECONDS, 9.3)),
  ][count - 1] }));
  sim.session.values.chartToken = 'fixture';
  const q5 = { ...stock, qualities: [5], includeToday: true };
  const sentToday = { ...q5, contracts: [{ resource: 16, quality: 5, date: todayDate }] };
  assert.deepEqual((await sim.service(q5)).quotes.map(({ date }) => date),
    [tradingDay(GAME_DAY).date, tradingDay(GAME_DAY).previousDate]);
  sim.advance(HOUR_MS);
  await sim.service(q5);
  sim.advance();
  const off = await sim.service(sentToday);
  assert.equal(off.quotes[0].status, 'await-close');
  assert.equal(off.intradayRefreshAt, nextDay);
  assert.equal(sim.session.values.intradayQuotes, undefined);
  assert.equal(sim.calls.length, 2);

  sim.local.values.quoteSettings = { display: { today: true } };
  assert.equal((await sim.service(q5)).quotes[0].vwap, 9.1);
  assert.equal(sim.calls.length, 3);

  sim.local.values.quoteSettings = { display: { today: false } };
  const observed = await sim.service(sentToday);
  assert.equal(observed.quotes[0].vwap, 9.1);
  assert.equal(observed.quotes[0].provisional, true);
  assert.equal(observed.intradayRefreshAt, nextDay);
  sim.advance(nextDay - sim.calls.at(-1).time);
  const finalized = await sim.service(sentToday);
  assert.equal(finalized.quotes[0].vwap, 9.3);
  assert.equal(finalized.quotes[0].provisional, undefined);
  assert.equal(sim.calls.length, 4);
});

test('a transient error does not reset the retry count for an absent candle', async () => {
  const sim = scenario((_call, count) => count === 2
    ? { status: 503 }
    : { status: 200, data: candles(daily(yesterday, 8.5)) });
  sim.session.values.chartToken = 'fixture';
  const q5 = { ...stock, qualities: [5] };
  const first = await sim.service(q5);
  assert.equal(first.quotes[1].status, 'missing');
  sim.advance(first.refreshAt - GAME_DAY);
  const failed = await sim.restart()(q5);
  assert.equal(failed.quotes[1].status, 'unavailable');
  sim.advance(failed.refreshAt - first.refreshAt);
  const recovered = await sim.restart()(q5);
  assert.equal(recovered.quotes[0].vwap, 8.5);
  assert.equal(recovered.quotes[1].status, 'missing');
  assert.equal(recovered.quotes[1].retryAt, undefined);
  sim.advance(30 * 60_000);
  await sim.restart()(q5);
  assert.equal(sim.calls.length, 3);
});

test('a missing prior day gets one retry while yesterday remains available', async () => {
  const sim = scenario(() => ({ status: 200, data: candles() }));
  const q5 = { ...stock, qualities: [5] };
  const day = tradingDay(GAME_DAY);
  sim.session.values.chartToken = 'test-token';
  sim.local.values.quoteCache = {
    format: 4,
    entries: { '0/16/5': { saved: {
      date: day.previousDate, series: [[yesterday, 250, 8.5]], source: 'automatic',
    } } },
  };
  const initial = await sim.service(q5);
  assert.deepEqual(quotesFor(initial, 5).map(q => q.status), ['price', 'missing']);
  sim.advance(30 * 60_000);
  const exhausted = await sim.restart()(q5);
  assert.deepEqual(quotesFor(exhausted, 5).map(q => q.status), ['price', 'missing']);
  assert.equal(exhausted.quotes[0].vwap, 8.5);
  assert.equal(exhausted.quotes[1].retryAt, undefined);
  assert.equal(exhausted.refreshAt, day.nextDay);
  sim.advance(30 * 60_000);
  assert.deepEqual(await sim.restart()(q5), exhausted);
  assert.equal(sim.calls.length, 2);
});

test('a native response started before midnight cannot save a candle that was still open', async () => {
  const sim = scenario(() => assert.fail('Native reuse must add zero requests'));
  const midnight = tradingDay(GAME_DAY).nextDay;
  sim.advance(midnight - GAME_DAY);
  const chart = { realm: 0, resource: 16, quality: 5 };
  const oldChart = {
    ...chart,
    startedAt: midnight - 1,
    data: candles(daily(yesterday, 8.5), daily(yesterday + DAY_SECONDS, 99)),
  };
  const peek = { ...stock, request: undefined };
  assert.equal(await sim.service.rememberNative(oldChart), true);
  assert.deepEqual(quotesFor(await sim.service(peek), 5).map(q => q.vwap), [undefined, 8.5]);
  assert.equal(await sim.service.rememberNative({
    ...chart, startedAt: midnight, data: candles(daily(yesterday + DAY_SECONDS, 9.5)),
  }), true);
  assert.equal(await sim.service.rememberNative(oldChart), false);
  assert.deepEqual(quotesFor(await sim.service(peek), 5).map(q => q.vwap), [9.5, 8.5]);
});

test('requests one fresh chart token after a 404 without retrying immediately', async () => {
  const sim = scenario(({ stage }, count) => {
    if (stage === 'token') return { status: 200, data: { token: count === 1 ? 'old-token' : 'new-token' } };
    return { status: 404 };
  });
  const q5 = { ...stock, qualities: [5] };
  await sim.service(q5);
  sim.advance();
  assert.equal((await sim.service(q5)).quotes[0].status, 'queued');
  assert.equal(sim.session.values.chartToken, undefined);
  assert.equal(sim.calls.length, 2);
  sim.advance();
  await sim.service(q5);
  sim.advance();
  assert.equal((await sim.service(q5)).quotes[0].status, 'unavailable');
  sim.advance();
  await sim.service(q5);
  assert.equal(sim.calls.length, 4);
});

test('a network error after token renewal does not renew again on the next chart 404', async () => {
  const sim = scenario(({ stage }, count) => {
    if (stage === 'token') return { status: 200, data: { token: 'renewed-token' } };
    return count === 3 ? { status: 0, issue: 'network' } : { status: 404 };
  });
  sim.session.values.chartToken = 'old-token';
  const q5 = { ...stock, qualities: [5] };
  const first = await sim.service(q5);
  assert.equal(first.quotes[0].status, 'queued');
  sim.advance();
  await sim.service(q5);
  sim.advance();
  const failed = await sim.service(q5);
  assert.equal(failed.quotes[0].detail.issue, 'network');
  sim.advance(failed.quotes[0].retryAt - sim.calls.at(-1).time);

  const restarted = sim.restart();
  const unavailable = await restarted(q5);
  assert.equal(unavailable.quotes[0].status, 'unavailable');
  assert.equal(unavailable.quotes[0].detail.httpStatus, 404);
  assert.equal(unavailable.quotes[0].retryAt, undefined);
  assert.equal(sim.session.values.chartToken, 'renewed-token');
  sim.advance();
  await restarted(q5);
  assert.deepEqual(sim.calls.map(({ stage, token }) => [stage, token]), [
    ['chart', 'old-token'], ['token', undefined], ['chart', 'renewed-token'], ['chart', 'renewed-token'],
  ]);
});

test('reports chart authentication and respects Retry-After globally', async () => {
  const denied = scenario(() => ({ status: 403 }));
  const status = await denied.service(stock);
  assert.ok(status.quotes.every(q => q.status === 'forbidden'));
  assert.deepEqual(status.quotes[0].detail, { stage: 'token', issue: undefined, httpStatus: 403 });
  denied.advance();
  await denied.service(stock);
  assert.equal(denied.calls.length, 1);

  const limited = scenario(() => ({ status: 429, retryAfter: '2400' }));
  assert.equal((await limited.service(stock)).quotes[0].status, 'rate-limited');
  assert.equal(limited.local.values.nextRequestAt, GAME_DAY + 2_400_000);
  limited.advance(2_399_999);
  await limited.service({ ...stock, resource: 4 });
  assert.equal(limited.calls.length, 1);

  const invalidHeader = scenario(() => ({ status: 429, retryAfter: '99999999999999999999' }));
  await invalidHeader.service(stock);
  assert.equal(invalidHeader.local.values.nextRequestAt, GAME_DAY + REQUEST_INTERVAL_MS);
});

test('distinguishes the game login redirect and malformed chart data', async () => {
  const redirect = scenario(() => ({ status: 0, issue: 'redirect' }));
  assert.equal((await redirect.service(stock)).quotes[0].status, 'sign-in');

  const malformed = scenario(({ stage }) => stage === 'token'
    ? { status: 200, data: { token: 'market-token' } }
    : { status: 200, data: { candles: [] } });
  await malformed.service(stock);
  malformed.advance();
  assert.deepEqual((await malformed.service(stock)).quotes[0].detail,
    { stage: 'chart', issue: 'schema', httpStatus: 200 });
});

test('a stale warehouse page skips dispatch and releases its reservation', async () => {
  const sim = scenario((_call, count) => count === 1
    ? { skipped: true }
    : { status: 200, data: { token: 'market-token' } });
  await sim.service(stock);
  assert.equal(sim.local.values.nextRequestAt, 0);
  await sim.service({ ...stock, resource: 17 });
  assert.equal(sim.session.values.chartToken, 'market-token');
  assert.equal(sim.local.values.nextRequestAt, GAME_DAY + REQUEST_INTERVAL_MS);
});

test('incoming quotes use exact UTC dates, share one chart and keep only two closed dates on disk', async () => {
  const { date, previousDate, nextDay } = tradingDay(GAME_DAY);
  const sent = '2026-11-17';
  const timestamp = Date.parse(`${sent}T00:00:00Z`) / 1000;
  const targets = ['2026-11-25', sent, '2026-11-16', '2026-11-15'].map(date =>
    ({ resource: 44, quality: 7, date }));
  const sim = scenario(() => ({ status: 200, data: candles(
    daily(yesterday + DAY_SECONDS, 50), daily(yesterday, 1.7), daily(yesterday - DAY_SECONDS, 1.6),
    daily(timestamp, 1.78125), daily(timestamp - DAY_SECONDS, null, 0),
  ) }));
  sim.session.values.chartToken = 'test-token';
  const incoming = { realm: 0, resource: 44, qualities: [7], contracts: targets };
  const result = await sim.service(incoming);
  assert.deepEqual(result.quotes.map(({ date, status, vwap }) => [date, status, vwap]), [
    ['2026-11-25', 'price', 50],
    [sent, 'price', 1.78125],
    ['2026-11-16', 'no-trades', undefined],
    ['2026-11-15', 'missing', undefined],
  ]);
  assert.equal(result.quotes[0].provisional, true);
  assert.ok(result.quotes.slice(1).every(quote => quote.provisional === undefined));
  assert.equal(result.refreshAt, nextDay);
  assert.equal(sim.calls.length, 1);
  assert.deepEqual(Object.keys(sim.local.values.quoteCache.entries['0/44/7'].daily).sort(), [previousDate, date]);
  assert.equal(sim.session.values.contractCharts['0/44/7'].points['2026-11-25'], undefined);

  sim.advance();
  const reopened = sim.restart();
  assert.equal((await reopened(incoming)).quotes[1].vwap, 1.78125);
  assert.equal(sim.calls.length, 1);
  const otherRealm = await reopened({ ...incoming, realm: 1, request: undefined });
  assert.equal(otherRealm.quotes[1].vwap, undefined);

  sim.advance(DAY_MS * 2);
  await reopened.pruneCache();
  assert.deepEqual(sim.local.values.quoteCache.entries, {});
  assert.equal((await reopened({ ...incoming, request: undefined })).quotes[1].vwap, 1.78125);
  await sim.session.remove('contractCharts');
  assert.equal((await reopened({ ...incoming, request: undefined })).quotes[1].vwap, undefined);
});

test('short chart responses keep confirmed contract dates and unknown dates still queue', async () => {
  const contract = { resource: 44, quality: 7, date: '2026-11-17' };
  const older = { ...contract, date: '2026-11-16' };
  const absent = { ...contract, date: '2026-11-15' };
  const sim = scenario(() => ({ status: 200, data: candles(daily(Date.parse(older.date) / 1000, 1.615)) }));
  sim.session.values.chartToken = 'test-token';
  const context = { realm: 0, resource: 44, qualities: [7], contracts: [contract, older, absent] };
  await sim.service.rememberNative({ ...contract, realm: 0, data: candles(
    daily(Date.parse(contract.date) / 1000, 1.78125),
  ) });
  await sim.service.rememberNative({ ...contract, realm: 0, data: bothDays(yesterday, 1.7) });
  const cached = await sim.service({ ...context, request: undefined });
  assert.deepEqual(cached.quotes.map(quote => quote.status), ['price', 'cache-only', 'cache-only']);
  assert.equal(cached.quotes[0].source, 'native');
  const refreshed = await sim.service(context);
  assert.equal(sim.calls.length, 1);
  assert.equal(sim.calls[0].quality, 7);
  assert.deepEqual(refreshed.quotes.map(quote => quote.vwap), [1.78125, 1.615, undefined]);
  assert.equal(refreshed.quotes[1].source, 'automatic');
  assert.equal(refreshed.quotes[2].status, 'missing');
  assert.equal(sim.local.values.quoteCache.entries['0/44/7'].daily[tradingDay(GAME_DAY).date].vwap, 1.7);
});

test('a contract can retain the oldest match in a 366-day chart across later merges', async () => {
  const { isoDate } = globalThis.scwvDates;
  const points = Array.from({ length: 366 }, (_, index) => daily(yesterday - index * DAY_SECONDS, 1.8));
  const oldTimestamp = points.at(-1)[0];
  points[365] = daily(oldTimestamp, 1.78125);
  const contract = { resource: 44, quality: 7, date: isoDate(oldTimestamp) };
  const context = { realm: 0, resource: 44, qualities: [7], contracts: [contract] };
  const sim = scenario(() => ({ status: 200, data: candles(...points) }));
  sim.session.values.chartToken = 'fixture';
  assert.equal((await sim.service(context)).quotes[0].vwap, 1.78125);
  const chart = () => sim.session.values.contractCharts['0/44/7'];
  assert.equal(Object.keys(chart().points).length, 365);
  assert.deepEqual(chart().pinned, [contract.date]);
  assert.equal(Object.keys(sim.local.values.quoteCache.entries['0/44/7'].daily).length, 2);

  sim.advance(DAY_MS);
  const service = sim.restart();
  await service.rememberNative({ ...contract, realm: 0, data: candles(
    daily(yesterday + DAY_SECONDS, 1.9), ...points.slice(0, 365),
  ) });
  await service.rememberNative({ ...contract, realm: 0, data: candles(daily(yesterday + DAY_SECONDS, 1.9)) });
  assert.equal((await service(context)).quotes[0].vwap, 1.78125);
  assert.equal(Object.keys(chart().points).length, 365);
  assert.equal(sim.calls.length, 1);
});

test('a cached contract match survives a newer chart without another request', async () => {
  const points = Array.from({ length: 365 }, (_, index) => daily(yesterday - index * DAY_SECONDS, 1.8));
  const contract = { resource: 44, quality: 7, date: globalThis.scwvDates.isoDate(points.at(-1)[0]) };
  const context = { realm: 0, resource: 44, qualities: [7], contracts: [contract], request: undefined };
  const sim = scenario(() => assert.fail('The quote should come from the cache'));
  await sim.service.rememberNative({ ...contract, realm: 0, data: candles(...points) });
  assert.equal((await sim.service(context)).quotes[0].vwap, 1.8);

  sim.advance(DAY_MS);
  await sim.service.rememberNative({ ...contract, realm: 0, data: candles(
    daily(yesterday + DAY_SECONDS, 1.9), ...points,
  ) });
  const reopened = sim.restart();
  assert.equal((await reopened(context)).quotes[0].vwap, 1.8);
  assert.equal(sim.calls.length, 0);
});

test('one failed storage write cannot shorten the server cooldown across a restart', async () => {
  const sim = scenario(() => ({ status: 429, retryAfter: '3600' }));
  const { set } = sim.local;
  let failOnce = true;
  sim.local.set = async changes => {
    if (changes.nextRequestAt === GAME_DAY + 3_600_000 && failOnce) {
      failOnce = false;
      throw new Error('Local storage temporarily unavailable');
    }
    await set(changes);
  };
  sim.session.values.chartToken = 'fixture';
  const first = await sim.service(stock);
  assert.equal(first.quotes[0].status, 'rate-limited');
  assert.equal(sim.local.values.nextRequestAt, GAME_DAY + 3_600_000);
  sim.advance();
  await sim.restart()({ ...stock, realm: 1 });
  assert.equal(sim.calls.length, 1);
});

test('a failed contract chart cache write still saves the warehouse quotes', async () => {
  const sim = scenario(() => ({ status: 200, data: bothDays(yesterday, 8.5) }));
  const { set } = sim.session;
  sim.session.set = async changes => {
    if (changes.contractCharts) throw new Error('Session quota exceeded');
    await set(changes);
  };
  sim.session.values.chartToken = 'test-token';
  const q5 = { ...stock, qualities: [5] };
  const first = await sim.service(q5);
  assert.deepEqual(quotesFor(first, 5).map(quote => quote.vwap), [8.5, 7.5]);
  const cache = await sim.restart()({ ...q5, request: undefined });
  assert.deepEqual(cache.quotes, first.quotes);
  assert.equal(sim.calls.length, 1);
});

test('temporary session write failure keeps intraday and contract quotes for the next local read', async () => {
  const todayDate = tradingDay(GAME_DAY).todayDate;
  const sentDate = '2026-11-17';
  const sim = scenario(() => ({ status: 200, data: candles(
    daily(yesterday + DAY_SECONDS, 1.8), daily(yesterday, 1.7), daily(Date.parse(sentDate) / 1000, 1.65),
  ) }));
  const { set } = sim.session;
  let writable = false;
  sim.session.set = async changes => {
    if (!writable && (changes.intradayQuotes || changes.contractCharts)) throw new Error('Temporary session failure');
    await set(changes);
  };
  sim.session.values.chartToken = 'fixture';
  const incoming = {
    realm: 0, resource: 44, qualities: [7],
    contracts: [sentDate, todayDate].map(date => ({ resource: 44, quality: 7, date })),
  };
  await sim.service(incoming);
  assert.equal(sim.session.values.intradayQuotes, undefined);
  assert.equal(sim.session.values.contractCharts, undefined);
  const peek = { ...incoming, request: undefined };
  assert.deepEqual((await sim.service(peek)).quotes.map(quote => quote.vwap), [1.65, 1.8]);
  writable = true;
  await sim.service.pruneCache();
  assert.deepEqual((await sim.restart()(peek)).quotes.map(quote => quote.vwap), [1.65, 1.8]);
  assert.equal(sim.calls.length, 1);
});

test('contract transport recovery reserves the next request and honors a server backoff', async () => {
  const sim = scenario(() => ({ status: 0, issue: 'timeout' }));
  const incoming = {
    ...stock, contracts: [{ date: '2026-11-17', resource: 16, quality: 7 }],
  };
  let recovered = 0;
  incoming.recover = operation => {
    recovered += 1;
    assert.equal(operation.stage, 'token');
    return { status: 429, retryAfter: '2400' };
  };
  const first = await sim.service(incoming);
  assert.equal(first.quotes[0].detail.issue, 'timeout');
  assert.equal(first.refreshAt, GAME_DAY + REQUEST_INTERVAL_MS);
  sim.advance(REQUEST_INTERVAL_MS - 1);
  await sim.service(incoming);
  assert.equal(recovered, 0);
  sim.advance(1);
  const limited = await sim.restart()(incoming);
  assert.equal(limited.quotes[0].status, 'rate-limited');
  assert.equal(limited.refreshAt, GAME_DAY + REQUEST_INTERVAL_MS + 2_400_000);
  await sim.service(stock);
  assert.equal(recovered, 1);
  assert.equal(sim.calls.length, 1);
});

test('an unsuccessful background fallback restores the longer cooldown', async () => {
  const sim = scenario(() => ({ status: 200, issue: 'network' }));
  sim.session.values.chartToken = 'test-token';
  const incoming = { ...stock, contracts: [{ date: '2026-11-17', resource: 16, quality: 7 }],
    recover: () => ({ status: 401 }) };
  await sim.service(incoming);
  sim.advance();
  const failed = await sim.service(incoming);
  assert.equal(failed.quotes[0].detail.issue, 'network');
  assert.equal(failed.quotes[0].detail.fallback, 'sign-in');
  assert.equal(failed.refreshAt, GAME_DAY + REQUEST_INTERVAL_MS + 30 * 60_000);
  assert.equal(sim.calls.length, 1);
});
