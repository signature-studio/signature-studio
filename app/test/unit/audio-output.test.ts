import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANSWER_WAIT_MS,
  DEFAULT_OUTPUT_ID,
  LISTING_WAIT_MS,
  OUTPUT_FAILURE,
  SWITCH_WAIT_MS,
  deviceGuid,
  guestGuid,
  isDefaultGuid,
  listAudioOutputs,
  outputForGuid,
  routeOutput,
  writeUtf16Units,
  type MediaDeviceInfoLike,
} from '../../src/audio/output-device.ts';
import { PageAudio } from '../../src/audio/page-audio.ts';
import {
  audioOutputFallback,
  audioOutputResult,
  audioOutputs,
  onAudioMessage,
  selectAudioOutput,
  waitAudioOutput,
} from '../../src/audio/worker-hook.ts';

const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');
const device = (kind: string, deviceId: string, label: string) => ({ kind, deviceId, label });

describe('listAudioOutputs: the browser output devices, the default first', () => {
  it('lists the default device, then the audio output devices (inputs and the default alias left out)', async () => {
    const md = {
      enumerateDevices: async () => [
        device('audioinput', 'mic-1', 'Mic'),
        device('audiooutput', 'default', 'Default - Speakers'),
        device('audiooutput', 'spk-a', 'Speakers'),
        device('audiooutput', 'usb-b', 'USB headset'),
      ],
    };
    expect(await listAudioOutputs(md)).toEqual([
      { id: DEFAULT_OUTPUT_ID, label: 'Default' },
      { id: 'spk-a', label: 'Speakers', guid: await deviceGuid('spk-a') },
      { id: 'usb-b', label: 'USB headset', guid: await deviceGuid('usb-b') },
    ]);
  });

  it('without the API, or when the enumeration is refused, the list is the default device alone', async () => {
    expect(await listAudioOutputs(undefined)).toEqual([{ id: DEFAULT_OUTPUT_ID, label: 'Default' }]);
    const refused = {
      enumerateDevices: async () => {
        throw new Error('NotAllowedError');
      },
    };
    expect(await listAudioOutputs(refused)).toEqual([{ id: DEFAULT_OUTPUT_ID, label: 'Default' }]);
  });

  it('a device is listed once; a device without a label is named "Audio output" and its number, so unlabelled devices stay apart; a device without an id is left out', async () => {
    const md = {
      enumerateDevices: async () => [
        device('audiooutput', 'spk-a', 'Speakers'),
        device('audiooutput', 'spk-a', 'Speakers'),
        device('audiooutput', 'hdmi', ''),
        device('audiooutput', '', 'no id'),
        device('audiooutput', 'bt', ''),
      ],
    };
    expect(await listAudioOutputs(md)).toEqual([
      { id: DEFAULT_OUTPUT_ID, label: 'Default' },
      { id: 'spk-a', label: 'Speakers', guid: await deviceGuid('spk-a') },
      { id: 'hdmi', label: 'Audio output 2', guid: await deviceGuid('hdmi') },
      { id: 'bt', label: 'Audio output 3', guid: await deviceGuid('bt') },
    ]);
  });

  it('the GUID is 16 bytes and the same for the same deviceId, so a GUID stored before a reload names the same device after it', async () => {
    const before = await deviceGuid('spk-a');
    expect(before.length).toBe(16);
    expect(await deviceGuid('spk-a')).toEqual(before);
    expect(await deviceGuid('usb-b')).not.toEqual(before);
    const afterReload = await listAudioOutputs({
      enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB'), device('audiooutput', 'spk-a', 'Speakers')],
    });
    expect(afterReload.find((d) => d.id === 'spk-a')?.guid).toEqual(before);
  });
});

describe('writeUtf16Units: the label as UTF-16 code units in the guest memory', () => {
  it('writes at most cap units and returns the length of the label', () => {
    const mem = new Uint8Array(8);
    expect(writeUtf16Units(mem, 0, 2, 'Aé!')).toBe(3);
    expect([...mem]).toEqual([0x41, 0, 0xe9, 0, 0, 0, 0, 0]);
  });
});

