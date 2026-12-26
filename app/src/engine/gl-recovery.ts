// The render worker owns this checkpoint, not any one canvas. Retain the commands that
// define live state (and the two framebuffer pictures), not a history of acknowledged batches.
import * as gl from './gl-bridge.ts';

const NO_DATA = 0xffffffff;
const COLOR = 0x4000;
const DEPTH = 0x0100;
const SCISSOR = 0x0c11;
const DEPTH_TEST = 0x0b71;
const ARRAY = 0x8892;
const ELEMENT = 0x8893;
const BUFFER = 1;
const TEXTURE = 2;
const SHADER = 3;
const PROGRAM = 4;
const VERTEX_ARRAY = 5;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_LIVE_RECORDS = 65536;
const MAX_PICTURE_RECORDS = 2048;
const MAX_SUB_IMAGE_PATCHES = 64;
const NO_BYTES = new Uint8Array(0);
const decoder = new TextDecoder();

interface Upload {
  bytes: Uint8Array<ArrayBufferLike>;
  cost: number;
  release: () => void;
}

interface Node {
  seq: number;
  record: gl.GlRecord;
  deps: Dependency[];
  input?: Upload;
  side?: 0 | 1;
  resetSurface?: boolean;
}

/** Draws of the same resource version share their dependency list. */
interface DrawVersion {
  nodes: Node[];
}

type Dependency = Node | DrawVersion;

interface Resource {
  create: Node;
  state: Map<string, Node>;
  attachments?: Map<number, Resource>;
  locations?: Map<number, { name: string; node: Node }>;
  uniforms?: Map<string, Node>;
  drawVersion?: DrawVersion;
  /** Texture levels whose sub-image patches were shed. The texture is not replayable until each is uploaded again in full. */
  shed?: Set<number>;
}

/** One guest vertex array (name 0: the default one, which has no create node). Its nodes depend on the bind that was current when they were recorded. */
interface VertexArray {
  create?: Node;
  state: Map<string, Node>;
  /** The buffer that each attribute reads, by index. */
  attributes: Map<number, number>;
}

interface Picture {
  records: Node[];
  dirty: number;
  complete: boolean;
  size: string;
}

interface Context {
  anchor: Node;
  state: Map<string, Node>;
  objects: Map<number, Resource>;
  /** The guest vertex arrays of the context, by name. They are not shared (wglShareLists shares only objects). */
  arrays: Map<number, VertexArray>;
  pictures: [Picture, Picture];
  back: 0 | 1;
  drawn: boolean;
  targetSize: string;
  dc?: number;
  presented: gl.GlWindow | null;
}

function picture(): Picture {
  return { records: [], dirty: 0, complete: true, size: '' };
}

function vertexArray(create?: Node): VertexArray {
  return { create, state: new Map(), attributes: new Map() };
}

/** A history dependency is kept only if a live value or a recoverable picture still needs it. */
export class GlRecovery {
  private readonly contexts = new Map<number, Context>();
  private readonly deletions = new WeakMap<Node, Node>();
  private readonly inputs = new Set<Upload>();
  private inputBytes = 0;
  private seq = 0;
  private sinceSweep = 0;
  private bytesSinceSweep = 0;
  private generation = 0;
  private unavailable = false;

  get gen(): number {
    return this.generation;
  }

  capture(frame: gl.GlFrame, records = gl.decodeGlRecords(frame.words)): void {
    if (frame.gen !== this.generation + 1)
      throw new Error(`GL checkpoint is missing generation ${this.generation + 1}`);
    this.generation = frame.gen;
    if (this.unavailable) return;
    let input: Upload | undefined;
    const getInput = (): Upload => {
      if (!input) {
        // A queue frame lends its original WASM upload allocation. In-memory frames already own their payload.
        const lease = frame.retainPayload?.() ?? { cost: frame.payload.length, release: () => {} };
        input = { ...lease, bytes: frame.payload };
        this.inputs.add(input);
        this.inputBytes += input.cost;
        this.bytesSinceSweep += input.cost;
      }
      return input;
    };
    for (const record of records) this.captureRecord(record, frame.dc, getInput);
    if (
      !this.contexts.size ||
      this.sinceSweep >= 1024 ||
      this.bytesSinceSweep >= 4 * 1024 * 1024 ||
      this.inputBytes > MAX_INPUT_BYTES
    ) {
      if (!this.compact()) this.dispose();
    }
  }

