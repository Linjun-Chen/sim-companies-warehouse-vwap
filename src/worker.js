import { createQuoteService, GAME_ORIGIN, REQUEST_INTERVAL_MS, INTRADAY_PRICE_REFRESH_MS, tradingDay } from './market.js';
import {
  midnightAlarm, workAlarm, recoveryAlarm, validQuality, validResource, validProducts, verifiedStock, formerlyStocked,
} from './background.js';
import './i18n.js';
import './preferences.js';
import './market-request.js';

const { loadCatalog, languages } = globalThis.scwvI18n;
const { patchProductRules, readPreferences, validDiscount } = globalThis.scwvPreferences;
const { readMarket } = globalThis.scwvMarketRequest;
const { DAY_SECONDS, utcTimestamp } = globalThis.scwvDates;
const { local, session } = chrome.storage;
const { getQuotes, rememberNative, pruneCache, resumeAfterSignIn } = createQuoteService({ local, session });
const warehouseRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?headquarters\/warehouse(?:\/[^/]+)?\/?$/i;
const incomingRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?headquarters\/warehouse\/incoming-contracts\/?$/i;
const chartRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?market\/resource\/(\d+)\/chart\/?$/i;
let catalogUpdate = Promise.resolve();
let backgroundUpdate = Promise.resolve();

async function scheduleMidnight() {
  const when = tradingDay().nextDay;
  if ((await chrome.alarms.get(midnightAlarm))?.scheduledTime !== when) {
    await chrome.alarms.create(midnightAlarm, { when });
  }
}

async function rememberLogin({ realm, companyId, playerId, observedAt, confirmed }) {
  const { warehouseStock = {} } = await local.get('warehouseStock');
  const { playerId: owner, authObservedAt = 0, accountSince = 0 } = warehouseStock;
  const newOwner = owner !== playerId;
  if (newOwner && (!confirmed || observedAt <= authObservedAt)) return;
  if (observedAt < accountSince) return;

  const companies = newOwner ? {} : { ...warehouseStock.companies };
  const realms = newOwner ? {} : { ...warehouseStock.realms };
  if (companyId !== undefined) {
    const previous = companies[realm];
    if (observedAt < previous?.observedAt) return;
    let changedAt = previous?.changedAt;
    if (previous && companyId !== previous.companyId) {
      changedAt = observedAt;
      delete realms[realm];
    }
    companies[realm] = { companyId, observedAt, changedAt };
  }
  if (confirmed && await resumeAfterSignIn(observedAt, newOwner && validResource(owner))) {
    void refreshOpenWarehouses().catch(() => {});
  }
  await local.set({ warehouseStock: {
    playerId, companies, realms,
    accountSince: newOwner ? observedAt : accountSince,
    authObservedAt: Math.max(observedAt, authObservedAt),
  } });
}

async function rememberInventory({ realm, companyId, playerId, products, observedAt }) {
  const { warehouseStock } = await local.get('warehouseStock');
  const company = warehouseStock?.companies?.[realm];
  if (playerId !== warehouseStock?.playerId || companyId !== company?.companyId ||
      observedAt < warehouseStock.accountSince || observedAt < company.changedAt) return;
  const previous = verifiedStock(warehouseStock, realm);
  if (observedAt <= previous?.observedAt) return;
  const realms = { ...warehouseStock.realms };
  realms[realm] = { realm, companyId, products, observedAt, formerProducts: formerlyStocked(previous, products) };
  await local.set({ warehouseStock: { ...warehouseStock, realms } });
}

function normalizeTargets(entries, products) {
  if (!Array.isArray(entries)) return;
  const today = tradingDay().timestamp + DAY_SECONDS;
  const grades = new Set(products.flatMap(({ resource, qualities }) =>
    qualities.map(quality => `${resource}/${quality}`)));
  const dates = new Map();
  for (const target of entries) {
    if (!target || !validResource(target.resource) || !validQuality(target.quality) ||
        !grades.has(`${target.resource}/${target.quality}`) || !(utcTimestamp(target.date) <= today)) return;
    const { resource, quality, date } = target;
    dates.set(`${resource}/${quality}/${date}`, { resource, quality, date });
  }
  return [...dates.values()];
}

async function readIncomingJob(tab) {
  let timer;
  try {
    const demand = await Promise.race([
      chrome.tabs.sendMessage(tab.id, { type: 'warehouse-vwap:incoming-targets' }, { frameId: 0 }),
      new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
    ]);
    if (!demand || ![0, 1].includes(demand.realm) || !validProducts(demand.products)) return;
    const contracts = normalizeTargets(demand.contracts, demand.products);
    if (contracts?.length) return pageJob({ tab }, {
      realm: demand.realm, products: demand.products, contracts, autoFetch: true,
    });
  } catch {
    // A closed tab or a tab without a content script has no work to offer.
  } finally {
    clearTimeout(timer);
  }
}