/** the three GUIDs the guest names the default device with (runtime/ss_dsound.c DEV_GUID, DSDEVID_DefaultPlayback, DSDEVID_DefaultVoicePlayback) */
const DEV_GUID = Uint8Array.from([
  0x00, 0x1e, 0x5d, 0x0f, 0x01, 0x00, 0x00, 0x40, 0x80, 0x00, 0x46, 0x4c, 0x53, 0x54, 0x55, 0x44,
]);
const DEV_DEFAULT = Uint8Array.from([
  0x00, 0x00, 0xf0, 0xde, 0x6d, 0x9c, 0xed, 0x47, 0xaa, 0xf1, 0x4d, 0xda, 0x8f, 0x2b, 0x5c, 0x03,
]);
const DEV_VOICE = Uint8Array.from([
  0x02, 0x00, 0xf0, 0xde, 0x6d, 0x9c, 0xed, 0x47, 0xaa, 0xf1, 0x4d, 0xda, 0x8f, 0x2b, 0x5c, 0x03,
]);

describe('the list reaches the guest: the engine Worker keeps the page list, the guest names a device by its GUID', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the Worker stores the list the page sends', () => {
    const outputs = [
      { id: DEFAULT_OUTPUT_ID, label: 'Default' },
      { id: 'spk-a', label: 'Speakers' },
    ];
    expect(onAudioMessage({ cmd: 'audio-outputs', outputs })).toBe(true);
    expect(audioOutputs()).toEqual(outputs);
  });

  it('submits a saved GUID before the list arrives, and polls only the current request', async () => {
    const a = new PageAudio({ workletUrl: '/w.js', workerReportMs: 0 });
    const init = a.initMessage();
    onAudioMessage(init, { postMessage: () => undefined });
    const cell = new Int32Array(init.outputReply);
    let seq = 0;
    const s = {
      postMessage: (m: unknown) => {
        expect(m).toEqual({ type: 'audio-output-select', guid: usb, seq: expect.any(Number) });
        seq = (m as { seq: number }).seq;
      },
    };
    const usb = await deviceGuid('usb-b');
    onAudioMessage({ cmd: 'audio-outputs', outputs: [] });
    selectAudioOutput(usb, s);
    expect(seq).toBeGreaterThan(0);
    expect(audioOutputResult()).toBe(0);
    const old = seq;
    selectAudioOutput(usb, s);
    Atomics.store(cell, 0, -old);
    expect(audioOutputResult()).toBe(0);
    Atomics.store(cell, 0, seq);
    expect(audioOutputResult()).toBe(1);
    Atomics.store(cell, 0, -seq);
    expect(audioOutputResult()).toBe(-1);
  });

  it('the page sends the listed devices to the engine Worker, and a guest selection routes the context to that device', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: async () => [
          device('audiooutput', 'spk-a', 'Speakers'),
          device('audiooutput', 'usb-b', 'USB headset'),
        ],
      },
    });
    const a = new PageAudio({ workletUrl: '/w.js' });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const worker = {
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    };
    a.watch(worker as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0]).toEqual({
      cmd: 'audio-outputs',
      outputs: [
        { id: DEFAULT_OUTPUT_ID, label: 'Default' },
        { id: 'spk-a', label: 'Speakers', guid: await deviceGuid('spk-a') },
        { id: 'usb-b', label: 'USB headset', guid: await deviceGuid('usb-b') },
      ],
    });
    const sel = new Int32Array(a.initMessage().outputReply);
    const ctx = fakeContext(async () => undefined);
    a.ctx = ctx as unknown as AudioContext;
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('usb-b'), seq: 7 } } as MessageEvent);
    await vi.waitFor(() => expect(ctx.setSinkId.mock.calls).toEqual([['usb-b']]));
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(7));
    expect(ctx.close).not.toHaveBeenCalled();
    expect(ctx.suspend).not.toHaveBeenCalled();
  });

  it('a switch pending beyond the 300 ms ring lead does not block the page on Atomics.wait', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB headset')] },
    });
    const a = new PageAudio({ workletUrl: '/w.js', workerReportMs: 0 });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const worker = {
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    };
    a.watch(worker as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    const s = { postMessage: (data: unknown) => onMessage({ data } as MessageEvent) };
    onAudioMessage(a.initMessage(), s);
    onAudioMessage(posted[0], s);
    const usb = await deviceGuid('usb-b');
    const ctx = fakeContext(() => new Promise<void>((resolve) => setTimeout(resolve, 350)));
    a.attachContext(ctx as unknown as AudioContext);
    vi.useFakeTimers();
    const wait = vi.spyOn(Atomics, 'wait');
    try {
      selectAudioOutput(usb, s);
      await vi.advanceTimersByTimeAsync(300);
      expect(ctx.setSinkId.mock.calls).toEqual([['usb-b']]);
      expect(audioOutputResult()).toBe(0);
      expect(wait).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(50);
      expect(audioOutputResult()).toBe(1);
      expect(ctx.close).not.toHaveBeenCalled();
      expect(ctx.suspend).not.toHaveBeenCalled();
    } finally {
      wait.mockRestore();
      vi.useRealTimers();
    }
  });

  it('answers failure only after the browser has switched back to the default device', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB headset')] },
    });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    } as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    const sel = new Int32Array(a.initMessage().outputReply);
    let finishFallback!: () => void;
    const fallback = new Promise<void>((resolve) => (finishFallback = resolve));
    const ctx = fakeContext(async (id) => {
      if (id === 'usb-b') throw Object.assign(new Error('x'), { name: 'NotFoundError' });
      await fallback;
    });
    a.ctx = ctx as unknown as AudioContext;
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('usb-b'), seq: 3 } } as MessageEvent);
    await vi.waitFor(() => expect(ctx.setSinkId.mock.calls).toEqual([['usb-b'], [DEFAULT_OUTPUT_ID]]));
    expect(Atomics.load(sel, 0)).toBe(0);
    finishFallback();
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(-3));
    expect(ctx.state).toBe('running');
  });

  it('does not report an in-flight failure after a newer selection has superseded it', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB headset')] },
    });
    const a = new PageAudio({ workletUrl: '/w.js' });
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => (onMessage = fn),
      postMessage: () => undefined,
    } as unknown as Worker);
    let rejectUsb!: (error: Error) => void;
    let finishDefault!: () => void;
    const usb = new Promise<void>((_, reject) => (rejectUsb = reject));
    const selectedDefault = new Promise<void>((resolve) => (finishDefault = resolve));
    let defaultCalls = 0;
    const ctx = fakeContext((id) =>
      id === 'usb-b' ? usb : ++defaultCalls === 1 ? Promise.resolve() : selectedDefault,
    );
    a.attachContext(ctx as unknown as AudioContext);
    const sel = new Int32Array(a.initMessage().outputReply);
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('usb-b'), seq: 10 } } as MessageEvent);
    await vi.waitFor(() => expect(ctx.setSinkId.mock.calls).toEqual([['usb-b']]));
    onMessage({ data: { type: 'audio-output-select', guid: null, seq: 11 } } as MessageEvent);
    rejectUsb(new Error('device removed'));
    await vi.waitFor(() =>
      expect(ctx.setSinkId.mock.calls).toEqual([['usb-b'], [DEFAULT_OUTPUT_ID], [DEFAULT_OUTPUT_ID]]),
    );
    expect(Atomics.load(sel, 0)).toBe(0);
    finishDefault();
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(11));
  });

  it('a selection that comes before the context exists waits for it: it is answered when the context is attached, and the output is switched then', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB headset')] },
    });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    } as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    const sel = new Int32Array(a.initMessage().outputReply);
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('usb-b'), seq: 4 } } as MessageEvent);
    await new Promise((r) => setTimeout(r, 20));
    expect(Atomics.load(sel, 0)).toBe(0);
    const ctx = fakeContext(async () => undefined);
    a.attachContext(ctx as unknown as AudioContext);
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(4));
    expect(ctx.setSinkId.mock.calls).toEqual([['usb-b']]);
  });

  it('a selection made before the browser has listed the devices waits for the list, and names its device once it is listed', async () => {
    let finish: (d: MediaDeviceInfoLike[]) => void = () => undefined;
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: () => new Promise<MediaDeviceInfoLike[]>((r) => (finish = r)) },
    });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    } as unknown as Worker);
    const ctx = fakeContext(async () => undefined);
    a.attachContext(ctx as unknown as AudioContext);
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('usb-b'), seq: 5 } } as MessageEvent);
    finish([device('audiooutput', 'usb-b', 'USB headset')]);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    const sel = new Int32Array(a.initMessage().outputReply);
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(5));
    expect(ctx.setSinkId.mock.calls).toEqual([['usb-b']]);
  });

  it('a missing GUID reports failure after routing to the default device', async () => {
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => [] } });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    } as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    const sel = new Int32Array(a.initMessage().outputReply);
    const ctx = fakeContext(async () => undefined);
    a.attachContext(ctx as unknown as AudioContext);
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('gone'), seq: 9 } } as MessageEvent);
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(-9));
    expect(ctx.setSinkId.mock.calls).toEqual([[DEFAULT_OUTPUT_ID]]);
  });

  it.each([null, DEV_GUID, DEV_DEFAULT, DEV_VOICE])(
    'a default selection reports when the browser refuses it (%s)',
    async (guid) => {
      vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => [] } });
      const posted: unknown[] = [];
      let onMessage: (ev: MessageEvent) => void = () => undefined;
      const a = new PageAudio({ workletUrl: '/w.js' });
      a.watch({
        addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
          onMessage = fn;
        },
        postMessage: (m: unknown) => {
          posted.push(m);
        },
      } as unknown as Worker);
      await vi.waitFor(() => expect(posted.length).toBe(1));
      const sel = new Int32Array(a.initMessage().outputReply);
      const ctx = fakeContext(async () => {
        throw Object.assign(new Error('x'), { name: 'NotAllowedError' });
      });
      a.attachContext(ctx as unknown as AudioContext);
      onMessage({ data: { type: 'audio-output-select', guid, seq: 6 } } as MessageEvent);
      await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(-6));
      expect(ctx.setSinkId.mock.calls).toEqual([[DEFAULT_OUTPUT_ID]]);
    },
  );

  it('a device change lists the devices again and sends the new list to the engine Worker', async () => {
    let onChange: () => void = () => undefined;
    let devices = [device('audiooutput', 'spk-a', 'Speakers')];
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: async () => devices,
        addEventListener: (_t: string, fn: () => void) => {
          onChange = fn;
        },
      },
    });
    const posted: { outputs: unknown[] }[] = [];
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: () => undefined,
      postMessage: (m: { outputs: unknown[] }) => {
        posted.push(m);
      },
    } as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    devices = [device('audiooutput', 'spk-a', 'Speakers'), device('audiooutput', 'usb-b', 'USB headset')];
    onChange();
    await vi.waitFor(() => expect(posted.length).toBe(2));
    expect(posted[1]?.outputs).toHaveLength(3);
  });

  it('refreshes the guest device list on becoming visible even without a devicechange event', async () => {
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const mediaDevices = new EventTarget();
    let devices = [device('audiooutput', 'spk-a', 'Speakers')];
    const enumerateDevices = vi.fn(async () => devices);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { mediaDevices: Object.assign(mediaDevices, { enumerateDevices }) });
    const postMessage = vi.fn();
    const a = new PageAudio({ workletUrl: '/w.js' });
    const ctx = fakeContext(async () => undefined);
    a.attachContext(ctx as unknown as AudioContext);
    a.watch({ addEventListener: () => undefined, postMessage } as unknown as Worker);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));

    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    mediaDevices.dispatchEvent(new Event('devicechange'));
    expect(enumerateDevices).toHaveBeenCalledTimes(1);
    expect(a.outputs.map((o) => o.id)).toEqual([DEFAULT_OUTPUT_ID, 'spk-a']);

    devices = [device('audiooutput', 'usb-b', 'USB headset')];
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
    expect(postMessage).toHaveBeenLastCalledWith({
      cmd: 'audio-outputs',
      outputs: [
        { id: DEFAULT_OUTPUT_ID, label: 'Default' },
        { id: 'usb-b', label: 'USB headset', guid: await deviceGuid('usb-b') },
      ],
    });
    expect(ctx.setSinkId).not.toHaveBeenCalled();
    expect(ctx.suspend).not.toHaveBeenCalled();
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it('lists the devices at start-up while the page is hidden, as it does while visible', async () => {
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'hidden' }));
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB headset')] },
    });
    const posted: { outputs: unknown[] }[] = [];
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: () => undefined,
      postMessage: (m: { outputs: unknown[] }) => {
        posted.push(m);
      },
    } as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0]?.outputs).toEqual([
      { id: DEFAULT_OUTPUT_ID, label: 'Default' },
      { id: 'usb-b', label: 'USB headset', guid: await deviceGuid('usb-b') },
    ]);
    expect(a.outputs.map((o) => o.id)).toEqual([DEFAULT_OUTPUT_ID, 'usb-b']);
  });

  it('a device stored by its GUID before a reload is found after it, though the browser lists the devices in another order', async () => {
    const speakers = device('audiooutput', 'spk-a', 'Speakers');
    const headset = device('audiooutput', 'usb-b', 'USB headset');
    const before = await listAudioOutputs({ enumerateDevices: async () => [speakers, headset] });
    const stored = before.find((d) => d.id === 'usb-b')?.guid;
    expect(stored).toBeDefined();
    const after = await listAudioOutputs({ enumerateDevices: async () => [headset, speakers] });
    onAudioMessage({ cmd: 'audio-outputs', outputs: after });
    expect(audioOutputs()[1]).toEqual({ id: 'usb-b', label: 'USB headset', guid: stored });
  });
});

