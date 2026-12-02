#!/usr/bin/env bash
# tools/harness-v2/extract-wasm-tc.sh
# Extracts bare LLVM/Binaryen binaries and minimal C/C++ sysroot from EMSDK into $RUNNER_TEMP/wasm-tc.
set -euo pipefail

emsdk_root="${EMSDK:-}"
if [ -z "$emsdk_root" ]; then
  emcc_bin=$(command -v emcc || true)
  [ -n "$emcc_bin" ] || { echo "extract-wasm-tc: emcc not found and EMSDK unset" >&2; exit 1; }
  emsdk_root="$(dirname "$(dirname "$(dirname "$emcc_bin")")")"
fi
up="$emsdk_root/upstream"
src="$up/emscripten/cache/sysroot"
tc="$RUNNER_TEMP/wasm-tc"
dst="$tc/share/wasi-sysroot"
mkdir -p "$tc/bin" "$tc/lib" "$dst/include/c++" "$dst/lib/wasm32-emscripten"
cp -L "$up/bin/clang" "$tc/bin/clang"
ln -sf clang "$tc/bin/clang++"
cp -L "$up/bin/wasm-ld" "$tc/bin/wasm-ld"
cp -L "$up/bin/llvm-ar" "$tc/bin/llvm-ar"
cp -L "$up/bin/wasm-opt" "$tc/bin/wasm-opt"
cp -L "$up/bin/wasm-merge" "$tc/bin/wasm-merge"
cp -a "$up/lib/clang" "$tc/lib/clang"
find "$up/lib" -maxdepth 1 \( -type f -o -type l \) -name '*.so*' -exec cp -a {} "$tc/lib/" \;
find "$src/include" -maxdepth 1 -type f ! -name 'arm_neon.h' -exec cp -a {} "$dst/include/" \;
for d in arpa bits compat emscripten net netinet sys wasi; do
  cp -a "$src/include/$d" "$dst/include/"
done
cp -a "$src/include/c++/v1" "$dst/include/c++/v1"
for f in crtbegin-mt.o libstubs.a libc-mt.a libc.a libdlmalloc-mt.a libdlmalloc.a libemcc-legacysjlj-mt.a libemcc-legacysjlj.a libclang_rt.builtins-mt.a libclang_rt.builtins.a; do
  cp -a "$src/lib/wasm32-emscripten/$f" "$dst/lib/wasm32-emscripten/"
done
