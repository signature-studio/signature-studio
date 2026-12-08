use std::{fs, io::ErrorKind, path::Path, process::Command};

#[test]
fn merged_engine_routes_directly_through_the_plugin_table() {
    for tool in ["node", "wasm-merge"] {
        match Command::new(tool).arg("--version").output() {
            Err(e) if e.kind() == ErrorKind::NotFound => {
                eprintln!("skipping xmod merge test: {tool} is not installed");
                return;
            }
            result => assert!(result.unwrap().status.success(), "{tool} --version"),
        }
    }

    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let work = manifest.join(format!("../../../.tmp-xmod-{}", std::process::id()));
    fs::create_dir(&work).unwrap();
    let fixture = work.join("c.wat");
    let merged = work.join("engine.wasm");
    fs::write(
        &fixture,
        r#"(module
          (import "xmod" "ss_xmod_route" (func $route (param i32 i32) (result i32)))
          (import "env" "probe" (func $probe (param i32 i32)))
          (import "env" "memory" (memory 1 1))
          (table 1 funcref)
          (func (export "call") (param i32 i32) (result i32)
            (call $route (local.get 0) (local.get 1)))
          (func (export "a") (param i32 i32) (result i32)
            (call $probe (i32.const 0) (local.get 1))
            (i32.eq (local.get 0) (i32.const 0x21234)))
          (func (export "b") (param i32 i32) (result i32)
            (call $probe (i32.const 1) (local.get 1))
            (i32.eq (local.get 0) (i32.const 0x45678))))"#,
    )
    .unwrap();
    let features = fs::read_to_string(manifest.join("../../harness/hyb/wasm-features.txt")).unwrap();
    let merge = Command::new("wasm-merge")
        .arg(&fixture)
        .arg("c")
        .arg(manifest.join("src/xmod.wat"))
        .arg("xmod")
        .args(features.split_whitespace())
        .arg("-o")
        .arg(&merged)
        .output()
        .unwrap();
    let run = merge.status.success().then(|| {
        Command::new("node")
            .args([
                "--input-type=module",
                "-e",
                r#"
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const module = new WebAssembly.Module(readFileSync(process.argv[1]));
assert.deepEqual(WebAssembly.Module.imports(module).filter(i => i.name !== 'probe' && i.name !== 'memory'), [
  {module: 'env', name: 'ss_xmod_table', kind: 'table'},
]);
const memory = new WebAssembly.Memory({initial: 1, maximum: 1});
const table = new WebAssembly.Table({element: 'anyfunc', initial: 512});
const probes = [];
const probe = new WebAssembly.Suspending(async (id, progress) => {
  await Promise.resolve();
  probes.push([id, progress]);
});
const engine = new WebAssembly.Instance(module, {env: {ss_xmod_table: table, memory, probe}}).exports;
const call = WebAssembly.promising(engine.call);
assert.equal(await call(0x45678, 1), 0);
table.set(0, engine.a);
table.set(1, engine.b);
engine.ss_xmod_count.value = 2;
const pages = new Uint16Array(engine.ss_xmod_pages.buffer);
pages[2] = 1;
pages[4] = 2;
assert.equal(new Uint16Array(memory.buffer)[4], 0);
assert.equal(await call(0x45678, 1), 1);
assert.equal(await call(0x21234, 0), 1);
assert.equal(await call(0x50000, 1), 0);
assert.equal(await call(0x80001000, 1), 0);
assert.deepEqual(probes.splice(0), [[1, 1], [0, 0]]);
pages[4] = 0;
engine.ss_xmod_unindexed.value = 1;
assert.equal(await call(0x45678, 2), 1);
assert.deepEqual(probes, [[0, 2], [1, 2]]);
"#,
            ])
            .arg(&merged)
            .output()
            .unwrap()
    });
    fs::remove_dir_all(&work).unwrap();
    assert!(merge.status.success(), "{}", String::from_utf8_lossy(&merge.stderr));
    let run = run.unwrap();
    assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
}