describe('the GUID a DirectSoundCreate names: the default GUIDs are the default device, a listed GUID is its device', () => {
  async function listOf() {
    return [
      { id: DEFAULT_OUTPUT_ID, label: 'Default' },
      { id: 'spk-a', label: 'Speakers', guid: await deviceGuid('spk-a') },
      { id: 'usb-b', label: 'USB headset', guid: await deviceGuid('usb-b') },
    ];
  }

  it('isDefaultGuid: NULL and each default GUID are the default device, a listed or unknown GUID is not', async () => {
    expect(isDefaultGuid(null)).toBe(true);
    expect(isDefaultGuid(DEV_GUID)).toBe(true);
    expect(isDefaultGuid(DEV_DEFAULT)).toBe(true);
    expect(isDefaultGuid(DEV_VOICE)).toBe(true);
    expect(isDefaultGuid(await deviceGuid('usb-b'))).toBe(false);
    expect(isDefaultGuid(new Uint8Array(16).fill(7))).toBe(false);
  });

  it('outputForGuid: a listed GUID names its device; an unknown GUID and a default GUID (which no entry carries) name none', async () => {
    const outputs = await listOf();
    expect(outputForGuid(outputs, await deviceGuid('usb-b'))).toEqual(outputs[2]);
    expect(outputForGuid(outputs, await deviceGuid('spk-a'))).toEqual(outputs[1]);
    expect(outputForGuid(outputs, await deviceGuid('gone'))).toBeNull();
    expect(outputForGuid(outputs, DEV_GUID)).toBeNull();
  });

  it('guestGuid reads the 16 bytes the guest wrote at the pointer; a NULL pointer is NULL', async () => {
    const mem = new Uint8Array(256);
    mem.set(await deviceGuid('usb-b'), 64);
    expect(guestGuid(mem, 64)).toEqual(await deviceGuid('usb-b'));
    expect(guestGuid(mem, 0)).toBeNull();
  });
});

