import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { JSDOM } from 'jsdom';
import { createQuoteService, REQUEST_INTERVAL_MS, tradingDay } from '../src/market.js';

const extensionId = 'test-warehouse-extension';
const qualities = Array.from({ length: 13 }, (_, quality) => quality);
const sandIcon = 'resource/resources/sand.7473e8c617b0';
const incomingRoute = '/zh-CN/headquarters/warehouse/incoming-contracts/';
const controls = await readFile(new URL('../src/warehouse.js', import.meta.url), 'utf8');
const settingsScript = await readFile(new URL('../src/preferences.js', import.meta.url), 'utf8');
const datesScript = await readFile(new URL('../src/dates.js', import.meta.url), 'utf8');
const marketRequestScript = await readFile(new URL('../src/market-request.js', import.meta.url), 'utf8');
const i18nScript = await readFile(new URL('../src/i18n.js', import.meta.url), 'utf8');
const productIconsScript = await readFile(new URL('../src/product-icons.js', import.meta.url), 'utf8');
const locales = Object.fromEntries(await Promise.all(['en', 'fr', 'zh_CN'].map(async directory => {
  const path = `/_locales/${directory}/messages.json`;
  return [path, JSON.parse(await readFile(new URL(`..${path}`, import.meta.url), 'utf8'))];
})));

function qualityBadge(quality) {
  const star = '<svg data-icon="star"></svg>';
  return quality > 3 ? `${quality} ${star}` : star.repeat(quality);
}

function stockRow(quality) {
  return `<div data-grade="${quality}">
    <div><span><b>32,000</b></span><span>${qualityBadge(quality)}</span></div>
    <div><div><span>6,86 €</span></div></div>
  </div>`;
}

function contract(id, icon, quality, { sent, price = '$1.710' } = {}) {
  return `<div id="${id}" tabindex="0" aria-label="收货合同">
    <div>
      <div><img src="/static/images/${icon}.png" alt=""><span>${qualityBadge(quality)}</span></div>
      <a href="/zh-CN/company/0/Seller/" aria-hidden="true"><img></a>
      <div><a href="/zh-CN/company/0/Seller/">Seller</a><br>50,000 @ <b>${price}</b></div>
    </div>
    <div><div class="erbaczv1">
      ${sent ? `<div><span><time datetime="${sent}">8 days ago</time></span></div>` : ''}
      <b>$85,500</b></div><div>(20x) <button>ACCEPT</button></div></div>
  </div>`;
}

