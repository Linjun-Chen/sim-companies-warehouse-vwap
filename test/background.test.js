import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY_MS, GAME_ORIGIN, REQUEST_INTERVAL_MS, tradingDay } from '../src/market.js';

const midnightAlarm = 'warehouse-vwap:utc-midnight';
const workAlarm = 'warehouse-vwap:next-request';
const recoveryAlarm = 'warehouse-vwap:background-check';
const extensionId = 'test-warehouse-extension';
const twoHours = 2 * 60 * 60_000;

function readyIntraday(now, keys) {
  return {
    date: tradingDay(now).todayDate,
    entries: Object.fromEntries(keys.map(key => [key, {
      checkedAt: now, observedAt: now, attempts: 1, quote: { status: 'price', vwap: 9, volume: 100 },
    }])),
  };
}

function mockChrome(t, { local, session, tabs = { async query() { return []; } } }) {
  const alarms = new Map();
  const listener = {};
  const event = type => ({ addListener(callback) { listener[type] = callback; } });
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  globalThis.chrome = {
    storage: { local, session, onChanged: event('storage') },
    runtime: {
      id: extensionId, onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed'),
    },
    alarms: {
      async get(name) { return alarms.get(name); },
      async create(name, { when, periodInMinutes }) {
        const scheduledTime = when ?? Date.now() + periodInMinutes * 60_000;
        alarms.set(name, { name, scheduledTime, periodInMinutes });
      },
      async clear(name) { return alarms.delete(name); },
      onAlarm: event('alarm'),
    },
    tabs,
  };
  return { alarms, listener };
}

