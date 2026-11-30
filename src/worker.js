import { createQuoteService, GAME_ORIGIN, REQUEST_INTERVAL_MS, tradingDay } from './market.js';
import './i18n.js';
import './preferences.js';
import './market-request.js';

const { loadCatalog, languages } = globalThis.scwvI18n;
const { patchProductRules, readPreferences, validDiscount } = globalThis.scwvPreferences;
const { readMarket } = globalThis.scwvMarketRequest;
const { local, session } = chrome.storage;
const { getQuotes, rememberNative, pruneCache, resumeAfterSignIn } = createQuoteService({ local, session });
const warehouseRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?headquarters\/warehouse(?:\/[^/]+)?\/?$/i;
const chartRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?market\/resource\/(\d+)\/chart\/?$/i;
const validQuality = quality => Number.isInteger(quality) && quality >= 0 && quality <= 12;
const validResource = resource => Number.isSafeInteger(resource) && resource > 0;
const validProducts = products => Array.isArray(products) && products.every(product =>
  validResource(product?.resource) && Array.isArray(product.qualities) &&
  product.qualities.length > 0 && product.qualities.length <= 13 && product.qualities.every(validQuality));
const midnightAlarm = 'warehouse-vwap:utc-midnight';
const workAlarm = 'warehouse-vwap:next-request';
let catalogUpdate = Promise.resolve();
let backgroundUpdate = Promise.resolve();

async function scheduleMidnight() {
  const when = tradingDay().nextDay;
  if ((await chrome.alarms.get(midnightAlarm))?.scheduledTime !== when) {
    await chrome.alarms.create(midnightAlarm, { when });
  }
}

async function rememberInventory({ realm, companyId, playerId, products, observedAt }) {
  const { warehouseStock = { realms: {} } } = await local.get('warehouseStock');
  const owner = validResource(playerId) ? playerId : warehouseStock.playerId;
  const otherAccount = warehouseStock.playerId !== undefined && owner !== warehouseStock.playerId;
  if (otherAccount && observedAt < warehouseStock.observedAt) return;
  const realms = otherAccount ? {} : warehouseStock.realms;
  if (observedAt < realms[realm]?.observedAt) return;
  realms[realm] = { realm, companyId, products, observedAt };
  await local.set({ warehouseStock: {
    playerId: owner, realms, observedAt: Math.max(observedAt, warehouseStock.observedAt ?? 0),
  } });
  const { backgroundPause } = await session.get('backgroundPause');
  if (otherAccount || (backgroundPause?.signIn && observedAt > backgroundPause.startedAt)) {
    await session.remove('backgroundPause');
  }
  if (await resumeAfterSignIn(observedAt)) void refreshOpenWarehouses();
}

async function requestInBackground(realm, resource, operation, deadline) {
  // Leave a wake-up scheduled in case Chrome stops the worker during the request.
  await chrome.alarms.create(workAlarm, { when: deadline + REQUEST_INTERVAL_MS });
  const startedAt = Date.now();
  if (startedAt >= deadline) return { skipped: true };
  const result = await readMarket(operation, { realm, resource }, GAME_ORIGIN);
  const signIn = result.status === 401 || result.issue === 'redirect';
  if (signIn || result.status === 403) {
    // A fresh authenticated inventory read can resume a sign-in pause.
    await session.set({ backgroundPause: { date: tradingDay().date, startedAt, signIn } });
    return { ...result, needsWarehouse: true };
  }
  if (operation.stage === 'chart') await session.set({ lastBackgroundRealm: realm });
  return result;
}

async function refreshStockQuotes() {
  const [{ warehouseStock, quoteSettings }, { backgroundPause, lastBackgroundRealm }] = await Promise.all([
    local.get(['warehouseStock', 'quoteSettings']), session.get(['backgroundPause', 'lastBackgroundRealm']),
  ]);
  const { autoFetch, scope } = readPreferences({ quoteSettings });
  const day = tradingDay();
  if (!autoFetch || scope !== 'stock' || backgroundPause?.date === day.date) {
    await chrome.alarms.clear(workAlarm);
    return;
  }
  const warehouses = Object.values(warehouseStock?.realms ?? {})
    .filter(({ realm, products }) => realm !== 2 && products.length)
    .map(({ realm, products }) => ({ realm, products, autoFetch: true, latestOnly: true }));
  if (warehouses[0]?.realm === lastBackgroundRealm && warehouses.length > 1) warehouses.reverse();
  const snapshots = () => Promise.all(warehouses.map(getQuotes));
  let quotes = await snapshots();
  const next = warehouses[quotes.findIndex(quote => quote.refreshAt <= Date.now())];
  if (next) {
    await getQuotes({
      ...next,
      request: (operation, deadline, resource) => requestInBackground(next.realm, resource, operation, deadline),
    });
    quotes = await snapshots();
  }
  const paused = (await session.get('backgroundPause')).backgroundPause?.date === day.date;
  const when = Math.min(...quotes.map(quote => quote.refreshAt));
  if (!paused && when < day.nextDay) {
    await chrome.alarms.create(workAlarm, { when: Math.max(when, Date.now() + 1000) });
  } else {
    await chrome.alarms.clear(workAlarm);
  }
}