// JSDOM cannot measure CSS. Render just the synthetic cards in an isolated
// local browser with the real stylesheet, allowing the seller to shrink.
async function checkLayout(t, priced, missing) {
  const chrome = process.env.CHROME_BIN || [
    '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ].find(existsSync);
  if (!chrome) return t.skip('Set CHROME_BIN to run the layout test');
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  await mkdir(dist, { recursive: true });
  const dir = await mkdtemp(join(dist, 'contract-layout-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(dir)), await realpath(dist));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const css = await readFile(new URL('../src/warehouse.css', import.meta.url), 'utf8');
  const page = join(dir, 'cards.html');
  await writeFile(page, `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <style>
      ${css}
      body {font:16px sans-serif}
      main > div {display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-start}
      main > div > div:first-child {display:flex; align-items:flex-start}
      main > div > div:first-child > :not(:last-child) {width:56px}
      main > div > div:last-child {width:290px}
    </style>
    <main>${priced}${missing}</main><pre></pre>
    <script>
      const main = document.querySelector('main');
      const boxes = [];
      for (const card of main.children) {
        const info = card.firstElementChild;
        info.style.flex = info.lastElementChild.style.flex = '0 1 auto';
        const quote = card.querySelector('.scwv-contract-quote');
        const actions = card.lastElementChild;
        // Include a desktop card with 553px left after icons, actions and the scrollbar.
        for (const width of [1000, 955, 760]) {
          main.style.width = width + 'px';
          boxes.push([width, quote.offsetWidth, quote.offsetHeight, actions.offsetTop - info.offsetTop,
            quote.scrollWidth - quote.clientWidth,
            Math.max(...Array.from(quote.querySelectorAll('.scwv-icon-copy'), icon => icon.offsetWidth))]);
        }
      }
      document.querySelector('pre').textContent = JSON.stringify(boxes);
    </script>`);
  const { stdout } = await promisify(execFile)(chrome, [
    '--headless', '--disable-extensions', '--disable-background-networking', '--no-first-run',
    '--user-data-dir=' + join(dir, 'profile'), '--dump-dom', pathToFileURL(page).href,
  ], { windowsHide: true, timeout: 30_000 });
  const boxes = JSON.parse(stdout.match(/<pre>(.+)<\/pre>/)[1]);
  assert.equal(boxes.length, 6);
  for (const [width, used, height, wrap, overflow, icon] of boxes) {
    assert.ok(used >= width - 410 && height < (width >= 955 ? 90 : 130), JSON.stringify(boxes));
    assert.equal(wrap, 0);
    assert.equal(overflow, 0);
    assert.ok(icon >= 12);
  }
}

function deliver(listener, message, sender) {
  return new Promise(resolve => {
    if (listener(message, sender, resolve) !== true) resolve(undefined);
  });
}

test('all grades queue automatically, reopen from cache and refresh at UTC midnight', async t => {
  let now = Date.parse('2026-11-25T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const page = new JSDOM(`<!doctype html><main>
    <div id="stock"><div><b>Silicon</b><div><a href="/zh-CN/encyclopedia/0/resource/16/"><img></a></div></div>
      ${qualities.map(stockRow).join('')}
    </div>
    <aside id="contracts">${stockRow(5)}</aside>
  </main>`, {
    url: 'https://www.simcompanies.com/zh-CN/headquarters/warehouse/silicon',
    runScripts: 'outside-only',
  });
  const { window } = page;
  t.after(() => window.close());
  Object.defineProperty(window.document, 'visibilityState', { value: 'hidden' });
  const copiedPrices = [];
  let clipboardDenied = false;
  Object.defineProperty(window.navigator, 'clipboard', { value: {
    async writeText(value) {
      if (clipboardDenied) throw new window.DOMException('Clipboard denied', 'NotAllowedError');
      copiedPrices.push(value);
    },
  } });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new window.Event('close'));
  };

  const showToday = { today: true };
  const local = { discount: 0, quoteSettings: { quoteDays: 'yesterday', display: showToday } };
  const session = {};
  const changeListeners = [];
  let waitForRuleWrite;
  const api = values => ({
    async get(keys) {
      return Object.fromEntries([keys].flat().map(key => [key, structuredClone(values[key])]));
    },
    async set(changes) {
      if (values === local && changes.productRules) await waitForRuleWrite?.();
      const updated = Object.fromEntries(Object.entries(changes).map(([key, newValue]) =>
        [key, { oldValue: values[key], newValue }]));
      Object.assign(values, structuredClone(changes));
      for (const listener of changeListeners) listener(updated, values === local ? 'local' : 'session');
    },
    async remove(key) { delete values[key]; },
  });
  const storage = {
    local: api(local),
    session: api(session),
    onChanged: { addListener(listener) { changeListeners.push(listener); } },
  };
  const sender = {
    id: extensionId,
    url: window.location.href,
    frameId: 0,
    documentId: 'warehouse-document',
    tab: { id: 41, active: false },
  };
  let workerListener;
  let pageListener;
  let alarmListener;
  const scheduledAlarms = new Map();
  const midnightAlarm = 'warehouse-vwap:utc-midnight';
  const requests = [];
  let failPageRead = false;
  function sandSeries(timestamp) {
    return Response.json({ interval: '1d', candles: [
      [timestamp - 7 * 86_400, 1.6, 1.9, 1.6, 1.7, 200, 1.78125],
      [timestamp - 4 * 86_400, 1.6, 1.7, 1.6, 1.7, 200, 1.62],
      [timestamp - 86_400, 1.6, 1.7, 1.6, 1.7, 100, 1.65],
      [timestamp, 1.7, 1.8, 1.6, 1.7, 300, 1.7],
      [timestamp + 86_400, 1.8, 2.0, 1.7, 1.9, 100, 1.9],
    ] });
  }
  const oldChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = oldChrome; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    if (path.startsWith('/api/')) {
      assert.equal(url, 'https://www.simcompanies.com/api/v3/market-chart/test%3Atoken%3D/0/44/7/1d/');
      assert.equal(options.method, 'GET');
      assert.equal(options.credentials, 'include');
      requests.push({ time: now, path, background: true });
      return sandSeries(tradingDay(now).timestamp);
    }
    assert.ok(locales[path]);
    return Response.json(locales[path]);
  });
  globalThis.chrome = {
    storage,
    runtime: {
      id: extensionId,
      getURL: path => `chrome-extension://${extensionId}/${path}`,
      onMessage: { addListener(listener) { workerListener = listener; } },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
    },
    alarms: {
      async get(name) { return scheduledAlarms.get(name); },
      async create(name, { when, periodInMinutes }) {
        scheduledAlarms.set(name, { name, scheduledTime: when ?? now + periodInMinutes * 60_000 });
      },
      async clear(name) { scheduledAlarms.delete(name); },
      onAlarm: { addListener(listener) { alarmListener = listener; } },
    },
    tabs: {
      async query(query) {
        assert.deepEqual(query, { url: 'https://www.simcompanies.com/*', discarded: false });
        return [{ id: 41, url: window.location.href }, { id: 42, url: 'https://www.simcompanies.com/market/resource/16/chart/' }];
      },
      async sendMessage(tabId, message, options) {
        assert.equal(tabId, 41);
        if (message.type === 'warehouse-vwap:market' && options.documentId) {
          assert.equal(options.documentId, sender.documentId);
        } else {
          assert.equal(options.frameId, 0);
          if (message.type === 'warehouse-vwap:market') assert.equal(message.incoming, true);
        }
        return deliver(pageListener, message, { id: extensionId });
      },
    },
  };
  await import('../src/worker.js');
  window.chrome = {
    storage,
    i18n: { getUILanguage: () => 'zh-CN' },
    runtime: {
      id: extensionId,
      onMessage: { addListener(listener) { pageListener = listener; } },
      sendMessage: message => deliver(workerListener, message, sender),
    },
  };
  window.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  window.AbortSignal = AbortSignal;
  const midnight = tradingDay(now).nextDay;
  let finishRequest;
  window.fetch = async (path, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.redirect, 'manual');
    requests.push({ time: now, path });
    if (path === '/api/v3/market-chart-token/') return Response.json({ token: 'test:token=' });

    const chart = /^\/api\/v3\/market-chart\/test%3Atoken%3D\/0\/(16|44)\/(\d+)\/1d\/$/.exec(path);
    assert.ok(chart);
    const [, resource, grade] = chart;
    const quality = Number(grade);
    if (now === midnight) await new Promise(resolve => { finishRequest = resolve; });
    const { timestamp } = tradingDay(now === midnight ? now - 1 : now);
    if (resource === '44') {
      assert.ok([6, 7, 8].includes(quality));
      if (quality === 7 && failPageRead) {
        failPageRead = false;
        throw new TypeError('Failed to fetch');
      }
      return sandSeries(timestamp);
    }
    return Response.json({
      interval: '1d',
      candles: [
        [timestamp - 86_400, 7, 10, 6, 9, 100, 7 + quality / 10],
        [timestamp, 7, 10, 6, 9, 300, (now <= midnight ? 8 : 9) + quality / 10],
        ...(now === midnight ? [] : [[timestamp + 86_400, 7, 13, 6, 9, 10, 6 + quality / 10]]),
      ],
    });
  };

  let handle = 0;
  const timers = new Map();
  window.setTimeout = (callback, delay) => {
    timers.set(++handle, { callback, at: now + delay });
    return handle;
  };
  window.clearTimeout = id => timers.delete(id);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function advance(milliseconds) {
    now += milliseconds;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now && timers.delete(id)) timer.callback();
    }
    await settle();
  }
  const line = quality => window.document.querySelector(`#stock [data-grade="${quality}"] .scwv-quote`);
  const displayedDays = quality => [...line(quality).querySelectorAll('.scwv-daily-quote')];
  const productSummary = quality => line(quality).querySelector('.scwv-product-summary');
  const productDetails = quality => line(quality).querySelector('.scwv-product-details');
  const chart = quality => line(quality).querySelector('a');
  window.eval(settingsScript);
  window.eval(datesScript);
  window.eval(i18nScript);
  window.eval(productIconsScript);
  window.eval(marketRequestScript);
  window.eval(controls);
  await settle();

  assert.equal(scheduledAlarms.get(midnightAlarm).scheduledTime, midnight);
  assert.equal(requests.length, 1);
  const product = await deliver(pageListener, { type: 'warehouse-vwap:product' }, { id: extensionId });
  assert.equal(product.resource, 16);
  assert.match(line(0).textContent, /排队读取日线/);
  assert.match(line(12).textContent, /下次检查/);
  assert.equal(chart(12).getAttribute('href'), '/market/resource/16/chart/?realm=0&quality=12');
  assert.equal(window.document.querySelector('#contracts .scwv-quote'), null);
  for (const quality of qualities) {
    await advance(REQUEST_INTERVAL_MS);
    const price = (6 + quality / 10).toFixed(3);
    assert.equal(productSummary(quality).querySelector('.scwv-market-price').textContent, `VWAP $${price}`);
    assert.equal(productSummary(quality).dataset.sourceDate, '2026-11-25');
    assert.ok(productSummary(quality).querySelector('.scwv-provisional'));
    assert.equal(displayedDays(quality)[0].dataset.date, '2026-11-24');
    assert.equal(displayedDays(quality)[0].querySelector('.scwv-provisional'), null);
    assert.ok(line(quality).textContent.includes('2026-11-24 UTC'));
    assert.equal(chart(quality).getAttribute('href'), `/market/resource/16/chart/?realm=0&quality=${quality}`);
  }
  assert.equal(requests.length, 14);
  for (const quality of [5, 6]) {
    assert.equal(line(quality).querySelector('.scwv-details-toggle'), null);
    assert.equal(productDetails(quality).hidden, false);
    assert.equal(productSummary(quality).closest('[hidden]'), null);
  }
  assert.equal(productSummary(5).querySelector('.scwv-copy-price').textContent, '$6.500');
  assert.ok(requests.slice(1).every((request, index) => request.time - requests[index].time >= REQUEST_INTERVAL_MS));

  await storage.local.set({ discount: 5 });
  const summaryLine = productSummary(5).querySelector('.scwv-product-line');
  assert.match(summaryLine.textContent, /今天 2026-11-25 UTC.*暂定.*VWAP \$6\.500.*折后 \$6\.175/);
  assert.equal(summaryLine.querySelector('.scwv-quote-date').title, '2026-11-25 UTC');
  assert.equal(productSummary(5).querySelector('.scwv-product-header'), null);
  assert.deepEqual(Array.from(summaryLine.querySelectorAll('.scwv-price-label'), el => el.textContent.trim()),
    ['VWAP', '折后']);
  const actions = productSummary(5).querySelector('.scwv-summary-actions');
  assert.equal(actions.querySelectorAll('.scwv-icon[aria-hidden="true"]').length, 2);
  assert.match(actions.querySelector('.scwv-discount-trigger').getAttribute('aria-label'), /Q5.*下调 5%/);
  assert.equal(displayedDays(5).length, 1);
  await storage.local.set({ quoteSettings: { language: 'en', quoteDays: 'day-before', display: showToday } });
  await settle();
  assert.equal(line(5).lang, 'en');
  assert.match(line(5).textContent, /Day before yesterday 2026-11-23 UTC.*VWAP \$7\.500.*Discounted \$7\.125/i);
  assert.equal(displayedDays(5).length, 1);
  await storage.local.set({ quoteSettings: { language: 'auto', quoteDays: 'both', display: showToday } });
  await settle();
  assert.equal(line(5).lang, 'zh-CN');
  assert.match(productSummary(5).textContent, /VWAP \$6\.500.*折后 \$6\.175/);
  assert.match(displayedDays(5)[0].textContent, /昨天 2026-11-24 UTC.*VWAP \$8\.500.*折后 \$8\.075/);
  assert.match(displayedDays(5)[1].textContent, /前天 2026-11-23 UTC.*VWAP \$7\.500.*折后 \$7\.125/);
  assert.deepEqual(displayedDays(5).map(day => day.dataset.date), ['2026-11-24', '2026-11-23']);
  assert.equal(line(5).querySelectorAll('a').length, 1);
  assert.equal(chart(5).textContent, '日线');
  assert.equal(chart(5).parentElement.className, 'scwv-summary-actions');
  assert.ok(displayedDays(5)[0].querySelector('.scwv-detail-values .scwv-copy-price'));

  displayedDays(5)[0].querySelector('.scwv-copy-price').focus();
  await storage.local.set({ quoteSettings: { quoteDays: 'both' } });
  await settle();
  assert.equal(productSummary(5).dataset.sourceDate, '2026-11-24');
  assert.equal(productSummary(5).querySelector('.scwv-copy-price').textContent, '$8.075');
  assert.equal(window.document.activeElement, productSummary(5).querySelector('.scwv-copy-price'));
  const activePrice = window.document.activeElement;
  assert.equal(line(5).dataset.layout, 'inline');
  await storage.local.set({ quoteSettings: { quoteDays: 'both', display: { layout: 'stacked' } } });
  await settle();
  assert.equal(line(5).dataset.layout, 'stacked');
  assert.equal(window.document.activeElement, activePrice);
  await storage.local.set({ quoteSettings: { quoteDays: 'both', display: { layout: 'inline' } } });
  await settle();
  assert.equal(line(5).dataset.layout, 'inline');
  assert.equal(window.document.activeElement, activePrice);
  assert.deepEqual(displayedDays(5).map(day => day.dataset.date), ['2026-11-23']);
  assert.equal(line(5).querySelector('.scwv-provisional'), null);
  assert.ok(chart(5));
  assert.ok(productSummary(5).querySelector('.scwv-discount-trigger'));

  await storage.local.set({ quoteSettings: { quoteDays: 'day-before' } });
  await settle();
  assert.equal(productSummary(5).dataset.sourceDate, '2026-11-23');
  assert.equal(productSummary(5).querySelector('.scwv-copy-price').textContent, '$7.125');
  assert.equal(productDetails(5), null);

  await storage.local.set({ quoteSettings: {
    quoteDays: 'both', display: { ...showToday, chartLink: false },
  } });
  assert.equal(line(5).querySelector('a'), null);
  assert.equal(requests.length, 14);

  await storage.local.set({ quoteSettings: { quoteDays: 'day-before', display: showToday } });
  const rules = { 16: { discount: 10, days: 3, qualities: { 5: { discount: 0 }, 6: { quoteDays: 'yesterday' } } } };
  await storage.local.set({ productRules: rules });
  await settle();
  assert.match(productSummary(5).textContent, /VWAP \$6\.500.*折后 \$6\.500/);
  assert.match(displayedDays(5)[1].textContent, /前天 2026-11-23 UTC.*VWAP \$7\.500.*折后 \$7\.500/);
  assert.match(productSummary(6).textContent, /VWAP \$6\.600.*折后 \$5\.940/);
  assert.equal(displayedDays(6).length, 1);
  assert.match(productSummary(7).textContent, /VWAP \$6\.700.*折后 \$6\.030/);
  assert.match(displayedDays(7)[1].textContent, /前天 2026-11-23 UTC.*VWAP \$7\.700.*折后 \$6\.930/);
  assert.equal(requests.length, 14);

  const button = quality => line(quality).querySelector('.scwv-discount-trigger');
  assert.equal(line(5).querySelectorAll('.scwv-discount-trigger').length, 1);
  assert.equal(button(5).textContent, '0%');
  assert.equal(button(6).textContent, '−10%');
  const gameClick = t.mock.fn();
  const gameKey = t.mock.fn();
  line(5).parentElement.addEventListener('click', gameClick);
  line(5).parentElement.addEventListener('keydown', gameKey);
  line(5).parentElement.addEventListener('keyup', gameKey);
  const copyFrom = (day, value) => {
    const copy = day.querySelector('.scwv-copy-price');
    assert.equal(copy.type, 'button');
    assert.equal(copy.textContent, value);
    copy.click();
    return copy;
  };
  const todayCopy = copyFrom(productSummary(5), '$6.500');
  assert.equal(todayCopy.getAttribute('aria-label'), '复制折后价 $6.500');
  for (const type of ['keydown', 'keyup']) {
    for (const key of ['Enter', ' ']) {
      assert.equal(todayCopy.dispatchEvent(new window.KeyboardEvent(type, {
        key, bubbles: true, cancelable: true,
      })), true);
    }
  }
  assert.equal(gameKey.mock.callCount(), 0);
  copyFrom(displayedDays(5)[1], '$7.500');
  await settle();
  assert.deepEqual(copiedPrices, ['6.500', '7.500']);
  assert.ok(todayCopy.querySelector('.scwv-icon-copy[aria-hidden="true"]'));
  assert.equal(todayCopy.dataset.copied, 'true');
  assert.equal(displayedDays(5)[1].querySelector('output').textContent, '已复制');
  clipboardDenied = true;
  copyFrom(productSummary(5), '$6.500');
  await settle();
  assert.equal(productSummary(5).querySelector('output').textContent, '复制失败');
  assert.equal(todayCopy.dataset.copied, 'false');
  assert.deepEqual(copiedPrices, ['6.500', '7.500']);
  clipboardDenied = false;
  assert.equal(gameClick.mock.callCount(), 0);
  button(5).click();
  assert.equal(gameClick.mock.callCount(), 0);
  const editor = window.document.querySelector('.scwv-discount-editor');
  const fields = [...editor.querySelectorAll('input')];
  assert.equal(fields.length, 14);
  assert.equal(editor.querySelector('.scwv-selected-grade input'), fields[6]);
  assert.equal(window.document.activeElement, fields[6]);
  assert.equal(fields[0].value, '10');
  assert.equal(fields[6].value, '0');
  assert.equal(fields[7].placeholder, '10');
  fields[0].value = '8';
  fields[0].dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(fields[7].placeholder, '8');
  fields[6].value = '';
  fields[7].value = '0';
  const form = editor.querySelector('form');
  const notice = form.querySelector('output');
  const writes = [];
  waitForRuleWrite = () => new Promise((resolve, reject) => writes.push({ resolve, reject }));
  form.requestSubmit();
  assert.equal(form.getAttribute('aria-busy'), 'true');
  assert.ok(fields.every(field => field.disabled));
  assert.equal(notice.textContent, '正在保存…');
  assert.equal(editor.dispatchEvent(new window.Event('cancel', { cancelable: true })), false);
  form.requestSubmit();
  await settle();
  assert.equal(writes.length, 1);
  writes[0].reject(new Error('Storage write failed'));
  await settle();
  assert.equal(notice.textContent, '保存失败');
  assert.equal(form.hasAttribute('aria-busy'), false);
  assert.ok(fields.every(field => !field.disabled));
  assert.equal(fields[0].value, '8');
  assert.equal(fields[6].value, '');
  assert.equal(fields[7].value, '0');
  assert.deepEqual(local.productRules, rules);

  fields[0].value = '7.5';
  form.requestSubmit();
  await settle();
  assert.equal(writes.length, 2);
  writes[1].resolve();
  await settle();
  waitForRuleWrite = undefined;
  assert.equal(editor.isConnected, false);
  assert.equal(productSummary(5).querySelector('.scwv-copy-price').textContent, '$6.013');
  assert.equal(button(5).textContent, '−7.5%');
  assert.equal(productSummary(6).querySelector('.scwv-copy-price').textContent, '$6.600');
  assert.equal(button(6).textContent, '0%');
  assert.equal(productDetails(5).hidden, false);
  assert.deepEqual(local.productRules, { 16: {
    discount: 7.5, days: 3, qualities: { 6: { quoteDays: 'yesterday', discount: 0 } },
  } });
  const focusedCopy = displayedDays(5)[0].querySelector('.scwv-copy-price');
  focusedCopy.focus();
  await storage.local.set({ quoteSettings: {
    language: 'fr', display: { ...showToday, localizedNumbers: true, precision: 4 },
  } });
  await settle();
  assert.equal(focusedCopy.isConnected, false);
  assert.equal(window.document.activeElement, displayedDays(5)[0].querySelector('.scwv-copy-price'));
  const localized = new Intl.NumberFormat('fr', {
    style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol',
    maximumFractionDigits: 4, minimumFractionDigits: 4,
  }).format(6.0125);
  copyFrom(productSummary(5), localized);
  await settle();
  assert.equal(copiedPrices.at(-1), '6.0125');
  assert.equal(gameClick.mock.callCount(), 0);
  await storage.local.set({ quoteSettings: { display: showToday } });
  await settle();
  assert.equal(requests.length, 14);

  const stockLine = line(5).parentElement;
  const badge = stockLine.children[1];
  badge.textContent = '?';
  await settle();
  await advance(80);
  assert.ok(stockLine.isConnected);
  assert.equal(line(5), null);
  assert.ok(line(6));
  badge.innerHTML = qualityBadge(5);
  await settle();
  await advance(80);
  assert.ok(line(5).querySelector('.scwv-copy-price'));
  assert.equal(requests.length, 14);

  const reopen = async () => {
    window.history.pushState({}, '', '/zh-CN/headquarters/warehouse');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    assert.equal(line(5), null);
    window.history.pushState({}, '', '/zh-CN/headquarters/warehouse/silicon');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    await settle();
  };
  await reopen();
  assert.match(productSummary(5).textContent, /2026-11-25 UTC.*VWAP \$6\.500/);
  assert.match(displayedDays(5)[1].textContent, /前天 2026-11-23 UTC.*VWAP \$7\.500/);
  assert.equal(productSummary(5).querySelector('.scwv-price-label').textContent.trim(), 'VWAP');
  assert.equal(requests.length, 14);

  await storage.local.set({ quoteSettings: { display: { ...showToday, date: false, vwap: false } } });
  assert.match(productSummary(5).textContent, /今天.*折后/);
  assert.equal(productSummary(5).querySelector('.scwv-price-label').textContent.trim(), '折后');
  assert.match(displayedDays(5)[1].textContent, /前天 折后/);
  assert.equal(line(5).querySelector('.scwv-market-price'), null);
  assert.doesNotMatch(line(5).textContent, /UTC/);
  await storage.local.set({ quoteSettings: { quoteDays: 'day-before', display: { ...showToday, discounted: false } } });
  await settle();
  assert.equal(productSummary(5).dataset.sourceDate, '2026-11-25');
  assert.equal(line(5).querySelector('.scwv-copy-price, .scwv-discount-trigger, .scwv-details-toggle'), null);
  assert.deepEqual(displayedDays(5).map(day => day.dataset.date), ['2026-11-24', '2026-11-23']);
  assert.match(displayedDays(5)[1].textContent, /前天 2026-11-23 UTC.*VWAP \$7\.500/);
  assert.equal(chart(5).textContent, '日线');
  assert.equal(chart(5).closest('.scwv-product-summary'), productSummary(5));
  await storage.local.set({ quoteSettings: { display: showToday } });
  now = midnight;
  alarmListener(scheduledAlarms.get(midnightAlarm));
  await settle();
  assert.equal(scheduledAlarms.get(midnightAlarm).scheduledTime, tradingDay(now).nextDay);
  assert.equal(requests.length, 15);
  assert.equal(requests.at(-1).time, midnight);
  assert.equal(displayedDays(5)[0].dataset.state, 'queued');
  assert.equal(displayedDays(5).length, 2);
  assert.equal(productSummary(5).dataset.sourceDate, '2026-11-26');
  assert.equal(productSummary(6).dataset.sourceDate, '2026-11-26');
  assert.equal(productSummary(5).querySelector('.scwv-copy-price'), null);
  assert.equal(productSummary(6).querySelector('.scwv-copy-price'), null);
  assert.equal(displayedDays(6)[0].dataset.state, 'queued');
  assert.ok(Object.values(local.quoteCache.entries).every(({ daily }) => !Object.hasOwn(daily, '2026-11-23')));

  finishRequest();
  await settle();
  assert.match(displayedDays(0)[0].textContent, /昨天 2026-11-25 UTC.*日线暂缺/);
  assert.equal(productSummary(0).querySelector('.scwv-market-price'), null);
  assert.equal(displayedDays(0)[0].dataset.state, 'missing');
  await reopen();
  assert.equal(productSummary(5).querySelector('.scwv-market-price'), null);
  assert.equal(requests.length, 15);

  await advance(REQUEST_INTERVAL_MS);
  assert.match(displayedDays(1)[0].textContent, /昨天 2026-11-25 UTC.*VWAP \$9\.100.*折后 \$8\.418/);
  assert.match(displayedDays(1)[1].textContent, /前天 2026-11-24 UTC.*VWAP \$8\.100/);
  assert.match(productSummary(1).textContent, /今天 2026-11-26 UTC.*暂定.*VWAP \$6\.100.*折后 \$5\.643/);
  assert.equal(requests.length, 16);

  window.document.querySelector('#stock a').href = '/zh-CN/encyclopedia/1/resource/16/';
  await settle();
  await advance(80);
  assert.match(line(5).textContent, /排队读取日线/);
  assert.doesNotMatch(line(5).textContent, /\$8\.500/);
  assert.equal(requests.length, 16);

  await t.test('uncached incoming offers use the sent day after a connection failure even without stock', async () => {
    const { date, previousDate, timestamp } = tradingDay(now);
    const sent = new Date((timestamp - 7 * 86_400) * 1000).toISOString();
    const later = new Date((timestamp - 4 * 86_400) * 1000).toISOString();
    const q6 = { daily: {
      [date]: { status: 'price', vwap: 1.458, volume: 100, source: 'native' },
      [previousDate]: { status: 'price', vwap: 1.452, volume: 100, source: 'native' },
    } };
    await storage.local.set({
      quoteSettings: { scope: 'detail', quoteDays: 'both', display: { today: true } },
      productRules: { 44: { qualities: { 7: { discount: 10 } } } },
      warehouseStock: { realms: { 0: { realm: 0, products: [{ resource: 44, qualities: [6] }] } } },
      quoteCache: { ...local.quoteCache, entries: { ...local.quoteCache.entries, '0/44/6': q6 } },
    });
    const main = window.document.querySelector('main');
    const quote = id => main.querySelector(`#${id} .scwv-contract-quote`);
    main.innerHTML = contract('sand-q6', sandIcon, 6, { sent: `${date}T12:00:00Z` });
    window.history.pushState({}, '', incomingRoute);
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    await settle();
    assert.match(quote('sand-q6').textContent, /发出日 2026-11-25 UTC 市价 VWAP \$1\.458/);

    main.insertAdjacentHTML('beforeend', contract('sand-q7', sandIcon, 7, { sent }) +
      contract('another-q7', sandIcon, 7, { sent: later }));
    await settle();
    await advance(80);
    assert.match(quote('sand-q7').textContent, /排队读取日线.*下次检查/);
    assert.equal(requests.length, 16);

    const nextRead = requests.at(-1).time + REQUEST_INTERVAL_MS;
    failPageRead = true;
    await advance(nextRead - now);
    assert.equal(requests.length, 17);
    const path = '/api/v3/market-chart/test%3Atoken%3D/0/44/7/1d/';
    assert.deepEqual(requests.at(-1), { time: nextRead, path });
    assert.match(quote('sand-q7').textContent, /网络连接失败.*下次检查/);
    await advance(REQUEST_INTERVAL_MS - 1);
    assert.equal(requests.length, 17);
    await advance(1);
    assert.deepEqual(requests.at(-1), { time: nextRead + REQUEST_INTERVAL_MS, path, background: true });
    assert.match(quote('sand-q7').textContent, /发出日 2026-11-18 UTC 市价 VWAP \$1\.781.*比市价低 4%（9\.6 折）.*折后价 \$1\.603/);
    assert.equal(quote('sand-q7').querySelector('.scwv-daily-quote').dataset.date, sent.slice(0, 10));
    assert.match(quote('another-q7').textContent, /发出日 2026-11-21 UTC 市价 VWAP \$1\.620.*比市价高 5\.56%/);
    assert.equal(quote('another-q7').querySelector('.scwv-daily-quote').dataset.date, later.slice(0, 10));
    assert.equal(local.quoteCache.entries['0/44/7'].daily[date].vwap, 1.7);
    assert.equal(local.quoteCache.entries['0/44/7'].daily[previousDate].vwap, 1.65);
    assert.deepEqual(local.warehouseStock.realms[0].products, [{ resource: 44, qualities: [6] }]);
    copyFrom(quote('sand-q7').querySelector('.scwv-contract-summary-line'), '$1.710');
    await settle();
    assert.equal(copiedPrices.at(-1), '1.710');

    await advance(REQUEST_INTERVAL_MS);
    assert.equal(requests.length, 19);
    assert.equal(requests.at(-1).path, '/api/v3/market-chart/test%3Atoken%3D/0/44/6/1d/');

    // Another tab reserved the slot but navigated away before the read.
    // Releasing it updates only the request limit, with no new quote to observe.
    const previousLimit = local.nextRequestAt;
    await storage.local.set({ nextRequestAt: now + REQUEST_INTERVAL_MS + 5000 });
    main.insertAdjacentHTML('beforeend', contract('sand-q8', sandIcon, 8, { sent: `${date}T12:00:00Z` }));
    await settle();
    await advance(80);
    assert.match(quote('sand-q8').textContent, /排队读取日线.*下次检查/);
    assert.equal(requests.length, 19);

    await advance(previousLimit - now);
    assert.equal(requests.length, 19);
    await storage.local.set({ nextRequestAt: previousLimit });
    await settle();
    assert.equal(requests.length, 20);
    assert.deepEqual(requests.at(-1), { time: now, path: '/api/v3/market-chart/test%3Atoken%3D/0/44/8/1d/' });
    assert.match(quote('sand-q8').textContent, /发出日 2026-11-25 UTC 市价 VWAP \$1\.700/);
  });
});

