// The render worker owns this checkpoint, not any one canvas. Retain the commands that
// define live state (and the two framebuffer pictures), not a history of acknowledged batches.
import * as gl from './gl-bridge.ts';

const NO_DATA = 0xffffffff;
const COLOR = 0x4000;
const DEPTH = 0x0100;
const STENCIL = 0x0400;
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
const MAX_SUB_BUFFER_PATCHES = 64;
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
  /** Keys whose sub-image patches were shed: texture levels, and buffers under key 0 (BUFFER_SUB_DATA). The object is not replayable until each is uploaded again in full. */
  shed?: Set<number>;
  framebufferAttachments?: Map<number, { resource: Resource; level: number }>;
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
  framebuffers: Map<number, Resource>;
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
      for (const fb of st.framebuffers.values()) this.resourceRoots(fb, todo);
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
        framebuffers: new Map(),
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
    const readBinding = state.get('readFramebuffer');
    const drawBinding = state.get('drawFramebuffer');
    const readFb = st.framebuffers.get(readBinding?.record.args[1] ?? 0);
    const drawFb = st.framebuffers.get(drawBinding?.record.args[1] ?? 0);
    const fboDeps = (fb: Resource | undefined, binding: Node | undefined, read: boolean): Dependency[] => {
      const deps: Dependency[] = binding ? [binding] : [];
      if (!fb) return deps;
      deps.push(fb.create, ...fb.state.values());
      for (const { resource } of fb.framebufferAttachments?.values() ?? []) {
        deps.push(resource.create);
        for (const [key, node] of resource.state) if (read || !key.startsWith('render:')) deps.push(node);
      }
      return deps;
    };
    const discardWrites = (obj: Resource, level: number): void => {
      const prefix = `render:${level}:`;
      for (const key of obj.state.keys()) if (key.startsWith(prefix)) obj.state.delete(key);
      obj.shed?.delete(-1 - level);
      obj.drawVersion = undefined;
    };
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
      case gl.GL_OP_BLEND_EQUATION_SEPARATE:
        state.set(`raster:${op}`, save());
        return;
      case gl.GL_OP_RASTER:
        state.set(`raster:key:${a(0)}`, save());
        return;
      case gl.GL_OP_ATTRIB_VALUE:
        state.set(`attribValue:${a(0)}`, save());
        return;
      // glBlendFunc and glBlendFuncSeparate share one key, as in ss_opengl.c, so the checkpoint keeps the last of them.
      case gl.GL_OP_BLEND_FUNC:
      case gl.GL_OP_BLEND_FUNC_SEPARATE:
        state.set(`raster:${gl.GL_OP_BLEND_FUNC}`, save());
        return;
      case gl.GL_OP_ENABLE:
      case gl.GL_OP_DISABLE:
        if (a(0) === SCISSOR || a(0) === DEPTH_TEST || a(0) === 0x0be2 || a(0) === 0x0b44 || a(0) === 0x0b90)
          state.set(`cap:${a(0)}`, save());
        return;
      case gl.GL_OP_NEW:
        if (a(0) === VERTEX_ARRAY) st.arrays.set(a(1), vertexArray(save()));
        else if (a(0) === gl.FRAMEBUFFER) st.framebuffers.set(a(1), { create: save(), state: new Map() });
        else st.objects.set(a(1), { create: save(), state: new Map() });
        return;
      case gl.GL_OP_DELETE: {
        if (a(0) === gl.FRAMEBUFFER) {
          const fb = st.framebuffers.get(a(1));
          if (!fb) return;
          this.deletions.set(fb.create, save());
          st.framebuffers.delete(a(1));
          for (const [binding, target] of [
            ['readFramebuffer', gl.GL_READ_FRAMEBUFFER],
            ['drawFramebuffer', gl.GL_DRAW_FRAMEBUFFER],
          ] as const) {
            if (state.get(binding)?.record.args[1] !== a(1)) continue;
            const reset = save([], undefined, Uint32Array.of(target, 0));
            reset.record.op = gl.GL_OP_BIND_FRAMEBUFFER;
            state.set(binding, reset);
          }
          return;
        }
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
      case gl.GL_OP_BIND_FRAMEBUFFER: {
        const binding = save([st.framebuffers.get(a(1))?.create]);
        if (a(0) !== gl.GL_READ_FRAMEBUFFER) state.set('drawFramebuffer', binding);
        if (a(0) !== gl.GL_DRAW_FRAMEBUFFER) state.set('readFramebuffer', binding);
        return;
      }
      case gl.GL_OP_BIND_RENDERBUFFER:
        state.set('renderbuffer', save([object(a(0), gl.RENDERBUFFER)?.create]));
        return;
      case gl.GL_OP_RENDERBUFFER_STORAGE: {
        const bind = state.get('renderbuffer');
        const rb = object(bind?.record.args[0], gl.RENDERBUFFER);
        if (rb) {
          discardWrites(rb, 0);
          rb.state.set('storage', save([bind]));
        }
        return;
      }
      case gl.GL_OP_FRAMEBUFFER_TEXTURE:
      case gl.GL_OP_FRAMEBUFFER_RENDERBUFFER: {
        const read = a(0) === gl.GL_READ_FRAMEBUFFER;
        const fb = read ? readFb : drawFb;
        if (!fb) return;
        const resource = object(a(2), op === gl.GL_OP_FRAMEBUFFER_TEXTURE ? TEXTURE : gl.RENDERBUFFER);
        const attachments = (fb.framebufferAttachments ??= new Map());
        if (resource) attachments.set(a(1), { resource, level: a(3) });
        else if (!a(2)) attachments.delete(a(1));
        else return;
        fb.state.set(`attachment:${a(1)}`, save([read ? readBinding : drawBinding, resource?.create]));
        return;
      }
      case gl.GL_OP_DRAW_BUFFERS:
        (drawFb?.state ?? state).set('drawBuffers', save([drawBinding]));
        return;
      case gl.GL_OP_READ_BUFFER:
        (readFb?.state ?? state).set('readBuffer', save([readBinding]));
        return;
      case gl.GL_OP_BIND_BUFFER:
        if (a(0) === ELEMENT) array?.state.set(`buffer:${ELEMENT}`, save([object(a(1))?.create, current]));
        else state.set(`buffer:${a(0)}`, save([object(a(1))?.create]));
        return;
      case gl.GL_OP_BUFFER_DATA: {
        const binding = bindBuffer(a(0));
        const obj = object(binding?.record.args[1], BUFFER);
        if (obj) {
          for (const key of obj.state.keys()) if (key.startsWith('sub:')) obj.state.delete(key);
          obj.state.set(
            'data',
            save([binding, a(0) === ELEMENT ? current : undefined], a(3) === NO_DATA ? undefined : getInput()),
          );
          obj.drawVersion = undefined;
          obj.shed?.clear();
        }
        return;
      }
      case gl.GL_OP_BUFFER_SUB_DATA: {
        // A range update is a node of its buffer, after the upload it follows, as a texture's sub-image patch is. A range the later one covers is dropped.
        const binding = bindBuffer(a(0));
        const obj = object(binding?.record.args[1], BUFFER);
        if (!obj || !obj.state.has('data') || obj.shed?.size) return;
        for (const [key, n] of obj.state) {
          const [, offset, size] = n.record.args;
          if (key.startsWith('sub:') && offset! >= a(1) && offset! + size! <= a(1) + a(2)) obj.state.delete(key);
        }
        const patches = [...obj.state.keys()].filter((key) => key.startsWith('sub:'));
        // Each patch pins its frame's payload, so a buffer with too many is shed like a picture: its data and patches are dropped and the buffer
        // is not replayable until its next full upload (BUFFER_DATA).
        if (patches.length >= MAX_SUB_BUFFER_PATCHES) {
          for (const key of obj.state.keys()) if (key === 'data' || key.startsWith('sub:')) obj.state.delete(key);
          (obj.shed ??= new Set()).add(0);
          obj.drawVersion = undefined;
          return;
        }
        const patch = save([binding, a(0) === ELEMENT ? current : undefined], getInput());
        obj.state.set(`sub:${patch.seq}`, patch);
        obj.drawVersion = undefined;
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
      case gl.GL_OP_DETACH: {
        const obj = object(a(0), PROGRAM);
        if (!obj?.attachments?.has(a(1))) return;
        obj.attachments.delete(a(1));
        obj.state.delete(`shader:${a(1)}`);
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
          discardWrites(obj, a(1));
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
            // The mip chain depends on level 0 and its patches, so it is shed with them: keeping it would restore the shed pixels.
            if (a(1) === 0) obj.state.delete('mipmap');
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
      case gl.GL_OP_TEX_PARAMETER:
      case gl.GL_OP_TEX_PARAMETER_FLOAT: {
        const obj = object(texture?.record.args[1], TEXTURE);
        if (obj) {
          obj.state.set(`parameter:${a(1)}`, save([active, texture]));
          obj.drawVersion = undefined;
        }
        return;
      }
      case gl.GL_OP_GENERATE_MIPMAP: {
        const obj = object(texture?.record.args[1], TEXTURE);
        if (obj) {
          // The mip chain is made from level 0 as it is now: its base and each sub-image patch of it. All of them are dependencies, so a later
          // re-upload of level 0 (which drops them from the state) does not drop them from the replay: the restore makes the mip chain before that
          // re-upload, from the same pixels the live stream did.
          const deps: (Node | undefined)[] = [active, texture, obj.state.get('level:0')];
          for (const [key, node] of obj.state) if (key.startsWith('level:0:')) deps.push(node);
          for (const [key, node] of obj.state) if (key.startsWith('render:0:')) deps.push(node);
          obj.state.set('mipmap', save(deps));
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
      case gl.GL_OP_VERTEX_ATTRIB_DIVISOR:
        array?.state.set(`divisor:${a(0)}`, save([current]));
        return;
      case gl.GL_OP_CLEAR:
      case gl.GL_OP_DRAW_ARRAYS:
      case gl.GL_OP_DRAW_ELEMENTS:
      case gl.GL_OP_DRAW_ARRAYS_INSTANCED:
      case gl.GL_OP_DRAW_ELEMENTS_INSTANCED:
      case gl.GL_OP_BLIT_FRAMEBUFFER: {
        const clear = op === gl.GL_OP_CLEAR;
        const blit = op === gl.GL_OP_BLIT_FRAMEBUFFER;
        if ((!drawFb && !st.targetSize) || (!clear && !blit && !currentProgram?.state.has('link'))) return;
        const raster = (key: number): Uint32Array | undefined => state.get(`raster:key:${key}`)?.record.args;
        const colorMask = raster(gl.GlRaster.ColorMask);
        const depthMask = raster(gl.GlRaster.DepthMask);
        const stencilMask = raster(gl.GlRaster.StencilMask);
        let full = clear && state.get(`cap:${SCISSOR}`)?.record.op !== gl.GL_OP_ENABLE ? a(0) : 0;
        if (colorMask?.subarray(1).some((on) => !on) || (!drawFb && state.has('drawBuffers'))) full &= ~COLOR;
        if (depthMask && !depthMask[1]) full &= ~DEPTH;
        if (stencilMask && (stencilMask[1]! & 255) !== 255) full &= ~STENCIL;
        const mask = clear
          ? a(0) & (COLOR | DEPTH | STENCIL)
          : blit
            ? a(8)
            : COLOR |
              (state.get(`cap:${DEPTH_TEST}`)?.record.op === gl.GL_OP_ENABLE ? DEPTH : 0) |
              (state.get('cap:2960')?.record.op === gl.GL_OP_ENABLE ? STENCIL : 0);
        let p = st.pictures[st.back];
        const backBeforeBlit = blit && !readFb ? p.records.slice() : [];
        if (!drawFb) {
          if (p.size !== st.targetSize) {
            p = picture();
            p.size = st.targetSize;
            st.pictures[st.back] = p;
          }
          if (full && !(p.dirty & ~full)) {
            p.records = [];
            p.dirty = 0;
            p.complete = true;
          }
          st.drawn = true;
          p.dirty |= mask;
          // An unbounded incremental canvas cannot retain all its old pixels.
          if (p.records.length >= MAX_PICTURE_RECORDS) {
            p.complete = false;
            p.records = [];
          }
          if (!p.complete) return;
        }
        const deps = fboDeps(drawFb, drawBinding, false);
        if (blit) deps.push(...fboDeps(readFb, readBinding, true), ...backBeforeBlit);
        for (const [key, node] of state) {
          if (
            !clear ||
            key === 'dc' ||
            key === 'surface' ||
            key === 'drawBuffers' ||
            key.startsWith('raster:') ||
            key.startsWith('cap:')
          )
            deps.push(node);
        }
        let shed =
          blit &&
          (readFb
            ? Array.from(readFb.framebufferAttachments?.values() ?? []).some(({ resource }) => !!resource.shed?.size)
            : !p.complete);
        if (currentProgram && !clear && !blit) {
          deps.push(this.drawVersion(currentProgram));
          const names = new Set<number>();
          if (array) {
            deps.push(...array.state.values());
            for (const [index, name] of array.attributes)
              if (array.state.get(`attrib:${index}`)?.record.args[1]) names.add(name);
          }
          if (op === gl.GL_OP_DRAW_ELEMENTS || op === gl.GL_OP_DRAW_ELEMENTS_INSTANCED)
            names.add(bindBuffer(ELEMENT)?.record.args[1] ?? 0);
          for (let unit = 0; unit < gl.TEXTURE_UNITS; unit++)
            names.add(state.get(`texture:${unit}`)?.record.args[1] ?? 0);
          for (const name of names) {
            const obj = object(name);
            // A picture drawn with a shed texture cannot be rebuilt, so it is shed like one that is too large.
            if (obj?.shed?.size) shed = true;
            if (obj) deps.push(this.drawVersion(obj));
          }
        }
        const draw = save(deps);
        if (!drawFb || (blit && !readFb)) draw.side = st.back;
        if (drawFb) {
          for (const [attachment, { resource, level }] of drawFb.framebufferAttachments ?? []) {
            const bits =
              attachment === 0x8d00
                ? DEPTH
                : attachment === 0x8d20
                  ? STENCIL
                  : attachment === 0x821a
                    ? DEPTH | STENCIL
                    : COLOR;
            if (!(mask & bits)) continue;
            const buffers = drawFb.state.get('drawBuffers')?.record.args;
            if (bits === COLOR && (buffers ? !buffers.includes(attachment) : attachment !== 0x8ce0)) continue;
            if ((full & bits) === bits) discardWrites(resource, level);
            const prefix = `render:${level}:`;
            const count = Array.from(resource.state.keys()).filter((k) => k.startsWith(prefix)).length;
            if (shed || count >= MAX_PICTURE_RECORDS) {
              discardWrites(resource, level);
              (resource.shed ??= new Set()).add(-1 - level);
            } else if (!resource.shed?.has(-1 - level)) {
              resource.state.set(`${prefix}${draw.seq}`, draw);
              resource.drawVersion = undefined;
            }
          }
        } else if (shed) {
          p.complete = false;
          p.records = [];
        } else p.records.push(draw);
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