describe('refreshOutputs: a list a later refresh has overtaken is dropped', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the Worker gets the newest list even when an older enumeration finishes last', async () => {
    const pending: Array<(v: MediaDeviceInfoLike[]) => void> = [];
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: () => new Promise<MediaDeviceInfoLike[]>((res) => pending.push(res)) },
    });
    const a = new PageAudio({ workletUrl: '/w.js' });
    const posted: { outputs: { id: string }[] }[] = [];
    a.watch({
      addEventListener: () => undefined,
      postMessage: (m: unknown) => {
        posted.push(m as { outputs: { id: string }[] });
      },
    } as unknown as Worker);
    void a.refreshOutputs();
    await vi.waitFor(() => expect(pending.length).toBe(2));
    pending[1]?.([device('audiooutput', 'usb-b', 'USB headset')]);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    pending[0]?.([device('audiooutput', 'spk-a', 'Speakers')]);
    await new Promise((r) => setTimeout(r, 20));
    expect(posted.length).toBe(1);
    expect(posted[0]?.outputs.map((o) => o.id)).toEqual([DEFAULT_OUTPUT_ID, 'usb-b']);
    expect(a.outputs.map((o) => o.id)).toEqual([DEFAULT_OUTPUT_ID, 'usb-b']);
  });
});

