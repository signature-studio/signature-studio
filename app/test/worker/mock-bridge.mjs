import { WorkerEntrypoint } from 'cloudflare:workers';

const expected = {
  v: 1,
  kind: 'engine-error',
  message: 'open <path>',
  where: null,
  stage: null,
  stack: ['at f (/assets/app/x.js:1:2)'],
  engineStop: null,
  plugin: null,
  bundle: null,
  browser: null,
  capabilities: null,
  pagePath: null,
  pageMs: null,
};

export class ClientErrorBridge extends WorkerEntrypoint {
  reportClientError(payload) {
    if (payload.message === 'mock throws') throw new Error('mock RPC failure');
    // A success confirms the entire forwarded payload, including the absence of Access and request metadata.
    const ok =
      Object.keys(payload).length === Object.keys(expected).length &&
      Object.entries(expected).every(([key, value]) => JSON.stringify(payload[key]) === JSON.stringify(value));
    return { ok, action: ok ? 'created' : 'error' };
  }
}
