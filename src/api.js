'use strict';
// The PGSandbox HTTP API. No dependencies: fetch is built into the runner's Node.

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function client(base, token) {
  const root = base.replace(/\/+$/, '') + '/api/v1';
  async function call(method, path, body) {
    let response;
    try {
      response = await fetch(root + path, {
        method,
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      });
    } catch (error) {
      throw new ApiError(0, 'PGSandbox could not be reached: ' + (error.cause?.code || error.name));
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // A proxy error page, not our JSON.
    }
    if (!response.ok) {
      throw new ApiError(response.status, (data && data.error) || 'PGSandbox answered HTTP ' + response.status + '.');
    }
    return data;
  }
  return {
    root,
    get: (path) => call('GET', path),
    post: (path, body) => call('POST', path, body || {}),
    delete: (path) => call('DELETE', path),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start a database, waiting for a free slot while the account or the worker is at capacity. */
async function createWithRetry(api, options, waitMs, log = () => {}) {
  const deadline = Date.now() + waitMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await api.post('/sandboxes', options);
    } catch (error) {
      const retryable = error.status === 429 || error.status === 503 || error.status === 0;
      if (!retryable || Date.now() >= deadline) throw error;
      const pause = Math.min(5000 * (attempt + 1), 20000, Math.max(1000, deadline - Date.now()));
      log(`${error.message} Retrying in ${Math.round(pause / 1000)} s.`);
      await sleep(pause);
    }
  }
}

module.exports = { ApiError, client, createWithRetry, sleep };
