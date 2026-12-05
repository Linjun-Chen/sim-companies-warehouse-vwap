(() => {
  const chartRoute = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?market\/resource\/(\d+)\/chart\/?$/i;
  const dailyEndpoint = /^\/api\/v3\/market-chart\/[^/]+\/([01])\/(\d+)\/(\d+)\/1d\/$/;
  const stockEndpoint = /^\/api\/v3\/resources\/(\d+)\/$/;
  const realmEndpoint = /^\/api\/v1\/realm\/[012]\/(switch|sync)\/$/;
  const stock = new Map();
  let sequence = 0;
  let authRequest = 0;
  let lastAuth = 0;
  let lastSwitch = 0;
  let playerId;
  let company;
  const validId = id => Number.isSafeInteger(id) && id > 0;

  function observedRequest(method, input) {
    try {
      const url = new URL(input, location.href);
      if (url.origin !== location.origin) return;
      const verb = method.toUpperCase();
      const { href, pathname } = url;
      const startedAt = Date.now();
      if (verb === 'POST') {
        const realmChange = realmEndpoint.exec(pathname);
        if (realmChange) return { kind: realmChange[1], href, sequence: ++sequence, playerId, startedAt };
      }
      if (verb !== 'GET') return;
      if (pathname === '/api/v3/companies/auth-data/') {
        authRequest = ++sequence;
        return { kind: 'auth', href, sequence: authRequest, startedAt };
      }
      const stockRequest = stockEndpoint.exec(pathname);
      if (stockRequest) {
        return {
          kind: 'inventory', href, companyId: Number(stockRequest[1]), sequence: ++sequence, startedAt,
          playerId, pendingAuth: playerId === undefined ? authRequest : undefined,
        };
      }
      const product = chartRoute.exec(location.pathname)?.[1];
      const match = product && dailyEndpoint.exec(pathname);
      if (!match || match[2] !== product || Number(match[3]) > 12) return;
      return {
        kind: 'chart', href, realm: Number(match[1]), resource: Number(product), quality: Number(match[3]),
        startedAt,
      };
    } catch {
      return;
    }
  }

  function publishInventory() {
    const snapshot = stock.get(company?.companyId);
    // The first authenticated company lookup can finish after its own stock read.
    const verified = snapshot && validId(company.playerId) && (snapshot.playerId === company.playerId ||
      (snapshot.pendingAuth > 0 && snapshot.pendingAuth === company.authSequence));
    if (verified) snapshot.playerId = company.playerId;
    window.postMessage({
      type: 'scwv:native-inventory',
      realm: company?.realmId,
      companyId: company?.companyId,
      playerId: company?.playerId,
      products: verified ? snapshot.products : undefined,
      observedAt: verified ? snapshot.startedAt : undefined,
    }, location.origin);
  }

  function rememberStock(request, data) {
    if (!Array.isArray(data) || request.sequence < lastSwitch ||
        stock.get(request.companyId)?.sequence > request.sequence) return;
    const owned = new Map();
    for (const row of data) {
      const { kind, quality, amount: raw } = row ?? {};
      const amount = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
      if (!validId(kind) || !Number.isInteger(quality) || quality < 0 || quality > 12 ||
          !Number.isFinite(amount) || amount < 0) return;
      if (amount === 0) continue;
      if (!owned.has(kind)) owned.set(kind, new Set());
      owned.get(kind).add(quality);
    }
    const products = [...owned].map(([resource, qualities]) => ({
      resource, qualities: [...qualities].sort((a, b) => a - b),
    }));
    const { sequence, startedAt, playerId: owner, pendingAuth } = request;
    if (owner !== undefined && owner !== playerId) return;
    stock.set(request.companyId, { sequence, startedAt, playerId: owner, pendingAuth, products });
    if (request.companyId === company?.companyId) publishInventory();
  }

  function publish(request, data) {
    if (request.kind === 'inventory') {
      rememberStock(request, data);
      return;
    }
    if (request.kind !== 'chart') {
      if (request.sequence < lastAuth) return;
      if (request.kind === 'switch') {
        if (data?.status !== 'redirect') return;
        lastSwitch = request.sequence;
      }
      lastAuth = request.sequence;
      const active = data?.authCompany;
      const observedPlayer = data?.authUser?.playerId;
      const confirmed = validId(observedPlayer);
      const owner = confirmed ? observedPlayer
        : request.kind !== 'auth' && request.playerId === playerId ? playerId : undefined;
      if (playerId !== undefined && owner !== playerId) stock.clear();
      playerId = owner;
      company = validId(active?.companyId) && [0, 1, 2].includes(active.realmId)
        ? {
          companyId: active.companyId,
          realmId: active.realmId,
          playerId,
          authSequence: confirmed ? request.sequence : company?.authSequence,
        }
        : undefined;
      if (playerId !== undefined && (confirmed || company)) {
        window.postMessage({
          type: 'scwv:native-auth', realm: company?.realmId, companyId: company?.companyId,
          playerId, confirmed, observedAt: request.startedAt,
        }, location.origin);
      }
      publishInventory();
      return;
    }

    const { realm, resource, quality, startedAt } = request;
    if (data?.interval !== '1d' || !Array.isArray(data.candles)) return;
    window.postMessage({
      type: 'scwv:native-daily-chart',
      realm, resource, quality, startedAt,
      data: { interval: '1d', candles: data.candles },
    }, location.origin);
  }

  const open = XMLHttpRequest.prototype.open;
  const tracked = new WeakMap();
  XMLHttpRequest.prototype.open = function (...args) {
    const result = open.apply(this, args);
    tracked.delete(this);
    const request = observedRequest(args[0], args[1]);
    if (request) {
      tracked.set(this, request);
      this.addEventListener('loadend', () => {
        if (tracked.get(this) !== request || this.status !== 200 || this.responseURL !== request.href) return;
        try {
          publish(request, this.responseType === 'json' ? this.response : JSON.parse(this.responseText));
        } catch {
          // The game's request and response are left intact.
        }
      }, { once: true });
    }
    return result;
  };

  const fetch = window.fetch;
  window.fetch = function (...args) {
    const response = fetch.apply(this, args);
    const input = args[0];
    const request = observedRequest(args[1]?.method ?? input?.method ?? 'GET', input?.url ?? input);
    if (request) {
      void response.then(async result => {
        if (result.status === 200 && result.url === request.href) publish(request, await result.clone().json());
      }).catch(() => {});
    }
    return response;
  };
})();