test('native messages tolerate an invalidated extension context in an open tab', async t => {
  const { window } = new JSDOM('<!doctype html>', {
    url: 'https://www.simcompanies.com/market/resource/16/chart/',
    runScripts: 'outside-only',
  });
  t.after(() => window.close());
  const errors = [];
  window.addEventListener('error', event => {
    errors.push(event.message);
    event.preventDefault();
  });
  const forwarded = [];
  const runtime = {
    id: extensionId,
    onMessage: { addListener() {} },
    async sendMessage({ type }) { forwarded.push(type); },
  };
  window.chrome = {
    runtime,
    i18n: { getUILanguage: () => 'en' },
    storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } },
  };
  for (const script of [settingsScript, datesScript, i18nScript, productIconsScript, marketRequestScript, controls]) {
    window.eval(script);
  }
  function postNativeMessages() {
    for (const data of [
      { type: 'scwv:native-inventory', realm: 0, products: [{ resource: 16, qualities: [5] }] },
      { type: 'scwv:native-daily-chart', realm: 0, resource: 16, quality: 5, data: { interval: '1d', candles: [] } },
    ]) {
      window.dispatchEvent(new window.MessageEvent('message', { source: window, origin: window.location.origin, data }));
    }
  }
  postNativeMessages();
  assert.deepEqual(forwarded, ['warehouse-vwap:inventory', 'warehouse-vwap:native-chart']);

  const sendMessage = runtime.sendMessage;
  runtime.sendMessage = async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); };
  postNativeMessages();
  await new Promise(resolve => setImmediate(resolve));
  runtime.sendMessage = sendMessage;
  postNativeMessages();
  assert.deepEqual(forwarded.slice(2), ['warehouse-vwap:inventory', 'warehouse-vwap:native-chart']);

  let staleSends = 0;
  runtime.sendMessage = () => {
    staleSends += 1;
    throw new Error('Extension context invalidated.');
  };
  postNativeMessages();
  postNativeMessages();
  window.chrome.runtime = undefined;
  postNativeMessages();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(staleSends, 1);
  assert.deepEqual(errors, []);
});

