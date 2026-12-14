// The Worker's forwarding of a browser error report (L-129): what reaches the bridge's RPC entry point over the Service Binding, and the answer the page gets for each case.
// Access is passed here (its checks are tested behind wrangler in test/worker/worker.test.ts); the bridge is a fake that answers on purpose.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../worker/access.ts', () => ({ checkAccess: async () => ({ ok: true }) }));

const WORKER = '../../worker/index.ts';
const worker = (
  (await import(/* @vite-ignore */ WORKER)) as {
    default: { fetch: (request: Request, env: object) => Promise<Response> };
  }
).default;

const REPORT = { v: 1, kind: 'page-error', message: 'boom', stack: ['at f (/assets/app.js:1:2)'] };

const post = (body: unknown): Request =>
  new Request('https://signature-studio.example/api/client-error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const bridgeTaking = (answer: unknown) => ({
  reportClientError: vi.fn(async () => answer),
});

describe('POST /api/client-error forwards to the bridge', () => {
  it('sends the sanitized report over PROJECT_BRIDGE and answers 202 yes when the bridge takes it', async () => {
    const bridge = bridgeTaking({ ok: true, action: 'created' });
    const r = await worker.fetch(post(REPORT), { PROJECT_BRIDGE: bridge });
    expect(r.status).toBe(202);
    expect(r.headers.get('X-Client-Error-Forwarded')).toBe('yes');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(bridge.reportClientError).toHaveBeenCalledTimes(1);
    const [payload] = bridge.reportClientError.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(Object.keys(payload).sort()).toEqual(
      [
        'v',
        'kind',
        'message',
        'where',
        'stage',
        'stack',
        'engineStop',
        'plugin',
        'bundle',
        'browser',
        'capabilities',
        'pagePath',
        'pageMs',
      ].sort(),
    );
    expect(payload.stack).toEqual(['at f (/assets/app.js:1:2)']);
  });

  it('sanitizes the report again before it is forwarded (a URL and a token in the message are gone)', async () => {
    const bridge = bridgeTaking({ ok: true });
    await worker.fetch(post({ ...REPORT, message: 'boom https://x.example/a?token=secret Bearer abcdefghijkl' }), {
      PROJECT_BRIDGE: bridge,
    });
    const [payload] = bridge.reportClientError.mock.calls[0] as unknown as [{ message: string }];
    expect(payload.message).not.toContain('x.example');
    expect(payload.message).not.toContain('secret');
    expect(payload.message).not.toContain('abcdefghijkl');
  });

  it('answers 202 error when the bridge call throws', async () => {
    const bridge = { reportClientError: vi.fn(async () => Promise.reject(new Error('rpc down'))) };
    const r = await worker.fetch(post(REPORT), { PROJECT_BRIDGE: bridge });
    expect(r.status).toBe(202);
    expect(r.headers.get('X-Client-Error-Forwarded')).toBe('error');
  });

  it('answers 202 error when the bridge does not take the report (ok false)', async () => {
    const r = await worker.fetch(post(REPORT), { PROJECT_BRIDGE: bridgeTaking({ ok: false, action: 'error' }) });
    expect(r.status).toBe(202);
    expect(r.headers.get('X-Client-Error-Forwarded')).toBe('error');
  });

  it('answers 204 no when no bridge is bound (a preview), and forwards nothing', async () => {
    const r = await worker.fetch(post(REPORT), {});
    expect(r.status).toBe(204);
    expect(r.body).toBeNull();
    expect(r.headers.get('X-Client-Error-Forwarded')).toBe('no');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
  });

  it('refuses an unknown kind before the bridge is called (400)', async () => {
    const bridge = bridgeTaking({ ok: true });
    const r = await worker.fetch(post({ ...REPORT, kind: 'made-up' }), { PROJECT_BRIDGE: bridge });
    expect(r.status).toBe(400);
    expect(r.headers.get('X-Client-Error-Forwarded')).toBe('no');
    expect(bridge.reportClientError).not.toHaveBeenCalled();
  });
});