test('refreshes stocked grades with all game tabs closed and resumes the shared queue after restart', async t => {
  const midnight = Date.parse('2026-11-28T00:00:00Z');
  let now = midnight - 1000;
  t.mock.method(Date, 'now', () => now);
  const { date, previousDate } = tradingDay(now);
  const local = {
    quoteSettings: { refreshFormerStock: false, display: { today: true } },
    quoteCache: {
      format: 5, date, entries: Object.fromEntries(['0/16/5', '0/16/6', '1/16/5'].map(key => [key, {
        daily: Object.fromEntries([date, previousDate].map(day => [day, { status: 'price', vwap: 8, volume: 100 }])),
      }])),
    },
  };
  const session = { chartToken: 'fixture', intradayQuotes: readyIntraday(now, ['0/16/5', '0/16/6', '1/16/5']) };
  let failStockRead = false;
  let failStockWrite = false;
  let failPrune = false;
  const storage = values => ({
    async get(keys) {
      if (values === local && failStockRead && [keys].flat().includes('warehouseStock')) {
        failStockRead = false;
        throw new Error('Transient stock read failure');
      }
      return Object.fromEntries([keys].flat().map(key => [key, structuredClone(values[key])]));
    },
    async set(changes) {
      if (values === local && failStockWrite && changes.warehouseStock?.realms?.[0]) {
        failStockWrite = false;
        throw new Error('Transient inventory confirmation failure');
      }
      if (values === local && failPrune && changes.quoteCache) {
        failPrune = false;
        throw new Error('Transient cache prune failure');
      }
      Object.assign(values, structuredClone(changes));
    },
    async remove(key) { delete values[key]; },
  });
  const requests = [];
  const tokenRequests = [];
  let tabRequests = 0;
  let tabResponse;
  let refreshNotifications = 0;
  let offlineRealm;
  let forbiddenRealm;
  let signedIn = true;
  let completeRequestAt;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'include');
    assert.equal(options.redirect, 'manual');
    if (url === `${GAME_ORIGIN}/api/v3/market-chart-token/`) {
      tokenRequests.push(now);
      return signedIn ? Response.json({ token: 'fixture' }) : new Response(null, { status: 401 });
    }
    const [, realm, resource, quality] = /^https:\/\/www\.simcompanies\.com\/api\/v3\/market-chart\/fixture\/([01])\/(\d+)\/(\d+)\/1d\/$/.exec(url).map(Number);
    requests.push({ now, realm, resource, quality });
    if (!signedIn) return new Response(null, { status: 401 });
    if (realm === offlineRealm) return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
    const { timestamp } = tradingDay(now);
    now = completeRequestAt ?? now;
    if (realm === forbiddenRealm) return new Response(null, { status: 403 });
    return Response.json({ interval: '1d', candles: [
      [timestamp - 86_400, 7, 10, 6, 9, 100, 7],
      [timestamp, 7, 10, 6, 9, 300, 9 + realm + quality / 10],
      [timestamp + 86_400, 7, 10, 6, 9, 10, 99],
    ] });
  });
  const { alarms, listener } = mockChrome(t, {
    local: storage(local), session: storage(session),
    tabs: {
      async query() {
        return tabResponse ? [{ id: 10, url: `${GAME_ORIGIN}/headquarters/warehouse/silicon` }] : [];
      },
      async sendMessage(_id, message) {
        if (message.type === 'warehouse-vwap:refresh') {
          refreshNotifications++;
          return;
        }
        tabRequests++;
        return tabResponse;
      },
    },
  });
  await import('../src/worker.js');
  const sender = {
    id: extensionId, frameId: 0, documentId: 'warehouse', tab: { id: 10 },
    url: `${GAME_ORIGIN}/headquarters/warehouse/silicon`,
  };
  const products = qualities => [{ resource: 16, qualities }];
  const login = (realm, observedAt = now, playerId = 17, companyId = 41 + realm, confirmed = true) => listener.message({
    type: 'warehouse-vwap:auth', realm, companyId, playerId, observedAt, confirmed,
  }, sender);
  const inventory = (realm, stock, observedAt = now, playerId = 17, companyId = 41 + realm) => listener.message({
    type: 'warehouse-vwap:inventory', realm, companyId, playerId, products: stock, observedAt,
  }, sender);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  await settle();
  const createAlarm = chrome.alarms.create;
  let midnightFailures = 2;
  alarms.delete(midnightAlarm);
  t.mock.method(chrome.alarms, 'create', async (name, info) => {
    if (name === midnightAlarm && midnightFailures > 0) {
      midnightFailures--;
      throw new Error('Transient midnight alarm failure');
    }
    return createAlarm(name, info);
  });
  failStockWrite = true;
  for (const [realm, qualities] of [[0, [5, 6]], [1, [5]], [2, [5]]]) {
    login(realm);
    inventory(realm, products(qualities));
  }
  await settle();
  assert.equal(midnightFailures, 0);
  assert.equal(failStockWrite, false);
  assert.deepEqual(Object.keys(local.warehouseStock.realms), ['0', '1', '2']);
  assert.equal(alarms.get(midnightAlarm).scheduledTime, midnight);
  assert.equal(alarms.has(workAlarm), false);
  assert.equal(requests.length, 0);

  async function fire(name, time) {
    now = time;
    const alarm = alarms.get(name);
    assert.equal(alarm?.scheduledTime, time);
    alarms.delete(name);
    await listener.alarm(alarm);
  }

  await fire(midnightAlarm, midnight);
  assert.deepEqual(requests, [{ now: midnight, realm: 0, resource: 16, quality: 5 }]);
  const newDate = tradingDay(midnight).date;
  const daily = key => local.quoteCache.entries[key].daily;
  assert.equal(daily('0/16/5')[newDate].vwap, 9.5);
  assert.equal(daily('0/16/5')[date].vwap, 8);
  assert.equal(daily('0/16/5')[previousDate], undefined);
  assert.equal(local.lastBackgroundRealm, 0);

  // A complete Chrome restart loses session storage and alarms.
  for (const key of Object.keys(session)) delete session[key];
  alarms.clear();
  now += 1000;
  await import('../src/worker.js?restart');
  await listener.startup();
  assert.equal(alarms.get(midnightAlarm).scheduledTime, midnight + DAY_MS);
  assert.equal(alarms.get(workAlarm).scheduledTime, midnight + REQUEST_INTERVAL_MS);
  assert.equal(requests.length, 1);

  const storageFailureAt = midnight + REQUEST_INTERVAL_MS;
  const tokenAt = storageFailureAt + REQUEST_INTERVAL_MS;
  failStockRead = true;
  await fire(workAlarm, storageFailureAt);
  assert.equal(alarms.get(workAlarm).scheduledTime, tokenAt);
  assert.equal(requests.length, 1);
  assert.deepEqual(tokenRequests, []);
  await fire(workAlarm, tokenAt);
  assert.deepEqual(tokenRequests, [tokenAt]);
  assert.equal(local.lastBackgroundRealm, 0);
  assert.equal(requests.length, 1);

  offlineRealm = 1;
  const rateLimitedAt = tokenAt + REQUEST_INTERVAL_MS;
  await fire(workAlarm, rateLimitedAt);
  assert.equal(requests.at(-1).realm, 1);
  assert.equal(local.lastBackgroundRealm, 1);
  const retryAfterAt = rateLimitedAt + 600_000;
  assert.equal(alarms.get(workAlarm).scheduledTime, retryAfterAt);
  const nextCheck = alarms.get(recoveryAlarm);
  failStockRead = true;
  now = rateLimitedAt + 60_000;
  await listener.alarm(nextCheck);
  assert.equal(alarms.get(workAlarm).scheduledTime, retryAfterAt);
  now += 60_000;
  await listener.alarm(nextCheck);
  assert.equal(requests.length, 2);
  assert.equal(alarms.get(workAlarm).scheduledTime, retryAfterAt);
  offlineRealm = undefined;
  await fire(workAlarm, retryAfterAt);
  assert.equal(daily('0/16/6')[newDate].vwap, 9.6);
  // Chrome clears today's provisional cache on restart, so the earlier grade gets a new intraday check.
  await fire(workAlarm, retryAfterAt + REQUEST_INTERVAL_MS);
  assert.deepEqual(requests.at(-1), { now, realm: 0, resource: 16, quality: 5 });
  await fire(workAlarm, rateLimitedAt + 30 * 60_000);
  assert.equal(daily('1/16/5')[newDate].vwap, 10.5);
  assert.equal(requests.length, 5);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, retryAfterAt + twoHours);

  for (const realm of [0, 1]) {
    const quote = await new Promise(resolve => listener.message({
      type: 'warehouse-vwap:quotes', realm, products: products([5]), autoFetch: true,
    }, sender, resolve));
    assert.equal(quote.quotes.find(row => row.date === newDate).vwap, 9.5 + realm);
  }
  assert.equal(tabRequests, 0);
  assert.equal(requests.length, 5);

  // With former-stock refresh off, empty stock cancels future work even if a
  // stale tab sends its earlier inventory after the empty snapshot.
  inventory(0, []);
  inventory(0, products([5, 6]), now - 1);
  await settle();
  assert.deepEqual(local.warehouseStock.realms[0].products, []);
  assert.deepEqual(local.warehouseStock.realms[0].formerProducts, products([5, 6]));
  failPrune = true;
  await fire(midnightAlarm, midnight + DAY_MS);
  assert.equal(requests.length, 5);
  await fire(workAlarm, midnight + DAY_MS + REQUEST_INTERVAL_MS);
  assert.equal(requests.length, 6);
  assert.equal(requests.at(-1).realm, 1);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, now + twoHours);
  assert.equal(daily('0/16/5')[newDate].vwap, 9.5);

  // A confirmed sign-in resumes both paths with a fresh chart token.
  signedIn = false;
  const pausedAt = midnight + 2 * DAY_MS;
  await fire(midnightAlarm, pausedAt);
  assert.equal(requests.length, 7);
  assert.equal(alarms.has(workAlarm), false);
  assert.equal(session.chartToken, undefined);
  assert.equal(session.tokenError.status, 'sign-in');
  const pausedQuote = await new Promise(resolve => listener.message({
    type: 'warehouse-vwap:quotes', realm: 1, products: products([5]), autoFetch: true,
  }, sender, resolve));
  assert.equal(pausedQuote.quotes[0].status, 'sign-in');
  assert.equal(tabRequests, 0);

  now += 60_000;
  inventory(1, products([5]), pausedAt - 1);
  login(1, pausedAt - 1);
  await settle();
  assert.equal(alarms.has(workAlarm), false);

  signedIn = true;
  inventory(1, products([5]));
  login(1, now, 17, 42, false);
  await settle();
  assert.equal(alarms.has(workAlarm), false);
  login(1);
  await settle();
  assert.equal(requests.length, 7);
  await fire(workAlarm, pausedAt + REQUEST_INTERVAL_MS);
  assert.deepEqual(tokenRequests, [tokenAt, pausedAt + REQUEST_INTERVAL_MS]);
  assert.equal(requests.length, 7);
  await fire(workAlarm, now + REQUEST_INTERVAL_MS);
  assert.equal(requests.length, 8);
  assert.equal(daily('1/16/5')[tradingDay(now).date].vwap, 10.5);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, now + twoHours);

  now = local.nextRequestAt;
  const reservedUntil = now + REQUEST_INTERVAL_MS + 5000;
  local.nextRequestAt = reservedUntil;
  inventory(1, products([5, 6]));
  await settle();
  assert.equal(alarms.get(workAlarm)?.scheduledTime, reservedUntil);
  assert.equal(requests.length, 8);

  // A tab navigated away before dispatching its request. Use the released slot.
  local.nextRequestAt = now;
  listener.storage({ nextRequestAt: { oldValue: reservedUntil, newValue: now } }, 'local');
  await settle();
  assert.deepEqual(requests.at(-1), { now, realm: 1, resource: 16, quality: 6 });
  assert.equal(requests.length, 9);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, now - REQUEST_INTERVAL_MS + twoHours);

  const pageQuote = (quality, peek = false) => new Promise(resolve => listener.message({
    type: 'warehouse-vwap:quotes', realm: 1, products: products([quality]), autoFetch: true, peek,
  }, sender, resolve));

  // A page can encounter an expired session during either step of reading a quote.
  for (const quality of [7, 8]) {
    now = local.nextRequestAt;
    const failedAt = now;
    const beforeTabRequests = tabRequests;
    const tokenPhase = quality === 7;
    if (tokenPhase) delete session.chartToken;
    tabResponse = tokenPhase ? { status: 401 } : { status: 0, issue: 'redirect' };
    const failed = await pageQuote(quality);
    assert.equal(failed.quotes[0].status, 'sign-in');
    assert.equal(failed.quotes[0].detail.stage, tokenPhase ? 'token' : 'chart');
    assert.equal(session.chartToken, undefined);
    const previousNotifications = refreshNotifications;

    now += 60_000;
    inventory(1, products([5, 6]), failedAt - 1);
    login(1, failedAt - 1);
    await settle();
    assert.equal((await pageQuote(quality, true)).quotes[0].status, 'sign-in');
    assert.equal(refreshNotifications, previousNotifications);

    login(1);
    await settle();
    const resumed = await pageQuote(quality);
    assert.equal(resumed.quotes[0].status, 'queued');
    assert.equal(resumed.refreshAt, failedAt + REQUEST_INTERVAL_MS);
    assert.equal(refreshNotifications, previousNotifications + 1);
    assert.equal(tabRequests, beforeTabRequests + 1);

    now = resumed.refreshAt;
    tabResponse = { status: 200, data: { token: 'fixture' } };
    const retried = await pageQuote(quality);
    assert.equal(retried.stage, 'chart');
    now = retried.refreshAt;
    const { timestamp } = tradingDay(now);
    tabResponse = {
      status: 200, data: { interval: '1d', candles: [[timestamp, 7, 10, 6, 9, 300, 9.8]] },
    };
    assert.equal((await pageQuote(quality)).quotes[0].vwap, 9.8);
  }

  // With all tabs closed, the older gap must wait until the second realm's
  // newest candle is fetched, then use the same queue.
  tabResponse = undefined;
  now = local.nextRequestAt;
  const closedDay = tradingDay(now);
  local.warehouseStock.realms[0].products = products([5]);
  local.warehouseStock.realms[1].products = products([9]);
  local.quoteCache.entries['0/16/5'] = { daily: {
    [closedDay.date]: { status: 'price', vwap: 8.75, volume: 250 },
  } };
  const beforeBackfill = requests.length;
  await listener.startup();
  assert.equal(requests.length, beforeBackfill + 1);
  assert.deepEqual(requests.at(-1), { now, realm: 1, resource: 16, quality: 9 });
  const backfillAt = now + REQUEST_INTERVAL_MS;
  assert.equal(alarms.get(workAlarm)?.scheduledTime, backfillAt);

  // Restore the pending alarm on an ordinary worker wake, with no Chrome startup event.
  alarms.delete(workAlarm);
  now += 1000;
  await import('../src/worker.js?lost-work-alarm');
  await settle();
  await fire(workAlarm, backfillAt);
  assert.deepEqual(requests.at(-1), { now, realm: 0, resource: 16, quality: 5 });
  assert.equal(daily('0/16/5')[closedDay.previousDate].vwap, 7);
  assert.equal(daily('0/16/5')[closedDay.date].vwap, 8.75);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, now - REQUEST_INTERVAL_MS + twoHours);

  // A background read that finishes after midnight still schedules the new day's work.
  local.warehouseStock.realms[0].products = products([10]);
  now = closedDay.nextDay - 1000;
  completeRequestAt = closedDay.nextDay + 500;
  await listener.startup();
  completeRequestAt = undefined;
  assert.equal(requests.at(-1).quality, 10);
  const nextDate = tradingDay(now).date;
  assert.equal(daily('0/16/10')[nextDate], undefined);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, now + REQUEST_INTERVAL_MS);

  // A 403 from the old day cannot block the other realm or the same grade's new day.
  const forbiddenAt = tradingDay(now).nextDay - 1000;
  now = forbiddenAt;
  completeRequestAt = forbiddenAt + 1500;
  forbiddenRealm = 0;
  local.lastBackgroundRealm = 1;
  local.warehouseStock.realms[0].products = products([11]);
  await listener.startup();
  completeRequestAt = undefined;
  assert.deepEqual(requests.at(-1), { now: forbiddenAt, realm: 0, resource: 16, quality: 11 });
  assert.equal(session.tokenError, undefined);
  assert.equal(local.quoteCache.entries['0/16/11']?.failure, undefined);
  const rollover = tradingDay(now).date;
  await fire(workAlarm, now + REQUEST_INTERVAL_MS);
  assert.equal(requests.at(-1).realm, 1);
  assert.equal(daily('1/16/9')[rollover].vwap, 10.9);
  await fire(workAlarm, now + REQUEST_INTERVAL_MS);
  assert.equal(requests.at(-1).realm, 0);
  assert.equal(local.quoteCache.entries['0/16/11'].failure.status, 'forbidden');
  assert.equal(alarms.get(workAlarm)?.scheduledTime, now - REQUEST_INTERVAL_MS + twoHours);

  // A confirmed account change discards the old authorization state, preserving
  // completed prices and the time of the next allowed request.
  const nextRequestAt = local.nextRequestAt;
  const forbidden = { status: 'forbidden', retryAt: now + 30 * 60_000 };
  local.quoteCache.entries['1/16/5'] = {
    daily: {}, failure: { status: 'unavailable', detail: { httpStatus: 404 } },
  };
  session.tokenError = forbidden;
  login(1, now, 18, 58, false);
  inventory(1, products([5]), now, 18, 58);
  await settle();
  assert.equal(local.warehouseStock.playerId, 17);

  login(1, now, 18, 58);
  await settle();
  assert.equal(local.warehouseStock.playerId, 18);
  assert.deepEqual(local.warehouseStock.realms, {});
  assert.equal(local.nextRequestAt, nextRequestAt);
  assert.equal(session.chartToken, undefined);
  assert.equal(session.tokenError, undefined);
  assert.equal(local.quoteCache.entries['1/16/5'].failure, undefined);
  assert.equal(local.quoteCache.entries['0/16/11'].failure, undefined);
  assert.equal(daily('1/16/9')[rollover].vwap, 10.9);

  login(0, now - 1);
  inventory(0, products([7]), now - 1);
  inventory(1, products([7]), now, null, 58);
  inventory(1, products([7]), now, 18, 42);
  inventory(1, products([7]), now - 1, 18, 58);
  await settle();
  assert.equal(local.warehouseStock.playerId, 18);
  assert.deepEqual(local.warehouseStock.realms, {});
  inventory(1, products([5]), now, 18, 58);
  await settle();
  assert.deepEqual(local.warehouseStock.realms[1].products, products([5]));
  assert.equal(local.warehouseStock.realms[1].companyId, 58);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, nextRequestAt);
});

