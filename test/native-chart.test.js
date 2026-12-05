import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const bridge = await readFile(new URL('../src/native-chart.js', import.meta.url), 'utf8');

test('the native observer binds stock to verified login and keeps the last valid snapshot', async t => {
  const { window } = new JSDOM('', {
    url: 'https://www.simcompanies.com/headquarters/warehouse/',
    runScripts: 'outside-only',
  });
  t.after(() => window.close());
  const messages = [];
  window.postMessage = (data, origin) => {
    assert.equal(origin, window.location.origin);
    messages.push(data);
  };
  let time = Date.parse('2026-12-02T00:00:00Z');
  window.Date.now = () => ++time;
  const pending = [];
  window.fetch = path => new Promise(resolve => {
    pending.push(data => resolve({
      status: 200,
      url: new URL(path, window.location.href).href,
      clone: () => ({ json: async () => data }),
    }));
  });
  window.eval(bridge);

  const auth = '/api/v3/companies/auth-data/';
  const stock = '/api/v3/resources/41/';
  const identity = playerId => ({ authUser: { playerId }, authCompany: { companyId: 41, realmId: 0 } });
  const sand = { kind: 44, quality: 7, amount: 100 };
  const snapshot = () => messages.findLast(message => message.type === 'scwv:native-inventory');
  const login = () => messages.findLast(message => message.type === 'scwv:native-auth');
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  async function respond(data) {
    pending.shift()(data);
    await settle();
  }

  // A stock response from before a verified login request is never paired with it.
  void window.fetch(stock);
  await respond([sand]);
  void window.fetch(auth);
  await respond(identity(17));
  assert.equal(login().playerId, 17);
  assert.equal(login().confirmed, true);
  assert.equal(snapshot().products, undefined);

  void window.fetch(stock);
  await respond([sand]);
  assert.equal(snapshot().playerId, 17);
  assert.equal(snapshot().companyId, 41);
  assert.equal(snapshot().products[0].resource, 44);
  assert.equal(snapshot().products[0].qualities[0], 7);
  const current = snapshot();
  void window.fetch(stock);
  await respond([{ ...sand, amount: 0 }, { kind: 16, quality: 5 }]);
  assert.equal(snapshot(), current);

  // A late old-player snapshot for the same company cannot replace the new account's stock.
  void window.fetch(stock);
  void window.fetch(auth);
  pending.pop()(identity(18));
  await settle();
  assert.equal(login().playerId, 18);
  assert.equal(snapshot().products, undefined);
  const beforeLateStock = messages.length;
  await respond([sand]);
  assert.equal(messages.length, beforeLateStock);

  void window.fetch(stock);
  await respond([]);
  assert.equal(snapshot().playerId, 18);
  assert.equal(snapshot().products.length, 0);

  void window.fetch('/api/v1/realm/1/sync/', { method: 'POST' });
  await respond({ authCompany: { companyId: 42, realmId: 1 } });
  assert.equal(login().playerId, 18);
  assert.equal(login().companyId, 42);
  assert.equal(login().realm, 1);
  assert.equal(login().confirmed, false);
});

test('an initial stock read can finish before its verified company lookup', async t => {
  const { window } = new JSDOM('', { url: 'https://www.simcompanies.com/', runScripts: 'outside-only' });
  t.after(() => window.close());
  let finishLogin;
  const messages = [];
  window.postMessage = (data, origin) => {
    assert.equal(origin, window.location.origin);
    messages.push(data);
  };
  window.fetch = async path => ({
    status: 200,
    url: new URL(path, window.location.href).href,
    clone: () => ({
      json: () => path.includes('auth-data')
        ? new Promise(resolve => { finishLogin = resolve; })
        : Promise.resolve([{ kind: 16, quality: 5, amount: 100 }]),
    }),
  });
  window.eval(bridge);
  const auth = '/api/v3/companies/auth-data/';
  const identity = { authUser: { playerId: 17 }, authCompany: { companyId: 41, realmId: 0 } };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  void window.fetch(auth);
  void window.fetch('/api/v3/resources/41/');
  await settle();
  assert.deepEqual(messages, []);
  finishLogin(identity);
  await settle();
  assert.equal(messages[0].type, 'scwv:native-auth');
  assert.equal(messages[1].playerId, 17);
  assert.equal(messages[1].products[0].resource, 16);

  void window.fetch(auth);
  await settle();
  finishLogin(identity);
  await settle();
  assert.equal(messages.at(-1).products[0].resource, 16);
});