describe('routeOutput: the choice is applied, and a failed switch returns the output to the default device', () => {
  it('a chosen device is passed to setSinkId, and the result is ok', async () => {
    const setSinkId = vi.fn(async () => undefined);
    expect(await routeOutput({ setSinkId }, 'usb-b')).toEqual({ ok: true, id: 'usb-b' });
    expect(setSinkId.mock.calls).toEqual([['usb-b']]);
  });

  it('a refused switch sets the default device back and reports the reason; the failure is not raised', async () => {
    const setSinkId = vi.fn(async (id: string) => {
      if (id === 'usb-b') throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
    });
    expect(await routeOutput({ setSinkId }, 'usb-b')).toEqual({
      ok: false,
      id: 'usb-b',
      reason: 'NotFoundError',
      fallback: true,
    });
    expect(setSinkId.mock.calls).toEqual([['usb-b'], [DEFAULT_OUTPUT_ID]]);
  });

  it('a refused switch whose fallback is refused too reports the fallback as not held', async () => {
    const setSinkId = vi.fn(async (id: string) => {
      throw Object.assign(new Error('no'), { name: id === DEFAULT_OUTPUT_ID ? 'AbortError' : 'NotFoundError' });
    });
    expect(await routeOutput({ setSinkId }, 'usb-b')).toEqual({
      ok: false,
      id: 'usb-b',
      reason: 'NotFoundError',
      fallback: false,
    });
  });

  it('the default device has nothing to fall back to: a refused switch to it is reported once', async () => {
    const setSinkId = vi.fn(async () => {
      throw Object.assign(new Error('no'), { name: 'NotAllowedError' });
    });
    expect(await routeOutput({ setSinkId }, DEFAULT_OUTPUT_ID)).toEqual({
      ok: false,
      id: DEFAULT_OUTPUT_ID,
      reason: 'NotAllowedError',
      fallback: false,
    });
    expect(setSinkId).toHaveBeenCalledTimes(1);
  });

  it('a browser without setSinkId keeps the default device, and refuses any other device with the reason', async () => {
    expect(await routeOutput({}, DEFAULT_OUTPUT_ID)).toEqual({ ok: true, id: DEFAULT_OUTPUT_ID });
    const other = await routeOutput({}, 'usb-b');
    expect(other.ok).toBe(false);
    expect(other.ok === false && other.reason).toMatch(/setSinkId/);
    expect(other.ok === false && other.fallback).toBe(true);
  });
});

