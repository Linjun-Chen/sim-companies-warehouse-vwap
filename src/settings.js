import { settingsKeys, readPreferences, readQuoteDays, patchSettings, onSave, setNotice, language, text } from './defaults.js';
import './product-names.js';

const productNames = globalThis.scwvProductNames;
const { patchProductRules } = globalThis.scwvPreferences;
const find = selector => document.querySelector(selector);
const picker = find('#product-picker');
const query = find('#product-query');
const datalist = find('#products');
const pickerNotice = find('#picker-notice');
const ruleForm = find('#product-rules');
const ruleNotice = ruleForm.querySelector('output');
const gradeTable = find('#quality-settings');
const undo = ruleForm.querySelector('[type="reset"]');
const base = [find('#product-defaults [name="discount"]'), find('#product-defaults [name="quoteDays"]')];

const template = find('#quality-row');
const rows = find('#quality-rows');
const grades = [];
for (let quality = 0; quality <= 12; quality += 1) {
  const row = template.content.firstElementChild.cloneNode(true);
  const inputs = [...row.querySelectorAll('input, select')];
  row.querySelector('th').textContent = 'Q' + quality;
  rows.append(row);
  grades.push(inputs);
}

const keys = [...settingsKeys, 'knownProducts'];
const stored = await chrome.storage.local.get(keys);
let preferences = readPreferences(stored);
let productId;

function productName(id) {
  const names = productNames[id]?.split(' / ');
  return names?.[language === 'zh-CN' ? 0 : 1] ?? stored.knownProducts?.[id] ?? text('product');
}

function productLabel(id) {
  return `${productName(id)} · #${id}`;
}

function updateProducts() {
  const ids = new Set([
    ...Object.keys(productNames),
    ...Object.keys(stored.knownProducts ?? {}),
    ...Object.keys(preferences.productRules),
  ]);
  const options = [...ids].sort((a, b) => productName(a).localeCompare(productName(b), language));
  datalist.replaceChildren(...options.map(id => {
    const option = document.createElement('option');
    option.value = productLabel(id);
    option.dataset.id = id;
    if (Object.hasOwn(preferences.productRules, id)) option.label = text('hasRules');
    return option;
  }));
}

function localizeProducts() {
  grades.forEach(([discount, quoteDays], quality) => {
    discount.setAttribute('aria-label', `Q${quality} ${text('discount')}`);
    quoteDays.setAttribute('aria-label', `Q${quality} ${text('quoteDays')}`);
    for (const option of quoteDays.options) option.textContent = text(option.dataset.message);
  });
  if (productId) find('#product-name').textContent = productLabel(productId);
  updateProducts();
}

function inheritValues() {
  base[0].placeholder = String(preferences.discount);
  for (const [discount] of grades) {
    discount.placeholder = base[0].value || base[0].placeholder;
  }
}

function showRules() {
  const product = preferences.productRules[productId] ?? {};
  function show([discount, quoteDays], rule) {
    discount.value = discount.defaultValue = rule?.discount ?? '';
    quoteDays.value = quoteDays.dataset.saved = readQuoteDays(rule) ?? '';
  }
  show(base, product);
  grades.forEach((inputs, quality) => show(inputs, product.qualities?.[quality]));
  undo.hidden = true;
  inheritValues();
}

function hasDraft() {
  return [base, ...grades].some(([discount, quoteDays]) =>
    discount.value !== discount.defaultValue || discount.validity.badInput ||
    quoteDays.value !== quoteDays.dataset.saved);
}

function openProduct(id) {
  if (!Number.isSafeInteger(id) || id < 1) return;
  if (ruleForm.getAttribute('aria-busy') === 'true') {
    setNotice(pickerNotice, 'saving');
    return;
  }
  if (productId && id !== productId && hasDraft()) {
    setNotice(pickerNotice, 'saveDraftFirst');
    return;
  }
  setNotice(pickerNotice);
  query.value = '';
  if (id === productId) return;
  productId = id;
  find('#product-name').textContent = productLabel(id);
  ruleForm.hidden = false;
  gradeTable.open = false;
  setNotice(ruleNotice);
  showRules();
}