test('catches up after a missed rollover and saves a late candle before reopening the warehouse', async t => {
  const midnight = Date.parse('2026-11-28T00:00:00Z');
  const products = [{ resource: 16, qualities: [5] }];
  const observedAt = midnight - DAY_MS;
  const { date, previousDate, timestamp, nextDay } = tradingDay(midnight);
  const values = {
    quoteSettings: { display: { today: true } },
    warehouseStock: {
      playerId: 17, accountSince: observedAt,
      companies: { 0: { companyId: 41 }, 1: { companyId: 42 } },
      realms: {
        0: { realm: 0, companyId: 41, products, observedAt },
        1: { realm: 1, companyId: 42, products, observedAt },
      },
    },
  };
  const session = { chartToken: 'fixture' };
  const storage = values => ({
    async get(keys) { return structuredClone(Object.fromEntries([keys].flat().map(key => [key, values[key]]))); },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
  });
  const { alarms, listener } = mockChrome(t, { local: storage(values), session: storage(session) });
  const requests = [];
  const firstAt = midnight + 2 * REQUEST_INTERVAL_MS;
  const lateAt = midnight + 60 * 60_000;
  let now = firstAt;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    const realm = Number(/^https:\/\/www\.simcompanies\.com\/api\/v3\/market-chart\/fixture\/([01])\/16\/5\/1d\/$/.exec(url)?.[1]);
    assert.ok([0, 1].includes(realm));
    requests.push({ now, realm });
    const candles = [[timestamp - 86_400, 7, 10, 6, 9, 100, 7], [timestamp + 86_400, 7, 10, 6, 9, 100, 8]];
    if (realm === 1 || now >= lateAt) candles.push([timestamp, 7, 10, 6, 9, 300, 9 + realm]);
    return Response.json({ interval: '1d', candles });
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));

  // Chrome woke the worker with a leftover alarm, after skipping the UTC rollover.
  alarms.set(workAlarm, { name: workAlarm, scheduledTime: midnight + 4 * 60 * 60_000 });
  await import('../src/worker.js?missed-rollover');
  await settle();
  assert.equal(alarms.get(midnightAlarm)?.scheduledTime, nextDay);
  assert.deepEqual(requests, [{ now: firstAt, realm: 0 }]);
  assert.equal(values.quoteCache.entries['0/16/5'].daily[previousDate].vwap, 7);

  async function recover() {
    const alarm = alarms.get(recoveryAlarm);
    assert.equal(alarm?.periodInMinutes, 5);
    now = alarm.scheduledTime;
    alarms.set(recoveryAlarm, { ...alarm, scheduledTime: now + REQUEST_INTERVAL_MS });
    await listener.alarm(alarm);
  }
  async function checkNextWork() {
    const alarm = alarms.get(workAlarm);
    now = alarm.scheduledTime;
    alarms.delete(workAlarm);
    await listener.alarm(alarm);
  }

  // The periodic check recovers even when neither one-shot alarm is delivered.
  alarms.delete(workAlarm);
  alarms.delete(midnightAlarm);
  await recover();
  assert.equal(alarms.get(midnightAlarm)?.scheduledTime, nextDay);
  assert.deepEqual(requests.at(-1), { now: firstAt + REQUEST_INTERVAL_MS, realm: 1 });
  assert.equal(values.quoteCache.entries['1/16/5'].daily[date].vwap, 10);
  await recover();
  assert.deepEqual(requests.at(-1), { now: firstAt + 10 * 60_000, realm: 0 });
  assert.equal(alarms.get(workAlarm)?.scheduledTime, lateAt);
  await checkNextWork();
  assert.deepEqual(requests.at(-1), { now: lateAt, realm: 0 });
  assert.equal(values.quoteCache.entries['0/16/5'].daily[date].vwap, 9);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, firstAt + REQUEST_INTERVAL_MS + twoHours);

  const sender = {
    id: extensionId, frameId: 0, documentId: 'warehouse', tab: { id: 10 },
    url: `${GAME_ORIGIN}/headquarters/warehouse/silicon`,
  };
  for (const realm of [0, 1]) {
    const quote = await new Promise(resolve => listener.message({
      type: 'warehouse-vwap:quotes', realm, products, autoFetch: true, peek: true,
    }, sender, resolve));
    assert.equal(quote.quotes.find(row => row.date === date).vwap, 9 + realm);
  }
  // The repeating alarm checks once after wake, even after multiple missed periods.
  now += REQUEST_INTERVAL_MS;
  const delayed = alarms.get(recoveryAlarm);
  alarms.set(recoveryAlarm, { ...delayed, scheduledTime: now + REQUEST_INTERVAL_MS });
  await listener.alarm(delayed);
  assert.equal(requests.length, 4);

  values.quoteSettings = { autoFetch: false };
  listener.storage({ quoteSettings: { newValue: values.quoteSettings } }, 'local');
  await settle();
  assert.equal(alarms.has(recoveryAlarm), false);
  assert.equal(requests.length, 4);
});