/** a context whose setSinkId is the given function; the context has no way to stop, so a test sees a close or a suspend as a call */
function fakeContext(setSinkId: (id: string) => Promise<void>) {
  return {
    state: 'running',
    setSinkId: vi.fn(setSinkId),
    close: vi.fn(async () => undefined),
    suspend: vi.fn(async () => undefined),
  };
}

describe('PageAudio.setOutput: the output is switched while the audio runs', () => {
  it('before the context exists nothing is switched: the failure is returned and the output stays on the default device', async () => {
    const a = new PageAudio({ workletUrl: '/w.js' });
    expect(await a.setOutput('usb-b')).toEqual({
      ok: false,
      id: 'usb-b',
      reason: 'the audio context is not started',
      fallback: false,
    });
  });

  it('a selection waits for the context at most LISTING_WAIT_MS: it is answered as no context, and a context attached later is not switched for it', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: () => new Promise<MediaDeviceInfoLike[]>(() => undefined) },
    });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js' });
    try {
      a.watch({
        addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
          onMessage = fn;
        },
        postMessage: (m: unknown) => {
          posted.push(m);
        },
      } as unknown as Worker);
      const sel = new Int32Array(a.initMessage().outputReply);
      onMessage({ data: { type: 'audio-output-select', guid: null, seq: 23 } } as MessageEvent);
      await vi.advanceTimersByTimeAsync(LISTING_WAIT_MS + 10);
      expect(Atomics.load(sel, 0)).toBe(-23);
      expect(Atomics.load(sel, 1)).toBe(OUTPUT_FAILURE.noContext);
      const ctx = fakeContext(async () => undefined);
      a.attachContext(ctx as unknown as AudioContext);
      await vi.advanceTimersByTimeAsync(10);
      expect(ctx.setSinkId).not.toHaveBeenCalled();
      expect(Atomics.load(sel, 0)).toBe(-23);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a switch passes the device to the context and keeps the context running: no close, no suspend', async () => {
    const a = new PageAudio({ workletUrl: '/w.js' });
    const ctx = fakeContext(async () => undefined);
    a.ctx = ctx as unknown as AudioContext;
    expect(await a.setOutput('usb-b')).toEqual({ ok: true, id: 'usb-b' });
    expect(ctx.setSinkId.mock.calls).toEqual([['usb-b']]);
    expect(ctx.state).toBe('running');
    expect(ctx.close).not.toHaveBeenCalled();
    expect(ctx.suspend).not.toHaveBeenCalled();
  });

  it('a failed switch leaves the output on the default device, keeps the context running, and returns the reason', async () => {
    const a = new PageAudio({ workletUrl: '/w.js' });
    const ctx = fakeContext(async (id) => {
      if (id !== DEFAULT_OUTPUT_ID) throw Object.assign(new Error('x'), { name: 'NotFoundError' });
    });
    a.ctx = ctx as unknown as AudioContext;
    expect(await a.setOutput('usb-b')).toEqual({ ok: false, id: 'usb-b', reason: 'NotFoundError', fallback: true });
    expect(ctx.setSinkId.mock.calls).toEqual([['usb-b'], [DEFAULT_OUTPUT_ID]]);
    expect(ctx.state).toBe('running');
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it('a later choice is not undone by an earlier switch that fails after it started', async () => {
    const a = new PageAudio({ workletUrl: '/w.js' });
    let rejectA!: (e: unknown) => void;
    const pendingA = new Promise<void>((_, rej) => {
      rejectA = rej;
    });
    const ctx = fakeContext((id) => (id === 'dev-a' ? pendingA : Promise.resolve()));
    a.ctx = ctx as unknown as AudioContext;
    const first = a.setOutput('dev-a');
    const second = a.setOutput('dev-b');
    rejectA(Object.assign(new Error('x'), { name: 'NotFoundError' }));
    expect((await first)?.ok).toBe(false);
    expect(await second).toEqual({ ok: true, id: 'dev-b' });
    expect(ctx.setSinkId.mock.calls).toEqual([['dev-a'], [DEFAULT_OUTPUT_ID], ['dev-b']]);
  });
});