test('warehouse overview only shows today when enabled and drops provisional prices at UTC rollover', async t => {
  let now = Date.parse('2026-11-29T12:00:00Z');
  const { date, previousDate, todayDate, nextDay } = tradingDay(now);
  const { window } = new JSDOM('<!doctype html><main class="e14va4ca7"></main>', {
    url: 'https://www.simcompanies.com/headquarters/warehouse/',
    runScripts: 'outside-only',
  });
  t.after(() => window.close());
  window.Date.now = () => now;
  const product = { resource: 16, qualities: [5, 6] };
  const prices = (quality, entries) => entries.map(([date, vwap, provisional]) => ({
    resource: 16, quality, date, status: 'price', vwap, provisional,
  }));
  const snapshot = { date, quotes: [
    ...prices(5, [[todayDate, 2, true], [date, 8.5], [previousDate, 8.2]]),
    ...prices(6, [[date, 8.6], [previousDate, 8.3]]),
  ] };
  const messages = [];
  let storageChanged;
  window.chrome = {
    storage: {
      local: { get: async () => ({ quoteSettings: { quoteDays: 'both', autoFetch: false } }) },
      onChanged: { addListener(listener) { storageChanged = listener; } },
    },
    i18n: { getUILanguage: () => 'en' },
    runtime: {
      id: extensionId,
      onMessage: { addListener() {} },
      async sendMessage(message) {
        if (message.type === 'warehouse-vwap:locale') {
          return Object.fromEntries(Object.entries(locales['/_locales/en/messages.json'])
            .map(([key, entry]) => [key, entry.message]));
        }
        messages.push(message);
        if (message.type === 'warehouse-vwap:quotes') return snapshot;
      },
    },
  };
  for (const script of [settingsScript, datesScript, i18nScript, productIconsScript, marketRequestScript, controls]) {
    window.eval(script);
  }
  window.dispatchEvent(new window.MessageEvent('message', {
    source: window, origin: window.location.origin,
    data: { type: 'scwv:native-inventory', realm: 0, products: [product] },
  }));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(messages.find(message => message.type === 'warehouse-vwap:quotes').includeToday, false);
  const overview = window.document.querySelector('.scwv-overview');
  const rows = quality => [...overview.querySelectorAll(`[data-quality="${quality}"] .scwv-daily-quote`)];
  assert.match(overview.querySelector('summary').textContent, /historical quotes ready for 2\/2 in-stock qualities/);
  assert.deepEqual(rows(5).map(row => row.dataset.date), [date, previousDate]);

  function changeDays(quoteDays, today) {
    storageChanged({ quoteSettings: { newValue: { quoteDays, autoFetch: false, display: { today } } } }, 'local');
  }
  changeDays('both', true);
  await settle();
  assert.equal(messages.filter(message => message.type === 'warehouse-vwap:quotes').at(-1).includeToday, true);
  assert.deepEqual(rows(5).map(row => row.dataset.date), [todayDate, date, previousDate]);
  assert.match(rows(5)[0].textContent, /Today’s VWAP \$2\.000.*Provisional/);
  assert.equal(rows(5)[1].querySelector('.scwv-provisional'), null);
  assert.match(rows(6)[0].textContent, /No intraday quote yet/);
  assert.equal(rows(6)[0].querySelector('.scwv-copy-price'), null);

  changeDays('day-before', true);
  assert.deepEqual(rows(5).map(row => row.dataset.date), [todayDate, previousDate]);
  now = nextDay;
  changeDays('both', true);
  assert.deepEqual(rows(5).map(row => row.dataset.date), ['2026-11-30', todayDate, date]);
  assert.equal(rows(5)[0].querySelector('.scwv-copy-price'), null);
  assert.equal(rows(5)[1].querySelector('.scwv-market-price, .scwv-provisional'), null);
  assert.match(rows(5)[2].textContent, /\$8\.500/);
  changeDays('day-before', false);
  await settle();
  assert.deepEqual(rows(5).map(row => row.dataset.date), [date]);
  assert.equal(messages.filter(message => message.type === 'warehouse-vwap:quotes').at(-1).includeToday, false);
});