async function refreshQuoteQueue(page) {
  const { warehouseStock, quoteSettings, lastBackgroundRealm } =
    await local.get(['warehouseStock', 'quoteSettings', 'lastBackgroundRealm']);
  const { autoFetch, scope, refreshFormerStock, display } = readPreferences({ quoteSettings });
  if (!autoFetch || scope !== 'stock') {
    await Promise.all([chrome.alarms.clear(workAlarm), chrome.alarms.clear(recoveryAlarm)]);
    return page && getQuotes(autoFetch ? { ...page.context, request: page.request, recover: page.recover }
      : { ...page.context, autoFetch: false });
  }
  // Reconcile due work if a one-shot alarm was missed while Chrome was asleep.
  if (!await chrome.alarms.get(recoveryAlarm)) {
    await chrome.alarms.create(recoveryAlarm, { periodInMinutes: REQUEST_INTERVAL_MS / 60_000 });
  }
  const realms = lastBackgroundRealm === 0 ? [1, 0] : [0, 1];
  const stock = realms.map(realm => verifiedStock(warehouseStock, realm)).filter(Boolean);
  const stockGradeCount = stock.flatMap(item => item.products)
    .reduce((total, product) => total + product.qualities.length, 0);
  // A large inventory's intraday updates should leave slots for newly opened pages and closed candles.
  const intradayPriceRefreshMs = Math.max(INTRADAY_PRICE_REFRESH_MS, 2 * stockGradeCount * REQUEST_INTERVAL_MS);
  const inventoryJob = (realm, products, includeToday) => ({
    context: { realm, products, autoFetch: true, includeToday, intradayPriceRefreshMs },
    request: (operation, deadline, resource) => Date.now() >= deadline ? { skipped: true }
      : readMarket(operation, { realm, resource }, GAME_ORIGIN),
  });
  const current = stock.filter(item => item.products.length).map(item => inventoryJob(item.realm, item.products, display.today));
  const former = refreshFormerStock ? stock.map(item => inventoryJob(item.realm, formerlyStocked(item)))
    .filter(job => job.context.products.length) : [];
  const tabs = await chrome.tabs.query({ url: `${GAME_ORIGIN}/*`, discarded: false }).catch(() => []);
  const incoming = (await Promise.all(tabs.filter(tab => tab.id !== page?.tabId &&
    tab.url && incomingRoute.test(new URL(tab.url).pathname)).map(readIncomingJob))).filter(Boolean);
  if (page?.context.contracts) incoming.push(page);
  incoming.sort((a, b) => realms.indexOf(a.context.realm) - realms.indexOf(b.context.realm));

  const groups = [current, incoming, page && !page.context.contracts ? [page] : [], former];
  const read = jobs => Promise.all(jobs.map(async job => ({ job, quote: await getQuotes(job.context) })));
  const snapshots = await Promise.all(groups.map(read));
  const now = Date.now();
  const fresh = entries => entries.find(({ quote }) => quote.latestRefreshAt <= now)
    ?? entries.find(({ quote }) => quote.backfillRefreshAt <= now);
  const pending = snapshots.flat();
  // Give each eligible group its first read before spending another slot retrying a failure.
  // Rotate realms and retry the oldest eligible failure within the chosen realm.
  const retry = pending.filter(({ quote }) => quote.refreshAt <= now && quote.retryDueAt <= now)
    .sort((a, b) => realms.indexOf(a.job.context.realm) - realms.indexOf(b.job.context.realm) ||
      a.quote.retryDueAt - b.quote.retryDueAt)[0];
  const intraday = pending.filter(({ quote }) => quote.intradayRefreshAt <= now)
    .sort((a, b) => realms.indexOf(a.job.context.realm) - realms.indexOf(b.job.context.realm) ||
      a.quote.intradayDueAt - b.quote.intradayDueAt)[0];
  const next = (snapshots.map(fresh).find(Boolean) ?? retry ?? intraday)?.job;
  if (next) {
    await getQuotes({
      ...next.context,
      // Leave a wake-up scheduled in case Chrome stops the worker during the request.
      background: when => chrome.alarms.create(workAlarm, { when }),
      request: next.request,
      recover: next.recover,
    });
  }
  const scheduled = [...current, ...incoming, ...former];
  const results = next ? await read(scheduled) : snapshots.flat().filter(({ job }) => scheduled.includes(job));
  const { nextDay } = tradingDay();
  const when = Math.min(...results.map(({ quote }) => quote.refreshAt));
  if (when < nextDay) {
    await chrome.alarms.create(workAlarm, { when: Math.max(when, Date.now() + 1000) });
  } else {
    await chrome.alarms.clear(workAlarm);
  }
  if (page) return results.find(({ job }) => job === page)?.quote ?? getQuotes(page.context);
}

async function retryBackground() {
  try {
    const alarm = await chrome.alarms.get(workAlarm).catch(() => undefined);
    if (alarm?.scheduledTime > Date.now()) return;
    await chrome.alarms.create(workAlarm, { when: Date.now() + REQUEST_INTERVAL_MS });
  } catch {
    // If Chrome rejected setting the alarm, recover on the next wake or midnight.
    await scheduleMidnight().catch(() => {});
  }
}

function enqueueUpdate(operation) {
  const result = backgroundUpdate.then(operation);
  backgroundUpdate = result.catch(retryBackground);
  return result;
}