const searchTerm = value => value.trim().normalize('NFKC').toLowerCase();
picker.addEventListener('submit', event => {
  event.preventDefault();
  const term = searchTerm(query.value);
  const number = /^#?\s*(\d+)$/.exec(term)?.[1];
  if (Number.isSafeInteger(Number(number)) && Number(number) > 0) {
    openProduct(Number(number));
    return;
  }
  const options = [...datalist.options].map(option => {
    const id = option.dataset.id;
    const names = productNames[id]?.split(' / ') ?? [productName(id)];
    const knownName = stored.knownProducts?.[id];
    return { id, terms: [option.value, ...names, knownName].filter(Boolean).map(searchTerm) };
  });
  const exact = options.filter(option => option.terms.includes(term));
  const matches = exact.length ? exact : options.filter(option => term && option.terms.some(name => name.includes(term)));
  if (matches.length === 1) openProduct(Number(matches[0].id));
  else setNotice(pickerNotice, matches.length ? 'chooseProduct' : 'productMissing');
});

query.addEventListener('input', () => setNotice(pickerNotice));
ruleForm.addEventListener('input', () => {
  undo.hidden = !hasDraft();
  inheritValues();
});
ruleForm.addEventListener('reset', event => {
  event.preventDefault();
  if (ruleForm.getAttribute('aria-busy') === 'true') return;
  setNotice(pickerNotice);
  setNotice(ruleNotice);
  showRules();
});
gradeTable.addEventListener('invalid', () => { gradeTable.open = true; }, true);

onSave(ruleForm, async () => {
  const changes = [base, ...grades].map(([discount, quoteDays], index) => {
    const change = { quality: index === 0 ? null : index - 1 };
    if (discount.value !== discount.defaultValue) change.discount = discount.value === '' ? null : discount.valueAsNumber;
    if (quoteDays.value !== quoteDays.dataset.saved) change.quoteDays = quoteDays.value || null;
    return change;
  }).filter(change => 'discount' in change || 'quoteDays' in change);
  stored.productRules = await patchProductRules(productId, changes);
  preferences = readPreferences(stored);
  showRules();
  setNotice(pickerNotice);
  updateProducts();
});

const appearance = find('#appearance');
let savedAppearance = {};
function showAppearance() {
  const { autoFetch, scope, refreshFormerStock, theme, display: { vwap, discounted, precision, today: _today, ...display } } = preferences;
  const prices = vwap ? (discounted ? 'both' : 'vwap') : 'discounted';
  const values = { autoFetch, scope, refreshFormerStock, theme, ...display, prices, precision: String(precision) };
  for (const [key, value] of Object.entries(values)) {
    const control = appearance.elements.namedItem(key);
    const property = control.type === 'checkbox' ? 'checked' : 'value';
    if (!(key in savedAppearance) || control[property] === savedAppearance[key]) control[property] = value;
  }
  savedAppearance = values;
}

showAppearance();
onSave(appearance, controls => {
  const changes = {};
  const display = {};
  for (const [key, saved] of Object.entries(savedAppearance)) {
    const control = controls.namedItem(key);
    const value = control.type === 'checkbox' ? control.checked : control.value;
    if (value === saved) continue;
    if (key === 'prices') {
      display.vwap = value !== 'discounted';
      display.discounted = value !== 'vwap';
    } else if (key in preferences.display) {
      display[key] = key === 'precision' && value !== 'auto' ? Number(value) : value;
    } else {
      changes[key] = value;
    }
  }
  if (Object.keys(display).length) changes.display = display;
  return patchSettings(changes);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const updated = keys.filter(key => Object.hasOwn(changes, key));
  if (!updated.length) return;
  for (const key of updated) stored[key] = changes[key].newValue;
  preferences = readPreferences(stored);
  if (changes.quoteSettings) showAppearance();
  if (changes.productRules || changes.knownProducts) updateProducts();
  if (productId) {
    if (changes.productRules && !hasDraft()) showRules();
    else inheritValues();
  }
});

document.addEventListener('warehouse-vwap:language', localizeProducts);
localizeProducts();
openProduct(Number(new URLSearchParams(location.search).get('resource')));