test('changing the Today setting wakes or cancels the stock queue despite stale incoming tab demand', async t => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const { todayDate, date, previousDate, timestamp, nextDay } = tradingDay(now);
  t.mock.method(Date, 'now', () => now);
  const products = [{ resource: 16, qualities: [5] }];
  const local = {
    warehouseStock: {
      playerId: 17, accountSince: now - DAY_MS,
      companies: { 0: { companyId: 41 } },
      realms: { 0: { realm: 0, companyId: 41, products, observedAt: now } },
    },
    quoteCache: {
      format: 7, date,
      entries: { '0/16/5': { daily: Object.fromEntries([date, previousDate].map(day =>
        [day, { status: 'price', volume: 100, vwap: 8 }])) } },
    },
  };
  const session = { chartToken: 'fixture' };
  const storage = values => ({
    async get(keys) { return structuredClone(Object.fromEntries([keys].flat().map(key => [key, values[key]]))); },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
    async remove(key) { delete values[key]; },
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    requests.push(url);
    return Response.json({ interval: '1d', candles: [[timestamp + 86_400, 8, 9, 8, 9, 100, 8.9]] });
  });
  const tab = { id: 12, url: `${GAME_ORIGIN}/headquarters/warehouse/incoming-contracts/` };
  const sender = { id: extensionId, frameId: 0, documentId: 'incoming', tab, url: tab.url };
  const demand = { realm: 0, products, contracts: [{ resource: 16, quality: 5, date: todayDate }] };
  let notices = 0;
  const { alarms, listener } = mockChrome(t, {
    local: storage(local), session: storage(session),
    tabs: {
      async query() { return [tab]; },
      async sendMessage(_id, message) {
        if (message.type === 'warehouse-vwap:incoming-targets') return demand;
        assert.equal(message.type, 'warehouse-vwap:refresh');
        notices++;
      },
    },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const peek = () => new Promise(resolve => listener.message({
    type: 'warehouse-vwap:quotes', ...demand, peek: true, includeToday: true,
  }, sender, resolve));
  const update = async today => {
    const oldValue = local.quoteSettings;
    local.quoteSettings = { display: { today } };
    listener.storage({ quoteSettings: { oldValue, newValue: local.quoteSettings } }, 'local');
    await settle();
  };

  await import('../src/worker.js?today-setting');
  await settle();
  const before = notices;
  listener.storage({ tokenError: { oldValue: { status: 'sign-in' } } }, 'session');
  await settle();
  assert.equal(notices, before + 1);
  assert.equal((await peek()).quotes[0].status, 'await-close');
  assert.equal(requests.length, 0);
  assert.equal(alarms.has(workAlarm), false);

  await update(true);
  assert.deepEqual(requests, [`${GAME_ORIGIN}/api/v3/market-chart/fixture/0/16/5/1d/`]);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, now + twoHours);
  assert.equal((await peek()).quotes[0].vwap, 8.9);

  await update(false);
  const off = await peek();
  assert.equal(off.quotes[0].vwap, 8.9);
  assert.equal(off.quotes[0].provisional, true);
  assert.equal(off.refreshAt, nextDay);
  assert.equal(requests.length, 1);
  assert.equal(alarms.has(workAlarm), false);
});

