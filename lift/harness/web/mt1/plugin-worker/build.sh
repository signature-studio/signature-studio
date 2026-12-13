#!/bin/bash
# The plugin-worker wasm of one external VST3 (app/src/plugins/plugin-worker.ts; #1367, Project Crucible M4-C):
# <output>/vst-ext.wasm, the module (<output>/<name>.vst3, rebased to ImageBase 0x2000000), <output>/seed.tsv, and <output>/build.key.
# Zero emcc, zero fe-lift: builds directly with bare clang + wasm-ld + ss-wasmgen + wasm-opt + wasm-merge.
# usage: bash lift/harness/web/mt1/plugin-worker/build.sh <ott|serum2|vital|maim> <installer dir> <output dir>
# maim (Issue #1806) reads Maim-1.1.1-Windows.exe in the installer dir (lift/out-app/external-extra/small).
set -u -o pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../../../.." && pwd)
LIFT=$ROOT/lift
VST=$LIFT/harness/vst
VST3A=$LIFT/harness/vst3a
HYB1=$LIFT/harness/hyb1
RT=$LIFT/runtime
FE=$LIFT/target/release
JOBS=$(nproc 2>/dev/null || echo 4)
[ "$JOBS" -gt 8 ] && JOBS=8
RMBASE=0x2000000
INITMEM=$((0x28000000))
MAXMEM=$((0xF0000000))
GLOBAL_BASE=268435456

EXTRA_SRC=
case ${1:-} in
    ott) SLUG=ott; NAME=ott ;;
    serum2) SLUG=serum-2; NAME=serum2 ;;
    vital) SLUG=vital; NAME=vital ;;
    maim) SLUG=maim; NAME=maim; EXTRA_SRC=$HERE/thread_stub_maim.c ;;
    *) echo "usage: build.sh <ott|serum2|vital|maim> <installer dir> <output dir>" >&2; exit 64 ;;
esac
INST=${2:?usage: build.sh <ott|serum2|vital|maim> <installer dir> <output dir>}
OUT=${3:?usage: build.sh <ott|serum2|vital|maim> <installer dir> <output dir>}
RMNAME=$NAME.vst3
WORK=$ROOT/.tmp-plugin-$NAME
RTCACHE_ROOT=$ROOT/.tmp-plugin-rt-cache

fail() { echo "build: stage $1 failed: $2" >&2; exit 1; }
stage() { echo "build: stage $1" >&2; }

