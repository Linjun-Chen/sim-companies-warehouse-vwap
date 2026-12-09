import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { midnightAlarm, workAlarm } from '../src/background.js';
import { tradingDay } from '../src/market.js';

test('the expanded popup reads only local status and counts yesterday by realm', async t => {
  const [html, messages] = await Promise.all([
    readFile(new URL('../src/popup.html', import.meta.url), 'utf8'),
    readFile(new URL('../_locales/en/messages.json', import.meta.url), 'utf8').then(JSON.parse),
  ]);
  const { window } = new JSDOM(html, { url: 'https://extension.test/src/popup.html' });
  const panel = window.document.querySelector('#background-status');
  t.after(() => {
    panel.open = false;
    panel.dispatchEvent(new window.Event('toggle'));
    window.close();
  });
  const originalTimezone = process.env.TZ;
  t.after(() => {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
  });
  process.env.TZ = 'Asia/Shanghai';
  let now = Date.parse('2026-12-02T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const day = tradingDay(now);
  const observedAt = now - 60_000;
  const next = now + 5 * 60_000;
  const local = {
    warehouseStock: {
      playerId: 17,
      accountSince: day.nextDay - 86_400_000,
      companies: { 0: { companyId: 41 }, 1: { companyId: 42 }, 2: { companyId: 43 } },
      realms: {
        0: {
          realm: 0, companyId: 41, observedAt, products: [{ resource: 16, qualities: [0, 1, 2, 3, 3] }],
          formerProducts: [{ resource: 16, qualities: [3, 5] }],
        },
        1: { realm: 1, companyId: 42, observedAt, products: [] },
      },
    },
    nextRequestAt: next,
    quoteCache: {
      format: 7, date: day.date, entries: {
        '0/16/0': { daily: { [day.date]: { status: 'price', vwap: 8, volume: 200 } } },
        '0/16/1': { daily: { [day.date]: { status: 'no-trades', volume: 0 } } },
        '0/16/3': { daily: {}, failure: { status: 'forbidden' } },
        '1/16/0': { daily: { [day.date]: { status: 'price', vwap: 9, volume: 200 } } },
      },
    },
  };
  const session = {};
  const listeners = [];
  const alarms = [];
  const network = [];
  const store = values => ({
    async get(keys) {
      return structuredClone(Object.fromEntries([keys].flat().map(key => [key, values[key]])));
    },
  });
  const chrome = {
    storage: { local: store(local), session: store(session), onChanged: { addListener: listener => listeners.push(listener) } },
    alarms: {
      async get(name) {
        alarms.push(name);
        return { scheduledTime: name === midnightAlarm ? tradingDay(now).nextDay : local.nextRequestAt };
      },
    },
    runtime: { getURL: path => `https://extension.test/${path}` },
    tabs: { query: async () => [{ url: 'https://example.org/' }] },
    i18n: { getUILanguage: () => 'en' },
  };
  const globals = { chrome, document: window.document, Event: window.Event };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  t.mock.method(globalThis, 'fetch', async url => {
    network.push(new URL(url).href);
    assert.equal(network.at(-1), 'https://extension.test/_locales/en/messages.json');
    return Response.json(messages);
  });
  t.mock.method(globalThis, 'setTimeout', (original => (...args) => original(...args).unref())(setTimeout));
  await import('../src/popup.js');

  const { document } = window;
  const status = document.querySelector('#background-summary');
  const today = document.querySelector('#show-today');
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const formatTime = new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'short' });
  const change = async (area, key, value) => {
    (area === 'local' ? local : session)[key] = value;
    for (const listener of listeners) listener({ [key]: { newValue: value } }, area);
    await settle();
  };

  assert.equal(panel.querySelector('summary').textContent, 'Background update status');
  assert.equal(today.checked, false);
  assert.equal(document.querySelector('#defaults select').value, 'both');
  assert.deepEqual(alarms, []);
  panel.open = true;
  panel.dispatchEvent(new window.Event('toggle'));
  await settle();
  assert.deepEqual(alarms.slice(0, 2), [midnightAlarm, workAlarm]);
  const headings = [...status.querySelectorAll('dt')].map(element => element.textContent);
  assert.deepEqual(headings, ['Magnates', 'Entrepreneurs', 'Challenge']);
  const realms = () => [...status.querySelectorAll('dd')];
  const rollover = () => status.querySelector(':scope > p:nth-child(2):not([hidden])')?.textContent;
  assert.equal(status.querySelector('p').textContent, `Next background check ${formatTime.format(next)}`);
  assert.equal(rollover(), 'Next UTC rollover (local time) 12/3/26, 8:00 AM');
  assert.equal(status.querySelector('bdi').textContent, `${day.date} UTC`);
  assert.equal(status.querySelector('bdi').parentElement.textContent, `Yesterday’s price checks · ${day.date} UTC`);
  assert.deepEqual([...realms()[0].children].map(element => element.textContent), [
    `Inventory confirmed ${formatTime.format(observedAt)}`,
    'In stock · Checked 2 · Pending 1 · Unavailable 1',
    'Previously stocked · Checked 0 · Pending 1 · Unavailable 0',
  ]);
  assert.match(realms()[1].textContent, /Warehouse is empty/);
  assert.match(realms()[2].textContent, /Inventory has yet to be confirmed.*Daily charts are unavailable/);

  local.warehouseStock.realms[2] = { realm: 2, companyId: 43, observedAt, products: [{ resource: 16, qualities: [0] }] };
  await change('local', 'warehouseStock', local.warehouseStock);
  assert.deepEqual([...realms()[2].children].map(element => element.textContent), [
    `Inventory confirmed ${formatTime.format(observedAt)}`, 'Daily charts are unavailable in this realm',
  ]);
  await change('session', 'tokenError', { status: 'sign-in' });
  assert.equal(status.querySelector('p').textContent, 'Sign in to the game and try again');
  assert.match(realms()[0].textContent, /Checked 2 · Pending 0 · Unavailable 2/);
  await change('local', 'quoteSettings', { refreshFormerStock: false });
  assert.doesNotMatch(realms()[0].textContent, /Previously stocked/);

  process.env.TZ = 'America/Los_Angeles';
  await change('session', 'tokenError', undefined);
  assert.equal(rollover(), 'Next UTC rollover (local time) 12/2/26, 4:00 PM');
  assert.equal(status.querySelector('bdi').textContent, `${day.date} UTC`);

  now = Date.parse('2027-07-02T12:00:00Z');
  await change('local', 'nextRequestAt', now + 5 * 60_000);
  assert.equal(rollover(), 'Next UTC rollover (local time) 7/2/27, 5:00 PM');
  assert.equal(status.querySelector('bdi').textContent, '2027-07-01 UTC');

  await change('local', 'quoteSettings', { scope: 'detail', quoteDays: 'yesterday', display: { today: true } });
  assert.equal(today.checked, true);
  assert.equal(document.querySelector('#defaults select').value, 'yesterday');
  assert.equal(status.querySelector('p').textContent, 'Background updates are off');
  assert.equal(rollover(), undefined);
  assert.deepEqual(network, ['https://extension.test/_locales/en/messages.json']);
});