  restore(bridge: gl.GlBridge): void {
    if (this.unavailable) throw new Error('live GL state exceeds the recovery budget');
    const archive = this.compact();
    if (!archive) {
      this.dispose();
      throw new Error('live GL state exceeds the recovery budget');
    }
    const contexts: gl.GlRecoveryContext[] = [];
    for (const [slot, st] of this.contexts) {
      contexts.push({
        slot,
        id: st.anchor.record.ctx,
        back: st.back,
        drawn: st.drawn,
        dc: st.dc,
        presented: st.presented,
      });
    }
    bridge.restore(
      this.generation,
      Array.from(archive)
        .sort((a, b) => a.seq - b.seq)
        .map((n) => ({
          record: n.record,
          payload: n.input?.bytes ?? NO_BYTES,
          side: n.side,
          resetSurface: n.resetSurface,
        })),
      contexts,
    );
  }

  dispose(): void {
    this.unavailable = true;
    this.contexts.clear();
    for (const input of this.inputs) input.release();
    this.inputs.clear();
    this.inputBytes = 0;
  }

  private reachable(): Set<Node> {
    const todo: Dependency[] = [];
    const groups = new Set<Map<number, Resource>>();
    for (const st of this.contexts.values()) {
      groups.add(st.objects);
      todo.push(st.anchor, ...st.state.values());
      for (const array of st.arrays.values()) {
        if (array.create) todo.push(array.create);
        todo.push(...array.state.values());
      }
      for (const p of st.pictures) todo.push(...p.records);
    }
    for (const group of groups) for (const obj of group.values()) this.resourceRoots(obj, todo);
    const marked = new Set<Node>();
    const versions = new Set<DrawVersion>();
    while (todo.length) {
      const node = todo.pop()!;
      if ('nodes' in node) {
        if (versions.has(node)) continue;
        versions.add(node);
        for (const dep of node.nodes) todo.push(dep);
        continue;
      }
      if (marked.has(node)) continue;
      marked.add(node);
      if (marked.size > MAX_LIVE_RECORDS) break;
      for (const dep of node.deps) todo.push(dep);
      const deleted = this.deletions.get(node);
      if (deleted) todo.push(deleted);
    }
    return marked;
  }

  private sweep(marked: Set<Node>): boolean {
    if (marked.size > MAX_LIVE_RECORDS) return false;
    const used = new Set<Upload>();
    for (const node of marked) if (node.input) used.add(node.input);
    for (const input of this.inputs) {
      if (used.has(input)) continue;
      this.inputs.delete(input);
      this.inputBytes -= input.cost;
      input.release();
    }
    this.sinceSweep = this.bytesSinceSweep = 0;
    return this.inputBytes <= MAX_INPUT_BYTES;
  }

  private compact(): Set<Node> | undefined {
    let archive = this.reachable();
    if (this.sweep(archive)) return archive;
    // Prefer keeping programmable objects to keeping a preview of the old framebuffer.
    // Full clears or resizes make each picture replayable again.
    for (const st of this.contexts.values()) {
      for (const p of st.pictures) {
        if (!p.records.length) continue;
        p.complete = false;
        p.records = [];
      }
    }
    archive = this.reachable();
    return this.sweep(archive) ? archive : undefined;
  }