# Deterministic content hash across installer lock, VST3 harness/runtime sources, and direct wasmgen compiler sources.
# Allows instant skip (<0.1s) when outputs are already up-to-date (including after CI R2 cache restore).
compute_key() {
    {
        sha256sum "$ROOT/ci/artifacts.lock" \
            "$HERE/build.sh" "$HERE/main_vst_ext.c" "$HERE/thread_stub.c" ${EXTRA_SRC:+"$EXTRA_SRC"} "$HERE/vst_crt.c" "$HERE/vst_hybrid.c" \
            "$VST/mkrows.sh" "$VST/mk_stubs.mjs" "$VST/mk_vst_tables.mjs" "$VST/imports-vst.txt" "$VST/ordinals-vst.txt" "$VST/win32-resp.txt" "$VST/vfs-seed-vst.tsv" "$VST/vst_hm.def" "$VST/vst_host.h" \
            "$VST3A"/vst_host3a.c "$VST3A"/vst_env3a.c "$VST3A"/vst3a_imp.c "$VST3A"/vst_stream3a.c "$VST3A"/vst_msg3a.c "$VST3A"/vst_exc3a.c "$VST3A/vst3a.h" "$VST3A/wraps.txt" \
            "$LIFT/harness/image.c" "$HYB1/hybrid_glue.c" \
            "$RT"/ss_*.c "$RT"/ss_*.h \
            "$LIFT/crates/ss-wasmgen/src"/*.rs "$LIFT/crates/ss-pe/src"/*.rs "$LIFT/crates/ss-decode/src"/*.rs \
            "$LIFT/crates/ss-rt-rust/src"/*.rs "$LIFT/crates/ss-interp/src"/*.rs
        echo "$NAME $RMBASE m4c-direct-wasm-v2"
        cat "$HERE/seeds/$NAME.txt" 2> /dev/null || true
    } | sha256sum | cut -d' ' -f1
}

OUT_KEY=$(compute_key)
if [ -s "$OUT/vst-ext.wasm" ] && [ -s "$OUT/$NAME.vst3" ] && [ -s "$OUT/seed.tsv" ] && [ "$(cat "$OUT/build.key" 2> /dev/null)" = "$OUT_KEY" ]; then
    echo "build: up-to-date $OUT (cached)" >&2
    exit 0
fi

# Locate bare LLVM/Wasm toolchain (clang, wasm-ld, wasm-opt, wasm-merge) and wasm32 sysroot (zero emcc).
find_toolchain() {
    local d
    TC_BIN=""
    for d in $(printf '%s' "$PATH" | tr ':' '\n') "$ROOT/.tmp-tools/emsdk/upstream/bin"; do
        if [ -x "$d/clang" ] && [ -x "$d/wasm-ld" ]; then
            TC_BIN=$(cd "$d" && pwd)
            break
        fi
    done
    if [ -z "$TC_BIN" ]; then
        local emcc_p
        emcc_p=$(command -v emcc 2> /dev/null || true)
        if [ -n "$emcc_p" ]; then
            d=$(cd "$(dirname "$emcc_p")/../bin" 2> /dev/null && pwd || true)
            [ -x "$d/clang" ] && [ -x "$d/wasm-ld" ] && TC_BIN=$d
        fi
    fi
    [ -n "$TC_BIN" ] || fail tools "clang and wasm-ld not found on PATH"
    CLANG="$TC_BIN/clang"
    WASM_LD="$TC_BIN/wasm-ld"
    WASM_OPT=$(command -v wasm-opt 2> /dev/null || echo "$TC_BIN/wasm-opt")
    WASM_MERGE=$(command -v wasm-merge 2> /dev/null || echo "$TC_BIN/wasm-merge")
    [ -x "$WASM_OPT" ] || fail tools "wasm-opt not found"
    [ -x "$WASM_MERGE" ] || fail tools "wasm-merge not found"

    SYSROOT=""
    local real_bin base rel
    real_bin=$(dirname "$(readlink -f "$CLANG")")
    for base in "$TC_BIN" "$real_bin"; do
        for rel in "../emscripten/cache/sysroot" "../share/wasi-sysroot"; do
            if [ -d "$base/$rel/include" ] && [ -d "$base/$rel/lib" ]; then
                SYSROOT=$(cd "$base/$rel" && pwd)
                break 2
            fi
        done
    done
    [ -n "$SYSROOT" ] || fail tools "wasm32 sysroot not found relative to $TC_BIN"
    LIBDIR="$SYSROOT/lib/wasm32-emscripten"
    [ -f "$LIBDIR/libc.a" ] || fail tools "libc.a not found in $LIBDIR"
}

mkdir -p "$WORK" "$RTCACHE_ROOT"
rm -rf "$WORK/ext" "$WORK/check.json" "$WORK/check.err"

stage tools
find_toolchain
ST_CARGO_DIR="$RTCACHE_ROOT/cargo-st"
(
    flock 9
    cargo build --release --locked --manifest-path "$LIFT/Cargo.toml" -p ss-wasmgen -p ss-pe -p ss-decode > "$WORK/cargo.log" 2>&1 \
        || { tail -20 "$WORK/cargo.log" >&2; exit 1; }
    CARGO_TARGET_DIR="$ST_CARGO_DIR" cargo rustc --release --locked --target wasm32-unknown-unknown \
        --manifest-path "$LIFT/Cargo.toml" -p ss-rt-rust --lib -- \
        -C target-feature=+bulk-memory,+mutable-globals -C opt-level=s -C panic=abort -C codegen-units=1 -C strip=debuginfo \
        > "$WORK/cargo-rt.log" 2>&1 || { tail -20 "$WORK/cargo-rt.log" >&2; exit 1; }
    CARGO_TARGET_DIR="$ST_CARGO_DIR/interp" RUSTFLAGS="-C target-feature=+bulk-memory,+mutable-globals,+simd128 -C panic=abort" \
        cargo build --release --locked --target wasm32-unknown-unknown \
        --manifest-path "$LIFT/crates/ss-interp/Cargo.toml" \
        > "$WORK/cargo-interp.log" 2>&1 || { tail -20 "$WORK/cargo-interp.log" >&2; exit 1; }
) 9>"$RTCACHE_ROOT/cargo.lock" || fail tools "cargo build of ss-wasmgen/ss-pe/ss-decode/ss-rt-rust/ss-interp"
RUST_RT_LIB="$ST_CARGO_DIR/wasm32-unknown-unknown/release/libss_rt_rust.a"
INTERP_LIB="$ST_CARGO_DIR/interp/wasm32-unknown-unknown/release/libss_interp.a"

stage check
if [ "$NAME" = maim ]; then
    # MAIM is one installer of ci/external-extra.tsv (group small): --inno checks it against ci/artifacts.lock, then takes out its VST3 row only (Issue #1806)
    stage extract
    node "$ROOT/tools/external-inputs/extract.mjs" --inno "$INST/Maim-1.1.1-Windows.exe" "$WORK/ext" > "$WORK/extract.txt" 2> "$WORK/extract.err" \
        || { cat "$WORK/extract.err" >&2; fail extract "no VST3 binary for $NAME"; }
else
    node "$ROOT/tools/external-inputs/check.mjs" "$INST" > "$WORK/check.json" 2> "$WORK/check.err" \
        || { cat "$WORK/check.json" "$WORK/check.err" >&2; fail check "the installers do not match ci/artifacts.lock"; }
    echo "build: check $(cat "$WORK/check.json")" >&2

    stage extract
    node "$ROOT/tools/external-inputs/extract.mjs" "$INST" "$WORK/ext" > "$WORK/extract.txt" 2> "$WORK/extract.err" \
        || { cat "$WORK/extract.err" >&2; fail extract "no VST3 binary for $NAME"; }
fi
MOD=$(ls "$WORK/ext/$SLUG"/*.vst3 2> /dev/null | head -1)
[ -n "$MOD" ] || fail extract "no $SLUG/*.vst3 in the extraction"
echo "build: extract $(wc -c < "$MOD") bytes" >&2

mkdir -p "$WORK/rows" "$WORK/src" "$WORK/hyb" "$WORK/h" "$WORK/link" "$WORK/out" "$WORK/logs"

stage rebase
PE="$WORK/$NAME.2000000.vst3"
rm -f "$PE"
"$FE/ss-pe" rebase "$MOD" "$RMBASE" "$PE" > "$WORK/rebase.txt" 2>&1 || { cat "$WORK/rebase.txt" >&2; fail rebase "ss-pe rebase"; }

stage wasmgen-n0
bash "$VST/mkrows.sh" "$WORK/rows/hm.txt" || fail wasmgen-n0 "mkrows.sh"
node "$VST/mk_stubs.mjs" "$PE" - "$VST/imports-vst.txt" "$RT" \
    "$WORK/rows/stub-rows.txt" "$WORK/rows/vst3a_stubs.c" "$WORK/rows/ord-rows.txt" "$VST/ordinals-vst.txt" \
    || fail wasmgen-n0 "mk_stubs.mjs"
{ grep -v '^#' "$VST/imports-vst.txt"; cat "$WORK/rows/stub-rows.txt"; } > "$WORK/rows/imports.txt"
cat "$WORK/rows/hm.txt" "$WORK/rows/ord-rows.txt" > "$WORK/rows/host-rows.txt"
"$FE/ss-decode" reloc-seeds "$PE" --not-function > "$WORK/rows/reloc-seeds.txt" || fail wasmgen-n0 "ss-decode reloc-seeds"
grep -hv "^#" "$WORK/rows/reloc-seeds.txt" "$HERE/seeds/$NAME.txt" 2> /dev/null | sort -u > "$WORK/rows/seeds.txt" || true

# All wasm-ld --wrap flags (from wraps.txt + VST3 worker wraps)
WRAPS_FIXED="--wrap=ss_imp_LoadLibraryExW --wrap=ss_imp_LoadLibraryW --wrap=ss_imp_LoadLibraryA --wrap=ss_imp_GetModuleHandleExW --wrap=ss_imp_CreateWindowExW --wrap=ss_imp_CreateFileW --wrap=ss_imp_GetFileType --wrap=ss_imp_FormatMessageW --wrap=ss_imp_SetFilePointerEx --wrap=ss_imp_LockResource --wrap=ss_imp_CreateThread --wrap=ss_imp_RaiseException"
WRAPS_FILE=$(tr '\n' ' ' < "$VST3A/wraps.txt" | sed 's/-Wl,//g')
WRAPS_ALL="$WRAPS_FIXED $WRAPS_FILE"

node "$VST/mk_vst_tables.mjs" c-imports "$PE" "$VST/win32-resp.txt" "$WORK/rows/imports.txt" "$WORK/rows/ord-rows.txt" "$WRAPS_ALL" "$WORK/rows/c-imports.txt" \
    || fail wasmgen-n0 "mk_vst_tables c-imports"

"$FE/ss-wasmgen" "$PE" "$WORK/hyb/n0.wasm" --pdata --seeds "$WORK/rows/seeds.txt" \
    --teb 0x1000 --hybrid-r 0x1000 --hybrid-x 0x1200 --hybrid-mx 0x1300 0x1310 \
    --hybrid-progress 0x1400 --hybrid-dispatch 0x1408 0x1410 0x1418 \
    --c-imports "$WORK/rows/c-imports.txt" --mem-import c.memory \
    --report "$WORK/hyb/n0.tsv" > "$WORK/hyb/n0.log" 2>&1 \
    || { tail -30 "$WORK/hyb/n0.log" >&2; fail wasmgen-n0 "ss-wasmgen pass 1"; }

node "$VST/mk_vst_tables.mjs" tables "$PE" "$VST/win32-resp.txt" "$WORK/rows/imports.txt" "$WORK/rows/host-rows.txt" \
    "$WORK/hyb/n0.tsv" "$WORK/hyb/n0.wasm" \
    "$WORK/src/common-$NAME.c" "$WORK/link/exports.rsp" "$WORK/src/realmod-$NAME.c" "$RMNAME" "$RMBASE" \
    || fail wasmgen-n0 "mk_vst_tables tables"

stage compile
printf '#define VST_RM_NAME "%s"\n#define VST_RM_BASE %s\n' "$RMNAME" "$RMBASE" > "$WORK/vst_rm.h"
BASE_CF="--target=wasm32-unknown-emscripten --sysroot=$SYSROOT -Xclang -iwithsysroot/include/compat -fignore-exceptions -mllvm -combiner-global-alias-analysis=false -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh -mllvm -disable-lsr -std=gnu11 -ffp-contract=off -fno-fast-math -msimd128 -mbulk-memory -w"
export CLANG WORK
export RTF="$BASE_CF -O2 -I$RT"
export HF="$BASE_CF -O1 -I$RT -I$LIFT/harness -I$VST -I$VST3A -I$HERE -I$HYB1 -include $WORK/vst_rm.h"
export IMGF="$BASE_CF -O1 -I$RT -I$LIFT/harness"
export GENF="$BASE_CF -O2 -I$RT -I$VST -I$HERE"
cc_one() {
    local src=$1 obj=$2 kind=$3 flags tmp log
    case $kind in
        rt) flags=$RTF ;;
        img) flags=$IMGF ;;
        gen) flags=$GENF ;;
        *) flags=$HF ;;
    esac
    if [ "$kind" = "rt" ] && [ -s "$obj" ]; then
        return 0
    fi
    tmp="$obj.tmp.$$"
    log="$WORK/logs/$(basename "$obj").log"
    ( ulimit -v 12582912; "$CLANG" -c $flags "$src" -o "$tmp" > "$log" 2>&1 ) \
        || { rm -f "$tmp"; echo "build: compile $src failed" >&2; tail -20 "$log" >&2; return 1; }
    mv -f "$tmp" "$obj"
}
export -f cc_one

# Key shared runtime .o cache directory by runtime sources, headers, and compiler flags (lock-free across parallel VST3 builds).
RT_KEY=$({ sha256sum "$RT"/ss_*.h "$RT"/ss_*.c; printf '%s\n' "$RTF"; } | sha256sum | cut -d' ' -f1)
RTCACHE="$RTCACHE_ROOT/$RT_KEY"
mkdir -p "$RTCACHE"

RT_OBJS=()
{
    for f in "$RT"/ss_*.c; do
        [ "$(basename "$f")" = "ss_thread_wasm.c" ] && continue
        echo "$f $RTCACHE/$(basename "$f" .c).o rt"
    done
    echo "$LIFT/harness/image.c $WORK/h/image.o img"
    echo "$HYB1/hybrid_glue.c $WORK/h/hybrid_glue.o harness"
    echo "$WORK/src/common-$NAME.c $WORK/h/common-$NAME.o gen"
    echo "$WORK/src/realmod-$NAME.c $WORK/h/realmod-$NAME.o gen"
    for f in "$VST3A"/vst_host3a.c "$VST3A"/vst_env3a.c "$VST3A"/vst3a_imp.c "$VST3A"/vst_stream3a.c "$VST3A"/vst_msg3a.c "$VST3A"/vst_exc3a.c \
             "$HERE/main_vst_ext.c" "$HERE/thread_stub.c" ${EXTRA_SRC:+"$EXTRA_SRC"} "$HERE/vst_crt.c" "$HERE/vst_hybrid.c" "$WORK/rows/vst3a_stubs.c"; do
        echo "$f $WORK/h/$(basename "$f" .c).o harness"
    done
} > "$WORK/compile.list"
for f in "$RT"/ss_*.c; do
    [ "$(basename "$f")" = "ss_thread_wasm.c" ] && continue
    RT_OBJS+=("$RTCACHE/$(basename "$f" .c).o")
done
xargs -P "$JOBS" -n 3 bash -c 'cc_one "$0" "$1" "$2"' < "$WORK/compile.list" || fail compile "see the messages above"

stage link-c
NO_STACK_FIRST=()
if "$WASM_LD" --help 2>/dev/null | grep -q -- '--no-stack-first'; then
    NO_STACK_FIRST=(--no-stack-first)
fi
RUST_RT_FORCE="-u ss_reg_restore_saved -u ss_kept_file_put -u ss_kept_file_del -u ss_kept_dir_make -u ss_imp_RegDeleteKeyExW -u ss_cursor_picture -u ss_cursor_load_named -u ss_icon_group_pick -u ss_res_version_block -u ss_res_version_block_of -u ss_res_version_block_from_pe -u ss_res_cursor_group_ok -u ss_res_cursor_group_ok_at -u ss_imp_LockResource -u ss_rt_path_parse -u ss_rt_wild_match -u ss_rt_is_windows_device -u ss_rt_img_decode"
( ulimit -v 12582912; "$WASM_LD" \
    -o "$WORK/link/c_part.wasm" \
    -Bstatic --no-entry "${NO_STACK_FIRST[@]}" --no-check-features --import-undefined --allow-undefined \
    --initial-memory="$INITMEM" --max-memory="$MAXMEM" --export-memory \
    --global-base="$GLOBAL_BASE" -z stack-size=8388608 --table-base=1 --export-table \
    --export=__main_argc_argv --export=__wasm_call_ctors --export=_emscripten_stack_alloc --export=fflush \
    --export-if-defined=main \
    --export=ss_ctx --export=ss_teb --export=ss_dispatch_hook \
    $WRAPS_ALL @"$WORK/link/exports.rsp" \
    -mllvm -combiner-global-alias-analysis=false -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh -mllvm -disable-lsr \
    -Map "$WORK/link/link.map" \
    "${RT_OBJS[@]}" "$WORK/h"/*.o $RUST_RT_FORCE "$RUST_RT_LIB" -u ss_interp_exec "$INTERP_LIB" \
    -L"$LIBDIR" -lstubs -lc -ldlmalloc -lemcc-legacysjlj -lclang_rt.builtins \
    > "$WORK/link/link.log" 2>&1 ) || { tail -30 "$WORK/link/link.log" >&2; fail link-c "wasm-ld"; }

stage wasmgen-merge
map_addr() {
    local sym=$1
    awk -v s="$sym" '$4 == s && $1 ~ /^[0-9a-f]+$/ { print "0x" $1; found=1; exit } END { if (!found) exit 1 }' "$WORK/link/link.map"
}
A_CTX=$(map_addr ss_ctx) || fail wasmgen-merge "ss_ctx missing from link.map"
A_X=$(printf '0x%x' $((A_CTX + 0x200)))
A_HYB_BUF=$(printf '0x%x' $((A_CTX + 0x300)))
A_MXCSR=$(printf '0x%x' $((A_CTX + 0x340)))
A_PROG_CNT=$(printf '0x%x' $((A_CTX + 0x348)))
A_PROG_LIM=$(printf '0x%x' $((A_CTX + 0x350)))
A_LANDING=$(printf '0x%x' $((A_CTX + 0x358)))
A_TEB=$(map_addr ss_teb) || fail wasmgen-merge "ss_teb missing from link.map"
A_HOOK=$(map_addr ss_dispatch_hook) || fail wasmgen-merge "ss_dispatch_hook missing from link.map"

"$FE/ss-wasmgen" "$PE" "$WORK/hyb/direct.wasm" --pdata --seeds "$WORK/rows/seeds.txt" \
    --teb "$A_TEB" --hybrid-r "$A_CTX" --hybrid-x "$A_X" --hybrid-mx "$A_MXCSR" "$A_HYB_BUF" \
    --hybrid-progress "$A_PROG_CNT" --hybrid-dispatch "$A_PROG_LIM" "$A_LANDING" "$A_HOOK" \
    --c-imports "$WORK/rows/c-imports.txt" --mem-import c.memory \
    --report "$WORK/hyb/direct.tsv" > "$WORK/hyb/direct.log" 2>&1 \
    || { tail -30 "$WORK/hyb/direct.log" >&2; fail wasmgen-merge "ss-wasmgen pass 2"; }

WASM_FEATS="--enable-bulk-memory --enable-exception-handling --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int --enable-multivalue --enable-reference-types --enable-simd --enable-tail-call --enable-extended-const --enable-multimemory"
"$WASM_OPT" -Oz $WASM_FEATS -o "$WORK/hyb/direct.oz.wasm" "$WORK/hyb/direct.wasm" \
    || fail wasmgen-merge "wasm-opt direct"
"$WASM_MERGE" $WASM_FEATS --rename-export-conflicts "$WORK/hyb/direct.oz.wasm" env "$WORK/link/c_part.wasm" c -o "$WORK/link/vst-merged.wasm" \
    || fail wasmgen-merge "wasm-merge"
node "$VST/mk_vst_tables.mjs" verify "$WORK/link/vst-merged.wasm" \
    || fail wasmgen-merge "import verification failed"

rm -rf "$OUT"
mkdir -p "$OUT"
cp "$WORK/link/vst-merged.wasm" "$OUT/vst-ext.wasm" || fail output "vst-ext.wasm"
cp "$PE" "$OUT/$NAME.vst3" || fail output "module"
cp "$VST/vfs-seed-vst.tsv" "$OUT/seed.tsv" || fail output "seed list"
printf '%s\n' "$OUT_KEY" > "$OUT/build.key"
echo "build: done $OUT (vst-ext.wasm $(wc -c < "$OUT/vst-ext.wasm") bytes)" >&2