describe('a failed switch: the reason reaches the engine, and a switch the browser never answers is given up', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('the engine reads a refused switch as its reason code, and a switch that succeeded as 1', () => {
    const a = new PageAudio({ workletUrl: '/w.js', workerReportMs: 0 });
    const init = a.initMessage();
    onAudioMessage(init, { postMessage: () => undefined });
    const cell = new Int32Array(init.outputReply);
    let seq = 0;
    selectAudioOutput(null, {
      postMessage: (m: unknown) => {
        seq = (m as { seq: number }).seq;
      },
    });
    Atomics.store(cell, 1, OUTPUT_FAILURE.unlisted);
    Atomics.store(cell, 0, -seq);
    expect(audioOutputResult()).toBe(-OUTPUT_FAILURE.unlisted);
    Atomics.store(cell, 0, seq);
    expect(audioOutputResult()).toBe(1);
  });

  it.each([
    ['a context that does not exist yet', null, OUTPUT_FAILURE.noContext],
    ['a browser without setSinkId', { state: 'running' }, OUTPUT_FAILURE.noSinkId],
  ])('a switch that fails on %s reports its reason', async (_name, ctx, code) => {
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB')] },
    });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    } as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    const sel = new Int32Array(a.initMessage().outputReply);
    if (ctx) a.ctx = ctx as unknown as AudioContext;
    else a.state = 'error';
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('usb-b'), seq: 21 } } as MessageEvent);
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(-21));
    expect(Atomics.load(sel, 1)).toBe(code);
    expect(Atomics.load(sel, 2)).toBe(code === OUTPUT_FAILURE.noSinkId ? 1 : 0);
  });

  it('a device the browser has not listed within LISTING_WAIT_MS is not waited for longer: it fails as not listed, on the default device', async () => {
    const usb = await deviceGuid('usb-b');
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: () => new Promise<MediaDeviceInfoLike[]>(() => undefined) },
    });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js' });
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    } as unknown as Worker);
    const sel = new Int32Array(a.initMessage().outputReply);
    const ctx = fakeContext(async () => undefined);
    a.attachContext(ctx as unknown as AudioContext);
    onMessage({ data: { type: 'audio-output-select', guid: usb, seq: 22 } } as MessageEvent);
    await vi.advanceTimersByTimeAsync(LISTING_WAIT_MS + 10);
    expect(Atomics.load(sel, 0)).toBe(-22);
    expect(Atomics.load(sel, 1)).toBe(OUTPUT_FAILURE.unlisted);
    expect(Atomics.load(sel, 2)).toBe(1);
    expect(ctx.setSinkId.mock.calls).toEqual([[DEFAULT_OUTPUT_ID]]);
  });

  it('a refused switch reports that the default device is in use after it, and the engine reads that with the reason', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices: async () => [device('audiooutput', 'usb-b', 'USB')] },
    });
    const posted: unknown[] = [];
    let onMessage: (ev: MessageEvent) => void = () => undefined;
    const a = new PageAudio({ workletUrl: '/w.js', workerReportMs: 0 });
    const init = a.initMessage();
    onAudioMessage(init, { postMessage: () => undefined });
    a.watch({
      addEventListener: (_t: string, fn: (ev: MessageEvent) => void) => {
        onMessage = fn;
      },
      postMessage: (m: unknown) => {
        posted.push(m);
      },
    } as unknown as Worker);
    await vi.waitFor(() => expect(posted.length).toBe(1));
    const sel = new Int32Array(init.outputReply);
    const ctx = fakeContext(async (id) => {
      if (id !== DEFAULT_OUTPUT_ID) throw Object.assign(new Error('x'), { name: 'NotFoundError' });
    });
    a.attachContext(ctx as unknown as AudioContext);
    let seq = 0;
    selectAudioOutput(await deviceGuid('usb-b'), {
      postMessage: (m: unknown) => {
        seq = (m as { seq: number }).seq;
      },
    });
    onMessage({ data: { type: 'audio-output-select', guid: await deviceGuid('usb-b'), seq } } as MessageEvent);
    await vi.waitFor(() => expect(Atomics.load(sel, 0)).toBe(-seq));
    expect(Atomics.load(sel, 1)).toBe(OUTPUT_FAILURE.refused);
    expect(Atomics.load(sel, 2)).toBe(1);
    expect(audioOutputFallback()).toBe(1);
    expect(audioOutputResult()).toBe(-OUTPUT_FAILURE.refused);
    expect(ctx.setSinkId.mock.calls).toEqual([['usb-b'], [DEFAULT_OUTPUT_ID]]);
  });

  it('the engine waits for the page at most as long as asked: an answer already stored ends the wait at once, and no answer ends it after the time', () => {
    const a = new PageAudio({ workletUrl: '/w.js', workerReportMs: 0 });
    const init = a.initMessage();
    onAudioMessage(init, { postMessage: () => undefined });
    const cell = new Int32Array(init.outputReply);
    let seq = 0;
    const select = () =>
      selectAudioOutput(null, {
        postMessage: (m: unknown) => {
          seq = (m as { seq: number }).seq;
        },
      });
    select();
    Atomics.store(cell, 0, seq);
    const started = performance.now();
    expect(waitAudioOutput(10000)).toBeLessThan(5000);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(audioOutputResult()).toBe(1);
    select();
    expect(waitAudioOutput(1)).toBeGreaterThanOrEqual(1);
    expect(audioOutputResult()).toBe(0);
  });

  it('a reply of an earlier selection left in the cell does not end the wait: the engine waits the time it asked for, and ends it on the answer to its own selection', async () => {
    const a = new PageAudio({ workletUrl: '/w.js', workerReportMs: 0 });
    const init = a.initMessage();
    onAudioMessage(init, { postMessage: () => undefined });
    const cell = new Int32Array(init.outputReply);
    let seq = 0;
    const select = () =>
      selectAudioOutput(null, {
        postMessage: (m: unknown) => {
          seq = (m as { seq: number }).seq;
        },
      });
    select();
    const first = seq;
    Atomics.store(cell, 0, first);
    select();
    const second = seq;
    Atomics.store(cell, 0, -first);
    expect(audioOutputResult()).toBe(0);
    const started = performance.now();
    const waited = waitAudioOutput(60);
    expect(waited).toBeGreaterThanOrEqual(60);
    expect(performance.now() - started).toBeGreaterThanOrEqual(55);
    expect(audioOutputResult()).toBe(0);
    Atomics.store(cell, 0, second);
    expect(waitAudioOutput(5000)).toBeLessThan(1000);
    expect(audioOutputResult()).toBe(1);
  });

  it('the engine waits longer than the page takes to answer, as runtime/ss_dsound.c ROUTE_WAIT_MS says (the page answers within ANSWER_WAIT_MS)', () => {
    const src = fs.readFileSync(path.join(REPO, 'lift/runtime/ss_dsound.c'), 'utf8');
    const wait = /#define ROUTE_WAIT_MS (\d+)u/.exec(src);
    expect(wait).not.toBeNull();
    expect(Number(wait?.[1])).toBeGreaterThan(ANSWER_WAIT_MS);
  });

  it('a switch the browser never answers is given up after SWITCH_WAIT_MS: the default device is set back, and the failure is not raised', async () => {
    vi.useFakeTimers();
    const setSinkId = vi.fn((id: string) => (id === 'usb-b' ? new Promise<void>(() => undefined) : Promise.resolve()));
    const pending = routeOutput({ setSinkId }, 'usb-b');
    await vi.advanceTimersByTimeAsync(SWITCH_WAIT_MS + 10);
    expect(await pending).toEqual({ ok: false, id: 'usb-b', reason: 'TimeoutError', fallback: true });
    expect(setSinkId.mock.calls).toEqual([['usb-b'], [DEFAULT_OUTPUT_ID]]);
  });
});