  private resourceRoots(obj: Resource, out: Dependency[]): void {
    out.push(obj.create);
    for (const n of obj.state.values()) out.push(n);
    for (const shader of obj.attachments?.values() ?? []) {
      const compile = shader.state.get('compile');
      if (compile) out.push(compile);
    }
    for (const { node } of obj.locations?.values() ?? []) out.push(node);
    for (const node of obj.uniforms?.values() ?? []) out.push(node);
  }

  private drawVersion(obj: Resource): DrawVersion {
    if (obj.drawVersion) return obj.drawVersion;
    const nodes = [obj.create];
    if (obj.create.record.args[0] === PROGRAM) {
      const link = obj.state.get('link');
      if (link) nodes.push(link);
      for (const value of obj.uniforms?.values() ?? []) nodes.push(value);
    } else {
      for (const value of obj.state.values()) nodes.push(value);
    }
    return (obj.drawVersion = { nodes });
  }

  private captureRecord(record: gl.GlRecord, dc: number, getInput: () => Upload): void {
    const { ctx, op, args } = record;
    if (op === gl.GL_OP_SWAP && !ctx) return;
    if (op === gl.GL_OP_CONTEXT_DELETE) {
      if (!ctx) throw new Error(`gl-bridge: opcode ${op} has no context`);
      // A context the stream never created is a no-op, as GlBridge.release is; one stray record must not end the stream.
      // Release leases promptly even when other contexts keep the connection open.
      if (this.contexts.delete(ctx)) this.sinceSweep += 1024;
      return;
    }
    const a = (i: number): number => args[i] ?? 0;
    const st = this.contexts.get(ctx);
    const save = (deps: (Dependency | undefined)[] = [], input?: Upload, replacement?: Uint32Array): Node => {
      this.sinceSweep++;
      const seq = ++this.seq;
      const parent = deps.filter((dep) => dep !== undefined);
      if (st) parent.push(st.anchor);
      return {
        seq,
        record: { ctx: st?.anchor.record.ctx ?? seq, op, args: replacement ?? args.slice() },
        deps: parent,
        input,
      };
    };
    // A bind of the default array (name 0), recorded as a bind rather than as this DELETE: GlBridge makes it current when the bound array is deleted.
    const bindDefaultArray = (): Node => {
      const node = save([], undefined, Uint32Array.of(0));
      return { ...node, record: { ...node.record, op: gl.GL_OP_BIND_VERTEX_ARRAY } };
    };
    if (op === gl.GL_OP_CONTEXT_CREATE) {
      if (!ctx || st) throw new Error(`unexpected GL context creation: ${ctx}`);
      this.contexts.set(ctx, {
        anchor: save(),
        state: new Map(),
        objects: new Map(),
        arrays: new Map([[0, vertexArray()]]),
        pictures: [picture(), picture()],
        back: 0,
        drawn: false,
        targetSize: '',
        presented: null,
      });
      return;
    }
    if (!st) throw new Error(`missing GL context ${ctx} in recovery stream`);
    const state = st.state;
    const current = state.get('vertexArray');
    const array = st.arrays.get(current?.record.args[0] ?? 0);
    // The element buffer is vertex array state (the bridge binds it on the bound array), so it is read from that array.
    const bindBuffer = (target: number): Node | undefined =>
      target === ELEMENT ? array?.state.get(`buffer:${ELEMENT}`) : state.get(`buffer:${target}`);
    const active = state.get('active');
    const texture = state.get(`texture:${active?.record.args[0] ?? 0}`);
    const program = state.get('program');
    const object = (id: number | undefined, kind?: number): Resource | undefined => {
      const resource = st.objects.get(id ?? 0);
      return kind === undefined || resource?.create.record.args[0] === kind ? resource : undefined;
    };
    const currentProgram = object(program?.record.args[0], PROGRAM);
    const source = (offset: number, len: number): string => {
      const input = getInput().bytes;
      // Only text is decoded here; uploads remain views into the producer's allocation.
      return decoder.decode(Uint8Array.from(input.subarray(offset, offset + len)));
    };
    switch (op) {
      case gl.GL_OP_SHARE: {
        const share = this.contexts.get(a(0));
        if (!share) throw new Error('missing shared GL namespace');
        st.anchor = save([share.anchor], undefined, Uint32Array.of(share.anchor.record.ctx));
        st.objects = share.objects;
        return;
      }
      case gl.GL_OP_BIND: {
        const old = state.get('dc')?.record.args;
        const bind = save();
        if (old?.[0] !== a(0) || old?.[1] !== a(1)) {
          state.delete('surface');
          st.targetSize = '';
          bind.resetSurface = true;
        }
        state.set('dc', bind);
        return;
      }
      case gl.GL_OP_SURFACE:
        state.set('surface', save([state.get('dc')]));
        st.targetSize = a(3) && a(4) ? `${a(3)}x${a(4)}` : '';
        return;
      case gl.GL_OP_VIEWPORT:
      case gl.GL_OP_SCISSOR:
      case gl.GL_OP_CLEAR_COLOR:
      case gl.GL_OP_BLEND_FUNC:
        state.set(`raster:${op}`, save());
        return;
      case gl.GL_OP_ENABLE:
      case gl.GL_OP_DISABLE:
        if (a(0) === SCISSOR || a(0) === DEPTH_TEST || a(0) === 0x0be2 || a(0) === 0x0b44)
          state.set(`cap:${a(0)}`, save());
        return;
      case gl.GL_OP_NEW:
        if (a(0) === VERTEX_ARRAY) st.arrays.set(a(1), vertexArray(save()));
        else st.objects.set(a(1), { create: save(), state: new Map() });
        return;
      case gl.GL_OP_DELETE: {
        if (a(0) === VERTEX_ARRAY) {
          const deleted = st.arrays.get(a(1));
          if (!deleted?.create) return;
          this.deletions.set(deleted.create, save());
          st.arrays.delete(a(1));
          if (current?.record.args[0] === a(1)) state.set('vertexArray', bindDefaultArray());
          return;
        }
        const obj = object(a(1));
        if (obj?.create.record.args[0] !== a(0)) return;
        this.deletions.set(obj.create, save());
        st.objects.delete(a(1));
        return;
      }
      case gl.GL_OP_BIND_VERTEX_ARRAY:
        state.set('vertexArray', save([st.arrays.get(a(0))?.create]));
        return;
      case gl.GL_OP_BIND_BUFFER:
        if (a(0) === ELEMENT) array?.state.set(`buffer:${ELEMENT}`, save([object(a(1))?.create, current]));
        else state.set(`buffer:${a(0)}`, save([object(a(1))?.create]));
        return;
      case gl.GL_OP_BUFFER_DATA: {
        const binding = bindBuffer(a(0));
        const obj = object(binding?.record.args[1], BUFFER);
        if (obj) {
          obj.state.set(
            'data',
            save([binding, a(0) === ELEMENT ? current : undefined], a(3) === NO_DATA ? undefined : getInput()),
          );
          obj.drawVersion = undefined;
        }
        return;
      }
      case gl.GL_OP_SHADER_SOURCE: {
        const obj = object(a(0), SHADER);
        obj?.state.set('source', save([obj.create], a(1) ? getInput() : undefined));
        return;
      }
      case gl.GL_OP_COMPILE: {
        const obj = object(a(0), SHADER);
        obj?.state.set('compile', save([obj.create, obj.state.get('source')]));
        return;
      }
      case gl.GL_OP_ATTACH: {
        const obj = object(a(0), PROGRAM);
        const shader = object(a(1), SHADER);
        if (!obj || !shader || obj.attachments?.has(a(1))) return;
        (obj.attachments ??= new Map()).set(a(1), shader);
        obj.state.set(`shader:${a(1)}`, save([obj.create, shader.create]));
        return;
      }
      case gl.GL_OP_BIND_ATTRIB_LOCATION: {
        const obj = object(a(0), PROGRAM);
        if (!obj) return;
        const key = `attribute:${source(a(3), a(2))}`;
        obj.state.set(key, save([obj.create], getInput()));
        return;
      }
      case gl.GL_OP_LINK: {
        const obj = object(a(0), PROGRAM);
        if (!obj) return;
        const deps: (Node | undefined)[] = [obj.create];
        for (const [key, node] of obj.state)
          if (key.startsWith('shader:') || key.startsWith('attribute:')) deps.push(node);
        for (const shader of obj.attachments?.values() ?? []) deps.push(shader.state.get('compile'));
        obj.state.set('link', save(deps));
        obj.locations?.clear();
        obj.uniforms?.clear();
        obj.drawVersion = undefined;
        return;
      }
      case gl.GL_OP_USE:
        state.set('program', save([object(a(0))?.create]));
        return;
      case gl.GL_OP_UNIFORM_LOCATION: {
        const obj = object(a(0), PROGRAM);
        const link = obj?.state.get('link');
        if (!obj || !link) return;
        const name = source(a(3), a(2));
        (obj.locations ??= new Map()).set(a(1), { name, node: save([link], getInput()) });
        return;
      }
      case gl.GL_OP_UNIFORM: {
        const where = currentProgram?.locations?.get(a(0));
        if (!currentProgram || !where || !a(4)) return;
        const values = (currentProgram.uniforms ??= new Map());
        const shape = `${a(1)}:${a(2)}:${a(3)}`;
        values.set(`${where.name}:${shape}:${a(4)}`, save([program, where.node], getInput()));
        currentProgram.drawVersion = undefined;
        return;
      }
      case gl.GL_OP_ACTIVE_TEXTURE:
        state.set('active', save());
        return;
      case gl.GL_OP_BIND_TEXTURE:
        state.set(`texture:${active?.record.args[0] ?? 0}`, save([active, object(a(1))?.create]));
        return;
      case gl.GL_OP_UNPACK_ALIGNMENT:
        state.set('unpack', save());
        return;
      case gl.GL_OP_TEX_IMAGE:
      case gl.GL_OP_TEX_SUB_IMAGE: {
        const obj = object(texture?.record.args[1], TEXTURE);
        if (!obj) return;
        const level = `level:${a(1)}`;
        const base = obj.state.get(level);
        const deps = [active, texture, state.get('unpack')];
        if (op === gl.GL_OP_TEX_IMAGE) {
          for (const key of obj.state.keys()) if (key.startsWith(`${level}:`)) obj.state.delete(key);
          obj.state.set(level, save(deps, a(8) === NO_DATA ? undefined : getInput()));
          obj.shed?.delete(a(1));
          obj.drawVersion = undefined;
        } else if (
          base &&
          a(2) + a(4) <= base.record.args[4]! &&
          a(3) + a(5) <= base.record.args[5]! &&
          a(8) !== NO_DATA
        ) {
          for (const [key, n] of obj.state) {
            if (!key.startsWith(`${level}:`)) continue;
            const [, , x, y, w, h, format, type] = n.record.args;
            if (
              x! >= a(2) &&
              y! >= a(3) &&
              x! + w! <= a(2) + a(4) &&
              y! + h! <= a(3) + a(5) &&
              format === a(6) &&
              type === a(7)
            )
              obj.state.delete(key);
          }
          // Each patch pins its frame's payload, so a level with too many is shed like a picture: its base and
          // patches are dropped and the texture is marked not replayable until a full upload of that level.
          const patches = [...obj.state.keys()].filter((key) => key.startsWith(`${level}:`));
          if (patches.length >= MAX_SUB_IMAGE_PATCHES) {
            for (const key of obj.state.keys()) if (key === level || key.startsWith(`${level}:`)) obj.state.delete(key);
            (obj.shed ??= new Set()).add(a(1));
            obj.drawVersion = undefined;
            return;
          }
          const patch = save([...deps, base], getInput());
          obj.state.set(`${level}:${patch.seq}`, patch);
          obj.drawVersion = undefined;
        }
        return;
      }
      case gl.GL_OP_TEX_PARAMETER: {
        const obj = object(texture?.record.args[1], TEXTURE);
        if (obj) {
          obj.state.set(`parameter:${a(1)}`, save([active, texture]));
          obj.drawVersion = undefined;
        }
        return;
      }
      case gl.GL_OP_ATTRIB_POINTER: {
        const binding = bindBuffer(ARRAY);
        array?.state.set(`pointer:${a(0)}`, save([binding, current]));
        array?.attributes.set(a(0), binding?.record.args[1] ?? 0);
        return;
      }
      case gl.GL_OP_ATTRIB_ENABLE:
        array?.state.set(`attrib:${a(0)}`, save([current]));
        return;
      case gl.GL_OP_CLEAR:
      case gl.GL_OP_DRAW_ARRAYS:
      case gl.GL_OP_DRAW_ELEMENTS: {
        const clear = op === gl.GL_OP_CLEAR;
        if (!st.targetSize || (!clear && !currentProgram?.state.has('link'))) return;
        let p = st.pictures[st.back];
        if (p.size !== st.targetSize) {
          p = picture();
          p.size = st.targetSize;
          st.pictures[st.back] = p;
        }
        const mask = clear
          ? a(0) & (COLOR | DEPTH)
          : COLOR | (state.get(`cap:${DEPTH_TEST}`)?.record.op === gl.GL_OP_ENABLE ? DEPTH : 0);
        if (clear && !(p.dirty & ~mask) && state.get(`cap:${SCISSOR}`)?.record.op !== gl.GL_OP_ENABLE) {
          p.records = [];
          p.dirty = 0;
          p.complete = true;
        }
        st.drawn = true;
        p.dirty |= mask;
        // An unbounded incremental canvas cannot keep all of its old pixels. Its objects are
        // still restored; the next full repaint gives it a replayable picture again.
        if (p.records.length >= MAX_PICTURE_RECORDS) {
          p.complete = false;
          p.records = [];
        }
        if (!p.complete) return;
        const deps: Dependency[] = [];
        for (const [key, node] of state) {
          if (!clear || key === 'dc' || key === 'surface' || key.startsWith('raster:') || key.startsWith('cap:'))
            deps.push(node);
        }
        if (currentProgram && !clear) {
          deps.push(this.drawVersion(currentProgram));
          const names = new Set<number>();
          if (array) {
            deps.push(...array.state.values());
            for (const [index, name] of array.attributes)
              if (array.state.get(`attrib:${index}`)?.record.args[1]) names.add(name);
          }
          if (op === gl.GL_OP_DRAW_ELEMENTS) names.add(bindBuffer(ELEMENT)?.record.args[1] ?? 0);
          for (let unit = 0; unit < gl.TEXTURE_UNITS; unit++)
            names.add(state.get(`texture:${unit}`)?.record.args[1] ?? 0);
          for (const name of names) {
            const obj = object(name);
            // A picture drawn with a shed texture cannot be rebuilt, so it is shed like one that is too large.
            if (obj?.shed?.size) {
              p.complete = false;
              p.records = [];
              return;
            }
            if (obj) deps.push(this.drawVersion(obj));
          }
        }
        const draw = save(deps);
        draw.side = st.back;
        p.records.push(draw);
        return;
      }
      case gl.GL_OP_SWAP: {
        if (st.drawn) st.back = st.back === 0 ? 1 : 0;
        st.drawn = false;
        const surface = state.get('surface');
        st.presented = surface ? gl.glWindow(surface.record.args) : null;
        for (const other of this.contexts.values()) if (other.dc === dc) other.dc = undefined;
        st.dc = dc;
        return;
      }
    }
  }
}