function refreshBackground(inventory) {
  backgroundUpdate = backgroundUpdate.then(async () => {
    if (inventory) await rememberInventory(inventory);
    await refreshStockQuotes();
  }).catch(() => {});
  return backgroundUpdate;
}

async function refreshOpenWarehouses() {
  const tabs = await chrome.tabs.query({ url: `${GAME_ORIGIN}/*`, discarded: false });
  await Promise.allSettled(tabs.filter(tab => tab.url && warehouseRoute.test(new URL(tab.url).pathname))
    .map(tab => chrome.tabs.sendMessage(tab.id, { type: 'warehouse-vwap:refresh' }, { frameId: 0 })));
}

async function checkDailyRefresh() {
  await scheduleMidnight();
  await pruneCache();
  await refreshBackground();
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === workAlarm) return refreshBackground();
  if (alarm.name === midnightAlarm) {
    void refreshOpenWarehouses();
    return checkDailyRefresh();
  }
});
chrome.runtime.onStartup.addListener(checkDailyRefresh);
chrome.runtime.onInstalled.addListener(checkDailyRefresh);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const now = Date.now();
  const slot = changes.nextRequestAt;
  if (slot?.oldValue > now && (slot.newValue ?? 0) <= now) {
    void refreshBackground();
    return;
  }
  if (!changes.quoteSettings) return;
  const { oldValue, newValue } = changes.quoteSettings;
  const before = readPreferences({ quoteSettings: oldValue });
  const after = readPreferences({ quoteSettings: newValue });
  if (before.autoFetch !== after.autoFetch || before.scope !== after.scope) void refreshBackground();
});
void scheduleMidnight();
void pruneCache();

function rememberProduct(resource, name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 128) return;
  const update = catalogUpdate.then(async () => {
    const { knownProducts = {} } = await chrome.storage.local.get('knownProducts');
    if (knownProducts[resource] === name) return;
    await chrome.storage.local.set({ knownProducts: { ...knownProducts, [resource]: name } });
  });
  catalogUpdate = update.catch(() => {});
  return catalogUpdate;
}

async function requestFromWarehouse(sender, realm, resource, operation, dispatchBy) {
  let timer;
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(sender.tab.id, {
        type: 'warehouse-vwap:market',
        realm,
        resource,
        operation,
        dispatchBy,
      }, { documentId: sender.documentId }),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ status: 0, issue: 'timeout' }), 18_000);
      }),
    ]) ?? { status: 0, issue: 'tab' };
  } catch {
    // Navigation can unload the content script after an authorized request started.
    return { status: 0, issue: 'tab' };
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id ||
      sender.frameId !== 0 || !sender.url || !sender.documentId || !Number.isInteger(sender.tab?.id)) return;
  const url = new URL(sender.url);
  if (url.origin !== GAME_ORIGIN) return;

  // The isolated script reads the live pathname after in-page navigation.
  const { pathname = url.pathname, realm, resource, products, autoFetch, peek, quality, data, startedAt } = message ?? {};
  if (typeof pathname !== 'string') return;
  if (message?.type === 'warehouse-vwap:locale' && warehouseRoute.test(pathname) &&
      Object.hasOwn(languages, message.language)) {
    loadCatalog(message.language).then(reply, () => reply(null));
    return true;
  }
  if (message?.type === 'warehouse-vwap:discounts' && warehouseRoute.test(pathname) && validResource(resource)) {
    const { changes } = message;
    if (!Array.isArray(changes) || changes.length > 14 || !changes.every(change => change &&
        (change.quality === null || validQuality(change.quality)) &&
        (change.discount === null || validDiscount(change.discount)))) return;
    patchProductRules(resource, changes.map(({ quality, discount }) => ({ quality, discount })))
      .then(() => reply(true), () => reply(false));
    return true;
  }
  if (message?.type === 'warehouse-vwap:native-chart') {
    if (Number(chartRoute.exec(pathname)?.[1]) !== resource ||
        ![0, 1].includes(realm) || !validQuality(quality) || data?.interval !== '1d' ||
        !Array.isArray(data.candles)) return;
    rememberNative({ realm, resource, quality, data, startedAt }).then(reply, () => reply(false));
    return true;
  }
  if (message?.type === 'warehouse-vwap:inventory' && [0, 1, 2].includes(realm) &&
      validResource(message.companyId) && validProducts(products) && Number.isFinite(message.observedAt)) {
    void refreshBackground(message);
    return;
  }

  if (message?.type !== 'warehouse-vwap:quotes' || !warehouseRoute.test(pathname) ||
      ![0, 1, 2].includes(realm) ||
      !validProducts(products) || products.length === 0) return;

  const automatic = autoFetch !== false;
  const quotes = getQuotes({
    realm,
    products,
    autoFetch: automatic,
    request: automatic && !peek
      ? (operation, deadline, resource) => requestFromWarehouse(sender, realm, resource, operation, deadline)
      : undefined,
  });
  for (const { resource, name } of products) {
    if (name) void rememberProduct(resource, name);
  }
  quotes.then(reply, () => reply(null));
  return true;
});