async function updateBackgroundQuotes(observation) {
  if (observation) {
    const remember = observation.type === 'warehouse-vwap:auth' ? rememberLogin : rememberInventory;
    await remember(observation).catch(() => remember(observation));
  } else {
    await pruneCache();
  }
  await refreshQuoteQueue();
}

function refreshBackground(observation) {
  void enqueueUpdate(async () => {
    // A scheduler write must not discard a confirmed account or inventory observation.
    const results = await Promise.allSettled([
      scheduleMidnight().catch(scheduleMidnight),
      updateBackgroundQuotes(observation),
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  });
  return backgroundUpdate;
}

async function refreshOpenWarehouses(route = warehouseRoute) {
  const tabs = await chrome.tabs.query({ url: `${GAME_ORIGIN}/*`, discarded: false });
  await Promise.allSettled(tabs.filter(tab => tab.url && route.test(new URL(tab.url).pathname))
    .map(tab => chrome.tabs.sendMessage(tab.id, { type: 'warehouse-vwap:refresh' }, { frameId: 0 })));
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === workAlarm || alarm.name === recoveryAlarm) return refreshBackground();
  if (alarm.name === midnightAlarm) {
    void refreshOpenWarehouses().catch(() => {});
    return refreshBackground();
  }
});
chrome.runtime.onStartup.addListener(() => refreshBackground());
chrome.runtime.onInstalled.addListener(() => refreshBackground());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session') {
    if (changes.intradayQuotes || changes.tokenError) void refreshOpenWarehouses().catch(() => {});
    else if (changes.contractCharts) void refreshOpenWarehouses(incomingRoute).catch(() => {});
  }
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
  if (before.autoFetch !== after.autoFetch || before.scope !== after.scope ||
      before.refreshFormerStock !== after.refreshFormerStock || before.display.today !== after.display.today) {
    void refreshBackground();
  }
});
void refreshBackground();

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

async function requestFromWarehouse(sender, realm, resource, operation, dispatchBy, incoming, workerTransport = false) {
  const destination = sender.documentId ? { documentId: sender.documentId } : { frameId: 0 };
  let timer;
  try {
    const reply = await Promise.race([
      chrome.tabs.sendMessage(sender.tab.id, {
        type: 'warehouse-vwap:market',
        realm,
        resource,
        operation,
        dispatchBy,
        incoming,
        workerTransport,
      }, destination),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ status: 0, issue: 'timeout' }), 18_000);
      }),
    ]);
    if (!workerTransport) return reply ?? { status: 0, issue: 'tab' };
    if (!reply?.ready || Date.now() >= dispatchBy) return { skipped: true };
    return await readMarket(operation, { realm, resource }, GAME_ORIGIN);
  } catch {
    // Navigation can unload the content script after an authorized request started.
    return { status: 0, issue: 'tab' };
  } finally {
    clearTimeout(timer);
  }
}

function pageJob(sender, context) {
  const incoming = Boolean(context.contracts);
  const request = (operation, deadline, resource, workerTransport) =>
    requestFromWarehouse(sender, context.realm, resource, operation, deadline, incoming, workerTransport);
  return {
    tabId: sender.tab.id,
    context,
    request,
    recover: incoming ? (operation, deadline, resource) => request(operation, deadline, resource, true) : undefined,
  };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id ||
      sender.frameId !== 0 || !sender.url || !sender.documentId || !Number.isInteger(sender.tab?.id)) return;
  const url = new URL(sender.url);
  if (url.origin !== GAME_ORIGIN) return;

  // The isolated script reads the live pathname after in-page navigation.
  const {
    pathname = url.pathname, realm, resource, products, autoFetch, peek, quality, data, startedAt, includeToday,
  } = message ?? {};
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
  if (['warehouse-vwap:auth', 'warehouse-vwap:inventory'].includes(message?.type)) {
    const { companyId, playerId, observedAt, confirmed } = message;
    const company = [0, 1, 2].includes(realm) && validResource(companyId);
    const allowed = message.type === 'warehouse-vwap:auth'
      ? typeof confirmed === 'boolean' && (company || (confirmed && companyId === undefined && realm === undefined))
      : company && validProducts(products);
    if (allowed && validResource(playerId) && Number.isFinite(observedAt) &&
        observedAt > 0 && observedAt <= Date.now()) {
      void refreshBackground(message);
    }
    return;
  }

  if (message?.type !== 'warehouse-vwap:quotes' || !warehouseRoute.test(pathname) ||
      ![0, 1, 2].includes(realm) ||
      !validProducts(products) || products.length === 0) return;

  let contracts;
  if (incomingRoute.test(pathname)) {
    contracts = normalizeTargets(message.contracts, products);
    if (!contracts) return;
  }
  const context = { realm, products, contracts, autoFetch: autoFetch !== false, includeToday: includeToday === true };
  const quotes = context.autoFetch && !peek
    ? enqueueUpdate(() => refreshQuoteQueue(pageJob(sender, context))) : getQuotes(context);
  for (const { resource, name } of products) {
    if (name) void rememberProduct(resource, name);
  }
  quotes.then(reply, () => reply(null));
  return true;
});
