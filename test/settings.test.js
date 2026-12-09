import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

test('settings lock the active form and preserve editable drafts after a failed save', async t => {
  const [html, messages] = await Promise.all([
    readFile(new URL('../src/settings.html', import.meta.url), 'utf8'),
    readFile(new URL('../_locales/en/messages.json', import.meta.url), 'utf8').then(JSON.parse),
  ]);
  const { window } = new JSDOM(html, { url: 'https://extension.test/settings.html?resource=44' });
  t.after(() => window.close());
  const display = { precision: 4, chartLink: false };
  const values = { quoteSettings: { discount: 3, display }, productRules: { 44: { discount: 4 } } };
  const writes = [];
  const listeners = [];
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          return structuredClone(Object.fromEntries([keys].flat().map(key => [key, values[key]])));
        },
        async set(changes) {
          await new Promise((resolve, reject) => writes.push({ resolve, reject }));
          const events = Object.fromEntries(Object.entries(changes).map(([key, newValue]) =>
            [key, { oldValue: values[key], newValue }]));
          Object.assign(values, structuredClone(changes));
          for (const listener of listeners) listener(events, 'local');
        },
      },
      onChanged: { addListener: listener => listeners.push(listener) },
    },
    runtime: { getURL: path => `https://extension.test/${path}` },
    i18n: { getUILanguage: () => 'en' },
  };
  const globals = {
    chrome,
    document: window.document,
    location: window.location,
    Event: window.Event,
    Option: window.Option,
    navigator: { locks: { request: async (_name, task) => task() } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/_locales/en/messages.json');
    return Response.json(messages);
  });
  t.mock.method(globalThis, 'setTimeout', (original => (...args) => original(...args).unref())(setTimeout));
  await import('../src/settings.js');
  const settle = () => new Promise(resolve => setImmediate(resolve));

  const globalForm = document.querySelector('#defaults');
  const productForm = document.querySelector('#product-rules');
  const picker = document.querySelector('#product-picker');
  const quality = productForm.querySelectorAll('#quality-rows input')[7];
  const productNotice = productForm.querySelector('output');
  const reset = productForm.querySelector('[type="reset"]');
  const productSubmit = productForm.querySelector('[data-message="saveProduct"]');
  const number = globalForm.elements.discount;
  const days = globalForm.elements.quoteDays;
  const appearance = document.querySelector('#appearance');
  const former = appearance.elements.refreshFormerStock;
  const today = document.querySelector('#show-today');
  const todayNotice = document.querySelector('#today-notice');
  const { readPreferences, priceRule } = globalThis.scwvPreferences;

  for (const [settings, expected] of [
    [undefined, 'both'], [{ days: 1 }, 'yesterday'], [{ days: 7 }, 'both'], [{ quoteDays: 'day-before' }, 'day-before'],
  ]) {
    const preferences = readPreferences({ quoteSettings: settings, productRules: values.productRules });
    assert.equal(preferences.display.today, false);
    assert.equal(priceRule(preferences, 44, 7).quoteDays, expected);
  }
  assert.equal(readPreferences({ quoteSettings: { display: { today: 'true' } } }).display.today, false);
  assert.equal(today.checked, false);
  assert.equal(today.disabled, false);
  assert.equal(today.labels[0].textContent.trim(), 'Show today’s intraday prices');
  assert.equal(days.value, 'both');
  assert.equal(document.querySelectorAll('#date-preview > span').length, 2);
  assert.equal(globalForm.querySelector('[data-message="quoteDays"]').textContent, 'Historical quote days');
  assert.deepEqual([...days.options].map(option => option.value), ['yesterday', 'day-before', 'both']);
  assert.equal(quality.value, '');
  assert.equal(quality.placeholder, '4');
  quality.value = '8.5';
  quality.dispatchEvent(new window.Event('input', { bubbles: true }));
  productForm.requestSubmit();
  assert.equal(productNotice.dataset.message, 'saving');
  assert.ok(quality.disabled && reset.disabled && productSubmit.disabled);
  assert.equal(number.disabled, false);
  productForm.requestSubmit();
  productForm.reset();
  picker.querySelector('input').value = '16';
  picker.requestSubmit();
  assert.equal(picker.querySelector('output').dataset.message, 'saving');
  assert.match(productForm.querySelector('h3').textContent, /#44$/);
  await settle();
  assert.equal(writes.length, 1);
  writes[0].reject(new Error('Storage write failed'));
  await settle();
  assert.equal(productNotice.dataset.message, 'saveFailed');
  assert.equal(productForm.hasAttribute('aria-busy'), false);
  assert.equal(quality.disabled, false);
  assert.equal(quality.value, '8.5');
  assert.equal(values.productRules[44].qualities, undefined);

  quality.value = '9';
  productForm.requestSubmit();
  await settle();
  writes[1].resolve();
  await settle();
  assert.equal(productNotice.dataset.message, 'saved');
  assert.equal(quality.defaultValue, '9');
  assert.equal(values.productRules[44].qualities[7].discount, 9);
  assert.equal(reset.hidden, true);

  number.value = '7.25';
  days.value = 'day-before';
  globalForm.requestSubmit();
  assert.ok(number.disabled && days.disabled);
  await settle();
  writes[2].resolve();
  await settle();
  assert.equal(globalForm.querySelector('output').dataset.message, 'saved');
  assert.equal(number.disabled, false);
  assert.equal(number.defaultValue, '7.25');
  assert.deepEqual(values.quoteSettings, { discount: 7.25, quoteDays: 'day-before', display });
  assert.equal(document.querySelectorAll('#date-preview > span').length, 1);

  assert.equal(former.checked, true);
  former.checked = false;
  appearance.requestSubmit();
  assert.ok(former.disabled);
  await settle();
  writes[3].resolve();
  await settle();
  assert.equal(appearance.querySelector('output').dataset.message, 'saved');
  assert.equal(former.checked, false);
  assert.equal(former.disabled, false);
  const saved = { discount: 7.25, quoteDays: 'day-before', refreshFormerStock: false, display };
  assert.deepEqual(values.quoteSettings, saved);

  const toggleToday = checked => {
    today.checked = checked;
    today.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  number.value = '8.75';
  toggleToday(true);
  assert.equal(today.disabled, true);
  assert.equal(number.disabled, false);
  await settle();
  writes[4].reject(new Error('Storage write failed'));
  await settle();
  assert.equal(todayNotice.dataset.message, 'saveFailed');
  assert.equal(today.disabled, false);
  assert.equal(today.checked, false);
  assert.deepEqual(values.quoteSettings, saved);

  toggleToday(true);
  await settle();
  writes[5].resolve();
  await settle();
  assert.equal(todayNotice.dataset.message, 'saved');
  assert.equal(today.disabled, false);
  assert.equal(today.checked, true);
  assert.deepEqual(values.quoteSettings, { ...saved, display: { ...display, today: true } });
  assert.equal(number.value, '8.75');
  assert.equal(days.value, 'day-before');
});