test('intraday queue gives closed retries priority, alternates realms and takes the oldest due grade', async t => {
  const startedAt = Date.parse('2026-12-05T12:00:00Z');
  let now = startedAt;
  t.mock.method(Date, 'now', () => now);
  const { date, todayDate, previousDate, timestamp } = tradingDay(now);
  const products = qualities => [{ resource: 16, qualities }];
  const keys = ['0/16/5', '0/16/6', '0/16/7', '1/16/5'];
  const local = {
    quoteSettings: { display: { today: true } },
    warehouseStock: {
      playerId: 17, accountSince: now - DAY_MS,
      companies: { 0: { companyId: 41 }, 1: { companyId: 42 } },
      realms: {
        0: { realm: 0, companyId: 41, products: products([5, 6, 7]), observedAt: now },
        1: { realm: 1, companyId: 42, products: products([5]), observedAt: now },
      },
    },
    quoteCache: {
      format: 7, date,
      entries: Object.fromEntries(keys.map(key => [key, { daily: Object.fromEntries(
        [date, previousDate].map(day => [day, { status: 'price', vwap: 8, volume: 100 }]),
      ) }])),
    },
  };
  const closedRetry = local.quoteCache.entries['0/16/7'];
  delete closedRetry.daily[date];
  closedRetry.missing = { [date]: startedAt };
  const session = { chartToken: 'fixture', intradayQuotes: readyIntraday(now - twoHours, keys) };
  session.intradayQuotes.entries['0/16/6'].checkedAt -= 30 * 60_000;
  const storage = values => ({
    async get(keys) { return structuredClone(Object.fromEntries([keys].flat().map(key => [key, values[key]]))); },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
  });
  const { alarms, listener } = mockChrome(t, { local: storage(local), session: storage(session) });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    const [, realm, quality] = /\/market-chart\/fixture\/([01])\/16\/(\d+)\/1d\/$/.exec(url).map(Number);
    requests.push([now, realm, quality]);
    const price = 10 + realm + quality / 10;
    return Response.json({ interval: '1d', candles: [
      [timestamp, price, price, price, price, 300, price],
      [timestamp + 86_400, price, price, price, price, 100, price],
    ] });
  });

  await import('../src/worker.js?intraday-priority');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [[startedAt, 0, 7]]);
  for (const [step, realm, grade] of [[1, 1, 5], [2, 0, 6], [3, 0, 5]]) {
    now = startedAt + step * REQUEST_INTERVAL_MS;
    const alarm = alarms.get(workAlarm);
    assert.equal(alarm?.scheduledTime, now);
    alarms.delete(workAlarm);
    await listener.alarm(alarm);
    assert.deepEqual(requests.at(-1), [now, realm, grade]);
  }
  assert.equal(alarms.get(workAlarm)?.scheduledTime, startedAt + twoHours);
  assert.equal(session.intradayQuotes.entries['0/16/6'].quote.vwap, 10.6);
  assert.equal(local.quoteCache.entries['0/16/6'].daily[todayDate], undefined);
  assert.equal(local.quoteCache.entries['0/16/7'].daily[date].vwap, 10.7);

});

