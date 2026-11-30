import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createQuoteService, decodeDailySeries, DAY_MS, REQUEST_INTERVAL_MS, tradingDay,
} from '../src/market.js';

const GAME_DAY = Date.parse('2026-11-25T12:00:00Z');
const DAY_SECONDS = 86_400;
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
  assert.deepEqual(decodeDailySeries(points, yesterday), [[older, 100, 8], [yesterday, 300, 10.50321]]);
});

test('distinguishes absent candles, zero volume and incompatible data', () => {
  assert.deepEqual(decodeDailySeries(candles(), yesterday), []);
  assert.deepEqual(decodeDailySeries(candles(daily(yesterday, null, 0)), yesterday), [[yesterday, 0, null]]);
  assert.equal(decodeDailySeries(candles(daily(yesterday, null)), yesterday), null);
  assert.equal(decodeDailySeries(candles(daily(yesterday * 1000 + 1, 8)), yesterday), null);
  assert.equal(decodeDailySeries({ ...candles(), interval: '1h' }, yesterday), null);
  assert.equal(decodeDailySeries(candles(daily(yesterday, 8), daily(yesterday, 9)), yesterday), null);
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
    [4, { '0/16/5': { saved: { ...series, date: '2026-11-23' } } }],
  ]) {
    const sim = scenario(() => assert.fail('Cache migration must add zero requests'));
    sim.local.values.quoteCache = { date, format, entries };
    const restarted = sim.restart();
    await restarted.pruneCache();
    const persisted = sim.local.values.quoteCache;
    assert.equal(persisted.format, 5);
    assert.deepEqual(Object.keys(persisted.entries['0/16/5'].daily), [date]);
    const [first, second] = quotesFor(await restarted({ ...stock, request: undefined }), 5);
    assert.equal(first.vwap, format === 2 ? 8.5 : 9);
    assert.equal(second.status, 'cache-only');
  }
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
  assert.equal(next.refreshAt, midnight + 30 * 60_000);

  sim.advance(30 * 60_000 - 1);
  assert.deepEqual(await sim.restart()(q5), next);
  assert.equal(sim.calls.length, 1);
  sim.advance(1);
  const updated = await sim.restart()(q5);
  assert.deepEqual(quotesFor(updated, 5).map(q => [q.vwap, q.volume]), [[10, 300], [8.5, 100]]);
  sim.advance();
  assert.deepEqual(await sim.restart()(q5), updated);
  assert.equal(sim.calls.length, 2);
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
