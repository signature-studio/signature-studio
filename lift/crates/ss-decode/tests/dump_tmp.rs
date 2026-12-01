use ss_decode::analyze;
use ss_decode::indirect::dataflow::take_log;
use ss_pe::Pe;

#[test]
fn dump() {
    let img = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../binaries/win64/FLEngine_x64.dll"
    ))
    .ok();
    let _ = img;
    let _ = take_log();
    let _ = analyze;
    let _ = Pe::parse;
}