test('refreshes current stock, a non-stock incoming offer and former stock through the same queue', async t => {
  const midnight = Date.parse('2026-12-05T00:00:00Z');
  let now = midnight - 1000;
  t.mock.method(Date, 'now', () => now);
  const stock = qualities => [{ resource: 16, qualities }];
  const { date: dateBefore, previousDate: olderDate } = tradingDay(now);
  const day = tradingDay(midnight);
  const offerDay = tradingDay(midnight - 11 * DAY_MS);
  const local = {
    quoteSettings: { display: { today: true } },
    warehouseStock: {
      playerId: 17, accountSince: now - DAY_MS,
      companies: { 0: { companyId: 41 }, 1: { companyId: 42 } },
      realms: {
        0: { realm: 0, companyId: 41, products: stock([5, 6]), observedAt: now - DAY_MS },
        1: { realm: 1, companyId: 42, products: stock([5]), observedAt: now - DAY_MS },
      },
    },
    quoteCache: {
      format: 5, date: dateBefore,
      entries: Object.fromEntries(['0/16/5', '0/16/6', '1/16/5'].map(key => [key, {
        daily: Object.fromEntries([dateBefore, olderDate].map(date => [date, { status: 'price', vwap: 8, volume: 100 }])),
      }])),
    },
  };
  const session = { chartToken: 'fixture', intradayQuotes: readyIntraday(now, ['0/16/5', '0/16/6', '1/16/5']) };
  const storage = values => ({
    async get(keys) { return structuredClone(Object.fromEntries([keys].flat().map(key => [key, values[key]]))); },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
    async remove(key) { delete values[key]; },
  });
  const requests = [];
  const candle = (timestamp, vwap) => [timestamp, vwap, vwap, vwap, vwap, 100, vwap];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    if (url === `${GAME_ORIGIN}/api/v3/market-chart-token/`) {
      requests.push({ at: now, stage: 'token' });
      return Response.json({ token: 'fixture' });
    }
    const [, realm, quality] = /\/market-chart\/fixture\/([01])\/16\/(\d+)\/1d\/$/.exec(url).map(Number);
    requests.push({ at: now, realm, resource: 16, quality });
    return Response.json({ interval: '1d', candles: [
      candle(day.timestamp, 9.5 + realm), candle(day.timestamp + 86_400, 10 + realm),
    ] });
  });

  let tabOpen = false;
  const pathname = '/headquarters/warehouse/incoming-contracts/';
  const tab = { id: 23, url: `${GAME_ORIGIN}${pathname}` };
  const demand = {
    realm: 0, products: [{ resource: 44, qualities: [7] }],
    contracts: [day.date, day.previousDate, offerDay.date].map(date => ({ resource: 44, quality: 7, date })),
  };
  const { alarms, listener } = mockChrome(t, {
    local: storage(local), session: storage(session),
    tabs: {
      async query() { return tabOpen ? [tab] : []; },
      async sendMessage(id, message, destination) {
        assert.equal(id, tab.id);
        if (message.type === 'warehouse-vwap:refresh') return;
        assert.deepEqual(destination, { frameId: 0 });
        if (message.type === 'warehouse-vwap:incoming-targets') return demand;
        assert.equal(message.type, 'warehouse-vwap:market');
        assert.equal(message.incoming, true);
        assert.equal(message.operation.stage, 'chart');
        requests.push({ at: now, realm: message.realm, resource: message.resource, quality: message.operation.quality });
        return { status: 200, data: { interval: '1d', candles: [
          candle(offerDay.timestamp, 1.78), candle(day.timestamp - 86_400, 1.60), candle(day.timestamp, 1.65),
        ] } };
      },
    },
  });
  const sender = { id: extensionId, frameId: 0, documentId: 'incoming', tab, url: tab.url };
  const readOffer = peek => new Promise(resolve => listener.message({
    type: 'warehouse-vwap:quotes', pathname, ...demand, autoFetch: true, peek,
  }, sender, resolve));
  const inventory = (products, companyId = 41, observedAt = now) => listener.message({
    type: 'warehouse-vwap:inventory', realm: 0, companyId, playerId: 17, products, observedAt,
  }, sender);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const slot = index => midnight + index * REQUEST_INTERVAL_MS;
  async function fire(name, at) {
    now = at;
    const alarm = alarms.get(name);
    assert.equal(alarm?.scheduledTime, at);
    alarms.delete(name);
    await listener.alarm(alarm);
  }

  await import('../src/worker.js?stock-and-contracts');
  inventory(stock([5]));
  await settle();
  assert.deepEqual(local.warehouseStock.realms[0].formerProducts, stock([6]));
  assert.equal(requests.length, 0);
  await fire(midnightAlarm, midnight);
  assert.deepEqual(requests, [{ at: midnight, realm: 0, resource: 16, quality: 5 }]);

  delete session.chartToken;
  alarms.clear();
  now += 1000;
  tabOpen = true;
  await import('../src/worker.js?stock-and-contracts-restart');
  await listener.startup();
  await fire(workAlarm, slot(1));
  assert.equal(local.lastBackgroundRealm, 0);
  // Even a direct request from the offer page gives the other realm's stock the next slot.
  now = slot(2);
  const pending = await readOffer(false);
  assert.ok(pending.quotes.every(quote => quote.status === 'queued'));
  for (const key of ['0/16/5', '1/16/5']) assert.ok(local.quoteCache.entries[key].daily[day.date]);
  assert.equal(local.quoteCache.entries['0/44/7'], undefined);
  assert.equal(local.quoteCache.entries['0/16/6'].daily[day.date], undefined);

  // The background alarm completes the offer with the tab open even without a page timer.
  await fire(workAlarm, slot(3));
  const offer = await readOffer(true);
  assert.deepEqual(offer.quotes.map(({ vwap }) => vwap), [1.65, 1.60, 1.78]);
  assert.equal(local.quoteCache.entries['0/44/7'].daily[offerDay.date], undefined);
  tabOpen = false;
  await fire(workAlarm, slot(4));
  assert.equal(local.quoteCache.entries['0/16/6'].daily[day.date].vwap, 9.5);
  assert.equal(alarms.get(workAlarm)?.scheduledTime, slot(0) + twoHours);
  assert.deepEqual(requests.slice(1), [
    { at: slot(1), stage: 'token' },
    { at: slot(2), realm: 1, resource: 16, quality: 5 },
    { at: slot(3), realm: 0, resource: 44, quality: 7 },
    { at: slot(4), realm: 0, resource: 16, quality: 6 },
  ]);

  inventory(stock([5, 6]));
  await settle();
  assert.deepEqual(local.warehouseStock.realms[0].formerProducts, []);
  now++;
  inventory([]);
  await settle();
  assert.deepEqual(local.warehouseStock.realms[0].formerProducts, stock([5, 6]));
  now++;
  listener.message({
    type: 'warehouse-vwap:auth', realm: 0, companyId: 52, playerId: 17, observedAt: now, confirmed: true,
  }, sender);
  inventory(stock([5, 6]));
  inventory(stock([5]), 52, now - 1);
  await settle();
  assert.equal(local.warehouseStock.realms[0], undefined);
  assert.equal(local.warehouseStock.realms[1].companyId, 42);
  inventory(stock([5]), 52);
  await settle();
  assert.deepEqual(local.warehouseStock.realms[0].formerProducts, []);
  assert.equal(requests.length, 5);
});

