/* Issue #1342: the page loads a real module's separate wasm module (app/src/engine/xmod.ts). This is the ss_xmod_load that main_two.c calls: it asks the page through the import
 * ss_js_xmod_load (harness/web/fruity/ss_idle_lib.js; the page's hook Module.fleXmodLoad). It is defined here and not only weak in main_two.c: a weak undefined function is 0 in wasm,
 * so main_two.c would not call the page at all. Only the web link has this object (harness-inputs.txt; the native harness does not compile it). */
int ss_js_xmod_load(const char *dll_path);

int ss_xmod_load(const char *dll_path) { return ss_js_xmod_load(dll_path); }
