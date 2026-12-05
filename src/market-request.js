(() => {
  async function readMarket(operation, { realm, resource }, origin = '') {
    const tokenRequest = operation.stage === 'token';
    const path = tokenRequest ? '/api/v3/market-chart-token/'
      : `/api/v3/market-chart/${encodeURIComponent(operation.token)}/${realm}/${resource}/${operation.quality}/1d/`;
    const startedAt = Date.now();
    const signal = AbortSignal.timeout(12_000);
    let response;
    try {
      response = await fetch(`${origin}${path}`, {
        method: 'GET',
        credentials: origin ? 'include' : 'same-origin',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        cache: 'no-cache',
        signal,
      });
    } catch (error) {
      return { startedAt, status: 0, issue: signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'network' };
    }
    const status = response.status;
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
      return { startedAt, status, issue: 'redirect' };
    }
    if (!response.ok) return { startedAt, status, retryAfter: response.headers.get('Retry-After') };
    try {
      const data = await response.json();
      return {
        startedAt, status,
        data: tokenRequest ? { token: data?.token } : { interval: data?.interval, candles: data?.candles },
      };
    } catch (error) {
      const issue = signal.aborted || error?.name === 'TimeoutError' ? 'timeout'
        : error?.name === 'TypeError' ? 'network' : 'json';
      return { startedAt, status, issue };
    }
  }

  globalThis.scwvMarketRequest = { readMarket };
})();
