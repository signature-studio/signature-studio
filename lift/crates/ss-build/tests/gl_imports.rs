//! The shipping response table exposes GL and WGL entries to lifted callers without a native address.
use ss_wasmgen::imports_table::{dispatch_and_resp_tables, lookup, resp_wanted, set_extra};

#[test]
fn opengl_shipping_rows_bind_dynamic_queries_and_framebuffer_commands() {
    set_extra(include_str!("../../../harness/seeds/ship6-imports.txt")).expect("valid shipping rows");
    assert!(resp_wanted(["opengl32.dll!wglGetProcAddress"].into_iter()));
    let generated = dispatch_and_resp_tables(&Default::default());
    let exports = include_str!("../../../harness/hyb/c-imports-engine.txt");
    for name in [
        "wglChoosePixelFormatARB",
        "wglGetPixelFormatAttribivARB",
        "wglGetPixelFormatAttribfvARB",
        "wglCreateContextAttribsARB",
        "wglSwapIntervalEXT",
        "glGenFramebuffers",
        "glBindFramebuffer",
        "glFramebufferRenderbuffer",
        "glCheckFramebufferStatus",
        "glGetShaderiv",
        "glGetProgramiv",
        "glGetAttribLocation",
        "glGetActiveAttrib",
        "glGetActiveUniform",
        "glDrawElementsInstanced",
        "glVertexAttrib4f",
    ] {
        let sym = format!("ss_imp_{name}");
        assert!(
            exports.lines().any(|export| export == name),
            "missing engine export {name}"
        );
        assert_eq!(
            lookup(&format!("opengl32.dll!{name}")).map(|(f, _)| f),
            Some(sym.as_str())
        );
        let response = generated
            .lines()
            .find(|row| row.contains(&format!("\"opengl32.dll\", \"{name}\"")))
            .expect("entry in the response table");
        let dispatch = response.split_once("UINT64_C").expect("pseudo-VA").1;
        assert!(generated
            .lines()
            .any(|row| row.trim_start() == format!("{{ UINT64_C{dispatch}")));
    }
}
