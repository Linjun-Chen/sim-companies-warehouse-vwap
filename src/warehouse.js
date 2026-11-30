(() => {
  const routePattern = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?headquarters\/warehouse(?:\/([^/]+))?\/?$/i;
  const resourcePattern = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?encyclopedia\/(\d+)\/resource\/(\d+)\/?$/i;
  const companyPattern = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?company\/([012])\/[^/]+\/?$/i;
  const resourceImagePattern = /\/images\/(?:resources|resource\/[^/]+)\/([\w-]+)(?:\.[a-f0-9]+)?\.png$/i;
  const chartRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?market\/resource\/(\d+)\/chart\/?$/i;
  const { settingsKeys, readPreferences, priceRule } = globalThis.scwvPreferences;
  const { tradingDay, selectedDates } = globalThis.scwvDates;
  const { uiLanguage, direction, translator } = globalThis.scwvI18n;
  const { readMarket } = globalThis.scwvMarketRequest;
  const productNames = globalThis.scwvProductNames;
  const productIcons = globalThis.scwvProductIcons;
  const browserLanguage = chrome.i18n.getUILanguage();
  const quoteClass = 'scwv-quote';
  const catalogReads = new Map();
  const priceFormats = new Map();
  const timeFormats = new Map();
  const statuses = {
    'cache-only': 'cacheMissing',
    missing: 'candleMissing',
    'sign-in': 'signIn',
    forbidden: 'forbidden',
    'rate-limited': 'rateLimited',
    unsupported: 'unsupported',
    'no-trades': 'noTrades',
  };
  const issues = {
    network: 'network',
    timeout: 'timeout',
    tab: 'tabClosed',
    json: 'badJson',
    schema: 'badSchema',
  };
  const storedPreferences = {};
  let preferences = readPreferences();
  let language;
  let text;
  let inventory;
  let current;
  let overview;
  let overviewKey;
  let discountEditor;
  let scanTimer;
  let refreshTimer;

  function getQuality(badge) {
    if (badge?.tagName !== 'SPAN') return null;
    const stars = badge.querySelectorAll('svg[data-icon="star"]').length;
    const label = badge.textContent.trim();
    if (!label && badge.childElementCount === stars && stars <= 3) return stars;
    if (stars === 1 && /^(?:[4-9]|1[0-2])$/.test(label)) return Number(label);
    return null;
  }

  function getStockRow(row) {
    if (row.tagName !== 'DIV') return null;
    const line = [...row.children].find(child =>
      child.tagName === 'DIV' && child.querySelector(':scope > span:first-child > b'));
    if (!line) return null;

    // The quantity/quality line is followed by the game's unit cost breakdown.
    if (!line.nextElementSibling?.querySelector(':scope > div:last-child > span')) return null;
    const quality = getQuality(line.children[1]);
    return quality === null ? null : { quality, line };
  }

  function readDetail() {
    for (const link of document.querySelectorAll('a[href*="/encyclopedia/"][href*="/resource/"]')) {
      if (link.origin !== location.origin || !link.querySelector(':scope > img')) continue;
      const match = resourcePattern.exec(link.pathname);
      const header = link.parentElement?.parentElement;
      const inventory = header?.parentElement;
      const name = header?.querySelector(':scope > b')?.textContent.trim();
      if (!match || !inventory || !name) continue;

      const rows = [...inventory.children].filter(row => row !== header).map(getStockRow).filter(Boolean);
      if (rows.length) {
        const realm = Number(match[1]);
        const resource = Number(match[2]);
        const qualities = [...new Set(rows.map(row => row.quality))];
        return { realm, resource, name, qualities, rows: rows.map(row => ({ ...row, resource })) };
      }
    }
    return null;
  }

  function readIncoming() {
    const rows = [];
    const gradesByProduct = new Map();
    let realm;
    // The game's contract total identifies the card independently of its language.
    for (const total of document.querySelectorAll('div[tabindex="0"][aria-label] > div > .erbaczv1')) {
      const info = total.parentElement.parentElement.firstElementChild;
      const icon = info.firstElementChild;
      const line = info.lastElementChild;
      const seller = line?.querySelector(':scope > a[href]');
      const company = seller?.origin === location.origin && companyPattern.exec(seller.pathname);
      if (!company || !line.querySelector(':scope > b')) continue;

      const image = resourceImagePattern.exec(icon?.querySelector(':scope > img')?.src ?? '');
      const resource = productIcons.get(image?.[1].toLowerCase());
      const quality = getQuality(icon?.querySelector(':scope > span'));
      if (resource === undefined || quality === null) continue;

      // Both parties to a contract are in the same realm.
      const sellerRealm = Number(company[1]);
      realm ??= sellerRealm;
      if (realm !== sellerRealm) continue;
      rows.push({ resource, quality, line });
      if (!gradesByProduct.has(resource)) gradesByProduct.set(resource, new Set());
      gradesByProduct.get(resource).add(quality);
    }
    if (!rows.length) return null;
    const products = [...gradesByProduct].sort(([a], [b]) => a - b)
      .map(([resource, grades]) => ({ resource, qualities: [...grades].sort((a, b) => a - b) }));
    return { realm, rows, products };
  }

  function readContext() {
    const path = location.pathname;
    const route = routePattern.exec(path);
    if (!route) return null;

    const isIncoming = route[1]?.toLowerCase() === 'incoming-contracts';
    const incoming = isIncoming ? readIncoming() : null;
    const isOverview = !route[1];
    const detail = isOverview || isIncoming ? null : readDetail();
    if (!isOverview && !detail && !incoming) return null;
    const realm = incoming?.realm ?? detail?.realm ?? inventory?.realm;
    const stocked = inventory?.realm === realm ? inventory?.products : undefined;
    const products = incoming?.products ?? (preferences.scope === 'stock' || isOverview ? [...(stocked ?? [])] : []);
    if (detail) {
      const index = products.findIndex(product => product.resource === detail.resource);
      if (index >= 0) products.splice(index, 1);
      const { resource, name, qualities } = detail;
      products.unshift({ resource, name, qualities });
    }
    if (!products.length) return null;
    const autoFetch = preferences.autoFetch && (preferences.scope === 'stock' || !isOverview);
    const id = JSON.stringify([path, realm, products.map(({ resource, qualities }) => [resource, qualities])]);
    return { id, realm, detail, isOverview, incoming, products, autoFetch };
  }

  function show(node, children, key) {
    if (node.dataset.rendered === key) return;
    node.replaceChildren(...children);
    node.dataset.rendered = key;
  }

  function textPart(label, value) {
    const part = document.createElement('span');
    const number = document.createElement('b');
    number.textContent = value;
    part.append(`${label} `, number);
    return part;
  }

  function priceText(amount) {
    const { precision, localizedNumbers } = preferences.display;
    const digits = precision === 'auto' ? (amount < 10 ? 3 : 2) : precision;
    const locale = localizedNumbers ? language : 'en-US';
    const key = `${locale}/${digits}`;
    if (!priceFormats.has(key)) {
      priceFormats.set(key, new Intl.NumberFormat(locale, {
        style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol',
        minimumFractionDigits: digits, maximumFractionDigits: digits,
      }));
    }
    return priceFormats.get(key).format(amount);
  }

  function productName(resource) {
    const names = productNames?.[resource]?.split(' / ');
    return names?.[language === 'zh-CN' ? 0 : 1] ?? `${text('product')} #${resource}`;
  }

  function openDiscountEditor(resource, quality, line) {
    if (discountEditor?.open) return;
    const product = preferences.productRules[resource] ?? {};
    const dialog = document.createElement('dialog');
    dialog.className = 'scwv-discount-editor';
    dialog.lang = language;
    dialog.dir = direction(language);
    dialog.dataset.theme = preferences.theme;
    dialog.dataset.path = location.pathname;
    const title = document.createElement('h2');
    title.id = 'scwv-discount-title';
    const detail = current?.detail;
    const name = detail?.resource === resource ? detail.name : productName(resource);
    title.textContent = `${name} · ${text('discount')}`;
    dialog.setAttribute('aria-labelledby', title.id);

    const form = document.createElement('form');
    const fields = document.createElement('div');
    fields.className = 'scwv-discount-fields';
    const inputs = [];
    function addField(container, label, quality, value) {
      const field = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '100';
      input.step = '0.01';
      input.inputMode = 'decimal';
      input.defaultValue = value ?? '';
      field.append(label, input);
      container.append(field);
      inputs.push({ quality, input });
      return field;
    }
    const base = addField(form, text('productDefault'), null, product.discount);
    base.className = 'scwv-discount-default';
    for (let grade = 0; grade <= 12; grade += 1) {
      addField(fields, `Q${grade}`, grade, product.qualities?.[grade]?.discount);
    }
    function updateInheritance() {
      const [{ input: productDiscount }, ...grades] = inputs;
      productDiscount.placeholder = preferences.discount;
      for (const { input } of grades) input.placeholder = productDiscount.value || productDiscount.placeholder;
    }
    updateInheritance();
    base.addEventListener('input', updateInheritance);

    const hint = document.createElement('p');
    hint.textContent = text('inheritDiscount');
    const actions = document.createElement('div');
    actions.className = 'scwv-discount-actions';
    const notice = document.createElement('output');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = text('cancel');
    cancel.addEventListener('click', () => dialog.close());
    const save = document.createElement('button');
    save.type = 'submit';
    save.textContent = text('save');
    actions.append(notice, cancel, save);
    form.append(fields, hint, actions);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const changes = inputs.filter(({ input }) => input.value !== input.defaultValue)
        .map(({ quality, input }) => ({ quality, discount: input.value === '' ? null : input.valueAsNumber }));
      save.disabled = true;
      const saved = !changes.length || await chrome.runtime.sendMessage({
        type: 'warehouse-vwap:discounts', pathname: location.pathname, resource, changes,
      }).catch(() => false);
      if (saved) {
        dialog.close();
      } else {
        notice.textContent = text('saveFailed');
        save.disabled = false;
      }
    });

    dialog.addEventListener('close', () => {
      dialog.remove();
      if (discountEditor === dialog) discountEditor = undefined;
      if (dialog.dataset.path === location.pathname) line.querySelector('.scwv-discount-trigger')?.focus();
    });
    dialog.append(title, form);
    document.body.append(dialog);
    discountEditor = dialog;
    dialog.showModal();
    const selected = inputs[quality + 1].input;
    selected.focus();
    selected.select();
  }

  function discountButton(resource, quality, discount, line) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'scwv-discount-trigger';
    button.dir = 'ltr';
    button.textContent = `${discount}%`;
    button.title = text('editDiscounts');
    button.setAttribute('aria-label', `${text('editDiscounts')} · Q${quality} · ${text('discountApplied', discount)}`);
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', event => {
      event.stopPropagation();
      openDiscountEditor(resource, quality, line);
    });
    return button;
  }

  function timeText(timestamp) {
    if (!timeFormats.has(language)) {
      timeFormats.set(language, new Intl.DateTimeFormat(language, {
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }));
    }
    return timeFormats.get(language).format(timestamp);
  }

  function quoteStatus(quote, stage, text) {
    if (!quote) return text('checking');
    if (quote.status === 'queued') {
      if (quote.detail?.issue === 'renew-token') return text('renewingToken');
      if (quote.retryAt <= Date.now()) return text(stage === 'token' ? 'gettingToken' : 'checkingChart');
      return text(stage === 'token' ? 'waitingForToken' : 'queued');
    }
    const { httpStatus, issue } = quote.detail ?? {};
    return text(statuses[quote.status] ?? issues[issue] ?? (httpStatus ? 'unavailableHttp' : 'unavailable'), httpStatus);
  }

  function chartLink({ realm, resource }, quality, text) {
    const link = document.createElement('a');
    link.href = `/market/resource/${resource}/chart/?realm=${realm}&quality=${quality}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = text('chart');
    link.title = text('chartHint', quality);
    link.addEventListener('click', event => event.stopPropagation());
    return link;
  }

  const hasCandle = quote => quote?.status === 'price' || quote?.status === 'no-trades';

  function overviewRows(context, day, quotes) {
    // This is the game's warehouse product grid. Keep the summary inside it
    // so it follows the game's scroll container and disappears with the page.
    const grid = context.isOverview && preferences.display.overview && document.querySelector('.e14va4ca7');
    if (!grid) {
      overview?.remove();
      overview = undefined;
      return [];
    }
    if (overview?.parentElement !== grid) {
      overview = document.createElement('details');
      overview.className = 'scwv-overview';
      overview.append(document.createElement('summary'), document.createElement('div'));
      grid.append(overview);
      overviewKey = undefined;
    }
    overview.lang = language;
    overview.dir = direction(language);
    const [summary, list] = overview.children;
    let updated = 0;
    let total = 0;
    for (const { resource, qualities } of context.products) {
      total += qualities.length;
      for (const quality of qualities) {
        const { quoteDays } = priceRule(preferences, resource, quality);
        if (selectedDates(day, quoteDays).every(({ date }) => hasCandle(quotes.get(`${resource}/${quality}/${date}`)))) {
          updated += 1;
        }
      }
    }
    const summaryLabel = text('overviewSummary', updated, total);
    if (summary.textContent !== summaryLabel) summary.textContent = summaryLabel;
    const key = `${context.id}/${language}`;
    if (key === overviewKey) return context.overviewRows;

    context.overviewRows = [];
    const groups = context.products.map(({ resource, qualities }) => {
      const group = document.createElement('div');
      const name = document.createElement('b');
      name.textContent = productName(resource);
      group.append(name);
      for (const quality of qualities) {
        const line = document.createElement('div');
        line.textContent = `Q${quality}`;
        line.dataset.resource = resource;
        line.dataset.quality = quality;
        group.append(line);
        context.overviewRows.push({ resource, quality, line });
      }
      return group;
    });
    list.replaceChildren(...groups);
    overviewKey = key;
    return context.overviewRows;
  }

  function render(context) {
    if (!text) return;
    const day = tradingDay();
    const snapshot = context.snapshot;
    const { display } = preferences;
    const quotes = new Map(snapshot?.quotes
      .filter(quote => snapshot.date === day.date || hasCandle(quote))
      .map(quote => [`${quote.resource}/${quote.quality}/${quote.date}`, quote]));
    const rows = context.incoming?.rows ?? context.detail?.rows ?? overviewRows(context, day, quotes);

    for (const { resource, quality, line } of rows) {
      const { quoteDays, discount } = priceRule(preferences, resource, quality);
      const days = selectedDates(day, quoteDays).map(({ date, label }) =>
        ({ date, label, quote: quotes.get(`${resource}/${quality}/${date}`) }));
      const editIndex = Math.max(0, days.findIndex(({ quote }) => quote?.status === 'price'));
      const helpIndex = days.findIndex(({ quote }) => quote &&
        !['price', 'no-trades', 'unsupported', 'sign-in'].includes(quote.status));
      let pill = line.querySelector(`:scope > .${quoteClass}`);
      if (!pill) {
        pill = document.createElement('span');
        pill.className = quoteClass;
        if (context.incoming) pill.classList.add('scwv-contract-quote');
        line.append(pill);
      }
      pill.lang = language;
      pill.dir = direction(language);
      pill.dataset.layout = display.layout;
      const children = days.map(({ date, label, quote }, index) => {
        const daily = document.createElement('span');
        daily.className = 'scwv-daily-quote';
        daily.dataset.date = date;
        daily.dataset.state = quote?.status ?? 'checking';
        const dateText = `${date} UTC`;
        const title = [`Q${quality}`, dateText];
        const edit = display.discounted && index === editIndex
          ? discountButton(resource, quality, discount, line) : null;

        if (quote?.status === 'price') {
          if (display.vwap) daily.append(textPart(text(`${label}Vwap`), priceText(quote.vwap)));
          if (display.discounted) {
            const caption = display.vwap ? text('discounted') : `${text(label)} · ${text('discounted')}`;
            const price = textPart(caption, priceText(quote.vwap * (1 - discount / 100)));
            if (edit) price.append(' ', edit);
            daily.append(price);
          }
          title.push(text(quote.source === 'native' ? 'nativeSource' : 'officialSource'), text('discountApplied', discount));
        } else {
          const status = document.createElement('span');
          status.className = 'scwv-status';
          const message = context.readError && !hasCandle(quote) ? text('worker') : quoteStatus(quote, snapshot?.stage, text);
          status.textContent = `${text(label)} · ${message}`;
          daily.append(status);
          if (edit) daily.append(edit);
          if (quote?.detail?.stage === 'token') title.push(text('chartToken'));
          if (quote?.status === 'forbidden') title.push(text('chartAccess'));
        }
        if (display.date) {
          const stamp = document.createElement('small');
          stamp.dir = 'ltr';
          stamp.textContent = dateText;
          daily.append(stamp);
        }
        if (index === helpIndex && quote.retryAt > Date.now()) {
          const nextRead = document.createElement('small');
          nextRead.textContent = text('nextRead', timeText(quote.retryAt));
          daily.append(nextRead);
        }
        if (index === helpIndex && display.chartLink) daily.append(chartLink({ realm: context.realm, resource }, quality, text));
        daily.title = title.join(' · ');
        return daily;
      });
      show(pill, children, JSON.stringify([language, resource, quality,
        ...children.map(child => [child.dataset.state, child.title, child.textContent])]));
    }
  }

  async function readSnapshot(context, peek) {
    try {
      return await chrome.runtime.sendMessage({
        type: 'warehouse-vwap:quotes',
        pathname: location.pathname,
        realm: context.realm,
        products: context.products,
        autoFetch: context.autoFetch,
        peek,
      });
    } catch {
      return null;
    }
  }

  async function refresh(context) {
    if (current !== context) return;
    if (context.pending) {
      context.refreshAgain = true;
      return;
    }
    clearTimeout(refreshTimer);
    context.pending = true;
    let result = await readSnapshot(context, true);

    // Paint existing prices before the next market request can block a row.
    if (current === context && readContext()?.id === context.id && result) {
      context.snapshot = result;
      context.readError = false;
      render(context);
      if (result.refreshAt <= Date.now() && context.autoFetch) {
        result = await readSnapshot(context, false);
      }
    }
    context.pending = false;
    if (current !== context || readContext()?.id !== context.id) return;

    if (result) context.snapshot = result;
    context.readError = !result;
    render(context);
    if (context.refreshAgain) {
      context.refreshAgain = false;
      void refresh(context);
      return;
    }
    const wait = result ? Math.max(1000, result.refreshAt - Date.now()) : 15 * 60_000;
    refreshTimer = setTimeout(() => {
      render(context);
      void refresh(context);
    }, wait);
  }

  async function updateLocale() {
    const next = uiLanguage(preferences.language, browserLanguage);
    if (next === language) return;
    if (!catalogReads.has(next)) {
      catalogReads.set(next, chrome.runtime.sendMessage({
        type: 'warehouse-vwap:locale', pathname: location.pathname, language: next,
      }).catch(() => null));
    }
    const messages = await catalogReads.get(next);
    if (!messages) {
      catalogReads.delete(next);
      return;
    }
    if (next !== uiLanguage(preferences.language, browserLanguage)) return;
    language = next;
    text = translator(messages);
    if (current) render(current);
  }

  function scan(refreshNow = false) {
    if (discountEditor?.open && discountEditor.dataset.path !== location.pathname) discountEditor.close();
    const context = readContext();
    if (current?.incoming) {
      const lines = new Set(context?.incoming?.rows.map(({ line }) => line));
      for (const { line } of current.incoming.rows) {
        if (!lines.has(line)) line.querySelector(`:scope > .${quoteClass}`)?.remove();
      }
    }
    if (!context) {
      if (current) {
        current = null;
        clearTimeout(refreshTimer);
        overview?.remove();
        overview = undefined;
        document.querySelectorAll(`.${quoteClass}`).forEach(node => node.remove());
      }
      return;
    }
    if (current?.id !== context.id) {
      clearTimeout(refreshTimer);
      if (current?.realm === context.realm) context.snapshot = current.snapshot;
      if (!context.isOverview) {
        overview?.remove();
        overview = undefined;
      }
      current = context;
      refreshNow = true;
    } else {
      current.detail = context.detail;
      current.incoming = context.incoming;
      current.products = context.products;
      current.autoFetch = context.autoFetch;
    }
    void updateLocale();
    render(current);
    if (refreshNow) void refresh(current);
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    if (event.data?.type === 'scwv:native-inventory') {
      const { realm, products, companyId, playerId, observedAt } = event.data;
      inventory = [0, 1, 2].includes(realm) && Array.isArray(products) ? { realm, products } : undefined;
      if (inventory) {
        void chrome.runtime.sendMessage({
          type: 'warehouse-vwap:inventory', ...inventory, companyId, playerId, observedAt,
        }).catch(() => {});
      }
      void ready.then(() => { if (document.body) scan(); });
      return;
    }
    if (event.data?.type !== 'scwv:native-daily-chart') return;
    const { resource, realm, quality, data, startedAt } = event.data;
    const pathname = location.pathname;
    if (Number(chartRoute.exec(pathname)?.[1]) !== resource) return;
    void chrome.runtime.sendMessage({
      type: 'warehouse-vwap:native-chart', pathname, resource, realm, quality, data, startedAt,
    }).catch(() => {});
  });

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'warehouse-vwap:product') {
      reply({ resource: readContext()?.detail?.resource });
      return;
    }
    if (message?.type === 'warehouse-vwap:refresh') {
      void ready.then(() => scan(true));
      return;
    }
    if (message?.type !== 'warehouse-vwap:market') return;
    const { realm, resource, operation, dispatchBy } = message;
    const context = readContext();
    const product = context?.products.find(product => product.resource === resource);
    if (!context?.autoFetch || realm !== context.realm || !product ||
        !Number.isFinite(dispatchBy) || Date.now() >= dispatchBy ||
        (operation?.stage !== 'token' && (operation?.stage !== 'chart' ||
          !product.qualities.includes(operation.quality) || typeof operation.token !== 'string'))) {
      reply({ skipped: true });
      return;
    }
    readMarket(operation, { realm, resource }).then(reply, () => reply({ status: 0, issue: 'network' }));
    return true;
  });

  const ready = chrome.storage.local.get(settingsKeys).catch(() => ({})).then(settings => {
    Object.assign(storedPreferences, { ...settings, ...storedPreferences });
    preferences = readPreferences(storedPreferences);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const previous = preferences;
    const settingsChanged = settingsKeys.filter(key => Object.hasOwn(changes, key));
    if (settingsChanged.length) {
      for (const key of settingsChanged) storedPreferences[key] = changes[key].newValue;
      preferences = readPreferences(storedPreferences);
    }
    if (!current) return;
    const cacheChanged = changes.quoteCache && current.products.some(({ resource, qualities }) => qualities.some(quality => {
      const key = `${current.realm}/${resource}/${quality}`;
      const { oldValue, newValue } = changes.quoteCache;
      return JSON.stringify(oldValue?.entries?.[key]) !== JSON.stringify(newValue?.entries?.[key]);
    }));
    const now = Date.now();
    const slot = changes.nextRequestAt;
    const slotReleased = current.autoFetch && slot?.oldValue > now && (slot.newValue ?? 0) <= now;
    if (cacheChanged || slotReleased || previous.autoFetch !== preferences.autoFetch || previous.scope !== preferences.scope) {
      scan(true);
    } else if (settingsChanged.length) {
      void updateLocale();
      render(current);
    }
  });

  async function startWarehouse() {
    await ready;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scan(true);
    });
    window.addEventListener('pageshow', () => scan(true));
    window.addEventListener('popstate', () => scan(true));
    new MutationObserver(() => {
      if (scanTimer || (!current && !routePattern.test(location.pathname))) return;
      scanTimer = setTimeout(() => {
        scanTimer = undefined;
        scan();
      }, 80);
    }).observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href', 'src'],
    });
    scan();
  }
  if (document.body) void startWarehouse();
  else document.addEventListener('DOMContentLoaded', startWarehouse, { once: true });
})();