test('a detached warehouse tab removes its dialog and ignores a pending save reply', async t => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  const { date } = tradingDay(now);
  const { window } = new JSDOM(`<!doctype html><main id="stock">
    <div><b>Silicon</b><div><a href="/encyclopedia/0/resource/16/"><img></a></div></div>
    ${stockRow(5)}
    <button id="game-action">Game action</button>
  </main>`, { url: 'https://www.simcompanies.com/headquarters/warehouse/silicon', runScripts: 'outside-only' });
  t.after(() => window.close());
  window.Date.now = () => now;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  const local = {
    quoteSettings: { autoFetch: false },
    quoteCache: { format: 5, date, entries: {
      '0/16/5': { daily: { [date]: { status: 'price', vwap: 8.5, volume: 100, source: 'native' } } },
    } },
  };
  const store = { get: async () => structuredClone(local) };
  const service = createQuoteService({ local: store, session: { get: async () => ({}) }, clock: () => now });
  let finishSave;
  window.chrome = {
    storage: { local: store, onChanged: { addListener() {} } },
    i18n: { getUILanguage: () => 'en' },
    runtime: {
      id: extensionId,
      onMessage: { addListener() {} },
      async sendMessage(message) {
        if (message.type === 'warehouse-vwap:locale') {
          return Object.fromEntries(Object.entries(locales['/_locales/en/messages.json'])
            .map(([key, entry]) => [key, entry.message]));
        }
        if (message.type === 'warehouse-vwap:discounts') {
          return new Promise(resolve => { finishSave = resolve; });
        }
        return service.getQuotes(message);
      },
    },
  };
  for (const script of [settingsScript, datesScript, i18nScript, productIconsScript, marketRequestScript, controls]) {
    window.eval(script);
  }
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const { document } = window;
  assert.match(document.querySelector('.scwv-quote').textContent, /\$8\.500/);
  document.querySelector('.scwv-discount-trigger').click();
  const dialog = document.querySelector('.scwv-discount-editor[open]');
  dialog.querySelector('input').value = '9';
  dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(typeof finishSave, 'function');

  window.chrome.runtime = undefined;
  dialog.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(document.querySelector('.scwv-discount-editor'), null);
  assert.equal(document.querySelector('.scwv-quote'), null);
  assert.equal(document.querySelector('#game-action').textContent, 'Game action');

  finishSave(false);
  await settle();
  assert.equal(dialog.querySelector('output').textContent, 'Saving…');
  assert.equal(document.querySelector('.scwv-quote'), null);
});

