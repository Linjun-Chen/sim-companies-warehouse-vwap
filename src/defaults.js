import './preferences.js';
import './dates.js';
import './i18n.js';

export const { settingsKeys, readPreferences, readQuoteDays } = globalThis.scwvPreferences;
const { tradingDay, selectedDates } = globalThis.scwvDates;
const { languages, uiLanguage, direction, loadCatalog, translator } = globalThis.scwvI18n;
const browserLanguage = chrome.i18n.getUILanguage();

export let language;
export let text;

export function patchSettings(changes) {
  if (!Object.keys(changes).length) return;
  return navigator.locks.request('warehouse-vwap:quote-settings', async () => {
    const { quoteSettings } = await chrome.storage.local.get('quoteSettings');
    const settings = { ...quoteSettings, ...changes };
    if (changes.display) settings.display = { ...quoteSettings?.display, ...changes.display };
    if (changes.quoteDays) delete settings.days;
    await chrome.storage.local.set({ quoteSettings: settings });
    return settings;
  });
}

export function onSave(form, save) {
  const notice = form.querySelector('output');
  form.addEventListener('input', () => {
    if (form.getAttribute('aria-busy') !== 'true') setNotice(notice);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.getAttribute('aria-busy') === 'true') return;
    const controls = [...form.elements].filter(control => 'disabled' in control && !control.disabled);
    form.setAttribute('aria-busy', 'true');
    for (const control of controls) control.disabled = true;
    try {
      setNotice(notice, 'saving');
      await save(form.elements);
      setNotice(notice, 'saved');
    } catch {
      setNotice(notice, 'saveFailed');
    } finally {
      for (const control of controls) control.disabled = false;
      form.removeAttribute('aria-busy');
    }
  });
}

export function setNotice(output, message) {
  if (message) output.dataset.message = message;
  else delete output.dataset.message;
  output.textContent = message ? text(message) : '';
}

async function localize(preference) {
  const nextLanguage = uiLanguage(preference, browserLanguage);
  if (language === nextLanguage) return;
  const messages = await loadCatalog(nextLanguage);
  if (nextLanguage !== uiLanguage(readPreferences(stored).language, browserLanguage)) return;
  language = nextLanguage;
  text = translator(messages);
  document.documentElement.lang = language;
  document.documentElement.dir = direction(language);
  for (const element of document.querySelectorAll('[data-message]')) {
    element.textContent = text(element.dataset.message);
  }
  for (const element of document.querySelectorAll('[data-placeholder]')) {
    element.placeholder = text(element.dataset.placeholder);
  }
  for (const element of document.querySelectorAll('[data-label]')) {
    element.setAttribute('aria-label', text(element.dataset.label));
  }
  document.dispatchEvent(new Event('warehouse-vwap:language'));
}

const form = document.querySelector('#defaults');
const { discount, quoteDays } = form.elements;
const preview = document.querySelector('#date-preview');
const todayControl = document.querySelector('#show-today');
const todayNotice = document.querySelector('#today-notice');
const languageControl = document.querySelector('#language');
const defaultsKeys = ['discount', 'quoteSettings'];
const stored = await chrome.storage.local.get(defaultsKeys);
let dateTimer;
let savedQuoteDays = quoteDays.value;
let savingToday = false;
if (languageControl) {
  for (const [tag, name] of Object.entries(languages)) {
    const option = new Option(name, tag);
    option.lang = tag;
    option.dir = direction(tag);
    languageControl.add(option);
  }
}

function renderDates() {
  if (!text) return;
  const day = tradingDay();
  preview.replaceChildren(...selectedDates(day, quoteDays.value).map(({ date, label }) => {
    const line = document.createElement('span');
    const value = document.createElement('bdi');
    value.dir = 'ltr';
    value.textContent = `${date} UTC`;
    line.append(`${text(label)} · `, value);
    return line;
  }));
  clearTimeout(dateTimer);
  dateTimer = setTimeout(renderDates, Math.max(1, day.nextDay - Date.now()));
}

async function loadDefaults() {
  const preferences = readPreferences(stored);
  const value = String(preferences.discount);
  if (discount.value === discount.defaultValue) discount.value = value;
  discount.defaultValue = value;
  if (quoteDays.value === savedQuoteDays) quoteDays.value = preferences.quoteDays;
  savedQuoteDays = preferences.quoteDays;
  if (!savingToday) todayControl.checked = preferences.display.today;
  if (languageControl) {
    languageControl.value = Object.hasOwn(languages, preferences.language) ? preferences.language : 'auto';
  }
  document.documentElement.dataset.theme = preferences.theme;
  await localize(preferences.language);
  renderDates();
}

await loadDefaults();
todayControl.disabled = false;
todayControl.addEventListener('change', async () => {
  if (savingToday) return;
  const today = todayControl.checked;
  savingToday = true;
  todayControl.disabled = true;
  setNotice(todayNotice, 'saving');
  try {
    await patchSettings({ display: { today } });
    setNotice(todayNotice, 'saved');
  } catch {
    todayControl.checked = readPreferences(stored).display.today;
    setNotice(todayNotice, 'saveFailed');
  } finally {
    savingToday = false;
    todayControl.disabled = false;
  }
});
quoteDays.addEventListener('input', renderDates);
onSave(form, async () => {
  const changes = {};
  if (discount.value !== discount.defaultValue) changes.discount = discount.valueAsNumber;
  if (quoteDays.value !== savedQuoteDays) changes.quoteDays = quoteDays.value;
  const saved = await patchSettings(changes);
  if (!saved) return;
  if ('discount' in changes) discount.value = discount.defaultValue = String(saved.discount);
  if ('quoteDays' in changes) quoteDays.value = savedQuoteDays = saved.quoteDays;
  renderDates();
});

languageControl?.addEventListener('change', async () => {
  const notice = document.querySelector('#language-notice');
  setNotice(notice);
  try {
    await patchSettings({ language: languageControl.value });
  } catch {
    languageControl.value = readPreferences(stored).language;
    setNotice(notice, 'saveFailed');
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !defaultsKeys.some(key => Object.hasOwn(changes, key))) return;
  for (const key of defaultsKeys) {
    if (changes[key]) stored[key] = changes[key].newValue;
  }
  void loadDefaults();
});
