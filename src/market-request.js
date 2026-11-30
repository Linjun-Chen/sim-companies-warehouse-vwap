(() => {
  async function readMarket(operation, { realm, resource }, origin = '') {
    const tokenRequest = operation.stage === 'token';
    const path = tokenRequest ? '/api/v3/market-chart-token/'
      : `/api/v3/market-chart/${encodeURIComponent(operation.token)}/${realm}/${resource}/${operation.quality}/1d/`;
    let response;
    try {
      response = await fetch(`${origin}${path}`, {
        method: 'GET',
        credentials: origin ? 'include' : 'same-origin',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        cache: 'no-cache',
        signal: AbortSignal.timeout(12_000),
      });
    } catch (error) {
      return { status: 0, issue: error?.name === 'TimeoutError' ? 'timeout' : 'network' };
    }
    const status = response.status;
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
      return { status, issue: 'redirect' };
    }
    if (!response.ok) return { status, retryAfter: response.headers.get('Retry-After') };
    try {
      const data = await response.json();
      return {
        status,
        data: tokenRequest ? { token: data?.token } : { interval: data?.interval, candles: data?.candles },
      };
    } catch (error) {
      return { status, issue: error?.name === 'TimeoutError' ? 'timeout' : 'json' };
    }
  }

  globalThis.scwvMarketRequest = { readMarket };
})();