test('incoming offers show cached quotes for their own realm, product, and grade', async t => {
  let now = Date.parse('2026-11-29T12:00:00Z');
  const { date, previousDate, todayDate } = tradingDay(now);
  const sent = `${date}T12:00:00Z`;
  const { window } = new JSDOM(`<!doctype html><main>
    ${contract('sand-q7', sandIcon, 7, { sent })}
    ${contract('another-q7', sandIcon, 7, { sent: '2026-11-28T02:00:00+08:00' })
      .replace('erbaczv1', 'new-total').replace('.png', '.png?v=9#image')}
    ${contract('ambiguous', sandIcon, 7, { sent })
      .replace('<div>(20x)', '<div class="erbaczv1"><b>$123</b></div><div>(20x)')}
    ${contract('sent-today', sandIcon, 7, { sent: '2026-11-29T01:00:00Z' })}
    ${contract('sand-q0', sandIcon, 0, { sent, price: '$1.200' })}
    ${contract('silicon-q5', 'resources/silicon', 5, { sent })}
    ${contract('unknown-date', sandIcon, 7)}
    <div id="summary"><img src="/static/images/${sandIcon}.png"><span>${qualityBadge(7)}</span></div>
  </main>`, { url: `https://www.simcompanies.com${incomingRoute}`, runScripts: 'outside-only' });
  t.after(() => window.close());
  window.Date.now = () => now;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };

  const price = vwap => ({ status: 'price', vwap, volume: 100, source: 'native' });
  const entries = {
    '0/44/7': { daily: { [date]: price(1.8), [previousDate]: price(1.5) } },
    '0/44/0': { daily: { [date]: price(1.2) } },
    '1/44/7': { daily: { [date]: price(2.2) } },
  };
  const local = {
    quoteSettings: { autoFetch: false, language: 'zh-CN', quoteDays: 'both' },
    productRules: { 44: { discount: 5, qualities: { 7: { discount: 10 } } } },
    quoteCache: { format: 5, date, entries },
  };
  const store = { get: async () => structuredClone(local) };
  let intradayQuotes;
  const session = { get: async () => structuredClone({ intradayQuotes }) };
  const service = createQuoteService({ local: store, session, clock: () => now });
  const messages = [];
  let storageChanged;
  window.chrome = {
    storage: { local: store, onChanged: { addListener(listener) { storageChanged = listener; } } },
    i18n: { getUILanguage: () => 'zh-CN' },
    runtime: {
      id: extensionId,
      onMessage: { addListener() {} },
      async sendMessage(message) {
        if (message.type === 'warehouse-vwap:locale') {
          return Object.fromEntries(Object.entries(locales['/_locales/zh_CN/messages.json'])
            .map(([key, entry]) => [key, entry.message]));
        }
        messages.push(structuredClone(message));
        return service.getQuotes(message);
      },
    },
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const redraw = () => new Promise(resolve => setTimeout(resolve, 120));
  const quote = id => window.document.querySelector(`#${id} .scwv-contract-quote`);
  const dayRows = id => Array.from(quote(id).querySelectorAll('.scwv-daily-quote'));
  const summary = id => quote(id).querySelector('.scwv-contract-summary-line');
  const panel = id => quote(id).querySelector('.scwv-contract-details');
  const toggle = id => summary(id).querySelector('.scwv-contract-details-toggle');
  for (const script of [settingsScript, datesScript, i18nScript, productIconsScript, marketRequestScript, controls]) {
    window.eval(script);
  }
  await settle();

  assert.deepEqual(messages[0].products, [{ resource: 16, qualities: [5] }, { resource: 44, qualities: [0, 7] }]);
  const sandDates = messages[0].contracts.filter(({ resource, quality }) => resource === 44 && quality === 7);
  assert.deepEqual(sandDates.map(({ date }) => date).sort(), [previousDate, date, todayDate]);
  assert.equal(messages[0].contracts.some(target => target.quality === 0 && target.date === todayDate), false);
  assert.equal(summary('sand-q7').dataset.sourceDate, date);
  assert.match(summary('sand-q7').textContent, /昨天.*折后价 \$1\.620.*合同高 5\.56%/);
  assert.equal(summary('sand-q7').querySelector('.scwv-provisional'), null);
  assert.deepEqual(dayRows('sand-q7').map(row => row.dataset.kind), ['contractDay', 'dayBefore']);
  assert.equal(dayRows('sent-today')[0].dataset.state, 'await-close');
  assert.equal(dayRows('sent-today')[0].dataset.date, todayDate);
  assert.equal(quote('ambiguous'), null);
  assert.equal(dayRows('another-q7')[0].dataset.date, previousDate);

  const pricedCard = window.document.getElementById('sand-q7').outerHTML;
  const original = entries['0/44/7'];
  async function replaceQ7(entry) {
    const oldValue = structuredClone(local.quoteCache);
    entries['0/44/7'] = entry;
    storageChanged({ quoteCache: { oldValue, newValue: local.quoteCache } }, 'local');
    await settle();
  }
  for (const daily of [{}, { [date]: { status: 'no-trades', volume: 0, source: 'native' } }]) {
    await replaceQ7({ daily: { ...daily, [previousDate]: price(1.5) }, missing: { [date]: null } });
    assert.equal(summary('sand-q7').dataset.state, daily[date] ? 'no-trades' : 'missing');
    assert.equal(summary('sand-q7').dataset.sourceDate, date);
    assert.equal(summary('sand-q7').querySelector('.scwv-copy-price, .scwv-comparison'), null);
    const prior = quote('sand-q7').querySelector('.scwv-contract-alternate');
    assert.equal(prior.dataset.date, previousDate);
    assert.equal(prior.closest('[hidden]'), null);
    assert.match(prior.textContent, /前天.*市价 VWAP \$1\.500.*折后价 \$1\.350/);
    assert.equal(prior.querySelectorAll('.scwv-copy-price').length, 1);
    if (!daily[date]) {
      const missingCard = window.document.getElementById('another-q7').outerHTML;
      await t.test('short seller names keep both quotes wide and actions on the same line',
        subtest => checkLayout(subtest, pricedCard, missingCard));
    }
    toggle('sand-q7').click();
    assert.deepEqual(dayRows('sand-q7').map(row => row.dataset.kind), ['contractDay', 'dayBefore']);
    toggle('sand-q7').click();
    await replaceQ7(original);
    assert.equal(quote('sand-q7').querySelector('.scwv-contract-alternate'), null);
    assert.equal(summary('sand-q7').dataset.state, 'price');
  }

  const send = window.chrome.runtime.sendMessage;
  const schedule = t.mock.method(window, 'setTimeout');
  window.chrome.runtime.sendMessage = async () => null;
  window.dispatchEvent(new window.Event('pageshow'));
  await settle();
  assert.match(summary('silicon-q5').textContent, /仓库报价未连接/);
  const reconnect = schedule.mock.calls.find(call => call.arguments[1] === 5000);
  assert.ok(reconnect);
  reconnect.arguments[0]();
  await settle();
  assert.ok(schedule.mock.calls.some(call => call.arguments[1] === 25000));
  window.chrome.runtime.sendMessage = send;
  window.dispatchEvent(new window.Event('online'));
  await settle();
  assert.match(summary('silicon-q5').textContent, /暂无日线缓存/);
  schedule.mock.restore();

  function changeDays(quoteDays, today = false) {
    local.quoteSettings = { ...local.quoteSettings, quoteDays, display: { today } };
    storageChanged({ quoteSettings: { newValue: local.quoteSettings } }, 'local');
  }
  changeDays('day-before');
  await settle();
  assert.equal(summary('sand-q7').dataset.sourceDate, previousDate);
  assert.match(summary('sand-q7').textContent, /前天.*折后价 \$1\.350.*合同高 26\.67%/);
  assert.deepEqual(dayRows('sand-q7').map(row => row.dataset.kind), ['contractDay']);

  summary('sand-q7').querySelector('.scwv-copy-price').focus();
  changeDays('both', true);
  await settle();
  assert.ok(messages.at(-1).contracts.some(target => target.quality === 0 && target.date === todayDate));
  assert.equal(window.document.activeElement, toggle('sand-q7'));
  assert.equal(summary('sand-q7').dataset.sourceDate, todayDate);
  assert.match(summary('sand-q7').textContent, /今日盘中参考价.*2026-11-29 UTC.*暂无今日报价/);
  assert.equal(summary('sand-q7').querySelector('.scwv-copy-price, .scwv-comparison, .scwv-provisional'), null);
  assert.equal(dayRows('sent-today')[0].dataset.state, 'await-close');
  assert.equal(dayRows('sent-today')[0].dataset.date, todayDate);

  intradayQuotes = { date: todayDate, entries: {
    '0/44/7': { quote: price(2), checkedAt: now },
    '0/44/0': { quote: { status: 'no-trades', volume: 0, source: 'native' }, checkedAt: now },
    '1/44/7': { quote: price(2.5), checkedAt: now },
  } };
  window.dispatchEvent(new window.Event('pageshow'));
  await settle();
  assert.match(summary('sand-q7').textContent, /今日盘中参考价.*折后价 \$1\.800.*合同低 5%/);
  assert.match(summary('sand-q7').textContent, /2026-11-29 UTC.*市价 VWAP \$2\.000.*折后价 \$1\.800.*暂定.*下调 10%/);
  assert.equal(summary('sand-q7').querySelector('.scwv-day .scwv-quote-date').title, '基准日 2026-11-29 UTC');
  assert.equal(summary('sand-q7').querySelector('.scwv-comparison').dataset.direction, 'below');
  assert.doesNotMatch(summary('sand-q7').textContent, /发出日|前天/);
  assert.equal(panel('sand-q7').hidden, true);
  assert.equal(toggle('sand-q7').getAttribute('aria-controls'), panel('sand-q7').id);
  assert.equal(toggle('sand-q7').getAttribute('aria-expanded'), 'false');
  const parentClick = t.mock.fn();
  quote('sand-q7').parentElement.addEventListener('click', parentClick);
  toggle('sand-q7').click();
  assert.equal(parentClick.mock.callCount(), 0);
  assert.equal(panel('sand-q7').hidden, false);
  assert.equal(toggle('sand-q7').getAttribute('aria-expanded'), 'true');
  assert.equal(panel('another-q7').hidden, true);
  assert.match(dayRows('sand-q7')[0].textContent, /发出日 2026-11-28 UTC 市价 VWAP \$1\.800.*比市价低 5%（9\.5 折）.*折后价 \$1\.620/);
  assert.deepEqual(dayRows('sand-q7').map(row => row.dataset.date), [date, date, previousDate]);
  assert.deepEqual(dayRows('sand-q7').map(row => row.querySelector('.scwv-quote-period').textContent.trim()),
    ['发出日', '昨天', '前天']);
  assert.match(dayRows('sand-q7')[1].textContent, /昨天 2026-11-28 UTC 市价 VWAP \$1\.800.*折后价 \$1\.620/);
  assert.match(dayRows('sand-q7')[2].textContent, /前天 2026-11-27 UTC 市价 VWAP \$1\.500.*折后价 \$1\.350/);
  assert.deepEqual(dayRows('sand-q7').map(row => row.querySelector('.scwv-quote-date').textContent),
    [`${date} UTC`, `${date} UTC`, `${previousDate} UTC`]);
  assert.equal(summary('sand-q7').querySelector('.scwv-copy-price').textContent, '$1.800');
  assert.equal(summary('sand-q7').querySelector('.scwv-comparison').title, '合同价比参考价低 5%');
  assert.equal(summary('sand-q7').querySelector('.scwv-discount-trigger').textContent, '下调 10%');
  summary('sand-q7').querySelector('.scwv-discount-trigger').click();
  const editor = window.document.querySelector('.scwv-discount-editor');
  assert.equal(editor.open, true);
  editor.close();
  toggle('sand-q7').focus();
  editor.dispatchEvent(new window.Event('close'));
  assert.equal(editor.isConnected, false);
  assert.equal(window.document.activeElement, toggle('sand-q7'));
  assert.equal(dayRows('sent-today')[0].dataset.state, 'price');
  assert.match(dayRows('sent-today')[0].textContent, /发出日 2026-11-29 UTC 市价 VWAP \$2\.000.*暂定/);
  assert.equal(summary('sent-today').querySelector('.scwv-discount-trigger').textContent, '下调 10%');
  assert.equal(quote('sent-today').querySelectorAll('.scwv-discount-trigger').length, 1);
  assert.match(summary('sent-today').textContent, /今日盘中参考价.*折后价 \$1\.800/);
  assert.match(quote('another-q7').textContent, /发出日 2026-11-27 UTC 市价 VWAP \$1\.500.*比市价高 14%.*折后价 \$1\.350/);
  assert.equal(quote('another-q7').querySelector('.scwv-daily-quote').dataset.date, previousDate);
  assert.match(quote('sand-q0').textContent, /发出日 2026-11-28 UTC 市价 VWAP \$1\.200.*与市价相同.*折后价 \$1\.140/);
  assert.equal(summary('sand-q0').dataset.state, 'no-trades');
  assert.ok(summary('sand-q0').querySelector('.scwv-provisional'));
  assert.equal(summary('sand-q0').querySelector('.scwv-comparison'), null);
  assert.match(quote('silicon-q5').textContent, /暂无日线缓存/);
  assert.equal(quote('silicon-q5').querySelector('a').getAttribute('href'), '/market/resource/16/chart/?realm=0&quality=5');
  assert.equal(quote('sand-q7').querySelectorAll('a').length, 1);
  assert.equal(summary('sand-q7').querySelector('a').getAttribute('href'), '/market/resource/44/chart/?realm=0&quality=7');
  const nativeKeydown = t.mock.fn();
  window.document.querySelector('#sand-q7').addEventListener('keydown', nativeKeydown);
  for (const control of quote('sand-q7').querySelectorAll('.scwv-copy-price, .scwv-discount-trigger, a, .scwv-contract-details-toggle')) {
    assert.equal(control.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true,
    })), true);
  }
  assert.equal(nativeKeydown.mock.callCount(), 0);
  assert.match(quote('unknown-date').textContent, /无法读取合同发出日期/);
  assert.match(summary('unknown-date').textContent, /今日盘中参考价.*折后价 \$1\.800/);
  assert.equal(window.document.querySelector('#summary .scwv-quote'), null);
  assert.equal(quote('sand-q7').previousElementSibling.textContent, '$1.710');
  assert.equal(window.document.querySelector('#sand-q7 > div:nth-child(2) button').textContent, 'ACCEPT');

  const oldValue = structuredClone(local.quoteCache);
  quote('silicon-q5').querySelector('.scwv-discount-trigger').focus();
  entries['0/16/5'] = { daily: { [date]: price(8.5) } };
  storageChanged({ quoteCache: { oldValue, newValue: local.quoteCache } }, 'local');
  await settle();
  assert.match(quote('silicon-q5').textContent, /发出日 2026-11-28 UTC 市价 VWAP \$8\.500/);
  assert.equal(window.document.activeElement, quote('silicon-q5').querySelector('.scwv-discount-trigger'));
  assert.equal(quote('silicon-q5').querySelector('a').getAttribute('href'), '/market/resource/16/chart/?realm=0&quality=5');

  function updateGrade(rule) {
    local.productRules = { 44: { discount: 5, qualities: { 7: rule } } };
    storageChanged({ productRules: { newValue: local.productRules } }, 'local');
  }

  const rule = { discount: 20, quoteDays: 'day-before' };
  dayRows('sand-q7')[1].querySelector('.scwv-copy-price').focus();
  updateGrade(rule);
  assert.equal(panel('sand-q7').hidden, false);
  assert.equal(window.document.activeElement, toggle('sand-q7'));
  assert.match(summary('sand-q7').textContent, /今日盘中参考价.*折后价 \$1\.600.*合同高 6\.88%/);
  assert.match(dayRows('sand-q7')[0].textContent, /比市价低 5%（9\.5 折）.*折后价 \$1\.440/);
  assert.deepEqual(dayRows('sand-q7').map(row => row.dataset.date), [date, previousDate]);
  assert.equal(summary('sand-q7').dataset.sourceDate, todayDate);
  assert.equal(summary('sand-q7').querySelector('.scwv-comparison').title, '合同价比参考价高 6.88%');
  assert.equal(summary('sand-q7').querySelector('.scwv-comparison').dataset.direction, 'above');

  updateGrade({ ...rule, discount: 14.501 });
  assert.match(summary('sand-q7').textContent, /今日盘中参考价.*折后价 \$1\.710.*合同同价/);
  assert.equal(summary('sand-q7').querySelector('.scwv-comparison').title, '合同价与参考价相同');
  assert.equal(summary('sand-q7').querySelector('.scwv-comparison').dataset.direction, 'equal');
  updateGrade({ ...rule, discount: 100 });
  assert.match(summary('sand-q7').textContent, /今日盘中参考价.*折后价 \$0\.000.*合同高 \$1\.710/);
  assert.equal(summary('sand-q7').querySelector('.scwv-comparison').title, '合同价比参考价高 $1.710');
  updateGrade(rule);

  for (const link of window.document.querySelectorAll('a[href*="/company/"]')) link.href = '/zh-CN/company/1/Seller/';
  await redraw();
  assert.equal(panel('sand-q7').hidden, true);
  assert.match(quote('sand-q7').textContent, /发出日 2026-11-28 UTC 市价 VWAP \$2\.200.*折后价 \$1\.760/);
  assert.match(summary('sand-q7').textContent, /今日盘中参考价.*市价 VWAP \$2\.500.*暂定/);
  assert.equal(quote('sand-q7').querySelector('a').getAttribute('href'), '/market/resource/44/chart/?realm=1&quality=7');
  assert.doesNotMatch(quote('sand-q7').textContent, /\$1\.500|\$1\.800/);
  assert.match(quote('another-q7').textContent, /暂无日线缓存/);

  window.document.querySelector('#sand-q7 img').src = '/static/images/resources/unknown.png';
  await redraw();
  assert.equal(quote('sand-q7'), null);
  assert.match(quote('another-q7').textContent, /暂无日线缓存/);
  assert.ok(messages.every(message => message.type === 'warehouse-vwap:quotes' &&
    message.pathname === incomingRoute && message.peek && message.autoFetch === false));

  const normalSettings = local.quoteSettings;
  local.quoteSettings = { ...normalSettings, display: { ...normalSettings.display, discounted: false, chartLink: false, date: false } };
  storageChanged({ quoteSettings: { newValue: local.quoteSettings } }, 'local');
  assert.match(summary('another-q7').textContent, /今天.*市价 VWAP \$2\.500.*暂定/);
  assert.equal(quote('another-q7').querySelector('.scwv-discount-trigger, .scwv-copy-price, a, .scwv-quote-date'), null);
  toggle('another-q7').click();
  assert.equal(panel('another-q7').hidden, false);
  local.quoteSettings = normalSettings;
  storageChanged({ quoteSettings: { newValue: local.quoteSettings } }, 'local');
  assert.equal(panel('another-q7').hidden, false);
  toggle('another-q7').click();
  assert.equal(panel('another-q7').hidden, true);
  toggle('sand-q0').click();
  window.document.querySelector('#sand-q0 time').dateTime = `${date}T13:00:00Z`;
  await redraw();
  assert.equal(panel('sand-q0').hidden, true);

  window.history.pushState({}, '', '/de/headquarters/warehouse/incoming-contracts/');
  window.document.querySelector('#another-q7 time').dateTime = sent;
  quote('another-q7').previousElementSibling.textContent = '$1,710';
  await redraw();
  assert.equal(quote('another-q7').querySelector('.scwv-daily-quote').dataset.date, date);
  assert.match(quote('another-q7').textContent, /发出日 2026-11-28 UTC 市价 VWAP \$2\.200.*比市价低 22\.27%.*折后价 \$1\.760/);

  now += 86_400_000;
  window.dispatchEvent(new window.Event('pageshow'));
  await redraw();
  assert.deepEqual(dayRows('another-q7').map(row => row.dataset.date), [date, date]);
  assert.match(dayRows('another-q7')[1].textContent, /前天 2026-11-28 UTC 市价 VWAP \$2\.200/);
  assert.match(summary('another-q7').textContent, /今日盘中参考价.*2026-11-30 UTC.*暂无今日报价/);
  assert.equal(summary('another-q7').querySelector('.scwv-copy-price, .scwv-comparison, .scwv-provisional'), null);
  updateGrade({ ...rule, quoteDays: 'yesterday' });
  await redraw();
  assert.match(summary('sent-today').textContent, /今日盘中参考价.*2026-11-30 UTC.*暂无今日报价/);
  assert.equal(dayRows('sent-today').some(row => row.dataset.kind === 'dayBefore'), false);
  assert.equal(dayRows('sent-today')[0].dataset.date, todayDate);
  assert.equal(dayRows('sent-today')[0].querySelector('.scwv-market-price'), null);
  assert.ok(messages.at(-1).contracts.some(target =>
    target.resource === 44 && target.quality === 7 && target.date === date));

  for (const link of window.document.querySelectorAll('a[href*="/company/"]')) link.href = '/zh-CN/company/2/Seller/';
  await redraw();
  assert.match(quote('another-q7').textContent, /当前服务器没有原生日线/);
  assert.equal(quote('another-q7').querySelector('a'), null);
});
