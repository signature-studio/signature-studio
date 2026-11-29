# FLEX の行の差分(Issue #1554 の ③。この Issue の変更から外した分)

PM の決定(#1554 の 3 回目)により、③(`lift/plugins/flex/`・`ci/extract-dlls.tsv` の FLEX の補助 2 行・`inputs/plugin-image-sizes.tsv` の FLEX の 2 行・`FIRST_WAVE` の FLEX・`plugins.rs` の件数と試験)を、この Issue の変更から外した。FLEX の Issue が、これを元に入れ直す。

この clone には commit `2b53108d` が無かった(前回の commit は、この作業ツリーに届いていない)。そのため、下の差分は、③ の 4 ファイルの、stage 済みの作業ツリーの差分(`git diff --cached`)をそのまま貼ったもの。内容は ③ の変更と同じ。

```diff
diff --git a/ci/extract-dlls.tsv b/ci/extract-dlls.tsv
index 715a9f6b..425d9afd 100644
--- a/ci/extract-dlls.tsv
+++ b/ci/extract-dlls.tsv
@@ -194,3 +194,6 @@ ildsp_x64.dll	lift/out-plugins/ildsp_x64.dll	f4b23b0f93ee9119ca21ad5255c2e239f9b
 oggio_x64.dll	lift/out-plugins/oggio_x64.dll	b26c544f5d3987331bbc946d4e5ec3084004a5fff5739cafb9f602c66e6466f9
 # 2026-11-28 (the Elastique Issue, filed after this row: pm-work/created-issues.tsv has its number): elastique_x64.dll, a second row of the same DLL as the lift/out-sampledec/ row (Shared\elastique_x64.dll of the installer Shared folder, 4,997,632 B). This row extracts it to lift/out-plugins/elastique_x64.dll, the key name in lift/plugins/elastique/plugin.tsv (the plugin step of fe-build reads it: plugins.rs host_file); not lifted. The lift/out-sampledec/ row stays (b2d2 reads it). When lift/plugins/elastique/plugin.tsv is on main, remove this row (the same DLL in two rows is extracted twice).
 elastique_x64.dll	lift/out-plugins/elastique_x64.dll	8551e92209cdd2ce4e6a97e62861e3a8378d0d1e4daf40767130f03ddc1689c3
+# 2026-11-28 (#1554 ③): the two helper DLLs of FLEX (Generators; inputs/vfx-deferred.tsv lists them, because they import opengl32.dll). Each SHA-256 is the one of inputs/plugin-classes.tsv (rows 135 and 136). The name is matched as a suffix and the stream is chosen by SHA-256, so the same file name of another folder (Effector, Frequency Splitter) does not conflict.
+engine_x64.dll	plugins/Plugins/Fruity/Generators/FLEX/engine_x64.dll	a45f66f386732aec35a0bf3d0fc09985d949662c255bdd2100a335e1c3db572a
+engineV2_x64.dll	plugins/Plugins/Fruity/Generators/FLEX/engineV2_x64.dll	e4755e1430e2870c9947a221f53bf565ee646ce9e93030c507479b77995c0c86
diff --git a/inputs/plugin-image-sizes.tsv b/inputs/plugin-image-sizes.tsv
index 1e84b0c6..86a46bfe 100644
--- a/inputs/plugin-image-sizes.tsv
+++ b/inputs/plugin-image-sizes.tsv
@@ -173,3 +173,5 @@ e386c85252d072839f0d3b1407fc14eff95f99b131c51a925c9842f48199fed9	4056576	4546560
 892423bcce3d516eb42d303566e8a15a23a9ae9014fbc589c79afa542019ba40	492544	516096	Shared\Reverb_x64.dll
 66100a71d04bddf340bc8f56a1823846662ad44f4b422c7059dad4b2eb32f1e7	7158856	7315456	System\Tools\Plugin Manager\PluginManager.exe
 0703adcd734071c74e938d9e6dd5e075594823ff376ca5d96df7dd8a1e880843	465720	671744	Shared\LAMEenc_x64.dll
+a45f66f386732aec35a0bf3d0fc09985d949662c255bdd2100a335e1c3db572a	5673984	26857472	Plugins\Fruity\Generators\FLEX\engine_x64.dll
+e4755e1430e2870c9947a221f53bf565ee646ce9e93030c507479b77995c0c86	8119808	8302592	Plugins\Fruity\Generators\FLEX\engineV2_x64.dll
diff --git a/lift/crates/fe-build/src/plugins.rs b/lift/crates/fe-build/src/plugins.rs
index 880005fc..aca0a896 100644
--- a/lift/crates/fe-build/src/plugins.rs
+++ b/lift/crates/fe-build/src/plugins.rs
@@ -1312,7 +1312,7 @@ mod tests {
         let state = format!("{root}/state");
         copy_dir(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")), Path::new(&state));
         write_wave_folders(&table, &state);
-        assert_eq!(read_rows_from(&state).unwrap().len(), 165, "the copy of lift/plugins (Balance, Filter, Sytrus, Reverb, the Plugin Manager's .exe and LAMEenc) and the wave's 159 rows");
+        assert_eq!(read_rows_from(&state).unwrap().len(), 168, "the copy of lift/plugins (Balance, Filter, Sytrus, Reverb, the Plugin Manager's .exe, LAMEenc and FLEX's three DLLs) and the wave's 159 rows");
         let stale = format!("{root}/stale");
         fs::create_dir_all(format!("{stale}/old")).unwrap();
         fs::write(format!("{stale}/old/plugin.tsv"), format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.old.old_x64.dll\tPlugins\\Fruity\\Effects\\Old\\Old_x64.dll\t本体\t{}\t10\tnone\t\t-\n", "a".repeat(64))).unwrap();
@@ -1323,8 +1323,8 @@ mod tests {
             line.split('\t').nth(2).unwrap().parse().unwrap()
         };
         for plugins in [state.as_str(), concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")] {
-            let dlls = second_wave_dlls(plugins, &wave).unwrap();
-            assert_eq!(dlls.len(), 165);
+            let dlls: Vec<Dll> = second_wave_dlls(plugins, &wave).unwrap().into_iter().filter(|d| !d.guest.to_lowercase().starts_with(r"plugins\fruity\generators\flex\")).collect();
+            assert_eq!(dlls.len(), 165, "FLEX (Issue #1554) is left out: its image area is not the second wave's, and the wave and FLEX do not fit in it together");
             let sizes: Vec<u64> = dlls.iter().map(image_of).collect();
             let bases = assign_bases(0xC1CF000, &sizes).expect("the images fit below GLOBAL_BASE");
             assert_eq!(bases[0], 0xC1D0000);
@@ -1357,9 +1357,10 @@ mod tests {
 
     /// The first wave's folders (tools/plugin-layout/wave2-plugins.mjs, FIRST_WAVE): their DLLs are in lift/plugins, and not in the table.
     /// Reverb_x64.dll (Issue #1429, a helper of Sytrus in Shared) is in lift/plugins too, and not in the table. The Plugin Manager's .exe (Issue #1499)
-    /// is in lift/plugins too, and not in the table. LAMEenc_x64.dll (Issue #1512, the MP3 encoder) is too.
+    /// is in lift/plugins too, and not in the table. LAMEenc_x64.dll (Issue #1512, the MP3 encoder) is too. FLEX (Issue #1554: its 本体 and its two
+    /// helpers, which import opengl32) is too, and not in the table.
     fn first_wave_folder(guest: &str) -> bool {
-        const FIRST_WAVE: [&str; 7] = [r"Plugins\Fruity\Effects\Fruity Balance", r"Plugins\Fruity\Effects\Fruity Filter", r"Plugins\Fruity\Effects\Fruity Delay 2", r"Plugins\Fruity\Generators\Sytrus", r"Shared\Reverb_x64.dll", r"System\Tools\Plugin Manager\PluginManager.exe", r"Shared\LAMEenc_x64.dll"];
+        const FIRST_WAVE: [&str; 8] = [r"Plugins\Fruity\Effects\Fruity Balance", r"Plugins\Fruity\Effects\Fruity Filter", r"Plugins\Fruity\Effects\Fruity Delay 2", r"Plugins\Fruity\Generators\Sytrus", r"Shared\Reverb_x64.dll", r"System\Tools\Plugin Manager\PluginManager.exe", r"Shared\LAMEenc_x64.dll", r"Plugins\Fruity\Generators\FLEX"];
         let folder = guest.split('\\').take(4).collect::<Vec<&str>>().join("\\");
         FIRST_WAVE.iter().any(|f| f.eq_ignore_ascii_case(&folder))
     }
diff --git a/lift/plugins/flex/plugin.tsv b/lift/plugins/flex/plugin.tsv
new file mode 100644
index 00000000..90fed7d0
--- /dev/null
+++ b/lift/plugins/flex/plugin.tsv
@@ -0,0 +1,5 @@
+# FLEX (Generators, Issue #1554 ③; the engine of Issue #1544). 本体 FLEX_x64.dll; 補助 engine_x64.dll and engineV2_x64.dll (the engines the 本体 names: no Delphi hook points for them). hook: the three Delphi hook points of the RVAs (inputs/plugin-hooks.tsv), for the 本体 only. omit: - (the setjmp entries come from fe-decode, #1370). The 補助 import opengl32 (runtime/fle_opengl.c, step ②); the image area is measured in pm-work/findings/opengl-bridge.md.
+key	guest	role	sha256	size	hook	args	omit
+generators.flex.flex_x64.dll	Plugins\Fruity\Generators\FLEX\FLEX_x64.dll	本体	b5d2bc32c9113e17f9a53bb1dc880d9f5c3907ea9441d37e15999b5713bf7dfc	5194752	rva:0x1b4b0,0x37930,0x37950	--pdata	-
+generators.flex.engine_x64.dll	Plugins\Fruity\Generators\FLEX\engine_x64.dll	補助	a45f66f386732aec35a0bf3d0fc09985d949662c255bdd2100a335e1c3db572a	5673984	none	--pdata	-
+generators.flex.enginev2_x64.dll	Plugins\Fruity\Generators\FLEX\engineV2_x64.dll	補助	e4755e1430e2870c9947a221f53bf565ee646ce9e93030c507479b77995c0c86	8119808	none	--pdata	-
```
