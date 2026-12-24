// AUD-01: the MIDI devices of the guest, in the engine Worker. The page lists its ports by id (the inputs, the outputs). A guest device is an index into that
// list, but a handle keeps the token of the port it was opened on: each port id gets one token the first time it is asked for, and keeps it. So a port that is
// plugged in or out while a handle is open does not move the handle to another port. The list and the tokens are also written to `table` (midi-ports.ts), which
// the OS pthreads read.
import { makeMidiPortTable, MIDI_PORTS_MAX, type MidiPortName, MidiPortTable } from './midi-ports.ts';

/** the messages of the page's inputs that wait for the engine's next scheduler point; a message past this is dropped (a limit of this Worker) */
const INPUT_QUEUE_MAX = 256;

export class MidiDevices {
  /** the page's ports as the OS pthreads read them */
  readonly table: SharedArrayBuffer = makeMidiPortTable();
  private readonly shared = new MidiPortTable(this.table);
  private inputs: MidiPortName[] = [];
  private outputs: MidiPortName[] = [];
  private readonly tokens = new Map<string, number>();
  /** the port id of token t is ids[t - 1] */
  private readonly ids: string[] = [];
  private readonly queued: { token: number; msg: number }[] = [];

  /** a message of an input port: queued for the guest when the port is one of the inputs now. A message is passed on as one DWORD (the status in the low byte); SysEx and
   * an empty or longer message are not (no SysEx access) */
  input(id: string, bytes: Uint8Array): void {
    if (!this.inputs.some((p) => p.id === id)) return;
    if (bytes.length === 0 || bytes.length > 3 || bytes[0]! < 0x80 || bytes[0] === 0xf0) return;
    if (this.queued.length >= INPUT_QUEUE_MAX) return;
    const msg = bytes[0]! | ((bytes[1] ?? 0) << 8) | ((bytes[2] ?? 0) << 16);
    this.queued.push({ token: this.tokenOf(id), msg });
  }

  /** the oldest queued messages, at most max, taken out of the queue (the engine's scheduler point reads them) */
  take(max: number): { token: number; msg: number }[] {
    return this.queued.splice(0, max);
  }

  /** replaces the lists of the page's ports (their ids and names, of the inputs and of the outputs); the OS pthreads see only the first MIDI_PORTS_MAX ports of each direction (the table) */
  setPorts(inputs: MidiPortName[], outputs: MidiPortName[]): void {
    this.inputs = inputs;
    this.outputs = outputs;
    this.shareDirection(0, inputs);
    this.shareDirection(1, outputs);
  }

  /** the number of devices of a direction (0 inputs, 1 outputs) */
  count(dir: number): number {
    return dir === 0 ? this.inputs.length : this.outputs.length;
  }

  /** the token of the port at this index of the list of the direction now, or 0 when there is none */
  port(dir: number, index: number): number {
    const id = (dir === 0 ? this.inputs : this.outputs)[index]?.id;
    if (id === undefined) return 0;
    return this.tokenOf(id);
  }

  /** the name the page gives the port at this index of the list of the direction now, or '' when it has none */
  name(dir: number, index: number): string {
    return (dir === 0 ? this.inputs : this.outputs)[index]?.name ?? '';
  }

  /** writes the names and then the tokens of one direction to the table (the count is stored last, with the tokens) */
  private shareDirection(dir: number, ports: MidiPortName[]): void {
    const shown = ports.slice(0, MIDI_PORTS_MAX);
    shown.forEach((p, i) => this.shared.writeName(dir, i, p.name));
    this.shared.write(
      dir,
      shown.map((p) => this.tokenOf(p.id)),
    );
  }

  /** the port id of a token, or undefined (0 and the tokens never given out) */
  idOf(token: number): string | undefined {
    return token >= 1 ? this.ids[token - 1] : undefined;
  }

  private tokenOf(id: string): number {
    const known = this.tokens.get(id);
    if (known !== undefined) return known;
    this.ids.push(id);
    const token = this.ids.length;
    this.tokens.set(id, token);
    return token;
  }
}
