// The audio output device the page plays through: the browser lists its output devices (navigator.mediaDevices.enumerateDevices, kind 'audiooutput') and an AudioContext is routed to one of them with setSinkId.
// The default device is the empty id (the browser's choice) and is always the first entry. A switch never closes or suspends the context: the worklet keeps reading the ring while the browser moves the output.
// A failed switch attempts the default device and returns why for the caller to report (ADR-010).

export const DEFAULT_OUTPUT_ID = '';

/** why a switch the guest asked for did not happen: the engine logs the reason (runtime/ss_dsound.c output_switch_failed). The codes are the same in both; 0 is not a failure. 5 is the engine's own (no answer in time); noOutputList is a guest thread that is not the engine Worker, which holds no output list (pthread-worker.ts) */
export const OUTPUT_FAILURE = { refused: 1, noSinkId: 2, noContext: 3, unlisted: 4, noOutputList: 6 } as const;

/** how long a browser's answer is waited for (the device list, a switch): a browser that never answers keeps the default device and the switch is reported as failed (ADR-010) */
export const LISTING_WAIT_MS = 2000;
export const SWITCH_WAIT_MS = 2000;
/** the longest the page takes to answer a guest's selection when no earlier switch is still pending: the context and the list (LISTING_WAIT_MS each), then the switch and its fallback (SWITCH_WAIT_MS each). The engine waits longer than this (runtime/ss_dsound.c ROUTE_WAIT_MS). A selection queued behind an earlier switch that is still pending (PageAudio.outputTurn) takes up to 2 × SWITCH_WAIT_MS more; the engine then counts no answer in time, and the switch completes later */
export const ANSWER_WAIT_MS = 2 * LISTING_WAIT_MS + 2 * SWITCH_WAIT_MS;

/** the outcome of p, or a TimeoutError when p has not settled within ms; the late outcome of p is not waited for */
export function withinMs<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export interface AudioOutputDevice {
  id: string;
  label: string;
  /** the GUID the guest knows the device by (deviceGuid): the default device has none (the guest's own default GUID names it) */
  guid?: Uint8Array;
}

/** the parts of MediaDeviceInfo this module reads (structural, so a test can pass a fake) */
export interface MediaDeviceInfoLike {
  readonly kind: string;
  readonly deviceId: string;
  readonly label: string;
}
export interface MediaDevicesLike {
  enumerateDevices(): Promise<MediaDeviceInfoLike[]>;
}

/** the part of AudioContext this module uses; absent in browsers without setSinkId */
export interface SinkContextLike {
  setSinkId?(sinkId: string): Promise<void>;
}

/** The outcome of a switch: ok with the device now in use, or the reason it failed and whether the default device is in use after it (fallback: the switch fell back to it) */
export type OutputResult = { ok: true; id: string } | { ok: false; id: string; reason: string; fallback: boolean };

/** the 16-byte GUID of a browser output device: the first half of the SHA-256 of its deviceId. The deviceId is kept by the browser across reloads, so a GUID the guest stored names the same device again (the list index does not, the list can change) */
export async function deviceGuid(deviceId: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(deviceId));
  return new Uint8Array(digest).slice(0, 16);
}

/** the default device first, then the browser's output devices; never rejects: no devices, or a refused enumeration, is the default alone. A device whose GUID cannot be made is left out, since the guest could not name it. */
export async function listAudioOutputs(md: MediaDevicesLike | undefined): Promise<AudioOutputDevice[]> {
  const out: AudioOutputDevice[] = [{ id: DEFAULT_OUTPUT_ID, label: 'Default' }];
  if (typeof md?.enumerateDevices !== 'function') return out;
  let devices: MediaDeviceInfoLike[];
  try {
    devices = await md.enumerateDevices();
  } catch {
    return out;
  }
  const seen = new Set<string>([DEFAULT_OUTPUT_ID, 'default']);
  let n = 0;
  for (const d of devices) {
    if (d.kind !== 'audiooutput' || seen.has(d.deviceId)) continue;
    seen.add(d.deviceId);
    const guid = await deviceGuid(d.deviceId).catch(() => null);
    if (!guid) continue;
    n++;
    // without microphone permission the browser gives no labels: the number tells the devices apart in the list
    out.push({ id: d.deviceId, label: d.label || `Audio output ${n}`, guid });
  }
  return out;
}

