import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY_MS, GAME_ORIGIN, REQUEST_INTERVAL_MS, tradingDay } from '../src/market.js';

const midnightAlarm = 'warehouse-vwap:utc-midnight';
const workAlarm = 'warehouse-vwap:next-request';
const extensionId = 'test-warehouse-extension';

test('refreshes stocked grades with all game tabs closed and resumes the shared queue after restart', async t => {
  const midnight = Date.parse('2026-11-28T00:00:00Z');
  let now = midnight - 1000;
  t.mock.method(Date, 'now', () => now);
  const { date, previousDate } = tradingDay(now);
  const local = {
    quoteCache: {
      format: 5, date, entries: Object.fromEntries(['0/16/5', '0/16/6', '1/16/5'].map(key => [key, {
        daily: Object.fromEntries([date, previousDate].map(day => [day, { status: 'price', vwap: 8, volume: 100 }])),
      }])),
    },
  };
  const session = { chartToken: 'fixture' };
  const storage = values => ({
    async get(keys) {
      return Object.fromEntries([keys].flat().map(key => [key, structuredClone(values[key])]));
    },
    async set(changes) { Object.assign(values, structuredClone(changes)); },
    async remove(key) { delete values[key]; },
  });
  const alarms = new Map();
  const listener = {};
  const event = type => ({ addListener(callback) { listener[type] = callback; } });
  const requests = [];
  let tabRequests = 0;
  let tabResponse;
  let refreshNotifications = 0;
  let offlineRealm;
  let signedIn = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const [, realm, resource, quality] = /^https:\/\/www\.simcompanies\.com\/api\/v3\/market-chart\/fixture\/([01])\/(\d+)\/(\d+)\/1d\/$/.exec(url).map(Number);
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'include');
    assert.equal(options.redirect, 'manual');
    requests.push({ now, realm, resource, quality });
    if (!signedIn) return new Response(null, { status: 401 });
    if (realm === offlineRealm) return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
    const { timestamp } = tradingDay(now);
    return Response.json({ interval: '1d', candles: [
      [timestamp - 86_400, 7, 10, 6, 9, 100, 7],
      [timestamp, 7, 10, 6, 9, 300, 9 + realm + quality / 10],
      [timestamp + 86_400, 7, 10, 6, 9, 10, 99],
    ] });
  });
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  globalThis.chrome = {
    storage: { local: storage(local), session: storage(session), onChanged: event('storage') },
    runtime: {
      id: extensionId, onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed'),
    },
    alarms: {
      async get(name) { return alarms.get(name); },
      async create(name, { when }) { alarms.set(name, { name, scheduledTime: when }); },
      async clear(name) { return alarms.delete(name); },
      onAlarm: event('alarm'),
    },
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
  };
  await import('../src/worker.js');
  const sender = {
    id: extensionId, frameId: 0, documentId: 'warehouse', tab: { id: 10 },
    url: `${GAME_ORIGIN}/headquarters/warehouse/silicon`,
  };
  const products = qualities => [{ resource: 16, qualities }];
  const inventory = (realm, stock, observedAt = now) => listener.message({
    type: 'warehouse-vwap:inventory', realm, companyId: 41 + realm, playerId: 17, products: stock, observedAt,
  }, sender);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  inventory(0, products([5, 6]));
  inventory(1, products([5]));
  inventory(2, products([5]));
  await settle();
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

  // Recover the queue after a restart before the next allowed request.
  alarms.clear();
  now += 1000;
  await import('../src/worker.js?restart');
  await listener.startup();
  assert.equal(alarms.get(midnightAlarm).scheduledTime, midnight + DAY_MS);
  assert.equal(alarms.get(workAlarm).scheduledTime, midnight + REQUEST_INTERVAL_MS);
  assert.equal(requests.length, 1);

  offlineRealm = 1;
  await fire(workAlarm, midnight + REQUEST_INTERVAL_MS);
  assert.equal(requests.at(-1).realm, 1);
  assert.equal(alarms.get(workAlarm).scheduledTime, now + 600_000);
  offlineRealm = undefined;
  await fire(workAlarm, now + 600_000);
  assert.equal(daily('0/16/6')[newDate].vwap, 9.6);
  await fire(workAlarm, midnight + REQUEST_INTERVAL_MS + 30 * 60_000);
  assert.equal(daily('1/16/5')[newDate].vwap, 10.5);
  assert.equal(requests.length, 4);
  assert.equal(alarms.has(workAlarm), false);

  for (const realm of [0, 1]) {
    const quote = await new Promise(resolve => listener.message({
      type: 'warehouse-vwap:quotes', realm, products: products([5]), autoFetch: true,
    }, sender, resolve));
    assert.equal(quote.quotes.find(row => row.date === newDate).vwap, 9.5 + realm);
  }
  assert.equal(tabRequests, 0);
  assert.equal(requests.length, 4);

  // An empty stock snapshot cancels future work for that realm, including when
  // a stale tab sends the previous inventory after the empty snapshot.
  inventory(0, []);
  inventory(0, products([5, 6]), now - 1);
  await settle();
  assert.deepEqual(local.warehouseStock.realms[0].products, []);
  await fire(midnightAlarm, midnight + DAY_MS);
  assert.equal(requests.length, 5);
  assert.equal(requests.at(-1).realm, 1);
  assert.equal(alarms.has(workAlarm), false);
  assert.equal(daily('0/16/5')[newDate].vwap, 9.5);

  // A late inventory response from before the failed request cannot resume
  // work. A fresh inventory from the same account after signing in can.
  signedIn = false;
  const pausedAt = midnight + 2 * DAY_MS;
  await fire(midnightAlarm, pausedAt);
  assert.equal(requests.length, 6);
  assert.equal(alarms.has(workAlarm), false);

  now += 60_000;
  inventory(1, products([5]), pausedAt - 1);
  await settle();
  assert.equal(alarms.has(workAlarm), false);

  signedIn = true;
  inventory(1, products([5]));
  await settle();
  assert.equal(requests.length, 6);
  await fire(workAlarm, pausedAt + REQUEST_INTERVAL_MS);
  assert.equal(requests.length, 7);
  assert.equal(daily('1/16/5')[tradingDay(now).date].vwap, 10.5);
  assert.equal(alarms.has(workAlarm), false);

  now = local.nextRequestAt;
  const reservedUntil = now + REQUEST_INTERVAL_MS + 5000;
  local.nextRequestAt = reservedUntil;
  inventory(1, products([5, 6]));
  await settle();
  assert.equal(alarms.get(workAlarm)?.scheduledTime, reservedUntil);
  assert.equal(requests.length, 7);

  // A tab navigated away before dispatching its request. Use the released slot.
  local.nextRequestAt = now;
  listener.storage({ nextRequestAt: { oldValue: reservedUntil, newValue: now } }, 'local');
  await settle();
  assert.deepEqual(requests.at(-1), { now, realm: 1, resource: 16, quality: 6 });
  assert.equal(requests.length, 8);
  assert.equal(alarms.has(workAlarm), false);

  const pageQuote = (quality, peek = false) => new Promise(resolve => listener.message({
    type: 'warehouse-vwap:quotes', realm: 1, products: products([quality]), autoFetch: true, peek,
  }, sender, resolve));

  // A page can encounter an expired session during either step of reading a quote.
  for (const quality of [7, 8]) {
    now = local.nextRequestAt;
    const failedAt = now;
    const tokenPhase = quality === 7;
    if (tokenPhase) delete session.chartToken;
    tabResponse = tokenPhase ? { status: 401 } : { status: 0, issue: 'redirect' };
    const failed = await pageQuote(quality);
    assert.equal(failed.quotes[0].status, 'sign-in');
    assert.equal(failed.quotes[0].detail.stage, tokenPhase ? 'token' : 'chart');
    const previousNotifications = refreshNotifications;

    now += 60_000;
    inventory(1, products([5, 6]), failedAt - 1);
    await settle();
    assert.equal((await pageQuote(quality, true)).quotes[0].status, 'sign-in');
    assert.equal(refreshNotifications, previousNotifications);

    inventory(1, products([5, 6]));
    await settle();
    const resumed = await pageQuote(quality);
    assert.equal(resumed.quotes[0].status, 'queued');
    assert.equal(resumed.refreshAt, failedAt + REQUEST_INTERVAL_MS);
    assert.equal(refreshNotifications, previousNotifications + 1);
    assert.equal(tabRequests, tokenPhase ? 1 : 3);

    now = resumed.refreshAt;
    const { timestamp } = tradingDay(now);
    tabResponse = tokenPhase ? { status: 200, data: { token: 'fixture' } } : {
      status: 200, data: { interval: '1d', candles: [[timestamp, 7, 10, 6, 9, 300, 9.8]] },
    };
    const retried = await pageQuote(quality);
    if (tokenPhase) assert.equal(retried.stage, 'chart');
    else assert.equal(retried.quotes[0].vwap, 9.8);
  }
});
