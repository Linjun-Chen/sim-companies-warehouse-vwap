import { language, readPreferences, text } from './defaults.js';
import { midnightAlarm, workAlarm, verifiedStock, formerlyStocked } from './background.js';
import { createQuoteService, tradingDay } from './market.js';

const statusPanel = document.querySelector('#background-status');
const statusSummary = document.querySelector('#background-summary');
const realmNames = ['Magnates', 'Entrepreneurs', 'Challenge'];
let statusTimer;
let readVersion = 0;
let renderedStatus;

async function refreshStatus() {
  clearTimeout(statusTimer);
  const version = ++readVersion;
  if (!statusPanel.open) return;
  const current = () => statusPanel.open && version === readVersion;

  try {
    const [stored, session, midnight, work] = await Promise.all([
      chrome.storage.local.get(['quoteSettings', 'warehouseStock', 'quoteCache', 'nextRequestAt']),
      chrome.storage.session.get('tokenError'),
      chrome.alarms.get(midnightAlarm),
      chrome.alarms.get(workAlarm),
    ]);
    const now = Date.now();
    const day = tradingDay(now);
    const preferences = readPreferences(stored);
    const enabled = preferences.autoFetch && preferences.scope === 'stock';
    const signIn = session.tokenError?.status === 'sign-in';
    const scheduledTime = Math.min(midnight?.scheduledTime ?? Infinity, work?.scheduledTime ?? Infinity);
    const formatTime = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
    const formatNumber = new Intl.NumberFormat(language);
    const { getQuotes } = createQuoteService({
      local: { get: async () => stored }, session: { get: async () => session }, clock: () => now,
    });
    let schedule;
    if (!enabled) schedule = text('backgroundOff');
    else if (signIn) schedule = text('signIn');
    else if (Number.isFinite(scheduledTime)) schedule = text('backgroundNext', formatTime.format(scheduledTime));
    else schedule = text('backgroundUnscheduled');
    const rollover = enabled ? text('backgroundRollover', formatTime.format(day.nextDay)) : '';

    async function groupStatus(realm, products, label) {
      const { quotes } = await getQuotes({ realm, products, autoFetch: enabled });
      const counted = new Set();
      const counts = { checked: 0, pending: 0, unavailable: 0 };
      for (const quote of quotes) {
        const key = `${quote.resource}/${quote.quality}`;
        if (quote.date !== day.date || counted.has(key)) continue;
        counted.add(key);
        if (quote.status === 'price' || quote.status === 'no-trades') counts.checked++;
        else if (quote.retryAt !== undefined) counts.pending++;
        else counts.unavailable++;
      }
      const progress = text('backgroundCounts', ...Object.values(counts).map(number => formatNumber.format(number)));
      return `${text(label)} · ${progress}`;
    }

    const realms = await Promise.all(realmNames.map(async (name, realm) => {
      const stock = verifiedStock(stored.warehouseStock, realm);
      const inventory = stock ? text('backgroundStockTime', formatTime.format(stock.observedAt))
        : text('backgroundUnknownStock');
      const lines = [inventory];
      if (stock && !stock.products.length) lines.push(text('backgroundEmptyStock'));
      if (realm === 2) lines.push(text('unsupported'));
      else if (stock) {
        if (stock.products.length) lines.push(await groupStatus(realm, stock.products, 'backgroundStocked'));
        const former = preferences.refreshFormerStock ? formerlyStocked(stock) : [];
        if (former.length) lines.push(await groupStatus(realm, former, 'backgroundFormerStock'));
      }
      return { name, lines };
    }));
    if (!current()) return;

    const quoteDateLabel = text('backgroundQuoteDate');
    const key = JSON.stringify([schedule, rollover, day.date, quoteDateLabel, realms]);
    if (renderedStatus !== key) {
      const scheduleLine = document.createElement('p');
      scheduleLine.textContent = schedule;
      const rolloverLine = document.createElement('p');
      rolloverLine.hidden = !rollover;
      rolloverLine.textContent = rollover;
      const dateLine = document.createElement('p');
      const date = document.createElement('bdi');
      date.dir = 'ltr';
      date.textContent = `${day.date} UTC`;
      dateLine.append(`${quoteDateLabel} · `, date);
      const list = document.createElement('dl');
      for (const { name, lines } of realms) {
        const title = document.createElement('dt');
        title.textContent = name;
        const details = document.createElement('dd');
        for (const line of lines) {
          const row = document.createElement('p');
          row.textContent = line;
          details.append(row);
        }
        list.append(title, details);
      }
      statusSummary.replaceChildren(scheduleLine, rolloverLine, dateLine, list);
      renderedStatus = key;
    }
  } catch {
    if (current()) {
      statusSummary.textContent = text('backgroundReadFailed');
      renderedStatus = undefined;
    }
  } finally {
    // Alarm changes do not emit a storage event.
    if (current()) statusTimer = setTimeout(refreshStatus, 15_000);
  }
}

statusPanel.addEventListener('toggle', refreshStatus);
document.addEventListener('warehouse-vwap:language', refreshStatus);
chrome.storage.onChanged.addListener((changes, area) => {
  const keys = area === 'local' ? ['quoteSettings', 'warehouseStock', 'quoteCache', 'nextRequestAt'] : ['tokenError'];
  if (keys.some(key => Object.hasOwn(changes, key))) void refreshStatus();
});

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
if (tab?.url?.startsWith('https://www.simcompanies.com/')) {
  const page = await chrome.tabs.sendMessage(tab.id, { type: 'warehouse-vwap:product' }, { frameId: 0 })
    .catch(() => null);
  if (page?.resource) {
    const url = new URL('settings.html', location.href);
    url.searchParams.set('resource', page.resource);
    document.querySelector('#more').href = url;
  }
}
