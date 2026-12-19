import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../../public/reload-worker.js', import.meta.url), 'utf8');
const origin = 'https://studio.example';

function setup() {
  const listeners = new Map<string, (event: unknown) => void>();
  const response = new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } });
  const fetch = vi.fn(async (_request: Request) => response);
  const client = { type: 'window', frameType: 'top-level', url: `${origin}/#project`, postMessage: vi.fn() };
  const get = vi.fn(async (_id: string) => client);
  runInNewContext(source, {
    self: {
      addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb),
      clients: { get },
      location: { origin },
    },
    fetch,
    URL,
    MessageChannel,
    setTimeout,
    clearTimeout,
  });
  const reload = (overrides: Partial<Request> = {}, ids = { clientId: '', replacesClientId: 'old-document' }) => {
    const request = {
      url: `${origin}/`,
      mode: 'navigate',
      destination: 'document',
      method: 'GET',
      cache: 'no-cache',
      signal: new AbortController().signal,
      ...overrides,
    };
    const respondWith = vi.fn<(promise: Promise<Response>) => void>();
    listeners.get('fetch')?.({ ...ids, request, respondWith });
    return { request, result: respondWith.mock.calls[0]?.[0] };
  };
  return { client, fetch, get, reload, response };
}

afterEach(() => vi.useRealTimers());

it('returns the original network response only after the reloaded document acknowledges shutdown', async () => {
  const { client, fetch, get, reload, response } = setup();
  const { request, result } = reload();
  const finished = vi.fn();
  const completion = result?.then(finished);
  await vi.waitFor(() => expect(client.postMessage).toHaveBeenCalledOnce());
  const [message, [port]] = client.postMessage.mock.calls[0]!;
  expect(message).toBe('prepare-reload');
  expect(get).toHaveBeenCalledExactlyOnceWith('old-document');
  expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
  expect(finished).not.toHaveBeenCalled();
  port.postMessage(null);
  port.close();
  await completion;
  expect(finished).toHaveBeenCalledExactlyOnceWith(response);
});

it('also finds the replaced window when Chromium reports its id in clientId', async () => {
  const { client, get, reload, response } = setup();
  client.postMessage.mockImplementation((_message, [port]) => {
    port.postMessage(null);
    port.close();
  });
  expect(await reload({}, { clientId: 'old-document', replacesClientId: '' }).result).toBe(response);
  expect(get).toHaveBeenCalledExactlyOnceWith('old-document');
});

it('tells the old window about a canceled reload and releases the response without an exit acknowledgment', async () => {
  const { client, reload, response } = setup();
  const controller = new AbortController();
  const { result } = reload({ signal: controller.signal });
  await vi.waitFor(() => expect(client.postMessage).toHaveBeenCalledOnce());
  const [, [port]] = client.postMessage.mock.calls[0]!;
  const aborted = new Promise((resolve) => port.once('message', resolve));
  controller.abort();
  expect(await result).toBe(response);
  expect(await aborted).toBe('abort-reload');
  port.close();
});

it('leaves normal navigation, embedded views and asset requests alone', () => {
  const { fetch, reload } = setup();
  expect(reload({ cache: 'default' }).result).toBeUndefined();
  expect(reload({ destination: 'iframe' }).result).toBeUndefined();
  expect(reload({ mode: 'cors' }).result).toBeUndefined();
  expect(reload({ url: `${origin}/assets/manifest.json` }).result).toBeUndefined();
  expect(reload({}, { clientId: '', replacesClientId: '' }).result).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not close the old document for an unsuccessful response or a different target', async () => {
  const { client, fetch, reload, response } = setup();
  const denied = new Response(null, { status: 403 });
  fetch.mockResolvedValueOnce(denied);
  expect(await reload().result).toBe(denied);
  expect(await reload({ url: `${origin}/index.html` }).result).toBe(response);
  expect(client.postMessage).not.toHaveBeenCalled();
});

it('bounds the wait when the old document does not answer', async () => {
  vi.useFakeTimers();
  const { client, reload, response } = setup();
  client.postMessage.mockImplementation((_message, [port]) => port.close());
  const { result } = reload();
  await vi.advanceTimersByTimeAsync(8000);
  expect(client.postMessage).toHaveBeenCalledOnce();
  expect(await result).toBe(response);
});