/** the GUIDs that name the browser's default device: the guest's DirectSound constants (runtime/ss_dsound.c DEV_GUID, DEV_DEFAULT, DEV_VOICE); a NULL GUID is the default too */
const DEFAULT_GUIDS: readonly Uint8Array[] = [
  [0x00, 0x1e, 0x5d, 0x0f, 0x01, 0x00, 0x00, 0x40, 0x80, 0x00, 0x46, 0x4c, 0x53, 0x54, 0x55, 0x44],
  [0x00, 0x00, 0xf0, 0xde, 0x6d, 0x9c, 0xed, 0x47, 0xaa, 0xf1, 0x4d, 0xda, 0x8f, 0x2b, 0x5c, 0x03],
  [0x02, 0x00, 0xf0, 0xde, 0x6d, 0x9c, 0xed, 0x47, 0xaa, 0xf1, 0x4d, 0xda, 0x8f, 0x2b, 0x5c, 0x03],
].map((b) => Uint8Array.from(b));

function sameGuid(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return a !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);
}

/** true for NULL and for the default GUIDs: the guest names the browser's default device with them. The guest's choice of the default is always sent to the page, so a choice of the default device goes back to it */
export function isDefaultGuid(guid: Uint8Array | null): boolean {
  return guid === null || DEFAULT_GUIDS.some((d) => sameGuid(d, guid));
}

/** the listed device a GUID names; null when no listed device has it (the default GUIDs are not listed: see isDefaultGuid) */
export function outputForGuid(outputs: readonly AudioOutputDevice[], guid: Uint8Array): AudioOutputDevice | null {
  return outputs.find((o) => sameGuid(o.guid, guid)) ?? null;
}

/** the 16-byte GUID the guest wrote at ptr of its memory (ptr 0: NULL) */
export function guestGuid(mem: Uint8Array, ptr: number): Uint8Array | null {
  return ptr === 0 ? null : mem.slice(ptr, ptr + 16);
}

/** writes the label as UTF-16 code units (at most cap) at dst of the guest memory and returns the label's length in units (the guest cuts it to its buffer) */
export function writeUtf16Units(mem: Uint8Array, dst: number, cap: number, text: string): number {
  const n = Math.min(text.length, cap);
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    mem[dst + 2 * i] = c & 0xff;
    mem[dst + 2 * i + 1] = c >>> 8;
  }
  return text.length;
}

/** routes the context to the device `id`. A failed switch to another device sets the default device back, and that failure is not raised: the result says whether that fallback held */
export async function routeOutput(context: object, id: string): Promise<OutputResult> {
  const ctx = context as SinkContextLike;
  if (typeof ctx.setSinkId !== 'function') {
    return id === DEFAULT_OUTPUT_ID
      ? { ok: true, id }
      : { ok: false, id, reason: 'the browser cannot choose an audio output (no setSinkId)', fallback: true };
  }
  try {
    await withinMs(ctx.setSinkId(id), SWITCH_WAIT_MS);
    return { ok: true, id };
  } catch (e) {
    const reason = String((e as Error)?.name ?? e).slice(0, 80);
    let fallback = false;
    if (id !== DEFAULT_OUTPUT_ID) {
      try {
        await withinMs(ctx.setSinkId(DEFAULT_OUTPUT_ID), SWITCH_WAIT_MS);
        fallback = true;
      } catch {
        // The browser refused both routes. Leave the existing audio graph running.
      }
    }
    return { ok: false, id, reason, fallback };
  }
}
