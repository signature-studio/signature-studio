// JS side of the browser build's idle (decision 0136, PROVISIONAL; REPLACES the content of this file of decision 0128 (the import now takes the virtual clock and the next deadline and returns a double); harness/fruity_idle.c). An emscripten JS library: link with -sJSPI --js-library <this file>
// (build_nmod_wasm.sh FRUITY=1 does). fle_idle_wait(nowTicks, nextTicks) is an ASYNC import (WebAssembly.Suspending): it tells the host (Module.fleIdle(idleNo, nowTicks, nextTicks) - the Worker posts it to the page),
// then returns a Promise that the host resolves through Module.fleIdleDeliver(code) (< 0: end the session; 0: input events were queued / the clock was moved; > 0: move the virtual clock to that many ticks). While the
// Promise is pending the JSPI stack of the engine's running thread is suspended and the Worker's event loop runs (messages from the page, timers): that is the return of control to the browser's event loop.
// The library contains no policy.
addToLibrary({
  $FleIdle: { resolve: null, count: 0 },
  fle_idle_wait__deps: ['$FleIdle'],
  fle_idle_wait__sig: 'ddd',
  fle_idle_wait__async: true,
  // decision 0280 (PROVISIONAL): the page's input ring, read by the scheduler (harness/fruity_idle.c fle_input_ring_poll). Plain synchronous imports; the Worker sets Module.fleInputPoll(ptr, max) -> count and Module.fleInputDone(ptr, n).
  fle_js_input_poll__sig: 'iii',
  fle_js_input_poll: (buf, max) => { const f = Module['fleInputPoll']; return f ? f(buf >>> 0, max) : 0; },
  fle_js_input_done__sig: 'vii',
  fle_js_input_done: (buf, n) => { const f = Module['fleInputDone']; if (f) f(buf >>> 0, n); },
  // Issue #1342: the page loads a real module's separate wasm module (harness/two/xmod_glue.c; app/src/engine/xmod.ts): 1 when it is instantiated, 0 when the DLL has none
  fle_js_xmod_load__sig: 'ii',
  fle_js_xmod_load: (ptr) => { const f = Module['fleXmodLoad']; return f ? f(ptr >>> 0) : 0; },
  // Issue #1383: the page keeps the virtual registry's HKCU tree (app/src/engine/regstore.ts; the records are described at reg_journal in runtime/fle_reg.c). fle_js_reg_put hands one record to the page, which has
  // saved it when the call returns; fle_js_reg_saved gives the byte count of the saved records (buf 0: the count only) and copies them into buf when cap is enough. Plain synchronous imports.
  fle_js_reg_put__sig: 'vii',
  fle_js_reg_put: (buf, len) => { const f = Module['fleRegPut']; if (f) { const p = buf >>> 0, n = len >>> 0; f(HEAPU8.slice(p, p + n)); } },
  fle_js_reg_saved__sig: 'iii',
  fle_js_reg_saved: (buf, cap) => { const f = Module['fleRegSaved']; const d = f ? f() : null; if (!d) return 0; const p = buf >>> 0, c = cap >>> 0; if (p && c >= d.length) HEAPU8.set(d, p); return d.length; },
  // Issue #1395: CompareStringW fallback via the browser's Intl.Collator for en-US (runtime/fle_locale.c fle_cmp_page; harness/fruity_idle.c).
  // NORM_IGNORECASE (1), NORM_IGNORENONSPACE (2), NORM_IGNORESYMBOLS (4), SORT_DIGITSASNUMBERS (8). Returns CSTR_LESS_THAN 1, CSTR_EQUAL 2 or CSTR_GREATER_THAN 3.
  $FleCollate: { cache: new Map(), dec: null },
  fle_js_collate__deps: ['$FleCollate'],
  fle_js_collate__sig: 'iiiiii',
  fle_js_collate: (flags, p1, n1, p2, n2) => {
    const ic = (flags & 1) !== 0, ins = (flags & 2) !== 0;
    const opt = { sensitivity: ic && ins ? 'base' : ic ? 'accent' : ins ? 'case' : 'variant', ignorePunctuation: (flags & 4) !== 0, numeric: (flags & 8) !== 0 };
    const key = JSON.stringify(opt);
    let coll = FleCollate.cache.get(key);
    if (!coll) { coll = new Intl.Collator('en-US', { usage: 'sort', ...opt }); FleCollate.cache.set(key, coll); }
    FleCollate.dec ??= new TextDecoder('utf-16le');
    const a1 = p1 >>> 0, a2 = p2 >>> 0, l1 = n1 >>> 0, l2 = n2 >>> 0;
    const c = coll.compare(FleCollate.dec.decode(HEAPU8.slice(a1, a1 + 2 * l1)), FleCollate.dec.decode(HEAPU8.slice(a2, a2 + 2 * l2)));
    return c < 0 ? 1 : c > 0 ? 3 : 2;
  },
  // Issue #1395: kernel32!NormalizeString via String.prototype.normalize (runtime/fle_locale.c fle_norm_page; harness/fruity_idle.c).
  // form: NormalizationC=1 ('NFC'), NormalizationD=2 ('NFD'), NormalizationKC=5 ('NFKC'), NormalizationKD=6 ('NFKD').
  fle_js_normalize__sig: 'iiiiii',
  fle_js_normalize: (form, srcPtr, srcLen, dstPtr, dstCap) => {
    const name = form === 1 ? 'NFC' : form === 2 ? 'NFD' : form === 5 ? 'NFKC' : form === 6 ? 'NFKD' : null;
    if (!name) return 0;
    const sp = srcPtr >>> 0, sl = srcLen >>> 0;
    if (sl === 0) return 0;
    let s = '';
    for (let i = 0; i < sl; i++) {
      const o = sp + (i * 2);
      s += String.fromCharCode(HEAPU8[o] | (HEAPU8[o + 1] << 8));
    }
    const out = s.normalize(name);
    const ol = out.length;
    const dp = dstPtr >>> 0, dc = dstCap >>> 0;
    if (dp !== 0 && dc > 0) {
      if (ol > dc) return -(ol | 0);
      for (let i = 0; i < ol; i++) {
        const ch = out.charCodeAt(i);
        const o = dp + (i * 2);
        HEAPU8[o] = ch & 0xff;
        HEAPU8[o + 1] = ch >>> 8;
      }
    }
    return ol | 0;
  },
  fle_idle_wait: (nowTicks, nextTicks) => {
    const S = FleIdle;
    S.count++;
    Module['fleIdleDeliver'] = (code) => { const r = S.resolve; S.resolve = null; if (r) { r(code); return true; } return false; };
    Module['fleIdleWaiting'] = () => S.resolve !== null;
    return new Promise((resolve) => {
      S.resolve = resolve;
      if (typeof Module['fleIdle'] === 'function') Module['fleIdle'](S.count, nowTicks, nextTicks);
    });
  },
});
