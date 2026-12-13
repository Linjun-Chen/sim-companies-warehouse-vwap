(() => {
  const routePattern = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?headquarters\/warehouse(?:\/([^/]+))?\/?$/i;
  const resourcePattern = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?encyclopedia\/(\d+)\/resource\/(\d+)\/?$/i;
  const companyPattern = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?company\/([012])\/[^/]+\/?$/i;
  const resourceImagePattern = /\/images\/(?:resources|resource\/[^/]+)\/([\w-]+)(?:\.[a-f0-9]+)?\.png$/i;
  const chartRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?market\/resource\/(\d+)\/chart\/?$/i;
  const { settingsKeys, readPreferences, priceRule } = globalThis.scwvPreferences;
  const { DAY_SECONDS, isoDate, utcTimestamp, tradingDay, selectedDates } = globalThis.scwvDates;
  const { uiLanguage, direction, translator } = globalThis.scwvI18n;
  const { readMarket } = globalThis.scwvMarketRequest;
  const productNames = globalThis.scwvProductNames;
  const productIcons = globalThis.scwvProductIcons;
  const browserLanguage = chrome.i18n.getUILanguage();
  const quoteClass = 'scwv-quote';
  const pageEvents = new AbortController();
  const catalogReads = new Map();
  const priceFormats = new Map();
  const percentageFormats = new Map();
  const gameNumberFormats = new Map();
  const timeFormats = new Map();
  const statuses = {
    'cache-only': 'cacheMissing',
    missing: 'candleMissing',
    'sign-in': 'signIn',
    forbidden: 'forbidden',
    'rate-limited': 'rateLimited',
    unsupported: 'unsupported',
    'no-trades': 'noTrades',
    'await-close': 'todayUnavailable',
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
  let observer;
  let scanTimer;
  let refreshTimer;
  let nextDetailsId = 0;

  function clearQuotes() {
    overview?.remove();
    overview = undefined;
    document.querySelectorAll(`.${quoteClass}`).forEach(node => node.remove());
  }

  function detachPage() {
    // Chrome can leave content-script listeners in an open tab after an extension reload.
    if (pageEvents.signal.aborted) return;
    pageEvents.abort();
    observer?.disconnect();
    clearTimeout(scanTimer);
    clearTimeout(refreshTimer);
    discountEditor?.remove();
    discountEditor = undefined;
    current = null;
    clearQuotes();
  }

  function checkConnection() {
    if (pageEvents.signal.aborted) return false;
    if (globalThis.chrome?.runtime?.id) return true;
    detachPage();
    return false;
  }

  async function sendToWorker(message) {
    if (!checkConnection()) return null;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      if (error?.message === 'Extension context invalidated.') detachPage();
      else checkConnection();
      return null;
    }
  }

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

  function contractDate(value, latestDay) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
        !Number.isFinite(utcTimestamp(value.slice(0, 10)))) return;
    const day = Math.floor(Date.parse(value) / (DAY_SECONDS * 1000)) * DAY_SECONDS;
    if (Number.isFinite(day) && day <= latestDay) return isoDate(day);
  }

  function readOfferPrice(price) {
    const nativeLang = /^\/([a-z]{2}(?:-[a-z]{2})?)\/headquarters\//i.exec(location.pathname)?.[1]
      ?? document.documentElement.lang;
    const locale = /^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(nativeLang) ? nativeLang : 'en';
    if (!gameNumberFormats.has(locale)) {
      const format = new Intl.NumberFormat(locale);
      const parts = format.formatToParts(12345.6);
      gameNumberFormats.set(locale, {
        decimal: parts.find(part => part.type === 'decimal')?.value ?? '.',
        group: parts.find(part => part.type === 'group')?.value,
        digits: format.resolvedOptions().numberingSystem === 'latn' ? [] :
          Array.from({ length: 10 }, (_, number) => format.format(number)),
      });
    }
    const { decimal, group, digits } = gameNumberFormats.get(locale);
    let amount = price.textContent.replace(/[\s\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
    if (!amount.startsWith('$')) return;
    amount = amount.slice(1);
    if (group) amount = amount.replaceAll(group, '');
    amount = amount.replace(decimal, '.');
    for (const [number, digit] of digits.entries()) amount = amount.replaceAll(digit, String(number));
    // The game shows the contract's unit price with exactly three decimal places.
    if (/^\d+\.\d{3}$/.test(amount) && Number.isFinite(Number(amount))) return Number(amount);
  }

  function readIncoming() {
    const rows = [];
    const gradesByProduct = new Map();
    const targets = new Map();
    const day = tradingDay();
    const latestDay = day.timestamp + DAY_SECONDS;
    let realm;
    // A generated game class can change. Only accept an unambiguous total
    // beside the seller, never a time or price from another card or our UI.
    for (const card of document.querySelectorAll('div[tabindex="0"][aria-label]')) {
      const info = card.firstElementChild;
      const icon = info?.firstElementChild;
      const line = info?.lastElementChild;
      const seller = line?.querySelector(':scope > a[href]');
      const company = seller?.origin === location.origin && companyPattern.exec(seller.pathname);
      const price = line?.querySelector(':scope > b');
      if (!company || !price) continue;

      const totals = card.querySelectorAll(':scope > div:not(:first-child) > :is(.erbaczv1, div:has(> b):has(time[datetime]))');
      if (totals.length !== 1) continue;
      const [total] = totals;
      const src = icon?.querySelector(':scope > img')?.src ?? '';
      const image = resourceImagePattern.exec(src.split(/[?#]/, 1)[0]);
      const resource = productIcons.get(image?.[1].toLowerCase());
      const quality = getQuality(icon?.querySelector(':scope > span'));
      if (resource === undefined || quality === null) continue;

      // Both parties to a contract are in the same realm.
      const sellerRealm = Number(company[1]);
      realm ??= sellerRealm;
      if (realm !== sellerRealm) continue;
      const sentAt = total.querySelector('time[datetime]')?.dateTime ?? '';
      const date = contractDate(sentAt, latestDay);
      rows.push({
        resource, quality, line, date, sentAt, offer: readOfferPrice(price),
        seller: seller.pathname, total: total.querySelector(':scope > b')?.textContent,
      });
      if (date) targets.set(`${resource}/${quality}/${date}`, { resource, quality, date });
      if (!gradesByProduct.has(resource)) gradesByProduct.set(resource, new Set());
      const grades = gradesByProduct.get(resource);
      if (grades.has(quality)) continue;
      grades.add(quality);
      const { quoteDays } = priceRule(preferences, resource, quality);
      const recentDates = selectedDates(day, quoteDays).map(target => target.date);
      if (preferences.display.today) recentDates.unshift(day.todayDate);
      for (const targetDate of recentDates) {
        targets.set(`${resource}/${quality}/${targetDate}`, { resource, quality, date: targetDate });
      }
    }
    if (!rows.length) return null;
    const products = [...gradesByProduct].sort(([a], [b]) => a - b)
      .map(([resource, grades]) => ({ resource, qualities: [...grades].sort((a, b) => a - b) }));
    const targetsByDate = [...targets.values()].sort((a, b) =>
      b.date.localeCompare(a.date) || a.resource - b.resource || a.quality - b.quality);
    return { realm, rows, products, targets: targetsByDate };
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
    const id = JSON.stringify([path, realm, products.map(({ resource, qualities }) => [resource, qualities]), incoming?.targets]);
    return { id, realm, detail, isOverview, incoming, products, autoFetch };
  }

  function show(node, children, key, restoreFocus = true) {
    if (node.dataset.rendered === key) return;
    const active = document.activeElement;
    const rowSelector = '.scwv-daily-quote, .scwv-quote-summary';
    const row = restoreFocus && node.contains(active) && active.closest(rowSelector);
    const disclosure = '.scwv-details-toggle';
    const control = row && ['.scwv-copy-price', '.scwv-discount-trigger', 'a', disclosure]
      .find(selector => active.matches(selector));
    node.replaceChildren(...children);
    node.dataset.rendered = key;
    if (control) {
      const date = row.dataset.date ?? row.dataset.sourceDate;
      const summary = node.querySelector('.scwv-quote-summary');
      const rows = [...node.querySelectorAll(rowSelector)];
      const replacement = rows.find(child =>
        (child.dataset.date ?? child.dataset.sourceDate) === date && child.dataset.kind === row.dataset.kind)
        ?? (control !== '.scwv-copy-price' ? summary : rows.find(child =>
          (child.dataset.date ?? child.dataset.sourceDate) === date &&
          !child.classList.contains('scwv-sent-quote')));
      const target = !replacement?.closest('[hidden]') && replacement?.querySelector(control);
      (target || node.querySelector(disclosure) || summary?.querySelector('.scwv-discount-trigger, a'))
        ?.focus({ preventScroll: true });
    }
  }

  function textPart(label, value) {
    const part = document.createElement('span');
    part.className = 'scwv-market-price';
    const number = document.createElement('b');
    number.textContent = value;
    const caption = quoteGroup('scwv-price-label');
    caption.textContent = `${label} `;
    part.append(caption, number);
    return part;
  }

  function priceText(amount, plain = false) {
    const { precision, localizedNumbers } = preferences.display;
    const digits = precision === 'auto' ? (amount < 10 ? 3 : 2) : precision;
    const locale = !plain && localizedNumbers ? language : 'en-US';
    const key = `${locale}/${digits}/${plain}`;
    if (!priceFormats.has(key)) {
      const options = plain ? { useGrouping: false } : {
        style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol',
      };
      priceFormats.set(key, new Intl.NumberFormat(locale, {
        ...options, minimumFractionDigits: digits, maximumFractionDigits: digits,
      }));
    }
    return priceFormats.get(key).format(amount);
  }

  function discountedPart(label, amount, edit) {
    const part = document.createElement('span');
    part.className = 'scwv-discounted-price';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'scwv-copy-price';
    button.textContent = priceText(amount);
    button.title = text('copyPrice', button.textContent);
    button.setAttribute('aria-label', button.title);
    button.append(quoteIcon('copy'));
    const status = document.createElement('output');
    status.className = 'scwv-copy-status';
    status.setAttribute('role', 'status');
    const value = priceText(amount, true);
    let timer;
    let attempt = 0;
    isolateQuoteControl(button);
    button.addEventListener('click', async event => {
      event.stopPropagation();
      if (!checkConnection()) return;
      const clicked = ++attempt;
      clearTimeout(timer);
      delete button.dataset.copied;
      status.textContent = '';
      let message;
      try {
        await navigator.clipboard.writeText(value);
        message = 'priceCopied';
      } catch {
        message = 'copyPriceFailed';
      }
      if (clicked !== attempt || !button.isConnected) return;
      button.dataset.copied = String(message === 'priceCopied');
      status.textContent = text(message);
      timer = setTimeout(() => {
        delete button.dataset.copied;
        status.textContent = '';
      }, 2000);
    });
    const actions = quoteGroup('scwv-price-controls');
    actions.append(button);
    if (edit) actions.append(' ', edit);
    if (label) {
      const caption = quoteGroup('scwv-price-label');
      caption.textContent = `${label} `;
      part.append(caption);
    }
    part.append(actions, status);
    return part;
  }

  function percentageText(ratio) {
    const locale = preferences.display.localizedNumbers ? language : 'en-US';
    if (!percentageFormats.has(locale)) {
      percentageFormats.set(locale, new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }));
    }
    return percentageFormats.get(locale).format(Math.abs(ratio));
  }

  function compactComparison(difference, amount = percentageText(difference)) {
    if (difference === 0) return text('contractSummaryEqual');
    return text(difference > 0 ? 'contractSummaryAbove' : 'contractSummaryBelow', amount);
  }

  function quoteDifference(offer, reference) {
    return (Math.round((offer / reference + Number.EPSILON) * 10_000) - 10_000) / 10_000;
  }

  function contractComparison(offer, vwap, compact = false) {
    if (offer === undefined) return text('contractPriceUnknown');
    const difference = quoteDifference(offer, vwap);
    if (compact) return compactComparison(difference);
    if (difference === 0) return text('contractAtMarket');
    const percentage = percentageText(difference);
    if (difference > 0) return text('contractAbove', percentage);
    const description = text('contractBelow', percentage);
    if (!language.startsWith('zh-')) return description;
    const locale = preferences.display.localizedNumbers ? language : 'en-US';
    const folds = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format((1 + difference) * 10);
    return `${description}（${folds} 折）`;
  }

  function referenceComparison(offer, reference, compact = false) {
    if (offer === undefined) return text('contractPriceUnknown');
    if (reference === 0) {
      if (compact) return compactComparison(offer, priceText(offer));
      return offer === 0 ? text('contractAtReference') : text('contractAboveReference', priceText(offer));
    }
    const difference = quoteDifference(offer, reference);
    if (compact) return compactComparison(difference);
    if (difference === 0) return text('contractAtReference');
    return text(difference > 0 ? 'contractAboveReference' : 'contractBelowReference', percentageText(difference));
  }

  function productName(resource) {
    const names = productNames?.[resource]?.split(' / ');
    return names?.[language === 'zh-CN' ? 0 : 1] ?? `${text('product')} #${resource}`;
  }

  function openDiscountEditor(resource, quality, line) {
    if (!checkConnection()) return;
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
      const field = addField(fields, `Q${grade}`, grade, product.qualities?.[grade]?.discount);
      if (grade === quality) field.className = 'scwv-selected-grade';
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
    const controls = [...inputs.map(({ input }) => input), cancel, save];
    let saving = false;
    form.addEventListener('input', () => { if (!saving) notice.textContent = ''; });
    dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (saving) return;
      const changes = inputs.filter(({ input }) => input.value !== input.defaultValue)
        .map(({ quality, input }) => ({ quality, discount: input.value === '' ? null : input.valueAsNumber }));
      saving = true;
      form.setAttribute('aria-busy', 'true');
      for (const control of controls) control.disabled = true;
      notice.textContent = text('saving');
      const saved = !changes.length || await sendToWorker({
        type: 'warehouse-vwap:discounts', pathname: location.pathname, resource, changes,
      });
      if (!checkConnection() || !dialog.open) return;
      if (saved) {
        dialog.close();
      } else {
        saving = false;
        notice.textContent = text('saveFailed');
        for (const control of controls) control.disabled = false;
        form.removeAttribute('aria-busy');
      }
    });

    dialog.addEventListener('click', checkConnection);
    dialog.addEventListener('keydown', checkConnection);
    dialog.addEventListener('close', () => {
      const focused = document.activeElement;
      const restoreFocus = focused === document.body || dialog.contains(focused);
      dialog.remove();
      if (discountEditor !== dialog) return;
      discountEditor = undefined;
      if (restoreFocus && dialog.dataset.path === location.pathname) {
        line.querySelector('.scwv-discount-trigger')?.focus({ preventScroll: true });
      }
    });
    dialog.append(title, form);
    document.body.append(dialog);
    discountEditor = dialog;
    dialog.showModal();
    const selected = inputs[quality + 1].input;
    selected.focus();
    selected.select();
  }

  function discountButton(resource, quality, discount, line, compact = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'scwv-discount-trigger';
    const applied = text('discountApplied', discount);
    if (compact) {
      const rate = quoteGroup('scwv-rate');
      rate.dir = 'ltr';
      rate.textContent = discount ? `−${discount}%` : '0%';
      button.append(rate);
    } else {
      button.textContent = applied;
    }
    button.append(quoteIcon('edit'));
    button.title = `${text('editDiscounts')} · Q${quality} · ${applied}`;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-haspopup', 'dialog');
    isolateQuoteControl(button);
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

  function isolateQuoteControl(control) {
    const stopActivationKey = event => {
      if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
    };
    control.addEventListener('keydown', stopActivationKey);
    control.addEventListener('keyup', stopActivationKey);
  }

  function quoteGroup(className) {
    const group = document.createElement('span');
    group.className = className;
    return group;
  }

  function quoteIcon(name) {
    const icon = quoteGroup(`scwv-icon scwv-icon-${name}`);
    icon.setAttribute('aria-hidden', 'true');
    return icon;
  }

  function quoteDate(date, basis = false) {
    const stamp = document.createElement('small');
    stamp.className = 'scwv-quote-date';
    stamp.dir = 'ltr';
    const year = quoteGroup('scwv-date-year');
    year.textContent = date.slice(0, 5);
    stamp.append(year, `${date.slice(5)} UTC`);
    stamp.title = stamp.textContent;
    if (basis) {
      const value = stamp.textContent;
      const isolated = direction(language) === 'rtl' ? `\u2066${value}\u2069` : value;
      stamp.title = text('quoteBasedOn', isolated);
      stamp.setAttribute('aria-label', stamp.title);
    }
    return stamp;
  }

  function quoteDay(label, stamp) {
    const day = quoteGroup('scwv-day');
    const period = quoteGroup('scwv-quote-period');
    period.textContent = `${text(label)} `;
    day.append(period);
    if (stamp) day.append(stamp, ' ');
    return day;
  }

  function appendQuoteDetails(row, label, prices, meta, stamp) {
    const values = quoteGroup('scwv-detail-values');
    values.append(prices);
    if (meta.childElementCount) values.append(meta);
    row.append(quoteDay(label, stamp), values);
  }

  function provisionalLabel() {
    const label = quoteGroup('scwv-provisional');
    label.textContent = text('todayProvisional');
    return label;
  }

  function chartLink({ realm, resource }, quality, text) {
    const link = document.createElement('a');
    link.href = `/market/resource/${resource}/chart/?realm=${realm}&quality=${quality}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const label = quoteGroup('scwv-chart-label');
    label.textContent = text('chart');
    link.append(quoteIcon('chart'), label);
    link.title = text('chartHint', quality);
    isolateQuoteControl(link);
    link.addEventListener('click', event => event.stopPropagation());
    return link;
  }

  function quoteSummary({ resource, quality, line, offer }, discount, base, chart, panel) {
    const incoming = Boolean(panel);
    const { quote, label, title, message, date } = base;
    const summary = quoteGroup(`scwv-quote-summary ${incoming ? 'scwv-contract-summary-line' : 'scwv-product-summary'}`);
    summary.dataset.kind = 'summary';
    summary.dataset.sourceDate = date ?? '';
    summary.dataset.state = quote?.status ?? 'checking';
    const { discounted, vwap } = preferences.display;
    const prices = quoteGroup('scwv-summary-prices');
    const heading = quoteDay(label, preferences.display.date && quoteDate(date, incoming && discounted));
    heading.title = title;
    const actions = quoteGroup('scwv-summary-actions');
    if (quote?.status === 'price') {
      if (vwap) prices.append(textPart(incoming ? text('quoteBasePrice') : 'VWAP', priceText(quote.vwap)));
      let basis = quote.vwap;
      if (discounted) {
        const reference = quote.vwap * (1 - discount / 100);
        prices.append(discountedPart(text(incoming ? 'quoteDiscountedPrice' : 'discounted'), reference));
        if (incoming) basis = Number(priceText(reference, true));
      }
      if (incoming) {
        const difference = quoteGroup('scwv-comparison');
        const compare = discounted ? referenceComparison : contractComparison;
        difference.textContent = compare(offer, basis, true);
        difference.title = compare(offer, basis);
        if (offer !== undefined) {
          const delta = basis === 0 ? offer : quoteDifference(offer, basis);
          difference.dataset.direction = delta > 0 ? 'above' : delta < 0 ? 'below' : 'equal';
        }
        prices.append(difference);
      }
    } else {
      const status = quoteGroup('scwv-status');
      status.textContent = message;
      prices.append(status);
      if (quote?.retryAt > Date.now()) {
        const nextRead = document.createElement('small');
        nextRead.textContent = text('nextRead', timeText(quote.retryAt));
        prices.append(nextRead);
      }
    }
    if (quote?.provisional) (incoming ? prices : heading).append(provisionalLabel());
    if (discounted) actions.append(discountButton(resource, quality, discount, line, !incoming));
    if (chart) actions.append(chart);
    if (panel) actions.append(detailsToggle(panel));
    if (incoming) {
      summary.append(heading, prices, actions);
    } else {
      const row = quoteGroup('scwv-product-line');
      row.append(heading, prices);
      summary.append(row, actions);
    }
    return summary;
  }

  function detailsToggle(panel) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'scwv-details-toggle scwv-contract-details-toggle';
    toggle.textContent = text('contractQuoteDetails');
    toggle.append(quoteIcon('chevron'));
    toggle.setAttribute('aria-controls', panel.id);
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    isolateQuoteControl(toggle);
    toggle.addEventListener('click', event => {
      event.stopPropagation();
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
    });
    return toggle;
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
    const showChart = display.chartLink && (context.realm === 0 || context.realm === 1);
    const quotes = new Map(snapshot?.quotes
      .filter(quote => (!quote.provisional || quote.date === day.todayDate) &&
        (snapshot.date === day.date || hasCandle(quote)))
      .map(quote => [`${quote.resource}/${quote.quality}/${quote.date}`, quote]));
    const rows = context.incoming?.rows ?? context.detail?.rows ?? overviewRows(context, day, quotes);
    const incoming = Boolean(context.incoming);
    const compact = incoming || Boolean(context.detail);

    for (const row of rows) {
      const { resource, quality, line, date: sentDate, sentAt, offer, seller, total } = row;
      const { quoteDays, discount } = priceRule(preferences, resource, quality);
      const getQuote = date => {
        const quote = quotes.get(`${resource}/${quality}/${date}`);
        if (quote || date !== day.todayDate) return quote;
        return { status: context.realm === 2 ? 'unsupported' : 'await-close' };
      };
      const dates = selectedDates(day, quoteDays);
      if (display.today) dates.unshift({ date: day.todayDate, label: 'today' });
      const summaryDay = compact ? dates.shift() : undefined;
      if (incoming) dates.unshift({ date: sentDate, label: 'contractDay' });
      const days = dates.map(({ date, label }) => ({ date, label, quote: getQuote(date) }));
      const editIndex = Math.max(0, days.findIndex(({ quote }) => quote?.status === 'price'));
      const retryNoticeIndex = days.findIndex(({ quote }) => quote &&
        !['price', 'no-trades', 'unsupported', 'sign-in', 'await-close'].includes(quote.status));
      let pill = line.querySelector(`:scope > .${quoteClass}`);
      if (!pill) {
        pill = document.createElement('span');
        pill.className = quoteClass;
        line.append(pill);
      }
      pill.classList.toggle('scwv-compact-quote', compact);
      pill.classList.toggle('scwv-contract-quote', incoming);
      pill.classList.toggle('scwv-product-quote', Boolean(context.detail));
      pill.lang = language;
      pill.dir = direction(language);
      pill.dataset.layout = display.layout;
      const children = days.map(({ date, label, quote }, index) => {
        const sent = label === 'contractDay';
        const daily = document.createElement('span');
        daily.className = 'scwv-daily-quote';
        if (sent) daily.classList.add('scwv-sent-quote');
        daily.dataset.date = date ?? '';
        daily.dataset.kind = label;
        daily.dataset.state = date ? quote?.status ?? 'checking' : 'unknown-date';
        const dateText = `${date} UTC`;
        const title = date ? [`Q${quality}`, dateText] : [`Q${quality}`];
        const edit = display.discounted && !compact && index === editIndex
          ? discountButton(resource, quality, discount, line) : null;
        const prices = quoteGroup('scwv-prices');
        const meta = quoteGroup('scwv-quote-meta');

        if (quote?.status === 'price') {
          if (display.vwap) {
            const caption = context.detail ? 'VWAP' : compact ? text('quoteBasePrice') : text(`${label}Vwap`);
            prices.append(textPart(caption, priceText(quote.vwap)));
          }
          if (sent) {
            const comparison = quoteGroup('scwv-comparison');
            comparison.textContent = contractComparison(offer, quote.vwap);
            prices.append(comparison);
          }
          if (display.discounted) {
            const afterDiscount = text(context.detail ? 'discounted' : 'quoteDiscountedPrice');
            const caption = display.vwap || compact ? afterDiscount : `${text(label)} · ${afterDiscount}`;
            prices.append(discountedPart(caption, quote.vwap * (1 - discount / 100), edit));
          }
          title.push(text(quote.source === 'native' ? 'nativeSource' : 'officialSource'), text('discountApplied', discount));
        } else {
          const status = document.createElement('span');
          status.className = 'scwv-status';
          const message = quoteMessage(quote);
          status.textContent = date ? message : text('contractDateUnknown');
          if (date && !compact) status.prepend(`${text(label)} · `);
          prices.append(status);
          if (edit) prices.append(edit);
          if (quote?.detail?.stage === 'token') title.push(text('chartToken'));
          if (quote?.status === 'forbidden') title.push(text('chartAccess'));
          const fallback = statuses[quote?.detail?.fallback];
          if (fallback) status.append(` · ${text('backgroundResult', text(fallback))}`);
        }
        if (quote?.provisional) prices.append(provisionalLabel());
        const stamp = date && display.date ? quoteDate(date) : null;
        if (stamp && !compact) meta.append(stamp);
        if (index === retryNoticeIndex && quote.retryAt > Date.now()) {
          const nextRead = document.createElement('small');
          nextRead.textContent = text('nextRead', timeText(quote.retryAt));
          meta.append(nextRead);
        }
        if (index === 0 && showChart && !compact) {
          meta.append(chartLink({ realm: context.realm, resource }, quality, text));
        }
        if (compact) {
          appendQuoteDetails(daily, label, prices, meta, stamp);
        } else {
          daily.append(prices);
          if (meta.childElementCount) daily.append(meta);
        }
        daily.title = title.join(' · ');
        return daily;
      });
      const renderKey = [language, context.realm, resource, quality,
        ...children.map(child => [child.dataset.state, child.title, child.textContent])];
      if (!compact) {
        show(pill, children, JSON.stringify(renderKey));
        continue;
      }

      const identity = JSON.stringify([location.pathname, context.realm, resource, quality, seller, sentAt, offer, total]);
      const sameQuote = pill.dataset.identity === identity;
      pill.dataset.identity = identity;
      const panel = quoteGroup(`scwv-quote-details ${incoming ? 'scwv-contract-details' : 'scwv-product-details'}`);
      if (incoming) {
        const previous = pill.querySelector('.scwv-contract-details');
        panel.id = previous?.id ?? `scwv-quote-details-${++nextDetailsId}`;
        panel.hidden = !sameQuote || previous?.hidden !== false;
      }
      const { date: summaryDate, label } = summaryDay;
      const quote = getQuote(summaryDate);
      const base = {
        date: summaryDate,
        label: label === 'today' && incoming && display.discounted ? 'contractTodayReference' : label,
        quote,
        message: quoteMessage(quote),
        title: [text(`${label}Vwap`), `${summaryDate} UTC`, text('discountApplied', discount)].join(' · '),
      };
      const chart = showChart ? chartLink({ realm: context.realm, resource }, quality, text) : null;
      const summary = quoteSummary(row, discount, base, chart, incoming ? panel : null);
      // If yesterday has no price, surface the selected prior day on its own
      // line. It never supplies the summary's date, comparison or copy action.
      const prior = incoming && label === 'yesterday' && ['missing', 'no-trades'].includes(quote?.status) &&
        days.at(-1)?.label === 'dayBefore' && days.at(-1).quote?.status === 'price' ? children.pop() : null;
      const content = [summary];
      if (incoming || children.length) {
        panel.append(...children);
        content.push(panel);
      }
      if (prior) {
        prior.classList.add('scwv-contract-alternate');
        content.push(prior);
      }
      show(pill, content,
        JSON.stringify([identity, base.title, summary.dataset.state, summary.textContent, ...renderKey]), sameQuote);
    }

    function quoteMessage(quote) {
      return context.readError && !hasCandle(quote) ? text('worker') : quoteStatus(quote, snapshot?.stage, text);
    }
  }

  function readSnapshot(context, peek) {
    return sendToWorker({
      type: 'warehouse-vwap:quotes',
      pathname: location.pathname,
      realm: context.realm,
      products: context.products,
      contracts: context.incoming?.targets,
      includeToday: !context.incoming && preferences.display.today,
      autoFetch: context.autoFetch,
      peek,
    });
  }

  async function refresh(context) {
    if (current !== context || !checkConnection()) return;
    if (context.pending) {
      context.refreshAgain = true;
      return;
    }
    clearTimeout(refreshTimer);
    context.pending = true;
    let result = await readSnapshot(context, true);

    // Paint existing prices before the next market request can block a row.
    if (result && checkConnection() && current === context && readContext()?.id === context.id) {
      context.snapshot = result;
      context.readError = false;
      render(context);
      if (result.refreshAt <= Date.now() && context.autoFetch) {
        result = await readSnapshot(context, false);
      }
    }
    context.pending = false;
    if (current !== context || !checkConnection()) return;
    if (readContext()?.id !== context.id) {
      scan();
      return;
    }

    if (result) context.snapshot = result;
    context.readError = !result;
    render(context);
    if (context.refreshAgain) {
      context.refreshAgain = false;
      void refresh(context);
      return;
    }
    // Reconnect to the local worker promptly. The worker still owns all
    // market request reservations, including any server-imposed cooldown.
    const now = Date.now();
    context.reconnectDelay = result ? 0 : Math.min((context.reconnectDelay || 1_000) * 5, 300_000);
    const checkAt = Math.min(result?.refreshAt ?? now + (context.reconnectDelay || 15 * 60_000), tradingDay(now).nextDay);
    refreshTimer = setTimeout(() => {
      if (current === context) scan(true);
    }, Math.max(1000, checkAt - now));
  }

  async function updateLocale() {
    const next = uiLanguage(preferences.language, browserLanguage);
    if (next === language) return;
    if (!catalogReads.has(next)) {
      catalogReads.set(next, sendToWorker({
        type: 'warehouse-vwap:locale', pathname: location.pathname, language: next,
      }));
    }
    const messages = await catalogReads.get(next);
    if (!messages) {
      catalogReads.delete(next);
      return;
    }
    if (!checkConnection() || next !== uiLanguage(preferences.language, browserLanguage)) return;
    language = next;
    text = translator(messages);
    if (current) render(current);
  }

  function scan(refreshNow = false) {
    if (!checkConnection()) return;
    if (discountEditor?.open && discountEditor.dataset.path !== location.pathname) discountEditor.close();
    const context = readContext();
    const previousRows = current?.incoming?.rows ?? current?.detail?.rows;
    if (previousRows) {
      const nextRows = context?.incoming?.rows ?? context?.detail?.rows ?? [];
      const lines = new Set(nextRows.map(({ line }) => line));
      for (const { line } of previousRows) {
        if (!lines.has(line)) line.querySelector(`:scope > .${quoteClass}`)?.remove();
      }
    }
    if (!context) {
      if (current) {
        current = null;
        clearTimeout(refreshTimer);
        clearQuotes();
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
    if (event.data?.type === 'scwv:native-auth') {
      const { realm, companyId, playerId, observedAt, confirmed } = event.data;
      void sendToWorker({ type: 'warehouse-vwap:auth', realm, companyId, playerId, observedAt, confirmed });
      if (inventory && (inventory.playerId !== playerId || inventory.companyId !== companyId)) {
        inventory = undefined;
        void ready.then(() => { if (document.body) scan(); });
      }
      return;
    }
    if (event.data?.type === 'scwv:native-inventory') {
      const { realm, products, companyId, playerId, observedAt } = event.data;
      inventory = [0, 1, 2].includes(realm) && Array.isArray(products)
        ? { realm, products, companyId, playerId } : undefined;
      if (inventory) {
        void sendToWorker({
          type: 'warehouse-vwap:inventory', ...inventory, observedAt,
        });
      }
      void ready.then(() => { if (document.body) scan(); });
      return;
    }
    if (event.data?.type !== 'scwv:native-daily-chart') return;
    const { resource, realm, quality, data, startedAt } = event.data;
    const pathname = location.pathname;
    if (Number(chartRoute.exec(pathname)?.[1]) !== resource) return;
    void sendToWorker({
      type: 'warehouse-vwap:native-chart', pathname, resource, realm, quality, data, startedAt,
    });
  }, { signal: pageEvents.signal });

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (!checkConnection() || sender.id !== chrome.runtime.id) return;
    if (message?.type === 'warehouse-vwap:product') {
      reply({ resource: readContext()?.detail?.resource });
      return;
    }
    if (message?.type === 'warehouse-vwap:incoming-targets') {
      const context = readContext();
      reply(context?.autoFetch && context.incoming
        ? { realm: context.realm, products: context.products, contracts: context.incoming.targets }
        : null);
      return;
    }
    if (message?.type === 'warehouse-vwap:refresh') {
      void ready.then(() => scan(true));
      return;
    }
    if (message?.type !== 'warehouse-vwap:market') return;
    const { realm, resource, operation, dispatchBy, incoming, workerTransport } = message;
    const context = readContext();
    const product = context?.products.find(product => product.resource === resource);
    if (!context?.autoFetch || realm !== context.realm || !product || ((incoming || workerTransport) && !context.incoming) ||
        !Number.isFinite(dispatchBy) || Date.now() >= dispatchBy ||
        (operation?.stage !== 'token' && (operation?.stage !== 'chart' ||
          !product.qualities.includes(operation.quality) || typeof operation.token !== 'string'))) {
      reply({ skipped: true });
      return;
    }
    if (workerTransport) {
      reply({ ready: true });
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
    if (area !== 'local' || !checkConnection()) return;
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
    const slot = changes.nextRequestAt;
    const slotChanged = current.autoFetch && slot && slot.oldValue !== slot.newValue;
    if (cacheChanged || slotChanged || previous.autoFetch !== preferences.autoFetch || previous.scope !== preferences.scope ||
      previous.display.today !== preferences.display.today) {
      scan(true);
    } else if (settingsChanged.length) {
      scan();
    }
  });

  async function startWarehouse() {
    await ready;
    if (!checkConnection()) return;
    const options = { signal: pageEvents.signal };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scan(true);
    }, options);
    window.addEventListener('pageshow', () => scan(true), options);
    window.addEventListener('online', () => scan(true), options);
    window.addEventListener('popstate', () => scan(true), options);
    observer = new MutationObserver(() => {
      if (scanTimer || (!current && !routePattern.test(location.pathname))) return;
      scanTimer = setTimeout(() => {
        scanTimer = undefined;
        scan();
      }, 80);
    });
    observer.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href', 'src', 'datetime'],
    });
    scan();
  }
  if (document.body) void startWarehouse();
  else document.addEventListener('DOMContentLoaded', startWarehouse, { once: true, signal: pageEvents.signal });
})();