test('retries former stock when repeated current stock errors fill all later request slots', async t => {
  const midnight = Date.parse('2026-12-05T00:00:00Z');
  let now = midnight;
  t.mock.method(Date, 'now', () => now);
  const day = tradingDay(midnight);
  const local = {
    warehouseStock: {
      playerId: 17, accountSince: now - DAY_MS,
      companies: { 0: { companyId: 41 } },
      realms: {
        0: {
          realm: 0, companyId: 41, observedAt: now - DAY_MS,
          products: [{ resource: 16, qualities: [0, 1, 2, 3, 4, 5] }],
          formerProducts: [{ resource: 16, qualities: [6] }],
        },
      },
    },
  };
  const session = { chartToken: 'fixture' };
  const storage = values => ({
    async get(keys) { return structuredClone(Object.fromEntries([keys].flat().map(key => [key, values[key]]))); },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
    async remove(key) { delete values[key]; },
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    const [, quality] = /\/market-chart\/fixture\/0\/16\/(\d+)\/1d\/$/.exec(url).map(Number);
    requests.push({ quality, now });
    if (quality !== 6 || requests.filter(request => request.quality === 6).length === 1) {
      return new Response(null, { status: 503 });
    }
    const candle = [day.timestamp, 8, 8, 8, 8, 100, 8];
    return Response.json({ interval: '1d', candles: [candle] });
  });
  const { alarms, listener } = mockChrome(t, { local: storage(local), session: storage(session) });
  await import('../src/worker.js?former-stock-retry');
  await listener.startup();
  assert.equal(requests.length, 1);
  for (let slot = 1; slot < 15; slot++) {
    const alarm = alarms.get(workAlarm);
    now = midnight + slot * REQUEST_INTERVAL_MS;
    assert.equal(alarm?.scheduledTime, now);
    alarms.delete(workAlarm);
    await listener.alarm(alarm);
  }

  assert.deepEqual(requests.slice(0, 7).map(({ quality }) => quality), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(requests.filter(({ quality }) => quality === 6).length, 2);
  assert.equal(local.quoteCache.entries['0/16/6'].daily[day.date].vwap, 8);
  assert.ok(requests.slice(1).every(({ now }, index) => now - requests[index].now >= REQUEST_INTERVAL_MS));
});
