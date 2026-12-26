//! The plugins of the engine (Issue #1369). A plugin is a folder `lift/plugins/<name>/` with one `plugin.tsv`: a header line and one row
//! per DLL of the plugin (the main DLL and its helpers; `role` 本体 or 補助). The tables that the build reads are generated from these
//! files into `lift/out-app/plugins/` (not committed), after the fixed rows of the modules that are not plugins yet (the FIXED_* files).
//! The generated rows of a plugin DLL come after the fixed rows of each table, in the order of `key`.
//!
//! The lists of the direct functions of a plugin DLL are not stored: the `lists` stage finds them by running ss-wasmgen on the DLL
//! rebased at its base (PluginList), and the hook points of the DLL and its `omit` RVAs (the C part keeps those) are left out of them.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

pub const PLUGINS_DIR: &str = "lift/plugins";
pub const OUT_DIR: &str = "lift/out-app/plugins";
/// The VST3 modules of the external installers (Issue #1838), taken out by tools/external-inputs/extract.mjs (the extract stage's external step):
/// the files of the external rows are read from here by extract-installer.mjs (`--external`).
pub const EXTERNAL_MODULES_DIR: &str = "lift/out-app/external-vst3";
const HOST_DIR: &str = "lift/out-app/host";
const HOST_EXTRA_DIR: &str = "lift/out-app/host-extra";
const BUILTIN_PREFIXES: &str = "ci/plugin-builtin-prefixes.txt";
const GUEST_ROOT: &str = "C:\\Program Files\\Image-Line\\FL Studio 21\\";
/// The folder above the VST3 modules of the external installers (Issue #1838): `C:\Program Files\Common Files\VST3\<file>.vst3`. A row whose guest
/// path starts with EXTERNAL_PREFIX is such a module; its guest path is the part after this folder.
const COMMON_FILES_ROOT: &str = "C:\\Program Files\\Common Files\\";
const EXTERNAL_PREFIX: &str = "VST3\\";
/// The shared core of a VST3 module (Issue #2891, a 補助 row): `ProgramData\Kilohearts\HeartCore.core_64`, whose guest path is under C:\ (PROGRAM_DATA_ROOT).
/// Evidence (`kHs Filter.vst3_64`, 247,296 B, sha256 1ff4a936..., from the Kilohearts zip's windows.zip, disassembled with objdump on this runner):
/// the function at RVA 0x3C10 passes the GUID of FOLDERID_ProgramData (RVA 0x33050) to SHGetKnownFolderPath (the call at RVA 0x3C5A), and the ASCII
/// folder `Kilohearts` (RVA 0x29337) is its next part; the file names are `HeartCore` (RVA 0x29378) and `.core_64` (wide, RVA 0x3D8E6). The module has no
/// `Common Files` or `VST3` literal, so the core is looked up under ProgramData, not beside the module in Common Files. Not yet confirmed: the join order
/// of the three parts (read from the table of RVAs, not from the code that concatenates them).
const PROGRAM_DATA_PREFIX: &str = "ProgramData\\";
const PROGRAM_DATA_ROOT: &str = "C:\\";
/// The enabled external modules (Issue #3053): inputs/external-enabled.tsv names each module by its PE path in the installer, and its rows are
/// synthesized from the module's row of inputs/external-plugins.tsv (the size and SHA-256 of that PE). No plugin folder is written for them.
const EXTERNAL_ENABLED: &str = "inputs/external-enabled.tsv";
const EXTERNAL_INDEX: &str = "inputs/external-plugins.tsv";
const EXTERNAL_ENABLED_COLUMNS: [&str; 5] = ["slug", "installer", "pe_relpath", "category", "guest_override"];
/// The manifest of the additional installers (Issue #1866, #2240, #3053): its second column is the group of each installer and its third the installer's
/// R2 key. main.rs reads the groups from it, and the installers' basenames are read from it here.
pub const EXTRA_MANIFEST: &str = "ci/external-extra.tsv";
const CORE_INSTALLERS: &str = "ci/external-installers.txt";
const SEED_ROOT: &str = "lift/out-idle1/inputs/install";
const EXTRA_IMPORTS: &str = "lift/harness/seeds/ship6-imports.txt";
const HOOK_EXISTING: &str = "lift/harness/hooks/sigengine-delphi-effect-hook-points.txt";
const XMOD_DIR: &str = "lift/out-app/xmod";
const ALIGN: u64 = 0x1_0000;
/// The end of the image area (Issue #1573, from 0x3AFD_0000 of Issue #1379): 0x48500000 (1,213,202,432 B). Issue #3376 widened it from 0x48000000 by
/// 5 MiB, the room of the built-in DLLs that the table does not have (the test the_built_in_dlls_outside_the_table_fit_the_image_area). The images are
/// at the bases of BASES_TABLE (Issue #2244), and a new image is appended after its end (the room for the external DLLs of Issue #1573: image area B1).
/// Must be the --global-base of link.rsp (the test the_global_base_is_the_one_of_the_link).
const GLOBAL_BASE: u64 = 0x4850_0000;
const FLENGINE_PE: &str = "binaries/win64/FLEngine_x64.dll";
/// The sizes that bound the number of modules (realmods): the runtime's table, the handles of the cursor, and the harness's arrays.
const LIMITS: [(&str, &str); 3] = [
    ("lift/runtime/ss_realmod.c", "#define RM_MAX "),
    ("lift/runtime/ss_cursor.c", "#define SHARED_MODULE_REALMODS "),
    ("lift/harness/two/main_two.c", "MAIN_REAL_MAX = "),
];
/// The longest argument of engine.args (Issue #1905): the --args value is split at its spaces into them, and the DLL list of the plugins is the last one.
const ENGINE_ARGS_LIMIT: (&str, &str) = (
    "app/src/bundle/manifest.ts",
    "args: { type: 'array', items: { type: 'string', maxLength: ",
);
const FIXED_EXTRACT: &str = "ci/extract-dlls.tsv";
const FIXED_SEED: &str = "lift/harness/seeds/vfs-seed-idle1.tsv";
/// The Plugin database of the user's data (Issue #1484): the Browser lists the entries of its Installed folder. One `<name>.nfo` per built-in plugin
/// is put there from the plugins' rows; the files are made in the host tree (`PLUGIN_DB_HOST`, under HOST_DIR) for the seed pack.
const PLUGIN_DB_ROOT: &str = "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\";
/// Top-level and Installed folder metadata `.nfo` files copied straight from the installer.
const PLUGIN_DB_NODE_NFO: [(&str, &str); 9] = [
    (
        "Effects.nfo",
        "resources/Data/System/Plugin databases/Plugin database (simple)/Effects.nfo",
    ),
    (
        "Generators.nfo",
        "resources/Data/System/Plugin databases/Plugin database (simple)/Generators.nfo",
    ),
    (
        "Installed.nfo",
        "lift/out-idle1/inputs/install/Data/Patches/Plugin database/Installed.nfo",
    ),
    (
        "Installed\\Effects.nfo",
        "lift/out-idle1/inputs/install/Data/Patches/Plugin database/Effects.nfo",
    ),
    (
        "Installed\\Generators.nfo",
        "lift/out-idle1/inputs/install/Data/Patches/Plugin database/Generators.nfo",
    ),
    (
        "Installed\\Effects\\Fruity.nfo",
        "resources/Data/System/Default/Installed plugins/Effects/Fruity.nfo",
    ),
    (
        "Installed\\Effects\\VST3.nfo",
        "resources/Data/System/Default/Installed plugins/Effects/VST3.nfo",
    ),
    (
        "Installed\\Generators\\Fruity.nfo",
        "resources/Data/System/Default/Installed plugins/Generators/Fruity.nfo",
    ),
    (
        "Installed\\Generators\\VST3.nfo",
        "resources/Data/System/Default/Installed plugins/Generators/VST3.nfo",
    ),
];
const PLUGIN_DB_SIMPLE_DIR: &str = "resources/Data/System/Plugin databases/Plugin database (simple)";
const PLUGIN_DB_DEFAULT_GEN_DIR: &str = "resources/Data/System/Default/Installed plugins/Generators/Fruity";
const PLUGIN_DB_THUMBNAILS_DIR: &str = "resources/System/Config/Thumbnails";
const PLUGIN_DB_HOST: &str = "lift/out-plugindb";
/// The FL Studio event that carries a plugin's descriptor (52 bytes), and the descriptor's plugin kind of a native Fruity plugin.
const EV_NEW_PLUGIN: u8 = 0xd4;
const PLUGIN_KIND_NATIVE: u32 = 2;
/// The host of an external VST3 module (Issue #2949): a Fruity Wrapper preset, whose state (`EV_PLUGIN_PARAMS` 213) is the Wrapper.Settings
/// version 8 TLV. The plugin class of a VST3 effect and generator is 7 and 8 (the NFO's and the state's `ps_file_plugclass_0`).
const FRUITY_WRAPPER_NAME: &str = "Fruity Wrapper";
const EV_PLUGIN_PARAMS: u8 = 0xd5;
const WRAPPER_SETTINGS_VERSION: u32 = 8;
const GUID_NULL: [u8; 16] = [0; 16];
const FIXED_SEED_ARGS: &str = "lift/harness/web/seed.args";
const FIXED_MODULES: &str = "lift/harness/b2d2/modules.tsv";
const FIXED_HYB_ARGS: &str = "lift/harness/hyb/hyb-args.tsv";
const FIXED_HYBRID_CMD: &str = "lift/harness/hyb/hybrid.cmd";
const FIXED_PACK_ARGS: &str = "lift/harness/web/pack.args";
const INSTALLER_LIST: &str = "inputs/installer-files.tsv";
/// The built-in DLLs (Issue #3048): the installer's Plugins\Fruity DLLs with their roles and hook needs, their measured SizeOfImage and optional
/// header magic, and the DLLs left out (the VFX-deferred ones). See builtin_rows.
const BUILTIN_CLASSES: &str = "inputs/plugin-classes.tsv";
const BUILTIN_IMAGE_SIZES: &str = "inputs/plugin-image-sizes.tsv";
const VFX_DEFERRED: &str = "inputs/vfx-deferred.tsv";
/// The real modules of the plugins' images (Issue #3048): one `/data/<rebased>` line each, read by the harness (main_two.c) from the argument
/// `@/data/seed/realmods.list`, so the list is not inline in the engine's arguments (the 16 KiB limit of engine.args).
const REALMODS_LIST: &str = "realmods.list";
const COLUMNS: [&str; 8] = ["key", "guest", "role", "sha256", "size", "hook", "args", "omit"];
const DATA_COLUMNS: [&str; 4] = ["guest", "installer", "sha256", "size"];
const LAZY_FILE: &str = "@lazy-file:";
/// The FLEX lazy files (Issue #2547): the FLEX folder's files, its default preset and its initial packs, served on demand. The table is checked by
/// every build; its rows are served only when lift/plugins has the FLEX plugin (FLEX_PLUGIN), so the seed table and pack.args do not change before it.
const FLEX_LAZY_TABLE: &str = "lift/harness/seeds/flex-lazy-data.tsv";
const FLEX_PLUGIN: &str = "lift/plugins/flex/plugin.tsv";
/// Between the path suffixes of one module row (modules.tsv): ss-wasmgen's gen-tables reads them the same way (Issue #2243).
pub const SUFFIX_SEP: &str = "|";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Hook {
    None,
    /// the three hook points of the Delphi runtime that the Fruity plugins share (lift/harness/hooks/sigengine-delphi-effect-hook-points.txt)
    Existing,
    Rva(Vec<u64>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Dll {
    pub plugin: String,
    pub key: String,
    /// the path in the installer, without the install folder: `Plugins\Fruity\Effects\Fruity Balance\Fruity Balance_x64.dll`
    pub guest: String,
    pub main: bool,
    pub sha256: String,
    pub size: u64,
    pub hook: Hook,
    pub args: Vec<String>,
    /// RVAs that are left out of the direct list (the C part lifts them), added by hand to the ones found by itself: the functions that call
    /// the guest's setjmp (`setjmp-entries` of ss-decode, Issue #1370). Such a caller registers the landing in C.
    pub omit: Vec<u64>,
}

impl Dll {
    /// The DLL's name in the build: its key (`effects.fruity-balance.fruity_balance_x64.dll`). The file names of the plugins are not unique
    /// (Issue #1379: 18 DLLs are `engine_x64.dll`), the keys are; the name is the realmod's, and the stem of the host file and the rebased file.
    pub fn name(&self) -> String {
        self.key.clone()
    }

    pub fn basename(&self) -> &str {
        self.guest.rsplit('\\').next().unwrap_or(&self.guest)
    }

    pub fn stem(&self) -> String {
        self.name().trim_end_matches(".dll").to_string()
    }

    /// the file name of the DLL at its base: `fruity_balance_x64.7b90000.dll`
    pub fn rebased(&self, base: u64) -> String {
        format!("{}.{:x}.dll", self.stem(), base)
    }

    /// the place of the DLL in the host tree (relative to HOST_DIR), where the extraction puts it
    pub fn host_file(&self) -> String {
        format!("lift/out-plugins/{}", self.name())
    }

    /// the name the installer's file list is matched with (a case-insensitive suffix; lower case here)
    pub fn installer_name(&self) -> String {
        self.basename().to_lowercase()
    }

    pub fn guest_path(&self) -> String {
        let root = if self.is_program_data() {
            PROGRAM_DATA_ROOT
        } else if self.is_external() {
            COMMON_FILES_ROOT
        } else {
            GUEST_ROOT
        };
        format!("{root}{}", self.guest)
    }

    /// A module of an external installer (Issue #1838): a VST3 module in Common Files\VST3, taken out of that installer (its file is
    /// tools/external-inputs/extract.mjs's), not out of the FL Studio installer. Its guest path is `VST3\<file>.vst3`. A shared core (Issue #2891)
    /// is one too: `ProgramData\<vendor>\<file>.core_64` (is_program_data).
    pub fn is_external(&self) -> bool {
        self.guest.starts_with(EXTERNAL_PREFIX) || self.is_program_data()
    }

    /// A shared core of an external installer (Issue #2891), under C:\ProgramData: `ProgramData\Kilohearts\HeartCore.core_64`.
    pub fn is_program_data(&self) -> bool {
        self.guest.starts_with(PROGRAM_DATA_PREFIX)
    }

    /// The names the extracted file of this row can have (lower case): a VST3 module's row names `kHs Filter.vst3`, and the installer's file is
    /// `kHs Filter.vst3_64` (the 64-bit build of the same module; extract.mjs names it so): both are looked at, and the row's size and SHA-256 choose.
    /// A shared core (`.core_64`) has its own name only.
    pub fn extracted_names(&self) -> Vec<String> {
        let name = self.installer_name();
        if name.ends_with(".vst3") {
            vec![name.clone(), format!("{name}_64")]
        } else {
            vec![name]
        }
    }

    /// the file of the seed list (relative to HOST_DIR): the folders of the DLL's path above its own folder, and the name (the key, unique).
    /// A `Shared\file` DLL has no folder above its own: its seed file is directly in the install folder.
    pub fn seed_file(&self) -> String {
        let parts: Vec<&str> = self.guest.split('\\').collect();
        let mut path = vec![SEED_ROOT.to_string()];
        path.extend(parts[..parts.len() - 2].iter().map(|p| p.to_string()));
        path.push(self.name());
        path.join("/")
    }

    /// the lower-case path suffix that LoadLibrary of the full path is matched with (ss_realmod_find_path)
    pub fn suffix(&self) -> String {
        self.guest.replace('\\', "/").to_lowercase()
    }

    /// A program (the installer's file is an .exe: the Plugin Manager, Issue #1499), not a DLL. It is lifted as a module of its own, like a DLL. Its VFS
    /// row is the fixed seed table's (a lazy file of the resources), so the seed rows of the plugins leave it out, and its folder has no 本体 row
    /// (no database entry). Its key still ends with .dll: the engine finds a realmod by the rebased file's name without the base.
    pub fn is_exe(&self) -> bool {
        self.basename().to_lowercase().ends_with(".exe")
    }
}

/// `lift/plugins/<name>/plugin.tsv`: the header, then the rows of one plugin.
pub fn parse_plugin(plugin: &str, text: &str) -> Result<Vec<Dll>, String> {
    let mut out = Vec::new();
    let mut header = false;
    for (n, line) in text.lines().enumerate() {
        let at = |m: &str| format!("{plugin}/plugin.tsv line {}: {m}", n + 1);
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if !header {
            if f.as_slice() != COLUMNS {
                return Err(at(
                    "the header must be key, guest, role, sha256, size, hook, args (TAB separated)",
                ));
            }
            header = true;
            continue;
        }
        if f.len() != 8 {
            return Err(at(&format!("{} fields, want 8", f.len())));
        }
        let main = match f[2] {
            "本体" => true,
            "補助" => false,
            other => return Err(at(&format!("role {other}: want 本体 or 補助"))),
        };
        let size = f[4]
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| at("size must be a positive integer"))?;
        let hook = parse_hook(f[5]).map_err(|e| at(&e))?;
        let args = if f[6].trim().is_empty() {
            vec!["--pdata".to_string()]
        } else {
            f[6].split_whitespace().map(String::from).collect()
        };
        let omit = rvas_or_none(f[7]).map_err(|e| at(&format!("omit: {e}")))?;
        out.push(Dll {
            plugin: plugin.to_string(),
            key: f[0].to_string(),
            guest: f[1].to_string(),
            main,
            sha256: f[3].to_string(),
            size,
            hook,
            args,
            omit,
        });
    }
    if !header {
        return Err(format!("{plugin}/plugin.tsv: no header"));
    }
    if out.is_empty() {
        return Err(format!("{plugin}/plugin.tsv: no DLL row"));
    }
    Ok(out)
}

/// A row of `lift/plugins/<name>/data.tsv` (Issue #1478): a file of the plugin's Data folder, which the page serves after the engine has started.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Data {
    pub plugin: String,
    /// the path in the installer, without the install folder: `Plugins\Fruity\Generators\Sytrus\Data\Default.dat`
    pub guest: String,
    /// the same spelling as the row of inputs/installer-files.tsv (the installer path; the same as guest, case-insensitive)
    pub installer: String,
    pub sha256: String,
    pub size: u64,
}

impl Data {
    pub fn guest_path(&self) -> String {
        format!("{GUEST_ROOT}{}", self.guest)
    }

    /// the host file, relative to the host tree: the guest path with `/` for `\` and `_` for a space (the names of #1414)
    pub fn host_file(&self) -> String {
        format!("plugins/{}", self.guest.replace('\\', "/").replace(' ', "_"))
    }

    /// the seed row of the file: the guest path, the host field with `@lazy-file:`, the SHA-256
    pub fn seed_row(&self) -> String {
        format!(
            "{}\t{LAZY_FILE}{}\t{}",
            self.guest_path(),
            self.host_file(),
            self.sha256
        )
    }
}

/// `lift/plugins/<name>/data.tsv`: the header, then the rows of one plugin's Data (`#` lines are notes).
pub fn parse_data(plugin: &str, text: &str) -> Result<Vec<Data>, String> {
    let mut out = Vec::new();
    let mut header = false;
    for (n, line) in text.lines().enumerate() {
        let at = |m: &str| format!("{plugin}/data.tsv line {}: {m}", n + 1);
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if !header {
            if f.as_slice() != DATA_COLUMNS {
                return Err(at("the header must be guest, installer, sha256, size (TAB separated)"));
            }
            header = true;
            continue;
        }
        if f.len() != 4 {
            return Err(at(&format!("{} fields, want 4", f.len())));
        }
        if !f[3].bytes().all(|b| b.is_ascii_digit()) {
            return Err(at("size must be a positive integer"));
        }
        let size = f[3]
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| at("size must be a positive integer"))?;
        out.push(Data {
            plugin: plugin.to_string(),
            guest: f[0].to_string(),
            installer: f[1].to_string(),
            sha256: f[2].to_string(),
            size,
        });
    }
    if !header {
        return Err(format!("{plugin}/data.tsv: no header"));
    }
    Ok(out)
}

/// inputs/installer-files.tsv: the installer path → (size, SHA-256) of each row.
pub fn installer_list(path: &str) -> Result<BTreeMap<String, (u64, String)>, String> {
    let mut out = BTreeMap::new();
    for line in read_text(path)?.lines() {
        if line.trim().is_empty() || line.starts_with('#') || line.starts_with("guest\t") {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 3 {
            return Err(format!("{path}: a row of {} fields", f.len()));
        }
        out.insert(f[0].to_string(), (f[1].parse::<u64>().unwrap_or(0), f[2].to_string()));
    }
    Ok(out)
}

/// The checks of the Data rows (Issue #1478; plugins.rs and extract-installer.mjs read the same rows): the guest path is a file of the folder's
/// own Data (`Plugins\Fruity\<kind>\<folder>\Data\...`) or a file directly in the folder (`Plugins\Fruity\<kind>\<folder>\file`, Issue #2547),
/// it is not a DLL or an .exe, and its installer row is in the list with the same SHA-256 and size. The guest paths and the host files are unique.
pub fn validate_data(data: &[Data], dlls: &[Dll], list: &BTreeMap<String, (u64, String)>) -> Result<(), String> {
    let mut guests: BTreeSet<String> = dlls.iter().map(|d| d.guest.to_lowercase()).collect();
    let mut hosts = BTreeSet::new();
    for d in data {
        let at = |m: &str| format!("plugin {} ({}): {m}", d.plugin, d.guest);
        let parts: Vec<&str> = d.guest.split('\\').collect();
        let own = parts.len() >= 5
            && parts[0] == "Plugins"
            && parts[1] == "Fruity"
            && matches!(parts[2], "Effects" | "Generators")
            && (parts.len() == 5 || (parts.len() >= 6 && parts[4] == "Data"))
            && !d.guest.contains('/');
        if !own {
            return Err(at(
                "the guest path is Plugins\\Fruity\\<kind>\\<folder>\\Data\\... or Plugins\\Fruity\\<kind>\\<folder>\\<file> (the folder's own files)",
            ));
        }
        if d.guest.to_lowercase().ends_with(".dll") || d.guest.to_lowercase().ends_with(".exe") {
            return Err(at("a DLL or an .exe is a row of plugin.tsv, not of data.tsv"));
        }
        let Some((size, sha)) = list.get(&d.installer) else {
            return Err(at(&format!("installer {}: not a row of {INSTALLER_LIST}", d.installer)));
        };
        if d.installer.to_lowercase() != d.guest.to_lowercase() {
            return Err(at(
                "the installer path is the guest path (the same spelling, case-insensitive)",
            ));
        }
        if d.sha256.len() != 64
            || !d
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(at("sha256 is 64 lower case hex digits"));
        }
        if *sha != d.sha256 {
            return Err(at("sha256 is not the one of the installer list"));
        }
        if *size != d.size {
            return Err(at(&format!("size {}: the installer list says {size}", d.size)));
        }
        if !guests.insert(d.guest.to_lowercase()) {
            return Err(at("the guest path is not unique (a DLL or another Data row has it)"));
        }
        if !hosts.insert(d.host_file()) {
            return Err(at("the host file is not unique (a space is _)"));
        }
    }
    Ok(())
}

/// The checks of FLEX_LAZY_TABLE (Issue #2547): each row is one of the FLEX folder's files, the default preset (Data\System\FLEX.fst) or one of
/// the initial packs (Data\Patches\Packs\FLEX\Packs\). Its installer row is in the list with the same spelling, SHA-256 and size. A DLL or an
/// .exe is no lazy file, and the guest paths and the host files are unique.
pub fn validate_flex_lazy(data: &[Data], list: &BTreeMap<String, (u64, String)>) -> Result<(), String> {
    const FOLDER: &str = "Plugins\\Fruity\\Generators\\FLEX\\";
    const PRESET: &str = "Data\\System\\FLEX.fst";
    const PACKS: &str = "Data\\Patches\\Packs\\FLEX\\Packs\\";
    let (mut guests, mut hosts) = (BTreeSet::new(), BTreeSet::new());
    for d in data {
        let at = |m: &str| format!("{FLEX_LAZY_TABLE} ({}): {m}", d.guest);
        let one_file = |dir: &str| {
            d.guest
                .strip_prefix(dir)
                .is_some_and(|f| !f.is_empty() && !f.contains('\\'))
        };
        if d.guest.contains('/') || !(one_file(FOLDER) || d.guest == PRESET || one_file(PACKS)) {
            return Err(at("the guest path is a file of the FLEX folder, Data\\System\\FLEX.fst or a file of Data\\Patches\\Packs\\FLEX\\Packs\\"));
        }
        let lower = d.guest.to_lowercase();
        if lower.ends_with(".dll") || lower.ends_with(".exe") {
            return Err(at("a DLL or an .exe is no lazy file (the DLLs are rows of plugin.tsv)"));
        }
        let Some((size, sha)) = list.get(&d.installer) else {
            return Err(at(&format!("installer {}: not a row of {INSTALLER_LIST}", d.installer)));
        };
        if d.installer.to_lowercase() != lower {
            return Err(at(
                "the installer path is the guest path (the same spelling, case-insensitive)",
            ));
        }
        if *sha != d.sha256 {
            return Err(at("sha256 is not the one of the installer list"));
        }
        if *size != d.size {
            return Err(at(&format!("size {}: the installer list says {size}", d.size)));
        }
        if !guests.insert(lower) {
            return Err(at("the guest path is not unique"));
        }
        if !hosts.insert(d.host_file()) {
            return Err(at("the host file is not unique (a space is _)"));
        }
    }
    Ok(())
}

/// The FLEX lazy rows of the build (Issue #2547): the rows of FLEX_LAZY_TABLE, checked against the installer list, when lift/plugins has the FLEX
/// plugin (see served_flex_rows).
fn flex_lazy_rows() -> Result<Vec<Data>, String> {
    let data = parse_data("flex", &read_text(FLEX_LAZY_TABLE)?)?;
    validate_flex_lazy(&data, &installer_list(INSTALLER_LIST)?)?;
    Ok(served_flex_rows(Path::new(FLEX_PLUGIN).is_file(), data))
}

/// The rows that the build serves from the FLEX lazy table: all of them when the FLEX plugin is in lift/plugins, none before it (the seed table
/// and pack.args of the plugins then have no FLEX file, as before #2547).
fn served_flex_rows(plugin_present: bool, rows: Vec<Data>) -> Vec<Data> {
    if plugin_present {
        rows
    } else {
        Vec::new()
    }
}

/// The served data rows (the Data rows and the FLEX lazy rows, Issue #2547) have one guest path and one host file each. validate_data and
/// validate_flex_lazy check their own table only, so the two tables together are checked here.
fn check_served_unique(served: &[Data]) -> Result<(), String> {
    let (mut guests, mut hosts) = (BTreeSet::new(), BTreeSet::new());
    for d in served {
        if !guests.insert(d.guest.to_lowercase()) {
            return Err(format!(
                "plugin {} ({}): the guest path is served by two data rows",
                d.plugin, d.guest
            ));
        }
        if !hosts.insert(d.host_file()) {
            return Err(format!(
                "plugin {} ({}): the host file is served by two data rows",
                d.plugin, d.guest
            ));
        }
    }
    Ok(())
}

/// Stages a FLEX lazy file for the host tree (Issue #2547), as host_resource stages a resource: the file of its row's host file (`plugins/<guest>`)
/// is taken from host-extra's `plugins` folder, or else from its `resources` folder (the installer's paths). A file that is there, or the one that is
/// copied, must have the row's size and SHA-256 (fail-closed): a file of another installer is not copied.
fn stage_lazy_file(d: &Data, host_dir: &str, host_extra_dir: &str) -> Result<(), String> {
    let dst = format!("{host_dir}/{}", d.host_file());
    if Path::new(&dst).is_file() {
        return check_lazy_file(&dst, d);
    }
    let guest = d.guest.replace('\\', "/");
    let src = ["plugins", "resources"]
        .iter()
        .map(|root| format!("{host_extra_dir}/{root}/{guest}"))
        .find(|p| Path::new(p).is_file())
        .ok_or_else(|| {
            format!(
                "{}: not in {host_extra_dir}/plugins nor in {host_extra_dir}/resources",
                d.guest
            )
        })?;
    check_lazy_file(&src, d)?;
    if let Some(parent) = Path::new(&dst).parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    fs::copy(&src, &dst).map_err(|e| format!("{src} -> {dst}: {e}"))?;
    Ok(())
}

fn check_lazy_file(path: &str, d: &Data) -> Result<(), String> {
    let size = fs::metadata(path).map_err(|e| format!("{path}: {e}"))?.len();
    let sha = crate::sha256_hex(path)?;
    if size != d.size || sha != d.sha256 {
        return Err(format!(
            "{path}: {size} bytes, SHA-256 {sha}; the row of {} says {} bytes, SHA-256 {}",
            d.guest, d.size, d.sha256
        ));
    }
    Ok(())
}

fn parse_hook(text: &str) -> Result<Hook, String> {
    match text {
        "none" => Ok(Hook::None),
        "existing" => Ok(Hook::Existing),
        t if t.starts_with("rva:") => {
            let rvas = t["rva:".len()..]
                .split(',')
                .map(hex)
                .collect::<Result<Vec<u64>, String>>()?;
            if rvas.len() != 3 {
                return Err(format!("hook {t}: three RVAs are wanted"));
            }
            Ok(Hook::Rva(rvas))
        }
        other => Err(format!("hook {other}: want none, existing or rva:0x..,0x..,0x..")),
    }
}

fn hex(text: &str) -> Result<u64, String> {
    u64::from_str_radix(text.trim().trim_start_matches("0x"), 16).map_err(|e| format!("bad hex {text}: {e}"))
}

/// The RVAs of an `omit` field: comma separated hex, or `-` for none.
fn rvas_or_none(text: &str) -> Result<Vec<u64>, String> {
    if text == "-" {
        return Ok(Vec::new());
    }
    text.split(',').map(hex).collect()
}

fn vas_text(vas: &[u64]) -> String {
    if vas.is_empty() {
        return "-".to_string();
    }
    vas.iter()
        .map(|v| format!("0x{v:x}"))
        .collect::<Vec<String>>()
        .join(",")
}

/// The longest key (Issue #1523): the real module's name in main_two.c is held in a 256 byte buffer (`want`) with its NUL, so a key of 255
/// characters is the longest name the harness matches. A longer one is stopped here, before the engine's start.
const KEY_MAX: usize = 255;

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '_'))
}

/// Whether every part of a guest path is a name: none is empty, `.` or `..`, so that the path stays under its root (Issue #3053).
fn guest_names(parts: &[&str]) -> bool {
    parts.iter().all(|p| !p.is_empty() && *p != "." && *p != "..")
}

/// The guest path parts of an external VST3 file (Issue #1838, #3053), `VST3` first: a module directly in the folder (`VST3\file.vst3`), the standard
/// bundle (`VST3\Bundle.vst3\Contents\x86_64-win\file.vst3`), or a shared DLL under a folder of VST3 (`VST3\...\file.dll`; validate takes its file).
fn valid_external_path(parts: &[&str]) -> bool {
    let bundle = parts.len() == 5
        && parts[1].to_lowercase().ends_with(".vst3")
        && parts[2] == "Contents"
        && parts[3] == "x86_64-win";
    guest_names(parts)
        && (parts.len() == 2 || bundle || (parts.len() > 2 && parts[parts.len() - 1].to_lowercase().ends_with(".dll")))
}

/// The checks of the rows of all plugins: the keys (they are the realmod names) and the installer paths must be unique and well formed, and the
/// hashes. The file names need not be unique (Issue #1379: the realmod's name is the key; the file name is only the installer's name).
pub fn validate(dlls: &[Dll]) -> Result<(), String> {
    let (mut keys, mut guests) = (BTreeSet::new(), BTreeSet::new());
    for d in dlls {
        let at = |m: &str| format!("plugin {} ({}): {m}", d.plugin, d.key);
        if !valid_key(&d.key) {
            return Err(at("the key is lower case letters, digits, '.', '-' and '_' only"));
        }
        if d.key.len() > KEY_MAX {
            return Err(at(&format!("the key is {KEY_MAX} characters at most (the real module name is held in a {} byte buffer of main_two.c)", KEY_MAX + 1)));
        }
        if !d.key.ends_with(".dll") {
            return Err(at(
                "the key ends with .dll (it is the realmod name and the stem of the rebased file)",
            ));
        }
        if !keys.insert(d.key.clone()) {
            return Err(at("the key is not unique"));
        }
        let parts: Vec<&str> = d.guest.split('\\').collect();
        if d.is_program_data() {
            if parts.len() < 3 || !guest_names(&parts) || d.guest.contains('/') {
                return Err(at(
                    "the guest path of an external shared core is ProgramData\\<vendor>\\<file> (Issue #2891, #3053)",
                ));
            }
        } else if d.is_external() {
            if !valid_external_path(&parts) || d.guest.contains('/') {
                return Err(at(
                    "the guest path of an external module is VST3\\<file>, the bundle VST3\\<bundle>\\Contents\\x86_64-win\\<file>, or a shared DLL under VST3 (Issue #1838, #3053)",
                ));
            }
        } else if (parts.len() < 3 && !(parts.len() == 2 && d.guest.starts_with("Shared\\"))) || d.guest.contains('/') {
            return Err(at("the guest path is Plugins\\...\\file (backslashes, at least three parts) or Shared\\file (Issue #1429)"));
        }
        if !guests.insert(d.guest.to_lowercase()) {
            return Err(at("the guest path is not unique"));
        }
        let file = d.basename().to_lowercase();
        if d.is_program_data() {
            if !file.ends_with(".core_64") && !file.ends_with(".dll") {
                return Err(at("the file of an external shared core is a .core_64 or a .dll"));
            }
        } else if d.is_external() {
            let shared_dll = file.ends_with(".dll") && parts.len() > 2;
            if !file.ends_with(".vst3") && !shared_dll {
                return Err(at(
                    "the file of an external module is a .vst3 (its main DLL), or a .dll under a folder of VST3 (a shared core)",
                ));
            }
        } else if !file.ends_with(".dll") && !file.ends_with(".exe") {
            return Err(at("the file is not a DLL or an .exe"));
        }
        if d.sha256.len() != 64
            || !d
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(at("sha256 is 64 lower case hex digits"));
        }
    }
    Ok(())
}

fn valid_folder(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A row of inputs/external-enabled.tsv (Issue #3053): an external module whose rows the build takes. `pe_relpath` is its PE's path in the installer
/// (the path of inputs/external-plugins.tsv), `category` the Plugin database's category, and `guest_override` its guest path when the default
/// (`VST3\` and the PE path) is not the one (a shared core under ProgramData, or a module in a folder of the installer).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Enabled {
    pub slug: String,
    pub installer: String,
    pub pe_relpath: String,
    pub category: String,
    pub guest_override: Option<String>,
}

/// `inputs/external-enabled.tsv`: the header, then one row per enabled module (`#` lines are notes).
pub fn parse_enabled(text: &str) -> Result<Vec<Enabled>, String> {
    let mut out = Vec::new();
    let mut header = false;
    for (n, line) in text.lines().enumerate() {
        let at = |m: &str| format!("{EXTERNAL_ENABLED} line {}: {m}", n + 1);
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if !header {
            if f.as_slice() != EXTERNAL_ENABLED_COLUMNS {
                return Err(at(
                    "the header must be slug, installer, pe_relpath, category, guest_override (TAB separated)",
                ));
            }
            header = true;
            continue;
        }
        if f.len() != 5 {
            return Err(at(&format!("{} fields, want 5", f.len())));
        }
        if !valid_folder(f[0]) {
            return Err(at("slug is lower case letters, digits and '-' only"));
        }
        if f[1].is_empty() || f[2].is_empty() || f[2].contains('\\') {
            return Err(at(
                "installer is a file name, and pe_relpath is the path in the installer with '/'",
            ));
        }
        let category = match f[3] {
            "Effects" | "Generators" => f[3].to_string(),
            other => return Err(at(&format!("category {other}: want Effects or Generators"))),
        };
        let guest_override = match f[4] {
            "-" => None,
            g if g.starts_with(EXTERNAL_PREFIX) || g.starts_with(PROGRAM_DATA_PREFIX) => Some(g.to_string()),
            g => return Err(at(&format!("guest_override {g}: want VST3\\... or ProgramData\\..."))),
        };
        out.push(Enabled {
            slug: f[0].to_string(),
            installer: f[1].to_string(),
            pe_relpath: f[2].to_string(),
            category,
            guest_override,
        });
    }
    if !header {
        return Err(format!("{EXTERNAL_ENABLED}: no header"));
    }
    Ok(out)
}

/// `inputs/external-plugins.tsv` (Issue #3053): the PE path (column 4), the size (5) and the SHA-256 (10) of each row. The other columns are the
/// notes of the measurement (names, formats, imports), and the rows must have all ten fields.
pub fn parse_index(text: &str) -> Result<Vec<(String, u64, String)>, String> {
    let mut out = Vec::new();
    for (n, line) in text.lines().enumerate().skip(1) {
        let at = |m: &str| format!("{EXTERNAL_INDEX} line {}: {m}", n + 1);
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() != 10 {
            return Err(at(&format!("{} fields, want 10", f.len())));
        }
        let size = f[4]
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| at("size must be a positive integer"))?;
        out.push((f[3].to_string(), size, f[9].to_string()));
    }
    Ok(out)
}

/// The rows of the enabled modules (Issue #3053), each from the index row of its PE: the size and SHA-256 of the PE (the rows with that PE must agree),
/// the guest path (the override, or `VST3\` and the PE path), and the key `<category>.<slug>.<stem>.dll` (the stem: the file's name without its
/// extension, lower case, a space is `_`). A `.vst3` file is the main DLL (本体); a shared core (`.core_64` or `.dll`) is a helper (補助). The hook is
/// none and the argument --pdata, as the rows of a VST3 module have always been.
pub fn synthesize_enabled(enabled: &[Enabled], index: &[(String, u64, String)]) -> Result<Vec<Dll>, String> {
    let mut out = Vec::new();
    for e in enabled {
        let at = |m: &str| format!("{EXTERNAL_ENABLED} ({}): {m}", e.slug);
        if e.guest_override.is_none() && e.pe_relpath.starts_with("VST3/") {
            return Err(at(
                "a PE under VST3/ needs guest_override (the default guest would be VST3\\VST3\\...)",
            ));
        }
        let pes: BTreeSet<(u64, &str)> = index
            .iter()
            .filter(|row| row.0 == e.pe_relpath)
            .map(|row| (row.1, row.2.as_str()))
            .collect();
        let mut pes = pes.into_iter();
        let (size, sha) = match (pes.next(), pes.next()) {
            (Some(one), None) => one,
            (None, _) => return Err(at(&format!("PE {} is not a row of {EXTERNAL_INDEX}", e.pe_relpath))),
            (Some(_), Some(_)) => {
                return Err(at(&format!(
                    "PE {} has rows with other sizes or SHA-256s",
                    e.pe_relpath
                )))
            }
        };
        let guest = e
            .guest_override
            .clone()
            .unwrap_or_else(|| format!("{EXTERNAL_PREFIX}{}", e.pe_relpath.replace('/', "\\")));
        let file = guest.rsplit('\\').next().unwrap_or(&guest).to_lowercase();
        let stem = file
            .rsplit_once('.')
            .map_or(file.as_str(), |(stem, _)| stem)
            .replace(' ', "_");
        out.push(Dll {
            plugin: e.slug.clone(),
            key: format!("{}.{}.{stem}.dll", e.category.to_lowercase(), e.slug),
            main: file.ends_with(".vst3"),
            guest,
            sha256: sha.to_string(),
            size,
            hook: Hook::None,
            args: vec!["--pdata".to_string()],
            omit: Vec::new(),
        });
    }
    Ok(out)
}

/// The basenames (lower case) of the installers that the external modules are taken from: the r2_key column of EXTRA_MANIFEST, and the lines
/// of CORE_INSTALLERS (`installers/<file>`).
fn installer_basenames(root: &Path) -> Result<BTreeSet<String>, String> {
    let at = |rel: &str| root.join(rel).to_string_lossy().into_owned();
    let extra = read_text(&at(EXTRA_MANIFEST))?;
    let keys = extra
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .filter_map(|l| l.split('\t').nth(2));
    let core = read_text(&at(CORE_INSTALLERS))?;
    let files = core
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'));
    Ok(keys
        .chain(files)
        .map(|path| path.rsplit('/').next().unwrap_or(path).to_lowercase())
        .collect())
}

/// The rows of inputs/external-enabled.tsv under `root` (Issue #3053): each module's installer must be one of the installers' lists.
fn enabled_rows(root: &Path) -> Result<Vec<Dll>, String> {
    let at = |rel: &str| root.join(rel).to_string_lossy().into_owned();
    enabled_rows_from(
        &read_text(&at(EXTERNAL_ENABLED))?,
        &installer_basenames(root)?,
        &read_text(&at(EXTERNAL_INDEX))?,
    )
}

/// The rows of the enabled list `enabled` (its text), checked against the installers' basenames `installers` and synthesized from the index `index` (its text).
fn enabled_rows_from(enabled: &str, installers: &BTreeSet<String>, index: &str) -> Result<Vec<Dll>, String> {
    let enabled = parse_enabled(enabled)?;
    if enabled.is_empty() {
        return Ok(Vec::new());
    }
    if let Some(e) = enabled
        .iter()
        .find(|e| !installers.contains(&e.installer.to_lowercase()))
    {
        return Err(format!(
            "{EXTERNAL_ENABLED} ({}): installer {} is not in {EXTRA_MANIFEST} or {CORE_INSTALLERS}",
            e.slug, e.installer
        ));
    }
    synthesize_enabled(&enabled, &parse_index(index)?)
}

/// All plugin rows of a plugins folder, sorted by key, after the checks.
pub fn read_plugins_from(dir: &str) -> Result<Vec<Dll>, String> {
    let dlls = read_rows_from(dir)?;
    validate(&dlls)?;
    Ok(dlls)
}

/// The folders of a plugins folder, sorted: each one is a plugin, and its name is lower case letters, digits and '-' only.
fn plugin_folders(dir: &str) -> Result<Vec<String>, String> {
    let mut folders = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| format!("{dir}: {e}"))? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.path().is_dir() {
            folders.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    folders.sort();
    if let Some(folder) = folders.iter().find(|f| !valid_folder(f)) {
        return Err(format!(
            "{dir}/{folder}: the folder name is lower case letters, digits and '-' only"
        ));
    }
    Ok(folders)
}

/// The plugin rows of a plugins folder, sorted by key, without the checks of `validate` (read_plugins_from adds them).
pub fn read_rows_from(dir: &str) -> Result<Vec<Dll>, String> {
    let mut dlls = Vec::new();
    for folder in plugin_folders(dir)? {
        let path = format!("{dir}/{folder}/plugin.tsv");
        let text = fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
        dlls.extend(parse_plugin(&folder, &text)?);
    }
    dlls.sort_by(|a, b| a.key.cmp(&b.key));
    Ok(dlls)
}

/// The Data rows of a plugins folder, sorted by guest path: the data.tsv of each folder that has one (a folder without one has no Data).
/// Without the checks of `validate_data` (read_data adds them).
pub fn read_data_from(dir: &str) -> Result<Vec<Data>, String> {
    let mut out = Vec::new();
    for folder in plugin_folders(dir)? {
        let path = format!("{dir}/{folder}/data.tsv");
        if Path::new(&path).is_file() {
            let text = fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
            out.extend(parse_data(&folder, &text)?);
        }
    }
    out.sort_by(|a, b| a.guest.cmp(&b.guest));
    Ok(out)
}

/// `lift/plugins/<name>/seeds.tsv` (Issue #1429): a function of a DLL that the DLL reaches only through a pointer in its data and that has no
/// `.pdata` entry, so the lift does not find it. A row is the DLL's key and the RVA of the function; the lift of the DLL takes it as a seed (see generate).
pub fn parse_seeds(plugin: &str, text: &str) -> Result<Vec<(String, u64)>, String> {
    let mut out = Vec::new();
    let mut header = false;
    for (n, line) in text.lines().enumerate() {
        let at = |m: &str| format!("{plugin}/seeds.tsv line {}: {m}", n + 1);
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if !header {
            if f != ["key", "rva"] {
                return Err(at("the header must be key, rva (TAB separated)"));
            }
            header = true;
            continue;
        }
        if f.len() != 2 {
            return Err(at(&format!("{} fields, want 2", f.len())));
        }
        out.push((f[0].to_string(), hex(f[1]).map_err(|e| at(&e))?));
    }
    if !header {
        return Err(format!("{plugin}/seeds.tsv: no header"));
    }
    Ok(out)
}

/// The seed rows of a plugins folder: the seeds.tsv of each folder that has one (a folder without one has no seeds).
pub fn read_seeds_from(dir: &str) -> Result<Vec<(String, u64)>, String> {
    let mut out = Vec::new();
    for folder in plugin_folders(dir)? {
        let path = format!("{dir}/{folder}/seeds.tsv");
        if Path::new(&path).is_file() {
            let text = fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
            out.extend(parse_seeds(&folder, &text)?);
        }
    }
    Ok(out)
}

/// The plugin rows of the build (Issue #3048): the rows of lift/plugins (the overrides of a folder), then the built-in rows that no folder names
/// (builtin_rows), sorted by key. A folder's row of a guest path replaces the built-in row of that path.
pub fn read_plugins() -> Result<Vec<Dll>, String> {
    plugin_rows_in(Path::new(""))
}

/// The plugin rows of the build under `root` (the repository root; the folder's rows and the tables of the built-in rows).
fn plugin_rows_in(root: &Path) -> Result<Vec<Dll>, String> {
    let at = |rel: &str| root.join(rel).to_string_lossy().into_owned();
    let mut dlls = read_plugins_from(&at(PLUGINS_DIR))?;
    dlls.extend(enabled_rows(root)?);
    let overridden: BTreeSet<String> = dlls.iter().map(|d| d.guest.to_lowercase()).collect();
    let extracted = extracted_names(&read_text(&at(FIXED_EXTRACT))?);
    dlls.extend(builtin_rows(
        &read_text(&at(BUILTIN_CLASSES))?,
        &read_text(&at(VFX_DEFERRED))?,
        &read_text(&at(BUILTIN_IMAGE_SIZES))?,
        &extracted,
        &overridden,
    )?);
    dlls.sort_by(|a, b| a.key.cmp(&b.key));
    validate(&dlls)?;
    Ok(dlls)
}

/// The installer names (lower case) of the fixed modules in the extraction table: a row whose destination is a lifted module's own host file
/// (not `plugins/`, the resources' place of a plugin DLL, which a plugin's row may share) is a fixed module, and gets no built-in row.
fn extracted_names(text: &str) -> BTreeSet<String> {
    text.lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            (f.len() >= 2 && !f[1].starts_with("plugins/")).then(|| f[0].to_lowercase())
        })
        .collect()
}

/// The data rows of a table: its non-empty, non-`#` lines after the header, as their TAB separated fields.
fn table_body(text: &str) -> Vec<Vec<&str>> {
    text.lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .skip(1)
        .map(|l| l.split('\t').collect())
        .collect()
}

/// The built-in rows (Issue #3048, B3-1): a DLL of inputs/plugin-classes.tsv under Plugins\Fruity\ gets a row of its own, so a folder needs a
/// plugin.tsv only to override its args, omit, seeds or data. Its key is `<kind>.<folder>.<file>` (the folder in lower case, its spaces as `-`),
/// its image is the installer's (size and SHA-256 of the classes row), and its SizeOfImage and optional header magic are measured
/// (inputs/plugin-image-sizes.tsv, by SHA-256).
/// Only a DLL that needs no hook at all gets a row: 不要. A 既存 DLL (the shared Delphi points, HOOK_EXISTING) and a 要 DLL (points of its own, a
/// per-DLL patch that is not built in, L-141) get none: the hook of a DLL is a reviewed line of its folder's plugin.tsv (ADR-018 rule 3), and
/// the discovery never activates one. A plugin folder is one unit: when one of its DLLs is 既存 or 要, or is not PE32+ (the optional header's magic
/// 0x20b; the engine lifts PE32+ only, and a 64-bit DLL of such a folder names its 32-bit companion), the whole folder is left out. Left out as
/// well: the DLLs of inputs/vfx-deferred.tsv, the guest paths of `overridden` (a folder's row), the DLLs of `extracted` (the fixed extraction table
/// has them), and a DLL below a sub-folder of its plugin folder (a Data file, or a helper in a `module` folder: a folder's plugin.tsv names those,
/// as before). A built-in row's file is in the separate plugin cache (lift/out-app/host-extra/plugins, extracted by ci/plugin-builtin-prefixes.txt),
/// so generate needs that cache for these rows (split_builtin_dlls).
pub fn builtin_rows(
    classes: &str,
    deferred: &str,
    sizes: &str,
    extracted: &BTreeSet<String>,
    overridden: &BTreeSet<String>,
) -> Result<Vec<Dll>, String> {
    let deferred: BTreeSet<String> = table_body(deferred).iter().map(|f| f[0].to_lowercase()).collect();
    let measured = measured_sizes(sizes)?;
    let rows = table_body(classes);
    let unit_left_out: BTreeSet<String> = rows
        .iter()
        .filter(|f| {
            matches!(f.get(7), Some(&"要") | Some(&"既存"))
                || f.get(2)
                    .and_then(|sha| measured.get(*sha))
                    .is_some_and(|m| !m.pe32_plus)
        })
        .map(|f| dir_of(f[0]))
        .collect();
    let mut out = Vec::new();
    for (n, f) in rows.iter().enumerate() {
        let at = |m: &str| format!("{BUILTIN_CLASSES} row {}: {m}", n + 1);
        if f.len() < 10 {
            return Err(at(&format!("{} fields, want 10", f.len())));
        }
        let (guest, sha) = (f[0], f[2]);
        let parts: Vec<&str> = guest.split('\\').collect();
        let low = guest.to_lowercase();
        if !(parts.first().is_some_and(|p| p.eq_ignore_ascii_case("Plugins"))
            && parts.get(1).is_some_and(|p| p.eq_ignore_ascii_case("Fruity")))
        {
            return Err(at(&format!(
                "{guest}: the guest path is Plugins\\Fruity\\<kind>\\<folder>\\<file>"
            )));
        }
        if parts.len() != 5 {
            continue;
        }
        let file = parts[4];
        if deferred.contains(&low)
            || overridden.contains(&low)
            || extracted.contains(&file.to_lowercase())
            || unit_left_out.contains(&dir_of(guest))
        {
            continue;
        }
        let hook = match f[7] {
            "不要" => Hook::None,
            "既存" | "要" => continue,
            other => return Err(at(&format!("{guest}: hook の要否 {other}: want 不要, 既存 or 要"))),
        };
        let main = match f[4] {
            "本体" => true,
            "補助" => false,
            other => return Err(at(&format!("{guest}: role {other}: want 本体 or 補助"))),
        };
        let size = f[1]
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| at(&format!("{guest}: size must be a positive integer")))?;
        if !measured.contains_key(sha) {
            return Err(at(&format!(
                "{guest}: no SizeOfImage row of {BUILTIN_IMAGE_SIZES} for SHA-256 {sha}"
            )));
        }
        let plugin = parts[3].to_lowercase().replace(' ', "-");
        if !valid_folder(&plugin) {
            return Err(at(&format!("{guest}: the folder {} gives no plugin name", parts[3])));
        }
        out.push(Dll {
            plugin: plugin.clone(),
            key: format!("{}.{plugin}.{}", parts[2].to_lowercase(), builtin_file(file)),
            guest: guest.to_string(),
            main,
            sha256: sha.to_string(),
            size,
            hook,
            args: vec!["--pdata".to_string()],
            omit: Vec::new(),
        });
    }
    out.sort_by(|a, b| a.key.cmp(&b.key));
    validate(&out)?;
    Ok(out)
}

/// One measured image of inputs/plugin-image-sizes.tsv: its SizeOfImage, and whether it is PE32+ (the optional header's magic 0x20b; a PE32
/// image has 0x10b).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Measured {
    pub size_of_image: u64,
    pub pe32_plus: bool,
}

/// The measured images of the installer's files (inputs/plugin-image-sizes.tsv), by SHA-256. generate checks the host file of each image against
/// its SizeOfImage (the bases are assigned from the host file's size, so the table and the host file must agree). One SHA-256 may have two rows
/// (the same file under two guests), but only with the same measurement: a different one would be checked against one of them only (fail-closed).
fn measured_sizes(text: &str) -> Result<BTreeMap<String, Measured>, String> {
    let mut out = BTreeMap::new();
    for f in table_body(text) {
        if f.len() < 5 {
            return Err(format!("{BUILTIN_IMAGE_SIZES}: a row of {} fields, want 5", f.len()));
        }
        let size_of_image = f[2]
            .parse::<u64>()
            .map_err(|_| format!("{BUILTIN_IMAGE_SIZES} {}: SizeOfImage is not a number", f[3]))?;
        let pe32_plus = match f[4] {
            "0x20b" => true,
            "0x10b" => false,
            other => {
                return Err(format!(
                    "{BUILTIN_IMAGE_SIZES} {}: optional header magic {other}: want 0x20b (PE32+) or 0x10b (PE32)",
                    f[3]
                ))
            }
        };
        let row = Measured {
            size_of_image,
            pe32_plus,
        };
        let first = *out.entry(f[0].to_string()).or_insert(row);
        if first != row {
            return Err(format!(
                "{BUILTIN_IMAGE_SIZES} {}: SHA-256 {} is measured as {first:?} and as {row:?}",
                f[3], f[0]
            ));
        }
    }
    Ok(out)
}

/// The SizeOfImage of each image's host file (`sizes`, in the order of `leads`) must be the measured one of its SHA-256 (`measured`): the bases are
/// assigned from the host files' sizes, and a row without a measured size or a size that differs stops the build (fail-closed).
fn check_host_sizes(
    dlls: &[Dll],
    leads: &[usize],
    sizes: &[u64],
    measured: &BTreeMap<String, Measured>,
) -> Result<(), String> {
    for (&i, &size) in leads.iter().zip(sizes) {
        let d = &dlls[i];
        let soi = measured.get(&d.sha256).ok_or_else(|| {
            format!(
                "plugin {} ({}): no SizeOfImage row of {BUILTIN_IMAGE_SIZES} for SHA-256 {}",
                d.plugin, d.key, d.sha256
            )
        })?;
        if soi.size_of_image != size {
            return Err(format!(
                "plugin {} ({}): the host file's SizeOfImage is {size}, {BUILTIN_IMAGE_SIZES} measured {}",
                d.plugin, d.key, soi.size_of_image
            ));
        }
    }
    Ok(())
}

/// The folder of a guest path (lower case, without the file name): the DLLs of one folder are one unit for the PE32 rule of builtin_rows.
fn dir_of(guest: &str) -> String {
    guest
        .rsplit_once('\\')
        .map_or_else(String::new, |(dir, _)| dir.to_lowercase())
}

/// The file part of a built-in key: lower case, with the characters a key may not have (a space) as `_`.
fn builtin_file(file: &str) -> String {
    file.to_lowercase()
        .chars()
        .map(|c| {
            if matches!(c, 'a'..='z' | '0'..='9' | '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Whether a plugin row names an external module (Issue #1838): then the extract stage takes the external installers' modules first.
pub fn has_external() -> Result<bool, String> {
    Ok(read_plugins()?.iter().any(Dll::is_external))
}

/// The Data rows of lift/plugins, after the checks against the installer list (validate_data).
pub fn read_data(dlls: &[Dll]) -> Result<Vec<Data>, String> {
    let data = read_data_from(PLUGINS_DIR)?;
    validate_data(&data, dlls, &installer_list(INSTALLER_LIST)?)?;
    Ok(data)
}

/// The keys in the order of the plan (the `lists` stage has one step for each).
pub fn keys() -> Result<Vec<String>, String> {
    Ok(read_plugins()?.into_iter().map(|d| d.key).collect())
}

pub fn align_up(value: u64, align: u64) -> u64 {
    value.div_ceil(align) * align
}

/// The base table of the plugin images (Issue #2244, PIN-03): one row per image, under its lead's key, in the order of the bases. It is
/// append-only: a row is not changed or removed, so an image that is added gets its base after the table's end and no recorded base moves.
pub const BASES_TABLE: &str = "inputs/plugin-bases.tsv";
const BASES_COLUMNS: [&str; 4] = ["content_key", "base_hex", "aligned_size", "guest"];

/// A row of BASES_TABLE: the image's base (64 KiB aligned), its size (SizeOfImage, 64 KiB aligned) and the lead's guest path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BaseRow {
    pub content_key: String,
    pub base: u64,
    pub aligned_size: u64,
    pub guest: String,
}

/// `inputs/plugin-bases.tsv`: the header, then one row per image in the order of the bases. A row is stopped (fail-closed) when its base or its size
/// is not 64 KiB aligned, when it overlaps the row before it, when its content_key is in the table twice, or when it ends past GLOBAL_BASE.
pub fn parse_bases(text: &str) -> Result<Vec<BaseRow>, String> {
    let mut out: Vec<BaseRow> = Vec::new();
    let mut header = false;
    for (n, line) in text.lines().enumerate() {
        let at = |m: &str| format!("{BASES_TABLE} line {}: {m}", n + 1);
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if !header {
            if f.as_slice() != BASES_COLUMNS {
                return Err(at(
                    "the header must be content_key, base_hex, aligned_size, guest (TAB separated)",
                ));
            }
            header = true;
            continue;
        }
        if f.len() != 4 {
            return Err(at(&format!("{} fields, want 4", f.len())));
        }
        let base = hex(f[1]).map_err(|e| at(&e))?;
        let aligned_size = f[2]
            .parse::<u64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| at("aligned_size must be a positive integer"))?;
        if f[0].is_empty() || f[3].is_empty() {
            return Err(at("content_key and guest are not empty"));
        }
        if base % ALIGN != 0 || aligned_size % ALIGN != 0 {
            return Err(at("base_hex and aligned_size are multiples of 64 KiB"));
        }
        if out.iter().any(|r| r.content_key == f[0]) {
            return Err(at(&format!("content_key {} is in the table twice", f[0])));
        }
        if let Some(prev) = out.last() {
            if base < prev.base + prev.aligned_size {
                return Err(at(
                    "the row overlaps the row before it (the rows are in base order and do not overlap)",
                ));
            }
        }
        if base + aligned_size > GLOBAL_BASE {
            return Err(at(&format!("the image ends past GLOBAL_BASE {GLOBAL_BASE:#x}")));
        }
        out.push(BaseRow {
            content_key: f[0].to_string(),
            base,
            aligned_size,
            guest: f[3].to_string(),
        });
    }
    if !header {
        return Err(format!("{BASES_TABLE}: no header"));
    }
    Ok(out)
}

pub fn read_bases() -> Result<Vec<BaseRow>, String> {
    parse_bases(&read_text(BASES_TABLE)?)
}

/// The bases of the images in the order of `images` (the lead's key and SizeOfImage of each), packed after the fixed modules' end (`static_end`).
/// An image that the table has is at its row's base; its size must be the row's, because a changed image needs a row of its own. An image that the
/// table does not have is appended after the table's end, one after the other, so no base of the table moves when it is added.
pub fn assign_bases(static_end: u64, table: &[BaseRow], images: &[(String, u64)]) -> Result<Vec<u64>, String> {
    let fixed_end = align_up(static_end, ALIGN);
    if let Some(row) = table.iter().find(|r| r.base < fixed_end) {
        return Err(format!(
            "{}: the base {:#x} is below the fixed modules' end {fixed_end:#x}",
            row.content_key, row.base
        ));
    }
    let mut cur = table.last().map_or(fixed_end, |r| r.base + r.aligned_size);
    let mut out = Vec::new();
    for (key, size) in images {
        let aligned = align_up(*size, ALIGN);
        match table.iter().find(|r| &r.content_key == key) {
            Some(row) if row.aligned_size != aligned => {
                return Err(format!(
                    "{key}: the image is {aligned} B (64 KiB aligned), the table has {} B: a changed image needs a row of its own, so give it a new content_key (the key comes from lift/plugins) and append its row",
                    row.aligned_size
                ));
            }
            Some(row) => out.push(row.base),
            None => {
                out.push(cur);
                cur += aligned;
            }
        }
    }
    if cur > GLOBAL_BASE {
        return Err(format!(
            "the plugins end at {cur:#x}, past GLOBAL_BASE {GLOBAL_BASE:#x} (the image area is full)"
        ));
    }
    Ok(out)
}

/// (ImageBase, SizeOfImage) of a PE file (PE32 or PE32+).
pub fn pe_image(data: &[u8]) -> Result<(u64, u64), String> {
    let u = |at: usize, n: usize| -> Result<u64, String> {
        let b = data.get(at..at + n).ok_or("truncated PE header")?;
        Ok(b.iter().rev().fold(0u64, |acc, &x| (acc << 8) | x as u64))
    };
    if u(0, 2)? != 0x5a4d {
        return Err("not a PE file (no MZ)".into());
    }
    let e = u(0x3c, 4)? as usize;
    if data.get(e..e + 4) != Some(&b"PE\0\0"[..]) {
        return Err("not a PE file (no PE signature)".into());
    }
    let opt = e + 24;
    let base = match u(opt, 2)? {
        0x20b => u(opt + 24, 8)?,
        0x10b => u(opt + 28, 4)?,
        magic => return Err(format!("unknown optional header magic {magic:#x}")),
    };
    Ok((base, u(opt + 56, 4)?))
}

fn size_of_image(host_rel: &str) -> Result<u64, String> {
    let path = format!("{HOST_DIR}/{host_rel}");
    let data = fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
    pe_image(&data)
        .map(|(_, size)| size)
        .map_err(|e| format!("{path}: {e}"))
}

fn read_text(path: &str) -> Result<String, String> {
    let mut text = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    Ok(text)
}

fn fixed_rows(path: &str) -> Result<Vec<Vec<String>>, String> {
    Ok(read_text(path)?
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .map(|l| l.split('\t').map(String::from).collect())
        .collect())
}

/// The hook points of a DLL as VAs at its base (lists stage: these are left out of the direct list).
fn hook_vas(d: &Dll, base: u64) -> Result<Vec<u64>, String> {
    let rvas = match &d.hook {
        Hook::None => return Ok(Vec::new()),
        Hook::Existing => existing_hook_rvas()?,
        Hook::Rva(v) => v.clone(),
    };
    Ok(rvas.into_iter().map(|r| base + r).collect())
}

fn existing_hook_rvas() -> Result<Vec<u64>, String> {
    rvas_of_hook_file(&read_text(HOOK_EXISTING)?).map_err(|e| format!("{HOOK_EXISTING}: {e}"))
}

/// The RVAs of a hook file (its `rva:` lines; exactly three).
fn rvas_of_hook_file(text: &str) -> Result<Vec<u64>, String> {
    let mut out = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("rva:") {
            out.push(hex(rest.split_whitespace().next().unwrap_or(""))?);
        }
    }
    if out.len() != 3 {
        return Err(format!("{} rva lines, want 3", out.len()));
    }
    Ok(out)
}

/// The hook file of a DLL for fe-lift (`--hook-points`): the shared one, or one written for the plugin's own RVAs.
fn hook_file(d: &Dll) -> Result<Option<String>, String> {
    match &d.hook {
        Hook::None => Ok(None),
        Hook::Existing => Ok(Some(HOOK_EXISTING.to_string())),
        Hook::Rva(v) => {
            fs::create_dir_all(format!("{OUT_DIR}/hooks")).map_err(|e| format!("{OUT_DIR}/hooks: {e}"))?;
            let path = format!("{OUT_DIR}/hooks/{}.txt", d.key);
            let text: String = v.iter().map(|r| format!("rva:0x{r:x}\n")).collect();
            fs::write(&path, text).map_err(|e| format!("{path}: {e}"))?;
            Ok(Some(path))
        }
    }
}

/// The module row of an image (Issue #2243, PIN-27): its lead's name, file and arguments, and the path suffixes of all its DLLs (SUFFIX_SEP between
/// them), so that each guest path finds the one realmod.
pub fn module_row_of(image: &[&Dll], base: u64, hook: Option<&str>) -> String {
    let d = image[0];
    let mut args = d.args.clone();
    if let Some(h) = hook {
        args.push("--hook-points".into());
        args.push(h.into());
    }
    args.push("--extra-imports".into());
    args.push(EXTRA_IMPORTS.into());
    let suffixes: Vec<String> = image.iter().map(|m| m.suffix()).collect();
    format!(
        "{}\t{}\t0x{:x}\t{}\t{}",
        d.name(),
        d.host_file(),
        base,
        args.join(" "),
        suffixes.join(SUFFIX_SEP)
    )
}

/// The images of the DLLs (Issue #2243, PIN-27): the DLLs with the same sha256, hook, args and omit are one image, the same bytes lifted the same
/// way. Wasp and Wasp XT are such a pair (two folders of the installer). The result holds the indices of each image's DLLs in `dlls`; the first
/// of them (the lead) is the one lifted: its base, its .wasm and its module row are the image's. An exe is an image of its own.
pub fn images(dlls: &[Dll]) -> Vec<Vec<usize>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for (i, d) in dlls.iter().enumerate() {
        let same = |lead: &Dll| {
            !d.is_exe()
                && !lead.is_exe()
                && lead.sha256 == d.sha256
                && lead.hook == d.hook
                && lead.args == d.args
                && lead.omit == d.omit
        };
        match groups.iter_mut().find(|g| same(&dlls[g[0]])) {
            Some(g) => g.push(i),
            None => groups.push(vec![i]),
        }
    }
    groups
}

/// An alias of an image (not its lead) has no seeds.txt rows: its seeds are the image's and are lifted with the lead (Issue #2243).
fn check_alias_seeds(dlls: &[Dll], images: &[Vec<usize>], seeds: &[(String, u64)]) -> Result<(), String> {
    for image in images {
        for &i in &image[1..] {
            if seeds.iter().any(|(k, _)| *k == dlls[i].key) {
                return Err(format!(
                    "seeds.tsv: the key {} is an alias of {} (the same image): its seeds belong to the lead's row",
                    dlls[i].key, dlls[image[0]].key
                ));
            }
        }
    }
    Ok(())
}

pub fn hyb_row(d: &Dll, base: u64, hook: Option<&str>) -> String {
    let mut args = d.args.clone();
    if let Some(h) = hook {
        args.push("--hook-points".into());
        args.push(h.into());
    }
    format!("{}\t{}\t{}", d.key, d.rebased(base), args.join(" "))
}

pub fn extract_row(d: &Dll) -> String {
    format!("{}\t{}\t{}", d.installer_name(), d.host_file(), d.sha256)
}

pub fn seed_row(d: &Dll) -> String {
    format!("{}\t{}\t{}", d.guest_path(), d.seed_file(), d.sha256)
}

/// The Plugin database's entries as (category, name): one per main DLL, the category and the folder of the main DLL in the installer
/// (`Plugins\Fruity\Effects\Fruity Balance\...` gives `Effects` and `Fruity Balance`). A plugin has one main DLL per category, so one folder
/// may hold an effect and a generator of one name (the Patcher, Issue #2075), and the pair is unique and its name is usable as a file name.
/// The entries are sorted by name and then by category, as the rows of the Plugin database always were by name. The same name may be in
/// both categories (an effect and a generator, Issue #1742). A folder that has only helpers (補助, e.g. `Shared\Reverb_x64.dll`, a library
/// that a plugin loads) is no plugin: it has no entry (Issue #1429). An external module (Issue #1838) has no entry here: the external
/// plugins' entries are listed by collect_plugin_db_entries. An external module (Issue #1838) is one too (Issue #2949): its entry is
/// Installed\<Category>\VST3\<name>.fst (see plugin_db_folder).
pub fn plugin_db_names(dlls: &[Dll]) -> Result<Vec<(&str, &str)>, String> {
    let mut plugins: BTreeMap<&str, Vec<&Dll>> = BTreeMap::new();
    for d in dlls {
        plugins.entry(d.plugin.as_str()).or_default().push(d);
    }
    let mut names = BTreeSet::new();
    for (plugin, rows) in &plugins {
        let mains: Vec<&&Dll> = rows.iter().filter(|d| d.main).collect();
        let mut rows_per_category: BTreeMap<&str, usize> = BTreeMap::new();
        for main in mains {
            let (category, name) = plugin_db_folder(main)?;
            let count = rows_per_category.entry(category).or_default();
            *count += 1;
            if *count > 1 {
                return Err(format!(
                    "{plugin}/plugin.tsv: {count} rows of 本体 in {category}, want one per category (the plugin's Plugin database entry is its main DLL)"
                ));
            }
            if name.is_empty() || name.chars().any(|c| "\\/:*?\"<>|".contains(c)) || !names.insert((name, category)) {
                return Err(format!(
                    "{plugin}/plugin.tsv: the Plugin database name {category}\\{name} is empty, not a file name, or another plugin's"
                ));
            }
        }
    }
    Ok(names.into_iter().map(|(name, category)| (category, name)).collect())
}

/// The Plugin database's (category, name) of a main DLL: its folder in the installer (`Plugins\Fruity\Effects\Fruity Balance\...` gives `Effects`
/// and `Fruity Balance`). An external module has no such folder (Issue #2949): its category is the first part of its key
/// (`effects.ott.ott.dll`), and its name is its file's name without `.vst3` (`VST3\OTT.vst3` gives `OTT`).
fn plugin_db_folder(d: &Dll) -> Result<(&str, &str), String> {
    if d.is_external() {
        let category = match d.key.split('.').next() {
            Some("effects") => "Effects",
            Some("generators") => "Generators",
            _ => {
                return Err(format!(
                    "plugin {} ({}): the key of an external module starts with effects. or generators.",
                    d.plugin, d.key
                ))
            }
        };
        return match d.basename().rsplit_once('.') {
            Some((name, ext)) if !name.is_empty() && ext.eq_ignore_ascii_case("vst3") => Ok((category, name)),
            _ => Err(format!(
                "plugin {} ({}): the file of an external module is NAME.vst3",
                d.plugin, d.key
            )),
        };
    }
    let parts: Vec<&str> = d.guest.split('\\').collect();
    if parts.len() < 3 {
        return Err(format!(
            "{}/plugin.tsv: the main DLL {} has no folder of its own (the Plugin database entry is that folder)",
            d.plugin, d.guest
        ));
    }
    Ok((parts[parts.len() - 3], parts[parts.len() - 2]))
}

struct PluginDbEntry {
    name: String,
    category: String,
    format: &'static str,
    guest_file: String,
    size: u64,
    vendor: &'static str,
    default_subcategory: &'static str,
}

/// Encodes an FL Studio variable-length data event payload (`ev >= 0xc0`).
fn push_fl_data_event(out: &mut Vec<u8>, ev: u8, payload: &[u8]) {
    out.push(ev);
    let mut len = payload.len();
    loop {
        let mut b = (len & 0x7f) as u8;
        len >>= 7;
        if len != 0 {
            b |= 0x80;
        }
        out.push(b);
        if len == 0 {
            break;
        }
    }
    out.extend_from_slice(payload);
}

/// Builds a valid minimal FL Studio `.fst` plugin preset (`FLhd` + `FLdt`) carrying the UTF-16LE plugin name and the native plugin
/// descriptor (`EV_NEW_PLUGIN` 212, 52 bytes). Without the descriptor, loading the preset into a Mixer slot or a channel instantiates nothing.
/// `u32[2]` is 2 (a native Fruity plugin); `u32[4]` holds the plugin's flags: 0x140 for an effect, 0x51 for a generator (bit 0x10 marks a generator,
/// as in the presets FL Studio saves).
pub fn build_fruity_fst(name: &str, category: &str) -> Vec<u8> {
    let mut data = Vec::with_capacity(160);
    push_fl_data_event(&mut data, 0xc7, b"21.0.0\0");
    data.extend_from_slice(&[0x1c, 0x03]);
    push_fl_data_event(&mut data, 0xc9, &utf16_nul(name));
    let mut descriptor = [0u8; 52];
    descriptor[8..12].copy_from_slice(&PLUGIN_KIND_NATIVE.to_le_bytes());
    let flags: u32 = if category == "Generators" { 0x51 } else { 0x140 };
    descriptor[16..20].copy_from_slice(&flags.to_le_bytes());
    push_fl_data_event(&mut data, EV_NEW_PLUGIN, &descriptor);
    fst_file(&data, 1, 96)
}

/// The UTF-16LE text of an FL Studio name event: the code units, and a NUL.
fn utf16_nul(text: &str) -> Vec<u8> {
    text.encode_utf16()
        .chain(std::iter::once(0))
        .flat_map(u16::to_le_bytes)
        .collect()
}

/// The `.fst` file around its events: the `FLhd` header (format 0x30, the channels and the PPQ) and the `FLdt` chunk of the events.
fn fst_file(events: &[u8], channels: u16, ppq: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(22 + events.len());
    out.extend_from_slice(b"FLhd");
    out.extend_from_slice(&6u32.to_le_bytes());
    out.extend_from_slice(&0x0030u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&ppq.to_le_bytes());
    out.extend_from_slice(b"FLdt");
    out.extend_from_slice(&(events.len() as u32).to_le_bytes());
    out.extend_from_slice(events);
    out
}

/// One chunk of the Wrapper.Settings state: the tag (`u32`), the length (`u64`), and the payload.
fn push_wrapper_chunk(out: &mut Vec<u8>, tag: u32, payload: &[u8]) {
    out.extend_from_slice(&tag.to_le_bytes());
    out.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    out.extend_from_slice(payload);
}

/// Builds the `.fst` preset of an external VST3 module (Issue #2949), as FL Studio's Plugin Manager writes it for `Installed\{Effects,Generators}\VST3`:
/// a Fruity Wrapper whose state names the module. Its events are the version (199), the wrapper's name (201), the native descriptor (212: `u32[2]` is
/// 2, and `u32[4]` is 0x00 for an effect or 0x10 for a generator), the module's display name (203), and the wrapper state (213): the version 8, then
/// the TLV chunks 0x02 (the fixed settings), 0x32 (the plugin class: 7 for an effect, 8 for a generator), 0x34 (the class ID, 16 bytes), 0x36 (the name),
/// 0x37 (the guest path) and 0x38 (the vendor, left out when empty). The text chunks are ANSI, without a NUL. The Plugin Manager passes no plugin
/// state, so none is written. The class ID is GUID_NULL: the wrapper asks the module for its class at load (`getClassInfo(0)`).
pub fn build_vst3_wrapper_fst(name: &str, category: &str, guest_path: &str, vendor: &str, guid: [u8; 16]) -> Vec<u8> {
    let generator = category == "Generators";
    let mut events = Vec::with_capacity(256);
    push_fl_data_event(&mut events, 0xc7, b"21.0.0\0");
    events.extend_from_slice(&[0x1c, 0x01]);
    push_fl_data_event(&mut events, 0xc9, &utf16_nul(FRUITY_WRAPPER_NAME));
    let mut descriptor = [0u8; 52];
    descriptor[8..12].copy_from_slice(&PLUGIN_KIND_NATIVE.to_le_bytes());
    let flags: u32 = if generator { 0x10 } else { 0x00 };
    descriptor[16..20].copy_from_slice(&flags.to_le_bytes());
    push_fl_data_event(&mut events, EV_NEW_PLUGIN, &descriptor);
    push_fl_data_event(&mut events, 0xcb, &utf16_nul(name));

    let mut fixed = [0u8; 25];
    fixed[1..5].copy_from_slice(&(-1i32).to_le_bytes());
    fixed[5..9].copy_from_slice(&(-1i32).to_le_bytes());
    fixed[9..13].copy_from_slice(&0x0050_7d08u32.to_le_bytes());
    fixed[17] = 0x01;
    let plugin_class: u32 = if generator { 8 } else { 7 };
    let mut class = [0u8; 16];
    class[..4].copy_from_slice(&plugin_class.to_le_bytes());
    let mut state = WRAPPER_SETTINGS_VERSION.to_le_bytes().to_vec();
    push_wrapper_chunk(&mut state, 0x02, &fixed);
    push_wrapper_chunk(&mut state, 0x32, &class);
    push_wrapper_chunk(&mut state, 0x34, &guid);
    push_wrapper_chunk(&mut state, 0x36, name.as_bytes());
    push_wrapper_chunk(&mut state, 0x37, guest_path.as_bytes());
    if !vendor.is_empty() {
        push_wrapper_chunk(&mut state, 0x38, vendor.as_bytes());
    }
    push_fl_data_event(&mut events, EV_PLUGIN_PARAMS, &state);
    fst_file(&events, 2, 0x30)
}

/// Formats an authentic FL Studio `fileversion=2` `.nfo` descriptor for `Plugin database\Installed\{Effects,Generators}\{Fruity,VST3}\`.
pub fn format_installed_nfo(
    name: &str,
    category: &str,
    format: &str,
    guest_file: &str,
    size: u64,
    vendor: &str,
    subcategory: &str,
) -> String {
    let is_gen = category == "Generators";
    let plugclass = match (format == "VST3", is_gen) {
        (false, false) => 2u32,
        (false, true) => 3,
        (true, false) => 7,
        (true, true) => 8,
    };
    let file_type = if is_gen { 2u32 } else { 1u32 };
    format!(
        "fileversion=2\r\n\
         ps_name={name}\r\n\
         ps_presetfilename=%FLPluginDBPath%\\Installed\\{category}\\{format}\\{name}.fst\r\n\
         ps_files=1\r\n\
         ps_file_name_0={name}\r\n\
         ps_file_filename_0={guest_file}\r\n\
         ps_file_magic_0=0\r\n\
         ps_file_guid_0={{00000000-0000-0000-0000-000000000000}}\r\n\
         ps_file_date_0=0\r\n\
         ps_file_size_0={size}\r\n\
         ps_file_plugclass_0={plugclass}\r\n\
         ps_file_type_0={file_type}\r\n\
         ps_file_bitsize_0=64\r\n\
         ps_file_arch_0=x64\r\n\
         ps_file_scanflags_0=1\r\n\
         ps_file_vendorname_0={vendor}\r\n\
         ps_file_category_0={subcategory}\r\n\
         Tip={name}\r\n"
    )
}

struct SimplePreset {
    stem: String,
    subcategory: String,
    fst_host: String,
    nfo_host: Option<String>,
    png_host: Option<String>,
}

/// Indexes `resources/System/Config/Thumbnails/*.png` by lowercase plugin name stem, so a Favorite of `Plugin database (simple)` that has
/// no `.png` of its own still ships the authentic Plugin Picker thumbnail.
/// Checks both `host_dir` (`lift/out-app/host`) and `host_extra_dir` (`lift/out-app/host-extra`, where CI
/// extracts `ci/resources-prefixes.txt`), returning `(host_rel_or_empty, full_src_path)`.
fn scan_config_thumbnails(
    host_dir: &str,
    host_extra_dir: &str,
) -> Result<BTreeMap<String, (Option<String>, String)>, String> {
    let mut map = BTreeMap::new();
    for (base, is_host) in [(host_dir, true), (host_extra_dir, false)] {
        let thumb_root = Path::new(base).join(PLUGIN_DB_THUMBNAILS_DIR);
        if !thumb_root.is_dir() {
            continue;
        }
        let mut entries: Vec<String> = fs::read_dir(&thumb_root)
            .map_err(|e| format!("{}: {e}", thumb_root.display()))?
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_file())
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        entries.sort();
        for fname in entries {
            let lower = fname.to_ascii_lowercase();
            if let Some(stem) = lower.strip_suffix(".png") {
                let rel = format!("{PLUGIN_DB_THUMBNAILS_DIR}/{fname}");
                let full = format!("{base}/{rel}");
                map.entry(stem.to_string())
                    .or_insert_with(|| (if is_host { Some(rel) } else { None }, full));
            }
        }
    }
    Ok(map)
}

/// Stages a file of the installer's resources (`rel`, relative to the extraction root) for the host tree: the file of `host_dir`, or else the
/// file of `host_extra_dir` (CI extracts `ci/resources-prefixes.txt` there), copied under PLUGIN_DB_HOST so that the seed pack reads it from
/// `host_dir`. Returns the path relative to `host_dir`, or `None` when neither tree has the file.
fn host_resource(rel: &str, host_dir: &str, host_extra_dir: &str) -> Result<Option<String>, String> {
    if Path::new(host_dir).join(rel).is_file() {
        return Ok(Some(rel.to_string()));
    }
    let src = Path::new(host_extra_dir).join(rel);
    if !src.is_file() {
        return Ok(None);
    }
    let dst_rel = format!("{PLUGIN_DB_HOST}/{rel}");
    let dst = Path::new(host_dir).join(&dst_rel);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    fs::copy(&src, &dst).map_err(|e| format!("{}: {e}", src.display()))?;
    Ok(Some(dst_rel))
}

/// Indexes categorized `.fst`/`.nfo`/`.png` presets from `Plugin database (simple)`, in `host_dir` or else in `host_extra_dir` (the host tree
/// first). The presets are staged for the host tree (host_resource), so their paths are relative to `host_dir`. The key is the lowercase stem,
/// since a plugin's folder may differ from the preset's name in case (`Luxeverb` and `LuxeVerb`); `stem` keeps the official name.
fn scan_simple_plugin_db(
    host_dir: &str,
    host_extra_dir: &str,
) -> Result<BTreeMap<(String, String), SimplePreset>, String> {
    let mut map = BTreeMap::new();
    for base in [host_dir, host_extra_dir] {
        let simple_root = Path::new(base).join(PLUGIN_DB_SIMPLE_DIR);
        if !simple_root.is_dir() {
            continue;
        }
        for category in ["Effects", "Generators"] {
            let cat_dir = simple_root.join(category);
            if !cat_dir.is_dir() {
                continue;
            }
            let mut subdirs: Vec<String> = fs::read_dir(&cat_dir)
                .map_err(|e| format!("{}: {e}", cat_dir.display()))?
                .filter_map(|e| e.ok())
                .filter(|e| e.path().is_dir())
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();
            subdirs.sort();
            for sub in subdirs {
                let sub_path = cat_dir.join(&sub);
                let mut files: Vec<String> = fs::read_dir(&sub_path)
                    .map_err(|e| format!("{}: {e}", sub_path.display()))?
                    .filter_map(|e| e.ok())
                    .filter(|e| e.path().is_file())
                    .filter_map(|e| e.file_name().into_string().ok())
                    .collect();
                files.sort();
                for fname in files {
                    let Some(stem) = fname.strip_suffix(".fst") else {
                        continue;
                    };
                    let key = (category.to_string(), stem.to_ascii_lowercase());
                    if map.contains_key(&key) {
                        continue;
                    }
                    let rel_base = format!("{PLUGIN_DB_SIMPLE_DIR}/{category}/{sub}/{stem}");
                    let Some(fst_host) = host_resource(&format!("{rel_base}.fst"), host_dir, host_extra_dir)? else {
                        continue;
                    };
                    let nfo_host = host_resource(&format!("{rel_base}.nfo"), host_dir, host_extra_dir)?;
                    let png_host = host_resource(&format!("{rel_base}.png"), host_dir, host_extra_dir)?;
                    map.insert(
                        key,
                        SimplePreset {
                            stem: stem.to_string(),
                            subcategory: sub.clone(),
                            fst_host,
                            nfo_host,
                            png_host,
                        },
                    );
                }
            }
        }
    }
    Ok(map)
}

/// Builds the complete list of available plugins (lifted Fruity plugins, fixed Fruity Delay 2, built-in FLEngine generators, and external
/// VST3 modules) for the Installed Plugin database tree. The Favorites are not made here: plugin_db_rows_in makes them from these entries.
fn collect_plugin_db_entries(dlls: &[Dll], host_dir: &str) -> Result<Vec<PluginDbEntry>, String> {
    let mut entries = Vec::new();
    let mut seen = BTreeSet::new();
    let mut by_name: BTreeMap<(&str, &str), &Dll> = BTreeMap::new();
    for d in dlls.iter().filter(|d| d.main) {
        if let Ok(folder) = plugin_db_folder(d) {
            by_name.insert(folder, d);
        }
    }
    for (category, name) in plugin_db_names(dlls)? {
        let d = by_name
            .get(&(category, name))
            .ok_or_else(|| format!("{category}\\{name}: missing main DLL row"))?;
        if category != "Effects" && category != "Generators" {
            return Err(format!(
                "{name}: the category folder {category} is neither Effects nor Generators"
            ));
        }
        seen.insert((category, name));
        let entry = if d.is_external() {
            PluginDbEntry {
                name: name.into(),
                category: category.into(),
                format: "VST3",
                guest_file: d.guest_path(),
                size: d.size,
                vendor: "",
                default_subcategory: "",
            }
        } else {
            PluginDbEntry {
                name: name.into(),
                category: category.into(),
                format: "Fruity",
                guest_file: format!("%FLPath%{}", d.guest),
                size: d.size,
                vendor: "Image-Line",
                default_subcategory: "",
            }
        };
        entries.push(entry);
    }
    // Fixed core lifted Fruity effect (modules.tsv, not in lift/plugins/).
    if seen.insert(("Effects", "Fruity Delay 2")) {
        let delay2_size = fs::metadata(format!("{host_dir}/lift/out-plugins/fruity_delay2_x64.dll"))
            .map(|m| m.len())
            .unwrap_or(0);
        entries.push(PluginDbEntry {
            name: "Fruity Delay 2".into(),
            category: "Effects".into(),
            format: "Fruity",
            guest_file: "%FLPath%Plugins\\Fruity\\Effects\\Fruity Delay 2\\Fruity Delay 2_x64.dll".into(),
            size: delay2_size,
            vendor: "Image-Line",
            default_subcategory: "Delay reverb",
        });
    }
    // Built-in generators compiled directly inside FLEngine_x64.dll (zero external DLL required).
    let fe_size = fs::metadata(format!("{host_dir}/{FLENGINE_PE}"))
        .map(|m| m.len())
        .unwrap_or(0);
    for (name, sub) in [
        ("Audio Clip", "Misc"),
        ("Automation Clip", "Misc"),
        ("Layer", "Misc"),
        ("Sampler", "Sampler"),
    ] {
        if seen.insert(("Generators", name)) {
            entries.push(PluginDbEntry {
                name: name.into(),
                category: "Generators".into(),
                format: "Fruity",
                guest_file: "%FLPath%FLEngine_x64.dll".into(),
                size: fe_size,
                vendor: "Image-Line",
                default_subcategory: sub,
            });
        }
    }
    entries.sort_by(|a, b| (&a.category, a.format, &a.name).cmp(&(&b.category, b.format, &b.name)));
    Ok(entries)
}

/// Seeds the full build-time Plugin database (`PLUGIN_DB_ROOT`) from the DLLs and the resources of `host_dir` (or `host_extra_dir`):
/// 1) Folder metadata `.nfo` nodes (`Effects.nfo`, `Generators.nfo`, `Installed*.nfo`, `Fruity.nfo`, `VST3.nfo`).
/// 2) Favorites (`Effects\<Subcategory>\` and `Generators\<Subcategory>\`): the Fruity entries of `Plugin database (simple)`, under their
///    official subcategory and file name, with real `.fst`, `.nfo`, and `.png` files; each external VST3 module under `Misc`, with its
///    wrapper `.fst` and its Installed `.nfo` (Issue #3206). A lifted Fruity plugin that the Plugin database does not list (the Fruity
///    Wrapper, for one) has no Favorite.
/// 3) Installed (`Installed\{Effects,Generators}\{Fruity,VST3}\`) with real `.fst` presets and FL Studio `fileversion=2`
///    `ps_*` `.nfo` descriptors so Plugin Picker, `+ -> More plugins`, Mixer FX slots, and Plugin Manager are all populated.
fn plugin_db_rows_in(dlls: &[Dll], host_dir: &str, host_extra_dir: &str) -> Result<Vec<String>, String> {
    let dir = format!("{host_dir}/{PLUGIN_DB_HOST}");
    if Path::new(&dir).exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("{dir}: {e}"))?;
    }
    fs::create_dir_all(&dir).map_err(|e| format!("{dir}: {e}"))?;

    let mut rows = Vec::new();
    let mut emitted = BTreeSet::new();
    let mut push_row = |guest_rel: &str, host_rel: &str| -> Result<(), String> {
        let guest_full = format!("{PLUGIN_DB_ROOT}{guest_rel}");
        if !emitted.insert(guest_full.to_ascii_lowercase()) {
            return Ok(());
        }
        let sha = crate::sha256_hex(&format!("{host_dir}/{host_rel}"))?;
        rows.push(format!("{guest_full}\t{host_rel}\t{sha}"));
        Ok(())
    };

    for (rel_guest, host) in PLUGIN_DB_NODE_NFO {
        if let Some(host_rel) = host_resource(host, host_dir, host_extra_dir)? {
            push_row(rel_guest, &host_rel)?;
        }
    }

    let simple = scan_simple_plugin_db(host_dir, host_extra_dir)?;
    let thumbnails = scan_config_thumbnails(host_dir, host_extra_dir)?;
    let entries = collect_plugin_db_entries(dlls, host_dir)?;
    let mut subcat_nfos = BTreeSet::new();
    let resolve_thumb = |name: &str| -> Result<Option<String>, String> {
        let Some((host_rel, src_full)) = thumbnails.get(&name.to_ascii_lowercase()) else {
            return Ok(None);
        };
        if let Some(rel) = host_rel {
            return Ok(Some(rel.clone()));
        }
        let fname = Path::new(src_full)
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| format!("bad thumbnail path: {src_full}"))?;
        let dst_rel = format!("{PLUGIN_DB_HOST}/thumbs/{fname}");
        let dst_full = format!("{host_dir}/{dst_rel}");
        if let Some(parent) = Path::new(&dst_full).parent() {
            fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        }
        if !Path::new(&dst_full).exists() {
            fs::copy(src_full, &dst_full).map_err(|e| format!("{src_full} -> {dst_full}: {e}"))?;
        }
        Ok(Some(dst_rel))
    };

    for entry in &entries {
        let key = (entry.category.clone(), entry.name.to_ascii_lowercase());
        let simple_match = if entry.format == "Fruity" {
            simple.get(&key)
        } else {
            None
        };
        let subcat = simple_match
            .map(|s| s.subcategory.as_str())
            .unwrap_or(entry.default_subcategory);

        // Determine the best real `.fst` file for this plugin.
        let def_gen = if simple_match.is_none() && entry.category == "Generators" && entry.format == "Fruity" {
            host_resource(
                &format!("{PLUGIN_DB_DEFAULT_GEN_DIR}/{}.fst", entry.name),
                host_dir,
                host_extra_dir,
            )?
        } else {
            None
        };
        let fst_host_rel = if let Some(s) = simple_match {
            s.fst_host.clone()
        } else if let Some(def_gen) = def_gen {
            def_gen
        } else {
            let gen_fst = format!("{PLUGIN_DB_HOST}/fst/{}/{}.fst", entry.category, entry.name);
            let full_fst = format!("{host_dir}/{gen_fst}");
            if let Some(parent) = Path::new(&full_fst).parent() {
                fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
            }
            let bytes = if entry.format == "VST3" {
                build_vst3_wrapper_fst(&entry.name, &entry.category, &entry.guest_file, entry.vendor, GUID_NULL)
            } else {
                build_fruity_fst(&entry.name, &entry.category)
            };
            fs::write(&full_fst, bytes).map_err(|e| format!("{full_fst}: {e}"))?;
            gen_fst
        };

        // The Installed `.nfo` is written before the rows (push_row hashes the file): a VST3 module's Favorite `.nfo` is that file too
        let inst_nfo = format!(
            "{PLUGIN_DB_HOST}/Installed/{}/{}/{}.nfo",
            entry.category, entry.format, entry.name
        );
        let full_inst_nfo = format!("{host_dir}/{inst_nfo}");
        if let Some(parent) = Path::new(&full_inst_nfo).parent() {
            fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        }
        let nfo_text = format_installed_nfo(
            &entry.name,
            &entry.category,
            entry.format,
            &entry.guest_file,
            entry.size,
            entry.vendor,
            subcat,
        );
        write(&full_inst_nfo, &nfo_text)?;
        let inst_prefix = format!("Installed\\{}\\{}\\{}", entry.category, entry.format, entry.name);

        // 1) Favorites tree (`Plugin database\{Effects,Generators}\{Subcategory}\<Name>.{fst,nfo,png}`): the Fruity entries of
        //    `Plugin database (simple)`, under their official subcategory and file name; an external VST3 module under `Misc`
        if let Some(s) = simple_match {
            let fav_prefix = format!("{}\\{}\\{}", entry.category, s.subcategory, s.stem);
            push_row(&format!("{fav_prefix}.fst"), &s.fst_host)?;
            if let Some(ref nfo) = s.nfo_host {
                push_row(&format!("{fav_prefix}.nfo"), nfo)?;
            }
            if let Some(ref png) = s.png_host {
                push_row(&format!("{fav_prefix}.png"), png)?;
            } else if let Some(thumb) = resolve_thumb(&s.stem)? {
                push_row(&format!("{fav_prefix}.png"), &thumb)?;
            }
            subcat_nfos.insert((entry.category.clone(), s.subcategory.clone()));
        } else if entry.format == "VST3" {
            let fav_prefix = format!("{}\\Misc\\{}", entry.category, entry.name);
            push_row(&format!("{fav_prefix}.fst"), &fst_host_rel)?;
            push_row(&format!("{fav_prefix}.nfo"), &inst_nfo)?;
        }

        // 2) Installed tree (`Plugin database\Installed\{Effects,Generators}\{Fruity,VST3}\<Name>.{fst,nfo}`)
        push_row(&format!("{inst_prefix}.nfo"), &inst_nfo)?;
        push_row(&format!("{inst_prefix}.fst"), &fst_host_rel)?;
    }

    // Subcategory folder metadata `.nfo` files from `Plugin database (simple)` (when present).
    for (category, subcat) in subcat_nfos {
        let host_nfo = format!("{PLUGIN_DB_SIMPLE_DIR}/{category}/{subcat}.nfo");
        if let Some(host_rel) = host_resource(&host_nfo, host_dir, host_extra_dir)? {
            push_row(&format!("{category}\\{subcat}.nfo"), &host_rel)?;
        }
    }

    Ok(rows)
}

/// The response file of the images (Issue #3048): one `/data/<rebased>` line per image, in the order of `images`. The harness reads it for the
/// argument `@/data/seed/realmods.list` of pack_args, the same real modules as the inline `:`-list they replace.
pub fn realmods_list(images: &[(&Dll, u64)]) -> String {
    images
        .iter()
        .map(|(d, base)| format!("/data/{}\n", d.rebased(*base)))
        .collect()
}

/// pack.args: the value of --args gets the images (`images`: one DLL and its base each) as the response file `@/data/seed/realmods.list`
/// (Issue #3048). The seed pack provides the file at start-up. The images' lazy files and their separate
/// modules are appended, then the seed files of `seeds` (every DLL: an alias has its own seed row, Issue #2243), then the Data files of the plugins
/// (one --lazy-file each: the host file, and its path under seed/). Each argument of the value is at most `args_max` characters, the longest
/// engine.args of the manifest (ENGINE_ARGS_LIMIT): the value is split at its spaces into them.
pub fn pack_args(
    fixed: &str,
    images: &[(&Dll, u64)],
    seeds: &[&Dll],
    data: &[Data],
    args_max: usize,
) -> Result<String, String> {
    let mut lines: Vec<String> = fixed.lines().map(String::from).collect();
    let at = lines
        .iter()
        .position(|l| l == "--args")
        .ok_or("pack.args has no --args line")?;
    let value = lines.get_mut(at + 1).ok_or("pack.args: --args has no value")?;
    if !images.is_empty() {
        value.push_str(&format!(":@/data/seed/{REALMODS_LIST}"));
    }
    if let Some((i, long)) = value
        .split_whitespace()
        .enumerate()
        .find(|(_, a)| a.chars().count() > args_max)
    {
        return Err(format!(
            "pack.args: engine argument {i} is {} characters, over the {args_max} that {} allows",
            long.chars().count(),
            ENGINE_ARGS_LIMIT.0
        ));
    }
    for (d, base) in images {
        lines.push("--lazy-dll".into());
        lines.push(d.rebased(*base));
    }
    for d in seeds.iter().filter(|d| !d.is_exe()) {
        let seed = d.seed_file();
        lines.push("--lazy-file".into());
        lines.push(format!("{HOST_DIR}/{seed}=seed/{seed}"));
    }
    for (d, base) in images {
        let wasm = format!("{}.{:x}.wasm", d.stem(), base);
        lines.push("--lazy-file".into());
        lines.push(format!("{XMOD_DIR}/{wasm}={wasm}"));
    }
    for d in data {
        lines.push("--lazy-file".into());
        lines.push(format!("{HOST_DIR}/{0}=seed/{0}", d.host_file()));
    }
    Ok(lines.join("\n") + "\n")
}

/// The seed table of the build: the fixed rows, then the seed row of each DLL (not of an .exe: its row is in the fixed table), then the seed row of
/// each Data file (Issue #1478).
pub fn seed_table(fixed: &str, dlls: &[Dll], data: &[Data]) -> String {
    let mut seed = fixed.to_string();
    for d in dlls.iter().filter(|d| !d.is_exe()) {
        seed.push_str(&format!("{}\n", seed_row(d)));
    }
    for d in data {
        seed.push_str(&format!("{}\n", d.seed_row()));
    }
    seed
}

/// The arguments of the seed pack (seed.args): the fixed ones, the response file, then `--lazy` and the seed file of each DLL (not of an .exe). The file is read
/// one argument per line (Issue #1841), so a seed file whose folders have a space (`FL Studio Mobile\Installed`) is one argument.
pub fn seed_args(fixed: &str, dlls: &[Dll]) -> String {
    let mut args = fixed.to_string();
    if !dlls.is_empty() {
        args.push_str(&format!("--extra\n{OUT_DIR}/{REALMODS_LIST}\n"));
    }
    for d in dlls.iter().filter(|d| !d.is_exe()) {
        args.push_str(&format!("--lazy\n{}\n", d.seed_file()));
    }
    args
}

fn write(path: &str, text: &str) -> Result<(), String> {
    fs::write(path, text).map_err(|e| format!("{path}: {e}"))
}

/// The built-in rows (Issue #3048) come from the separate plugin cache: a row that no folder names (`folder`: the guest paths of the folders' rows,
/// lower case) and that is under a prefix of ci/plugin-builtin-prefixes.txt. Match run-engine-assets.sh --keys: `host-v2` does not track these
/// paths, and the cache extracts the entire prefix (or exact path), regardless of which DLLs the current plugin inventory selects. The folders'
/// rows stay on the installer's extraction path (as in base), and so do the external modules, which are not in `fl` either.
fn split_builtin_dlls(dlls: &[Dll], folder: &BTreeSet<String>, prefixes: &str) -> (Vec<Dll>, Vec<Dll>) {
    let prefixes: Vec<_> = prefixes
        .lines()
        .filter(|p| !p.is_empty() && !p.starts_with('#'))
        .map(str::to_lowercase)
        .collect();
    dlls.iter().filter(|d| !d.is_external()).cloned().partition(|d| {
        let guest = d.guest.to_lowercase();
        !folder.contains(&guest)
            && prefixes.iter().any(|p| {
                if p.ends_with('\\') {
                    guest.starts_with(p)
                } else {
                    guest == *p
                }
            })
    })
}

/// Place the built-in rows (split_builtin_dlls) from the independently cached installer tree. Do not trust a stale host-cache image or seed copy.
fn stage_builtin_dlls(dlls: &[Dll], host_dir: &str, source_dir: &str) -> Result<(), String> {
    if dlls.is_empty() {
        return Ok(());
    }
    let manifest = read_text(&format!("{source_dir}/MANIFEST.tsv"))?;
    let paths: BTreeMap<_, _> = table_body(&manifest)
        .into_iter()
        .map(|row| (row[0].to_lowercase(), row[0]))
        .collect();
    for d in dlls {
        let guest = paths
            .get(&d.guest.to_lowercase())
            .ok_or_else(|| format!("{}: missing from {source_dir}/MANIFEST.tsv", d.guest))?;
        if guest.contains('/') || guest.split('\\').any(|p| matches!(p, "" | "." | "..")) {
            return Err(format!("{source_dir}: unsafe guest path {guest}"));
        }
        let src = format!("{source_dir}/{}", guest.replace('\\', "/"));
        let size = fs::metadata(&src).map_err(|e| format!("{src}: {e}"))?.len();
        let sha = crate::sha256_hex(&src)?;
        if size != d.size || sha != d.sha256 {
            return Err(format!(
                "{src}: {size} bytes, SHA-256 {sha}; {} expects {} bytes, SHA-256 {}",
                d.key, d.size, d.sha256
            ));
        }
        for rel in std::iter::once(d.host_file()).chain((!d.is_exe()).then(|| d.seed_file())) {
            let dst = Path::new(host_dir).join(rel);
            fs::create_dir_all(dst.parent().unwrap()).map_err(|e| format!("{}: {e}", dst.display()))?;
            fs::copy(&src, &dst).map_err(|e| format!("{src} -> {}: {e}", dst.display()))?;
        }
    }
    Ok(())
}

/// The seed file of a DLL is the installer's file, which the extraction puts in the host tree `tree` (HOST_DIR) from the seed rows. A host tree
/// that was extracted before the plugin row was there (the base of a run) has the DLL under its key and not the seed file: the seed file is
/// then copied from the key's file, whose SHA-256 must be the row's. A seed file that is there is kept, except that of an external module
/// (Issue #1838): its host file is checked (SHA-256 and size) and copied every time, so no copy of an earlier installer is left behind.
/// An .exe has no seed row (seed_table).
fn seed_copies(tree: &str, dlls: &[Dll]) -> Result<(), String> {
    for d in dlls.iter().filter(|d| !d.is_exe()) {
        let seed = format!("{tree}/{}", d.seed_file());
        if Path::new(&seed).exists() && !d.is_external() {
            continue;
        }
        let host = format!("{tree}/{}", d.host_file());
        let got = crate::sha256_hex(&host)?;
        if got != d.sha256 {
            return Err(format!(
                "{host}: SHA-256 {got}, expected {} (the plugin row of {})",
                d.sha256, d.key
            ));
        }
        if d.is_external() {
            let size = fs::metadata(&host).map_err(|e| format!("{host}: {e}"))?.len();
            if size != d.size {
                return Err(format!(
                    "{host}: {size} bytes, expected {} (the plugin row of {})",
                    d.size, d.key
                ));
            }
        }
        if let Some(dir) = Path::new(&seed).parent() {
            fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        fs::copy(&host, &seed).map_err(|e| format!("{seed}: {e}"))?;
    }
    Ok(())
}

/// The tables of the build, from the plugin rows and the fixed rows. `with_base` is false in the extraction (no host yet): the
/// extraction table and the seed table do not depend on the bases, and the lists are left alone. The bundle's seed table
/// (vfs-seed-idle1.tsv) has the Plugin database rows, whose SHA-256 is read from the host tree (the extraction puts those files
/// there), so it is made with the bases. With the bases, lists/ gets the fixed lists again (the lists stage then writes the
/// plugins' lists, so no list of a removed plugin is left behind).
pub fn generate(with_base: bool) -> Result<(), String> {
    let mut dlls = read_plugins()?;
    let data = read_data(&dlls)?;
    fs::create_dir_all(OUT_DIR).map_err(|e| format!("{OUT_DIR}: {e}"))?;
    let fixed_seed = read_text(FIXED_SEED)?;
    // Keep the host extraction independent of the built-in rows, whose files come from the plugin cache.
    // External modules likewise have their own installers (Issue #1838).
    let folder: BTreeSet<String> = read_rows_from(PLUGINS_DIR)?
        .iter()
        .map(|d| d.guest.to_lowercase())
        .collect();
    let (builtins, fl) = split_builtin_dlls(&dlls, &folder, &read_text(BUILTIN_PREFIXES)?);
    let mut extract = read_text(FIXED_EXTRACT)?;
    for d in &fl {
        extract.push_str(&format!("{}\n", extract_row(d)));
    }
    write(&format!("{OUT_DIR}/extract-dlls.tsv"), &extract)?;
    let seed = seed_table(&fixed_seed, &fl, &data);
    write(&format!("{OUT_DIR}/vfs-seed-extract.tsv"), &seed)?;
    write(
        &format!("{OUT_DIR}/seed.args"),
        &seed_args(&read_text(FIXED_SEED_ARGS)?, &dlls),
    )?;
    if !with_base {
        return Ok(());
    }
    stage_builtin_dlls(&builtins, HOST_DIR, &format!("{HOST_EXTRA_DIR}/plugins"))?;
    let flex = flex_lazy_rows()?;
    for d in &flex {
        stage_lazy_file(d, HOST_DIR, HOST_EXTRA_DIR)?;
    }
    let served: Vec<Data> = data.iter().chain(&flex).cloned().collect();
    check_served_unique(&served)?;
    let mut idle1 = seed_table(&fixed_seed, &dlls, &served);
    for row in plugin_db_rows_in(&dlls, HOST_DIR, HOST_EXTRA_DIR)? {
        idle1.push_str(&format!("{row}\n"));
    }
    write(&format!("{OUT_DIR}/vfs-seed-idle1.tsv"), &idle1)?;
    seed_copies(HOST_DIR, &dlls)?;

    let fixed = fixed_rows(FIXED_MODULES)?;
    let (fe_base, fe_size) =
        pe_image(&fs::read(format!("{HOST_DIR}/{FLENGINE_PE}")).map_err(|e| format!("{FLENGINE_PE}: {e}"))?)?;
    let mut static_end = fe_base + fe_size;
    let mut fixed_names = BTreeSet::new();
    for row in &fixed {
        if row.len() != 5 {
            return Err(format!("{FIXED_MODULES}: a row of {} fields, want 5", row.len()));
        }
        let base = hex(&row[2])?;
        static_end = static_end.max(base + align_up(size_of_image(&row[1])?, ALIGN));
        fixed_names.insert(row[0].clone());
    }
    // Issue #2243 (PIN-27): an image is lifted once, under its lead's key, at one base; its aliases only add their path suffixes (module_row_of).
    let images = images(&dlls);
    let leads: Vec<usize> = images.iter().map(|g| g[0]).collect();
    let sizes = leads
        .iter()
        .map(|&i| size_of_image(&dlls[i].host_file()))
        .collect::<Result<Vec<u64>, String>>()?;
    check_host_sizes(
        &dlls,
        &leads,
        &sizes,
        &measured_sizes(&read_text(BUILTIN_IMAGE_SIZES)?)?,
    )?;
    let table = read_bases()?;
    let named: Vec<(String, u64)> = leads
        .iter()
        .zip(&sizes)
        .map(|(&i, &size)| (dlls[i].key.clone(), size))
        .collect();
    let bases = assign_bases(static_end, &table, &named)?;
    write(
        &format!("{OUT_DIR}/plugin-bases.tsv"),
        &bases_text(&table, &dlls, &leads, &sizes, &bases),
    )?;
    for d in &dlls {
        if fixed_names.contains(&d.name()) {
            return Err(format!(
                "plugin {} ({}): the file name {} is a fixed module's",
                d.plugin,
                d.key,
                d.name()
            ));
        }
    }
    let mut limit = usize::MAX;
    for (path, needle) in LIMITS {
        let n = limit_of(path, needle)?;
        limit = limit.min(n);
    }
    if fixed.len() + leads.len() > limit {
        return Err(format!(
            "{} modules, the runtime holds {limit} (the limits of {LIMITS:?})",
            fixed.len() + leads.len()
        ));
    }

    let seeds = read_seeds_from(PLUGINS_DIR)?;
    if let Some((key, _)) = seeds.iter().find(|(k, _)| !dlls.iter().any(|d| &d.key == k)) {
        return Err(format!("seeds.tsv: the key {key} is not the key of a plugin DLL"));
    }
    check_alias_seeds(&dlls, &images, &seeds)?;
    for (&i, base) in leads.iter().zip(bases.iter().copied()) {
        let rows: String = seeds
            .iter()
            .filter(|(k, _)| *k == dlls[i].key)
            .map(|(_, rva)| format!("0x{:x}\n", base + rva))
            .collect();
        if rows.is_empty() {
            continue;
        }
        fs::create_dir_all(format!("{OUT_DIR}/seeds")).map_err(|e| format!("{OUT_DIR}/seeds: {e}"))?;
        let path = format!("{OUT_DIR}/seeds/{}.txt", dlls[i].key);
        write(&path, &rows)?;
        dlls[i].args.push("--seeds".into());
        dlls[i].args.push(path);
    }
    let pairs: Vec<(&Dll, u64)> = leads.iter().map(|&i| &dlls[i]).zip(bases.iter().copied()).collect();
    let mut modules = read_text(FIXED_MODULES)?;
    let mut hyb = read_text(FIXED_HYB_ARGS)?;
    let mut plan = String::new();
    for (image, (d, base)) in images.iter().zip(&pairs) {
        let members: Vec<&Dll> = image.iter().map(|&i| &dlls[i]).collect();
        let hook = hook_file(d)?;
        modules.push_str(&format!("{}\n", module_row_of(&members, *base, hook.as_deref())));
        hyb.push_str(&format!("{}\n", hyb_row(d, *base, hook.as_deref())));
        let hooks = vas_text(&hook_vas(d, *base)?);
        let omit = vas_text(&d.omit.iter().map(|r| base + r).collect::<Vec<u64>>());
        plan.push_str(&format!(
            "{}\t{}\t{}\t{}\t0x{:x}\t{}\t{hooks}\t{omit}\n",
            d.key,
            d.name(),
            d.rebased(*base),
            d.host_file(),
            base,
            d.args.join(" ")
        ));
    }
    write(&format!("{OUT_DIR}/modules.tsv"), &modules)?;
    write(&format!("{OUT_DIR}/hyb-args.tsv"), &hyb)?;
    write(&format!("{OUT_DIR}/plugins.tsv"), &plan)?;
    let keys: Vec<&str> = pairs.iter().map(|(d, _)| d.key.as_str()).collect();
    let mut hybrid_cmd = read_text(FIXED_HYBRID_CMD)?;
    if !keys.is_empty() {
        hybrid_cmd.push_str(&format!("--separate\n{}\n", keys.join(",")));
    }
    hybrid_cmd.push_str(&format!("--separate-dir\n{XMOD_DIR}\n"));
    write(&format!("{OUT_DIR}/hybrid.cmd"), &hybrid_cmd)?;
    let args_max = limit_of(ENGINE_ARGS_LIMIT.0, ENGINE_ARGS_LIMIT.1)?;
    write(&format!("{OUT_DIR}/{REALMODS_LIST}"), &realmods_list(&pairs))?;
    let every: Vec<&Dll> = dlls.iter().collect();
    let mut pack = pack_args(&read_text(FIXED_PACK_ARGS)?, &pairs, &every, &served, args_max)?;
    if Path::new(super::OFFLINE_PAGE_SRC).is_file() {
        pack.push_str(&format!(
            "--lazy-file\n{}={}\n",
            super::OFFLINE_PAGE_SRC,
            super::OFFLINE_PAGE_PATH
        ));
    }
    write(&format!("{OUT_DIR}/pack.args"), &pack)?;
    println!(
        "plugins: {} DLLs in {} images, {} data files; bases {}",
        dlls.len(),
        leads.len(),
        served.len(),
        bases.iter().map(|b| format!("0x{b:x}")).collect::<Vec<_>>().join(" ")
    );
    Ok(())
}

/// The whole table after this build: the rows of BASES_TABLE, then one row for each image it does not have yet (the rows to append to it).
fn bases_text(table: &[BaseRow], dlls: &[Dll], leads: &[usize], sizes: &[u64], bases: &[u64]) -> String {
    let mut text = format!("{}\n", BASES_COLUMNS.join("\t"));
    for r in table {
        text.push_str(&format!(
            "{}\t0x{:x}\t{}\t{}\n",
            r.content_key, r.base, r.aligned_size, r.guest
        ));
    }
    for ((&i, &size), &base) in leads.iter().zip(sizes).zip(bases) {
        if !table.iter().any(|r| r.content_key == dlls[i].key) {
            text.push_str(&format!(
                "{}\t0x{:x}\t{}\t{}\n",
                dlls[i].key,
                base,
                align_up(size, ALIGN),
                dlls[i].guest
            ));
        }
    }
    text
}

fn limit_of(path: &str, needle: &str) -> Result<usize, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    let line = text
        .lines()
        .find(|l| l.contains(needle))
        .ok_or_else(|| format!("{path}: no line with {needle:?}"))?;
    let digits: String = line[line.find(needle).unwrap_or(0) + needle.len()..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits
        .parse::<usize>()
        .map_err(|_| format!("{path}: no number after {needle:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    const BALANCE: &str = include_str!("../../../plugins/fruity-balance/plugin.tsv");

    fn balance() -> Dll {
        parse_plugin("fruity-balance", BALANCE).unwrap().remove(0)
    }

    fn engine_args_max() -> usize {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
        limit_of(&format!("{root}/{}", ENGINE_ARGS_LIMIT.0), ENGINE_ARGS_LIMIT.1).unwrap()
    }

    #[test]
    fn elastique_uses_the_plugin_extraction_and_module_tables() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins/elastique");
        let dlls = parse_plugin("elastique", &read_text(&format!("{dir}/plugin.tsv")).unwrap()).unwrap();
        let [dll] = dlls.as_slice() else {
            panic!("expected one Elastique DLL")
        };
        assert!(!dll.main);
        let (size, sha) = &installer()[&dll.guest];
        assert_eq!((&dll.size, &dll.sha256), (size, sha));
        assert_eq!(
            extract_row(dll),
            format!("elastique_x64.dll\tlift/out-plugins/elastique_x64.dll\t{sha}")
        );
        let seeds = parse_seeds("elastique", &read_text(&format!("{dir}/seeds.tsv")).unwrap()).unwrap();
        assert_eq!(seeds.len(), 755);
        assert!(seeds.iter().all(|(key, _)| key == &dll.key));
        assert!(seeds.contains(&(dll.key.clone(), 0x2844c0)));
        let module = module_row_of(&[dll], 0x23b40000, None);
        assert!(module.contains("--pdata --hle-entries lift/harness/hooks/elastique-hle-entries.txt"));
        assert!(module.ends_with("\tshared/elastique_x64.dll"));
        let pack = pack_args(
            include_str!("../../../harness/web/pack.args"),
            &[(dll, 0x23b40000)],
            &[dll],
            &[],
            engine_args_max(),
        )
        .unwrap();
        assert_eq!(
            realmods_list(&[(dll, 0x23b40000)]),
            "/data/elastique_x64.23b40000.dll\n"
        );
        assert!(pack
            .lines()
            .any(|l| l.ends_with(&format!(":@/data/seed/{REALMODS_LIST}"))));
        assert!(
            !pack.contains("/data/elastique_x64."),
            "the image's path is in the response file"
        );
        assert!(pack.contains("--lazy-dll\nelastique_x64.23b40000.dll\n"));
        for fixed in [
            include_str!("../../../../ci/extract-dlls.tsv"),
            include_str!("../../../harness/b2d2/modules.tsv"),
            include_str!("../../../harness/hyb/hyb-args.tsv"),
        ] {
            assert!(!fixed.contains("elastique_x64"));
        }
    }

    /// The key is 255 characters at most (Issue #1523): main_two.c holds the real module's name with its NUL in a 256 byte buffer, and a 100
    /// character key is a name the engine has (the Formula Controller's stem is 63 characters, the Multiband Compressor's 67).
    #[test]
    fn a_key_of_255_characters_at_most_is_a_realmod_name() {
        let row = |key: &str| {
            format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\n{key}\tPlugins\\Fruity\\Effects\\X\\X_x64.dll\t本体\t{}\t10\tnone\t\t-\n", "a".repeat(64))
        };
        let key = |len: usize| {
            let stem = "effects.fruity-formula-controller.";
            format!("{stem}{}.dll", "f".repeat(len - stem.len() - 4))
        };
        assert_eq!(key(100).len(), 100);
        for len in [100, 255] {
            assert!(
                validate(&parse_plugin("x", &row(&key(len))).unwrap()).is_ok(),
                "a key of {len} characters"
            );
        }
        let err = validate(&parse_plugin("x", &row(&key(256))).unwrap()).unwrap_err();
        assert!(err.contains("the key is 255 characters at most"), "{err}");
    }

    #[test]
    fn the_balance_rows_are_the_ones_the_tables_had() {
        let d = balance();
        assert_eq!(d.name(), "effects.fruity-balance.fruity_balance_x64.dll");
        assert_eq!(d.installer_name(), "fruity balance_x64.dll");
        assert_eq!(extract_row(&d), "fruity balance_x64.dll\tlift/out-plugins/effects.fruity-balance.fruity_balance_x64.dll\ta399cbe060ec3002a920f62fdcc2a2fb36bb1f3918281e01cdd5fc70724b8064");
        assert_eq!(
            d.seed_file(),
            "lift/out-idle1/inputs/install/Plugins/Fruity/Effects/effects.fruity-balance.fruity_balance_x64.dll"
        );
        assert_eq!(seed_row(&d), "C:\\Program Files\\Image-Line\\FL Studio 21\\Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll\tlift/out-idle1/inputs/install/Plugins/Fruity/Effects/effects.fruity-balance.fruity_balance_x64.dll\ta399cbe060ec3002a920f62fdcc2a2fb36bb1f3918281e01cdd5fc70724b8064");
        assert_eq!(
            d.suffix(),
            "plugins/fruity/effects/fruity balance/fruity balance_x64.dll"
        );
        assert_eq!(module_row_of(&[&d], 0x6800000, Some("lift/harness/hooks/sigengine-delphi-effect-hook-points.txt")), "effects.fruity-balance.fruity_balance_x64.dll\tlift/out-plugins/effects.fruity-balance.fruity_balance_x64.dll\t0x6800000\t--pdata --hook-points lift/harness/hooks/sigengine-delphi-effect-hook-points.txt --extra-imports lift/harness/seeds/ship6-imports.txt\tplugins/fruity/effects/fruity balance/fruity balance_x64.dll");
        assert_eq!(
            hyb_row(&d, 0x6800000, None),
            format!(
                "{}\teffects.fruity-balance.fruity_balance_x64.6800000.dll\t--pdata",
                d.key
            )
        );
        assert_eq!(d.hook, Hook::Existing);
        assert_eq!(d.omit, vec![0x2c13a0]);
    }

    #[test]
    fn the_plugin_database_names_are_the_folders_of_the_main_dlls() {
        let mut dlls = vec![balance()];
        dlls.extend(parse_plugin("sytrus", include_str!("../../../plugins/sytrus/plugin.tsv")).unwrap());
        assert_eq!(
            plugin_db_names(&dlls).unwrap(),
            [("Effects", "Fruity Balance"), ("Generators", "Sytrus")]
        );
        assert!(plugin_db_names(&[balance(), balance()]).is_err());
    }

    #[test]
    fn a_name_is_unique_per_category_so_an_effect_and_a_generator_may_share_one() {
        let main = |plugin: &str, key: &str, guest: &str, size: u64| {
            parse_plugin(
                plugin,
                &format!(
                    "key\tguest\trole\tsha256\tsize\thook\targs\tomit\n{key}\t{guest}\t本体\t{}\t{size}\tnone\t\t-\n",
                    "a".repeat(64)
                ),
            )
            .unwrap()
        };
        let mut dlls = main(
            "wrapper-effect",
            "effects.fruity-wrapper.fruity_wrapper_x64.dll",
            "Plugins\\Fruity\\Effects\\Fruity Wrapper\\Fruity Wrapper_x64.dll",
            10,
        );
        dlls.extend(main(
            "wrapper-generator",
            "generators.fruity-wrapper.fruity_wrapper_x64.dll",
            "Plugins\\Fruity\\Generators\\Fruity Wrapper\\Fruity Wrapper_x64.dll",
            20,
        ));
        dlls.extend(main(
            "generator-alpha",
            "generators.alpha.alpha_x64.dll",
            "Plugins\\Fruity\\Generators\\Alpha\\Alpha_x64.dll",
            30,
        ));
        validate(&dlls).unwrap();
        assert_eq!(
            plugin_db_names(&dlls).unwrap(),
            [
                ("Generators", "Alpha"),
                ("Effects", "Fruity Wrapper"),
                ("Generators", "Fruity Wrapper")
            ]
        );
        let entries = collect_plugin_db_entries(&dlls, HOST_DIR).unwrap();
        let wrappers: Vec<_> = entries
            .iter()
            .filter(|e| e.name == "Fruity Wrapper")
            .map(|e| (e.category.as_str(), e.guest_file.as_str(), e.size))
            .collect();
        assert_eq!(
            wrappers,
            [
                (
                    "Effects",
                    "%FLPath%Plugins\\Fruity\\Effects\\Fruity Wrapper\\Fruity Wrapper_x64.dll",
                    10,
                ),
                (
                    "Generators",
                    "%FLPath%Plugins\\Fruity\\Generators\\Fruity Wrapper\\Fruity Wrapper_x64.dll",
                    20,
                ),
            ]
        );

        dlls.extend(main(
            "wrapper-twin",
            "effects.other-wrapper.other_x64.dll",
            "Plugins\\Other\\Effects\\Fruity Wrapper\\Other_x64.dll",
            40,
        ));
        validate(&dlls).unwrap();
        let err = plugin_db_names(&dlls).unwrap_err();
        assert!(err.contains("the Plugin database name Effects\\Fruity Wrapper"));
        assert_eq!(
            collect_plugin_db_entries(&dlls, HOST_DIR).err().as_deref(),
            Some(err.as_str())
        );
    }

    #[test]
    fn a_folder_has_one_main_dll_per_category_so_an_effect_and_a_generator_may_share_one() {
        let sha = "a".repeat(64);
        let text = format!(
            "key\tguest\trole\tsha256\tsize\thook\targs\tomit\n\
             effects.patcher.patcher_x64.dll\tPlugins\\Fruity\\Effects\\Patcher\\Patcher_x64.dll\t本体\t{sha}\t10\tnone\t\t-\n\
             generators.patcher.patcher_x64.dll\tPlugins\\Fruity\\Generators\\Patcher\\Patcher_x64.dll\t本体\t{sha}\t20\tnone\t\t-\n"
        );
        let dlls = parse_plugin("patcher", &text).unwrap();
        validate(&dlls).unwrap();
        assert_eq!(
            plugin_db_names(&dlls).unwrap(),
            [("Effects", "Patcher"), ("Generators", "Patcher")]
        );
        let entries = collect_plugin_db_entries(&dlls, HOST_DIR).unwrap();
        let patchers: Vec<_> = entries
            .iter()
            .filter(|e| e.name == "Patcher")
            .map(|e| (e.category.as_str(), e.guest_file.as_str(), e.size))
            .collect();
        assert_eq!(
            patchers,
            [
                (
                    "Effects",
                    "%FLPath%Plugins\\Fruity\\Effects\\Patcher\\Patcher_x64.dll",
                    10,
                ),
                (
                    "Generators",
                    "%FLPath%Plugins\\Fruity\\Generators\\Patcher\\Patcher_x64.dll",
                    20,
                ),
            ]
        );

        let twin = format!(
            "{text}effects.patcher.other_x64.dll\tPlugins\\Fruity\\Effects\\Patcher\\Other_x64.dll\t本体\t{sha}\t30\tnone\t\t-\n"
        );
        let err = plugin_db_names(&parse_plugin("patcher", &twin).unwrap()).unwrap_err();
        assert!(err.contains("2 rows of 本体 in Effects"), "{err}");
    }

    #[test]
    fn the_fruity_wrapper_bodies_are_two_folders_one_per_category() {
        let mut dlls = parse_plugin(
            "fruity-wrapper-effects",
            include_str!("../../../plugins/fruity-wrapper-effects/plugin.tsv"),
        )
        .unwrap();
        dlls.extend(
            parse_plugin(
                "fruity-wrapper-generators",
                include_str!("../../../plugins/fruity-wrapper-generators/plugin.tsv"),
            )
            .unwrap(),
        );
        assert_eq!(dlls.len(), 2);
        assert!(dlls.iter().all(|d| d.main));
        assert_eq!(
            plugin_db_names(&dlls).unwrap(),
            [("Effects", "Fruity Wrapper"), ("Generators", "Fruity Wrapper")]
        );
        validate(&dlls).unwrap();
    }

    #[test]
    fn the_patcher_bodies_are_one_folder_with_one_body_per_category() {
        let dlls = parse_plugin("patcher", include_str!("../../../plugins/patcher/plugin.tsv")).unwrap();
        assert_eq!(dlls.len(), 2);
        assert!(dlls.iter().all(|d| d.main));
        assert_eq!(
            plugin_db_names(&dlls).unwrap(),
            [("Effects", "Patcher"), ("Generators", "Patcher")]
        );
        validate(&dlls).unwrap();
    }

    #[test]
    fn the_filter_row_is_the_installer_file_and_its_entry_is_found_by_setjmp_entries() {
        let d = parse_plugin(
            "fruity-filter",
            include_str!("../../../plugins/fruity-filter/plugin.tsv"),
        )
        .unwrap()
        .remove(0);
        assert_eq!(d.name(), "effects.fruity-filter.fruity_filter_x64.dll");
        assert_eq!(d.installer_name(), "fruity filter_x64.dll");
        assert_eq!(
            d.sha256,
            "f4801444224236132b61983b7b81d0d3f89395085a1dc5430653a5edb7273d6c"
        );
        assert_eq!(d.size, 3780608);
        assert_eq!(d.hook, Hook::Existing);
        assert!(
            d.omit.is_empty(),
            "the entry 0x2cdf20 comes from ss-decode setjmp-entries (run_list), not from the omit column"
        );
    }

    #[test]
    fn the_reverb_seeds_are_distinct_rvas_of_its_key_and_the_format_is_checked() {
        let rows = parse_seeds("reverb", include_str!("../../../plugins/reverb/seeds.tsv")).unwrap();
        assert_eq!(rows.len(), 28);
        assert!(rows.iter().all(|(k, _)| k == "reverb_x64.dll"));
        assert!(
            rows.contains(&("reverb_x64.dll".to_string(), 0x17ef0)),
            "the first entry of the function table at RVA 0x628d0"
        );
        let mut distinct: Vec<u64> = rows.iter().map(|(_, r)| *r).collect();
        distinct.sort_unstable();
        distinct.dedup();
        assert_eq!(distinct.len(), 28);
        assert!(parse_seeds("x", "key\tva\nreverb_x64.dll\t0x10\n").is_err());
        assert!(parse_seeds("x", "key\trva\nreverb_x64.dll\tzz\n").is_err());
        assert!(parse_seeds("x", "key\trva\nreverb_x64.dll\t0x10\textra\n").is_err());
    }

    #[test]
    fn a_shared_helper_is_no_plugin_and_has_no_plugin_database_entry() {
        let mut dlls = vec![balance()];
        dlls.extend(parse_plugin("sytrus", include_str!("../../../plugins/sytrus/plugin.tsv")).unwrap());
        dlls.extend(parse_plugin("reverb", include_str!("../../../plugins/reverb/plugin.tsv")).unwrap());
        assert_eq!(dlls[2].guest, "Shared\\Reverb_x64.dll");
        assert!(!dlls[2].main);
        assert_eq!(
            plugin_db_names(&dlls).unwrap(),
            [("Effects", "Fruity Balance"), ("Generators", "Sytrus")]
        );
        assert!(validate(&dlls).is_ok());
        assert_eq!(dlls[2].seed_file(), "lift/out-idle1/inputs/install/reverb_x64.dll");
        assert_eq!(dlls[2].host_file(), "lift/out-plugins/reverb_x64.dll");
        assert_eq!(dlls[2].suffix(), "shared/reverb_x64.dll");
        assert_eq!(seed_row(&dlls[2]), "C:\\Program Files\\Image-Line\\FL Studio 21\\Shared\\Reverb_x64.dll\tlift/out-idle1/inputs/install/reverb_x64.dll\t892423bcce3d516eb42d303566e8a15a23a9ae9014fbc589c79afa542019ba40");
        let mut main_in_shared = parse_plugin("reverb", include_str!("../../../plugins/reverb/plugin.tsv")).unwrap();
        main_in_shared[0].main = true;
        assert!(plugin_db_names(&main_in_shared).is_err());
    }

    #[test]
    fn an_exe_row_is_a_module_but_no_seed_row_and_no_database_entry() {
        let text = format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\nplugin-manager.pluginmanager.dll\tSystem\\Tools\\Plugin Manager\\PluginManager.exe\t補助\t{}\t7158856\tnone\t\t-\n", "a".repeat(64));
        let dlls = parse_plugin("plugin-manager", &text).unwrap();
        validate(&dlls).unwrap();
        let d = &dlls[0];
        assert!(d.is_exe());
        assert_eq!(d.rebased(0x6a00000), "plugin-manager.pluginmanager.6a00000.dll");
        assert_eq!(module_row_of(&[d], 0x6a00000, None), "plugin-manager.pluginmanager.dll\tlift/out-plugins/plugin-manager.pluginmanager.dll\t0x6a00000\t--pdata --extra-imports lift/harness/seeds/ship6-imports.txt\tsystem/tools/plugin manager/pluginmanager.exe");
        assert!(plugin_db_names(&dlls).unwrap().is_empty());
        assert_eq!(seed_table("", &dlls, &[]), "");
        let pack = pack_args(
            "--args\n/data/FLEngine_x64.dll\n",
            &[(d, 0x6a00000)],
            &[d],
            &[],
            engine_args_max(),
        )
        .unwrap();
        assert!(pack.contains("--lazy-dll\nplugin-manager.pluginmanager.6a00000.dll\n"));
        assert!(pack.contains(&format!(":@/data/seed/{REALMODS_LIST}")));
        assert_eq!(
            pack.matches("seed/").count(),
            1,
            "an .exe has no lazy seed copy: the pack's only seed/ is the response file of the images (Issue #3048)"
        );
        let wrong = text.replace("PluginManager.exe\t", "PluginManager.txt\t");
        assert!(validate(&parse_plugin("plugin-manager", &wrong).unwrap()).is_err());
        let not_dll_key = text.replace("pluginmanager.dll\t", "pluginmanager.exe\t");
        assert!(validate(&parse_plugin("plugin-manager", &not_dll_key).unwrap()).is_err());
    }

    fn wasp_pair() -> Vec<Dll> {
        let mut dlls = parse_plugin("wasp", include_str!("../../../plugins/wasp/plugin.tsv")).unwrap();
        dlls.extend(parse_plugin("wasp-xt", include_str!("../../../plugins/wasp-xt/plugin.tsv")).unwrap());
        dlls.sort_by(|a, b| a.key.cmp(&b.key));
        dlls
    }

    /// Issue #2243 (PIN-27): Wasp and Wasp XT are one DLL in two folders (the same sha256, hook, args and omit), so one image: one module row at
    /// one base, named by the lead's key (the first by key), with both guest paths as its path suffixes. Its .wasm and its --lazy-dll are once. Each
    /// guest path keeps its own seed row.
    #[test]
    fn wasp_and_wasp_xt_are_one_image_with_two_guest_paths() {
        let dlls = wasp_pair();
        validate(&dlls).unwrap();
        assert_eq!(images(&dlls), [vec![0, 1]]);
        let lead = &dlls[0];
        assert_eq!(lead.key, "generators.wasp-xt.wasp_xt_x64.dll");
        let base = 0x6800000;
        let members: Vec<&Dll> = dlls.iter().collect();
        assert_eq!(
            module_row_of(&members, base, None),
            "generators.wasp-xt.wasp_xt_x64.dll\tlift/out-plugins/generators.wasp-xt.wasp_xt_x64.dll\t0x6800000\t--pdata --extra-imports lift/harness/seeds/ship6-imports.txt\tplugins/fruity/generators/wasp xt/wasp xt_x64.dll|plugins/fruity/generators/wasp/wasp_x64.dll"
        );
        let pack = pack_args(
            "--args\nx\n",
            &[(lead, base)],
            &[&dlls[0], &dlls[1]],
            &[],
            engine_args_max(),
        )
        .unwrap();
        assert_eq!(pack.matches("--lazy-dll\n").count(), 1);
        assert_eq!(pack.lines().filter(|l| l.contains(".6800000.wasm")).count(), 1);
        assert_eq!(
            pack.lines()
                .filter(|l| l.contains("/out-idle1/inputs/install/Plugins/Fruity/Generators/generators.wasp"))
                .count(),
            2,
            "each guest path's seed file is in the pack"
        );
        let seed = seed_table("", &dlls, &[]);
        assert_eq!(seed.lines().count(), 2, "each guest path has its seed row");
        assert!(seed.contains("Plugins\\Fruity\\Generators\\Wasp\\Wasp_x64.dll"));
        assert!(seed.contains("Plugins\\Fruity\\Generators\\Wasp XT\\Wasp XT_x64.dll"));
    }

    /// Issue #2243: the same sha256 with another omit (or another hook or args) is not the same image: it is lifted on its own.
    #[test]
    fn the_same_sha256_with_another_omit_is_an_image_of_its_own() {
        let mut dlls = wasp_pair();
        dlls[0].omit = vec![0x5000];
        assert_eq!(images(&dlls), [vec![0], vec![1]]);
    }

    /// Issue #2243: an alias has no seeds.tsv rows of its own (its seeds are the lead's), so a row for the alias's key is refused.
    #[test]
    fn an_alias_has_no_seeds_of_its_own() {
        let dlls = wasp_pair();
        let images = images(&dlls);
        assert!(check_alias_seeds(&dlls, &images, &[(dlls[0].key.clone(), 0x10)]).is_ok());
        let err = check_alias_seeds(&dlls, &images, &[(dlls[1].key.clone(), 0x10)]).unwrap_err();
        assert!(err.contains("is an alias of"), "{err}");
    }

    /// Issue #1838: the OTT module of the external installer (ci/artifacts.lock, inputs/external-plugins.tsv) is a 本体 row of Common Files\VST3:
    /// its guest path, its file (.vst3), its host and seed files and its checks are those of an external module. Its Plugin database entry is
    /// Installed\Effects\VST3\OTT (Issue #2949).
    #[test]
    fn an_external_module_is_a_main_row_in_common_files() {
        let sha = "8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a";
        let text = |guest: &str| {
            format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.ott.ott.dll\t{guest}\t本体\t{sha}\t3244032\tnone\t\t-\n")
        };
        let dlls = parse_plugin("ott", &text("VST3\\OTT.vst3")).unwrap();
        validate(&dlls).unwrap();
        let d = &dlls[0];
        assert!(d.is_external() && d.main && !d.is_exe());
        assert_eq!(d.guest_path(), "C:\\Program Files\\Common Files\\VST3\\OTT.vst3");
        assert_eq!(d.installer_name(), "ott.vst3");
        assert_eq!(d.host_file(), "lift/out-plugins/effects.ott.ott.dll");
        assert_eq!(d.seed_file(), "lift/out-idle1/inputs/install/effects.ott.ott.dll");
        assert_eq!(d.suffix(), "vst3/ott.vst3");
        assert_eq!(
            seed_row(d),
            format!("C:\\Program Files\\Common Files\\VST3\\OTT.vst3\tlift/out-idle1/inputs/install/effects.ott.ott.dll\t{sha}")
        );
        assert_eq!(plugin_db_names(&dlls).unwrap(), [("Effects", "OTT")]);
        for (guest, want) in [
            ("VST3\\sub\\OTT.vst3", "the guest path of an external module"),
            ("VST3\\OTT.dll", "the file of an external module is a .vst3"),
            ("OTT.vst3", "the guest path is Plugins"),
            (
                "Plugins\\Fruity\\Effects\\OTT\\OTT.vst3",
                "the file is not a DLL or an .exe",
            ),
        ] {
            let err = validate(&parse_plugin("ott", &text(guest)).unwrap()).unwrap_err();
            assert!(err.contains(want), "{guest}: {err}");
        }
    }

    /// Issue #2891: a shared core of the Kilohearts module is a 補助 row under C:\ProgramData (`ProgramData\Kilohearts\HeartCore.core_64`, see PROGRAM_DATA_PREFIX).
    /// Its file is its own name, and its seed file sits under ProgramData. A VST3 row also names its 64-bit file (`kHs Filter.vst3_64`).
    #[test]
    fn a_shared_core_is_a_helper_row_under_program_data_and_a_vst3_row_names_its_64_bit_file() {
        let sha = "3bf25dda42a07c2ec66ce7f3cf4aa975977a17b1eb7e73bb4ef3c971655e7817";
        let text = |guest: &str| {
            format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\nkilohearts.heartcore.heartcore_64.dll\t{guest}\t補助\t{sha}\t13\tnone\t\t-\n")
        };
        let dlls = parse_plugin("khs-core", &text("ProgramData\\Kilohearts\\HeartCore.core_64")).unwrap();
        validate(&dlls).unwrap();
        let d = &dlls[0];
        assert!(d.is_external() && d.is_program_data() && !d.main);
        assert_eq!(d.guest_path(), "C:\\ProgramData\\Kilohearts\\HeartCore.core_64");
        assert_eq!(d.extracted_names(), vec!["heartcore.core_64".to_string()]);
        assert_eq!(d.host_file(), "lift/out-plugins/kilohearts.heartcore.heartcore_64.dll");
        assert_eq!(
            d.seed_file(),
            "lift/out-idle1/inputs/install/ProgramData/kilohearts.heartcore.heartcore_64.dll"
        );
        for (guest, want) in [
            (
                "ProgramData\\HeartCore.core_64",
                "the guest path of an external shared core",
            ),
            (
                "ProgramData\\Kilohearts\\HeartCore.exe",
                "the file of an external shared core is a .core_64",
            ),
        ] {
            let err = validate(&parse_plugin("khs-core", &text(guest)).unwrap()).unwrap_err();
            assert!(err.contains(want), "{guest}: {err}");
        }
        let module = parse_plugin(
            "khs-filter",
            &format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.khs.khs_filter.dll\tVST3\\kHs Filter.vst3\t本体\t{sha}\t13\tnone\t\t-\n"),
        )
        .unwrap();
        assert_eq!(
            module[0].extracted_names(),
            vec!["khs filter.vst3".to_string(), "khs filter.vst3_64".to_string()]
        );
    }

    /// Issue #3053: the rows that inputs/external-enabled.tsv synthesizes for the modules that have a plugin.tsv (khs-filter with its shared core,
    /// ott, vital) are the rows of those files (the guest, key, role, SHA-256, size, hook and args), so the manifest makes the same build.
    #[test]
    fn an_enabled_module_is_the_row_its_plugin_tsv_had() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
        let index_text = fs::read_to_string(format!("{root}/inputs/external-plugins.tsv")).unwrap();
        let installers = installer_basenames(Path::new(root)).unwrap();
        let enabled = format!(
            "{}\n{}\n{}\n{}\n{}\n",
            EXTERNAL_ENABLED_COLUMNS.join("\t"),
            "khs-filter\tKilohearts Offline Installer.zip\tKilohearts Offline Installer/windows/kHs Filter.vst3_64\tEffects\tVST3\\kHs Filter.vst3",
            "khs-filter\tKilohearts Offline Installer.zip\textracted/Kilohearts Offline Installer/windows/HeartCore.core_64\tEffects\tProgramData\\Kilohearts\\HeartCore.core_64",
            "ott\tInstall_Xfer_OTT_137.exe\tOTT.vst3\tEffects\t-",
            "vital\tVitalInstaller.exe\tVital.vst3\tGenerators\t-",
        );
        let mut got = enabled_rows_from(&enabled, &installers, &index_text).unwrap();
        got.sort_by(|a, b| a.key.cmp(&b.key));
        let mut want = Vec::new();
        for (folder, file) in [("khs-filter", "khs-filter"), ("ott", "ott"), ("vital", "vital")] {
            let text = fs::read_to_string(format!("{root}/lift/plugins/{folder}/plugin.tsv")).unwrap();
            want.extend(parse_plugin(file, &text).unwrap());
        }
        want.sort_by(|a, b| a.key.cmp(&b.key));
        assert_eq!(got, want);
        assert!(validate(&got).is_ok());
    }

    /// Issue #3053: a standard VST3 bundle (`VST3\Bundle.vst3\Contents\x86_64-win\file.vst3`) is a main row in Common Files, its Fruity Wrapper entry
    /// is the bundle's name, and a shared core under ProgramData (`.dll`) or a shared DLL under VST3 (`.dll`) is a helper row that validate takes.
    #[test]
    fn a_bundle_and_a_dll_shared_core_are_external_rows() {
        let sha = "a".repeat(64);
        let index = vec![
            (
                "Serum2.vst3/Contents/x86_64-win/Serum2.vst3".to_string(),
                19236864,
                sha.clone(),
            ),
            (
                "Serum2.vst3/Contents/x86_64-win/onnxruntime.dll".to_string(),
                13675504,
                sha.clone(),
            ),
            ("Lib/core.dll".to_string(), 4096, sha.clone()),
        ];
        let enabled = parse_enabled(&format!(
            "{}\nserum\tInstall_Xfer_Serum2_2.1.5.exe\tSerum2.vst3/Contents/x86_64-win/Serum2.vst3\tGenerators\t-\nserum\tInstall_Xfer_Serum2_2.1.5.exe\tSerum2.vst3/Contents/x86_64-win/onnxruntime.dll\tGenerators\tProgramData\\Xfer\\core.dll\nserum\tInstall_Xfer_Serum2_2.1.5.exe\tLib/core.dll\tEffects\tVST3\\Serum2.vst3\\Lib\\core.dll\n",
            EXTERNAL_ENABLED_COLUMNS.join("\t"),
        ))
        .unwrap();
        let dlls = synthesize_enabled(&enabled, &index).unwrap();
        assert!(validate(&dlls).is_ok(), "{:?}", validate(&dlls));
        let main = dlls.iter().find(|d| d.main).unwrap();
        assert_eq!(main.guest, "VST3\\Serum2.vst3\\Contents\\x86_64-win\\Serum2.vst3");
        assert_eq!(
            main.guest_path(),
            "C:\\Program Files\\Common Files\\VST3\\Serum2.vst3\\Contents\\x86_64-win\\Serum2.vst3"
        );
        assert_eq!(main.key, "generators.serum.serum2.dll");
        assert_eq!(plugin_db_names(&dlls).unwrap(), [("Generators", "Serum2")]);
        let core = dlls.iter().find(|d| d.key == "generators.serum.core.dll").unwrap();
        assert!(!core.main && core.is_program_data() && core.guest_path() == "C:\\ProgramData\\Xfer\\core.dll");
        let lib = dlls.iter().find(|d| d.key == "effects.serum.core.dll").unwrap();
        assert!(!lib.main && lib.is_external() && !lib.is_program_data());
    }

    /// Issue #3053: an enabled module whose PE is not a row of inputs/external-plugins.tsv, or whose PE has rows that disagree, or whose guest path is
    /// not an external one, is refused (the build stops, the row is not guessed).
    #[test]
    fn an_enabled_module_is_refused_without_its_pe_row_or_with_a_bad_guest() {
        let sha = "b".repeat(64);
        let index = vec![
            ("OTT.vst3".to_string(), 3244032, sha.clone()),
            ("Other.vst3".to_string(), 1, sha.clone()),
            ("Other.vst3".to_string(), 2, sha.clone()),
        ];
        let row = |slug: &str, pe: &str, guest: &str| {
            parse_enabled(&format!(
                "{}\n{slug}\tI.exe\t{pe}\tEffects\t{guest}\n",
                EXTERNAL_ENABLED_COLUMNS.join("\t")
            ))
            .unwrap()
        };
        let err = synthesize_enabled(&row("ott", "Missing.vst3", "-"), &index).unwrap_err();
        assert!(err.contains("is not a row"), "{err}");
        let err = synthesize_enabled(&row("other", "Other.vst3", "-"), &index).unwrap_err();
        assert!(err.contains("other sizes"), "{err}");
        let err =
            synthesize_enabled(&row("fabfilter", "VST3/FabFilter/FabFilter Pro-C 2.vst3", "-"), &index).unwrap_err();
        assert!(err.contains("needs guest_override"), "{err}");
        assert!(parse_enabled(&format!(
            "{}\nott\tI.exe\tOTT.vst3\tEffects\tPlugins\\Fruity\\x.dll\n",
            EXTERNAL_ENABLED_COLUMNS.join("\t")
        ))
        .is_err());
        assert!(parse_enabled(&format!(
            "{}\nott\tI.exe\tOTT.vst3\tMisc\t-\n",
            EXTERNAL_ENABLED_COLUMNS.join("\t")
        ))
        .is_err());
        let dlls = synthesize_enabled(&row("ott", "OTT.vst3", "VST3\\Foo\\Bar.vst3"), &index).unwrap();
        let err = validate(&dlls).unwrap_err();
        assert!(err.contains("the guest path of an external module"), "{err}");
    }

    /// The committed inputs/external-enabled.tsv is read by the build (its rows are checked against the installers and the index).
    #[test]
    fn the_committed_external_enabled_list_is_read() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        assert!(enabled_rows(&root).is_ok(), "{:?}", enabled_rows(&root).err());
    }

    /// An enabled list with no rows takes nothing, and the index is not parsed (a malformed index row does not stop a build that enables no module).
    #[test]
    fn an_enabled_list_without_rows_does_not_read_the_index() {
        let enabled = format!("{}\n", EXTERNAL_ENABLED_COLUMNS.join("\t"));
        let rows = enabled_rows_from(&enabled, &BTreeSet::new(), "not an index\n").unwrap();
        assert!(rows.is_empty());
    }

    /// Issue #3053: a guest path with an empty, `.` or `..` part is refused, so that the seed of a shared core stays under SEED_ROOT.
    #[test]
    fn a_guest_path_with_an_empty_or_dot_part_is_refused() {
        let index = vec![("X.vst3".to_string(), 1, "c".repeat(64))];
        for guest in [
            "VST3\\..\\x.vst3",
            "VST3\\\\x.vst3",
            "VST3\\.\\x.vst3",
            "VST3\\Bundle.vst3\\Contents\\x86_64-win\\..\\x.vst3",
            "ProgramData\\..\\x.core_64",
            "ProgramData\\Xfer\\..\\x.core_64",
        ] {
            let enabled = parse_enabled(&format!(
                "{}\nx\tI.exe\tX.vst3\tEffects\t{guest}\n",
                EXTERNAL_ENABLED_COLUMNS.join("\t")
            ))
            .unwrap();
            let dlls = synthesize_enabled(&enabled, &index).unwrap();
            assert!(validate(&dlls).is_err(), "{guest} is accepted");
        }
    }

    /// Issue #1838: the FL installer's tables hold the FL rows, as before (the extraction row, and the seed table of the extraction). The bundle's
    /// seed table holds the external module's seed row after them.
    #[test]
    fn the_fl_rows_of_the_tables_do_not_change_for_an_external_module() {
        let ott = parse_plugin(
            "ott",
            "key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.ott.ott.dll\tVST3\\OTT.vst3\t本体\t8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a\t3244032\tnone\t\t-\n",
        )
        .unwrap();
        let mut all = vec![balance()];
        all.extend(ott);
        validate(&all).unwrap();
        let fl: Vec<Dll> = all.iter().filter(|d| !d.is_external()).cloned().collect();
        assert_eq!(fl, vec![balance()]);
        assert_eq!(seed_table("", &fl, &[]), format!("{}\n", seed_row(&balance())));
        assert_eq!(
            extract_row(&balance()),
            "fruity balance_x64.dll\tlift/out-plugins/effects.fruity-balance.fruity_balance_x64.dll\ta399cbe060ec3002a920f62fdcc2a2fb36bb1f3918281e01cdd5fc70724b8064"
        );
        assert_eq!(
            seed_table("", &all, &[]),
            format!("{}\n{}\n", seed_row(&balance()), seed_row(&all[1]))
        );
    }

    /// Issue #1838: an external module's file is copied to its seed file only when its size and SHA-256 are the row's (fail-closed).
    #[test]
    fn an_external_module_is_copied_only_at_its_size_and_sha256() {
        let tree = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-ext-seed");
        let _scratch = Scratch::new(tree);
        let host = format!("{tree}/lift/out-plugins/effects.ott.ott.dll");
        fs::create_dir_all(Path::new(&host).parent().unwrap()).unwrap();
        fs::write(&host, b"an external module").unwrap();
        let sha = crate::sha256_hex(&host).unwrap();
        let row = |size: u64| {
            parse_plugin(
                "ott",
                &format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.ott.ott.dll\tVST3\\OTT.vst3\t本体\t{sha}\t{size}\tnone\t\t-\n"),
            )
            .unwrap()
        };
        let err = seed_copies(tree, &row(19)).unwrap_err();
        assert!(err.contains("18 bytes, expected 19"), "{err}");
        let seed = format!("{tree}/lift/out-idle1/inputs/install/effects.ott.ott.dll");
        assert!(!Path::new(&seed).exists());
        seed_copies(tree, &row(18)).unwrap();
        assert_eq!(fs::read(&seed).unwrap(), b"an external module");
        fs::write(&seed, b"an earlier installer's copy").unwrap();
        seed_copies(tree, &row(18)).unwrap();
        assert_eq!(fs::read(&seed).unwrap(), b"an external module");
    }

    #[test]
    fn the_hook_points_of_balance_are_the_three_of_the_delphi_runtime() {
        let rvas = rvas_of_hook_file(include_str!(
            "../../../harness/hooks/sigengine-delphi-effect-hook-points.txt"
        ))
        .unwrap();
        assert_eq!(
            rvas.iter().map(|r| 0x6800000 + r).collect::<Vec<u64>>(),
            vec![0x6817bc0, 0x6831d70, 0x6831d90]
        );
    }

    #[test]
    fn fixture_plugins_read_in_key_order_and_their_bases_follow_the_fixed_end() {
        let dlls = read_plugins_from(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/plugins")).unwrap();
        assert_eq!(
            dlls.iter().map(|d| d.key.as_str()).collect::<Vec<_>>(),
            [
                "effects.dummy-one.dummy_one_x64.dll",
                "effects.dummy-two.dummy_two_x64.dll",
                "generators.dummy-two.engine_x64.dll"
            ]
        );
        assert_eq!(dlls[2].hook, Hook::Rva(vec![0x17bc0, 0x31d70, 0x31d90]));
        assert_eq!(dlls[2].args, vec!["--pdata".to_string()]);
        assert_eq!(dlls[2].omit, vec![0x5000]);
        assert!(dlls[0].omit.is_empty());
        assert_eq!(dlls[0].hook, Hook::None);
        let images = [("a", 0x3A1000), ("b", 0x10001), ("c", 0x20000)].map(|(k, s)| (k.to_string(), s));
        let bases = assign_bases(0x7B8F200, &[], &images).unwrap();
        assert_eq!(bases, vec![0x7B90000, 0x7F40000, 0x7F60000]);
    }

    /// Issue #2244 (PIN-03): the table is read as it is in inputs/plugin-bases.tsv; a row that is not 64 KiB aligned, that overlaps the row before,
    /// that repeats a key, that ends past GLOBAL_BASE, or that has another header is refused.
    #[test]
    fn the_bases_table_is_fail_closed_on_a_bad_row() {
        let head = "content_key\tbase_hex\taligned_size\tguest\n";
        let row =
            |k: &str, base: &str, size: &str| format!("{k}\t{base}\t{size}\tPlugins\\Fruity\\Effects\\X\\X_x64.dll\n");
        assert!(parse_bases(&format!("{head}{}", row("a.a", "0xc1d0000", "65536"))).is_ok());
        assert!(parse_bases("key\tbase\tsize\tguest\n").is_err());
        assert!(parse_bases(&format!("{head}{}", row("a.a", "0xc1d0001", "65536"))).is_err());
        assert!(parse_bases(&format!("{head}{}", row("a.a", "0xc1d0000", "65537"))).is_err());
        assert!(parse_bases(&format!(
            "{head}{}{}",
            row("a.a", "0xc1d0000", "131072"),
            row("b.b", "0xc1e0000", "65536")
        ))
        .is_err());
        assert!(parse_bases(&format!(
            "{head}{}{}",
            row("a.a", "0xc1d0000", "65536"),
            row("a.a", "0xc1e0000", "65536")
        ))
        .is_err());
        assert!(parse_bases(&format!("{head}{}", row("a.a", "0x484f0000", "131072"))).is_err());
        assert!(parse_bases(&format!("{head}{}", row("a.a", "0xc1d0000", "0"))).is_err());
    }

    /// Issue #2244 (PIN-03): an image that the table records keeps its base whatever is added after it: the recorded images of the real table
    /// keep their bases when an effect that sorts before the generators is added, and the new effect goes after the table's end. Four recorded
    /// bases are written out here (Issue #2765), so the expectation is not read back from the table it checks.
    #[test]
    fn the_recorded_bases_do_not_move_when_an_effect_is_added() {
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let images: Vec<(String, u64)> = table.iter().map(|r| (r.content_key.clone(), r.aligned_size)).collect();
        let recorded: Vec<u64> = table.iter().map(|r| r.base).collect();
        assert_eq!(assign_bases(0xC1CF000, &table, &images).unwrap(), recorded);
        let end = table.last().map(|r| r.base + r.aligned_size).unwrap();
        let first_generator = images.iter().position(|(k, _)| k.starts_with("generators.")).unwrap();
        let mut added = images.clone();
        added.insert(first_generator, ("effects.zz-new.zz_x64.dll".to_string(), 0x10001));
        let bases = assign_bases(0xC1CF000, &table, &added).unwrap();
        let base_of = |key: &str| bases[added.iter().position(|(k, _)| k == key).unwrap()];
        assert_eq!(base_of("control-creator.controlcreator.dll"), 0xc1d0000);
        assert_eq!(base_of("effects.fruity-balance.fruity_balance_x64.dll"), 0xdfb0000);
        assert_eq!(base_of("generators.sytrus.sytrus_x64.dll"), 0x21dc0000);
        assert_eq!(
            base_of("generators.fl-studio-mobile-rack.fl_studio_mobile_rack_x64.dll"),
            0x24260000
        );
        assert_eq!(
            base_of("effects.zz-new.zz_x64.dll"),
            end,
            "the new effect is not after the table's end"
        );
        for ((key, _), base) in added.iter().zip(&bases) {
            match table.iter().find(|r| &r.content_key == key) {
                Some(row) => assert_eq!(*base, row.base, "{key} moved"),
                None => assert_eq!(*base, end, "{key} is not after the table's end"),
            }
        }
        let generators: Vec<&BaseRow> = table
            .iter()
            .filter(|r| r.content_key.starts_with("generators."))
            .collect();
        assert!(!generators.is_empty());
        assert!(generators
            .iter()
            .all(|r| bases[added.iter().position(|(k, _)| *k == r.content_key).unwrap()] == r.base));
    }

    /// Issue #2244 (PIN-03): a recorded image whose SizeOfImage changed is refused: a changed image needs a row of its own.
    #[test]
    fn a_changed_size_of_a_recorded_image_is_refused() {
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let first = table[0].clone();
        let same = vec![(first.content_key.clone(), first.aligned_size)];
        assert_eq!(assign_bases(0xC1CF000, &table, &same).unwrap(), vec![first.base]);
        let grown = vec![(first.content_key.clone(), first.aligned_size + 1)];
        assert!(assign_bases(0xC1CF000, &table, &grown)
            .unwrap_err()
            .contains("needs a row of its own"));
    }

    /// Issue #2542: the image area is from the fixed modules' end up to GLOBAL_BASE, and the measured table fills 384.1 MiB of its 958.2 MiB. An image
    /// that ends exactly at GLOBAL_BASE is packed after the table's end; one 64 KiB more stops the build, it is not placed past the link's global base.
    #[test]
    fn a_full_image_area_stops_the_build() {
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let end = table.last().map(|r| r.base + r.aligned_size).unwrap();
        let room = GLOBAL_BASE - end;
        let with_new = |size: u64| -> Vec<(String, u64)> {
            let mut images: Vec<(String, u64)> =
                table.iter().map(|r| (r.content_key.clone(), r.aligned_size)).collect();
            images.push(("effects.zz-full.zz_x64.dll".to_string(), size));
            images
        };
        assert_eq!(
            assign_bases(0xC1CF000, &table, &with_new(room)).unwrap().last(),
            Some(&end)
        );
        let err = assign_bases(0xC1CF000, &table, &with_new(room + ALIGN)).unwrap_err();
        assert!(err.contains("the image area is full"), "{err}");
    }

    /// Issue #2244 (PIN-03): every image of lift/plugins has a row of the table with its SizeOfImage (inputs/plugin-image-sizes.tsv, by SHA-256),
    /// so assigning the bases of the real plugins gives the table's bases and appends nothing. A new plugin is added with its row in the same change.
    #[test]
    fn every_plugin_image_is_recorded_in_the_bases_table() {
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let dlls = read_plugins_from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")).unwrap();
        let sizes_text = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let images = images(&dlls);
        let named: Vec<(String, u64)> = images
            .iter()
            .map(|g| {
                let lead = &dlls[g[0]];
                let line = sizes_text
                    .lines()
                    .find(|l| l.split('\t').next() == Some(lead.sha256.as_str()))
                    .unwrap_or_else(|| panic!("{}: no SizeOfImage row", lead.key));
                (lead.key.clone(), line.split('\t').nth(2).unwrap().parse().unwrap())
            })
            .collect();
        let bases = assign_bases(0xC1CF000, &table, &named).unwrap();
        for ((key, _), base) in named.iter().zip(&bases) {
            let row = table.iter().find(|r| &r.content_key == key).unwrap_or_else(|| {
                panic!("{key}: no row in {BASES_TABLE}; append the row of the build's plugin-bases.tsv")
            });
            assert_eq!(*base, row.base, "{key}");
        }
    }

    #[test]
    fn oggio_is_wired_as_a_shared_helper_with_its_pinned_base() {
        let guest = r"Shared\oggio_x64.dll";
        let dlls = read_plugins_from(plugins_dir()).unwrap();
        let helpers: Vec<_> = dlls.iter().filter(|d| d.guest.eq_ignore_ascii_case(guest)).collect();
        assert_eq!(helpers.len(), 1, "expected one plugin row for {guest}");
        let dll = helpers[0];
        assert_eq!(dll.guest, guest);
        assert_eq!(dll.key, "oggio.oggio_x64.dll");
        assert!(!dll.main, "{guest} must be a helper");
        let list = installer();
        let (size, sha) = &list[guest];
        assert_eq!((dll.size, &dll.sha256), (*size, sha));

        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let row = table
            .iter()
            .find(|r| r.content_key == dll.key)
            .expect("missing pinned base");
        assert_eq!(row.guest, guest);
        assert_eq!(row.base, 0x24010000);
    }

    /// Issue #2975 (PIN-03): the table a build writes is the next build's table. Its rows are the recorded ones as they were, and the row of a new
    /// image comes after them at the table's end; the next build, with that row, gives every image the base it had.
    #[test]
    fn the_table_a_build_writes_keeps_the_recorded_rows_and_appends_the_new_one() {
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let sizes_text = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let mut dlls = read_plugins_from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")).unwrap();
        let mut leads: Vec<usize> = images(&dlls).iter().map(|g| g[0]).collect();
        let mut sizes: Vec<u64> = leads
            .iter()
            .map(|&i| {
                let sha = dlls[i].sha256.as_str();
                let line = sizes_text
                    .lines()
                    .find(|l| l.split('\t').next() == Some(sha))
                    .unwrap_or_else(|| panic!("{}: no SizeOfImage row", dlls[i].key));
                line.split('\t').nth(2).unwrap().parse().unwrap()
            })
            .collect();
        let mut added = read_plugins_from(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/plugins")).unwrap();
        let new = added.remove(0);
        let new_key = new.key.clone();
        dlls.push(new);
        leads.push(dlls.len() - 1);
        sizes.push(0x10001);
        let named: Vec<(String, u64)> = leads
            .iter()
            .zip(&sizes)
            .map(|(&i, &size)| (dlls[i].key.clone(), size))
            .collect();
        let bases = assign_bases(0xC1CF000, &table, &named).unwrap();
        let written = parse_bases(&bases_text(&table, &dlls, &leads, &sizes, &bases)).unwrap();
        assert_eq!(written.len(), table.len() + 1);
        assert_eq!(&written[..table.len()], table.as_slice());
        assert_eq!(written.last().unwrap().content_key, new_key);
        assert_eq!(
            written.last().unwrap().base,
            table.last().map(|r| r.base + r.aligned_size).unwrap()
        );
        assert_eq!(assign_bases(0xC1CF000, &written, &named).unwrap(), bases);
    }

    /// Issue #2741: the closure of ILVideo_x64.dll (the 8 DLLs of Shared\ffmpeg\x64\ in inputs/installer-files.tsv) has its rows in
    /// inputs/plugin-image-sizes.tsv, each with the installer's SHA-256 and size, and a SizeOfImage above 0.
    #[test]
    fn the_ffmpeg_closure_has_its_image_sizes() {
        let text = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let rows: Vec<Vec<&str>> = text.lines().map(|l| l.split('\t').collect()).collect();
        let closure: Vec<(String, (u64, String))> = installer()
            .into_iter()
            .filter(|(g, _)| g.starts_with("Shared\\ffmpeg\\x64\\") && g.to_lowercase().ends_with(".dll"))
            .collect();
        assert_eq!(closure.len(), 8, "the closure of ILVideo_x64.dll is 8 DLLs");
        for (guest, (size, sha)) in &closure {
            let row = rows
                .iter()
                .find(|f| f[0] == sha.as_str())
                .unwrap_or_else(|| panic!("{guest}: no row in inputs/plugin-image-sizes.tsv"));
            assert_eq!(
                row[1].parse::<u64>().unwrap(),
                *size,
                "{guest}: the size is the installer's"
            );
            assert_eq!(row[3], guest.as_str(), "{guest}: the guest path is the installer's");
            assert!(row[2].parse::<u64>().unwrap() > 0, "{guest}: SizeOfImage");
        }
    }

    /// Issue #2649: the seven FFmpeg helpers of Shared\ffmpeg\x64\ (lift/plugins/ffmpeg, 補助, key ffmpeg.<file name>) are the installer's rows, with its
    /// SHA-256 and size. Each has its row of the bases table, at the 64 KiB aligned SizeOfImage. ILVideo_x64.dll is no row here (Issue #2195 adds it).
    #[test]
    fn the_ffmpeg_helpers_are_the_closure_rows_of_the_installer() {
        let dlls = parse_plugin("ffmpeg", include_str!("../../../plugins/ffmpeg/plugin.tsv")).unwrap();
        let list = installer();
        let closure: BTreeSet<String> = list
            .keys()
            .filter(|g| g.starts_with("Shared\\ffmpeg\\x64\\") && !g.ends_with("ILVideo_x64.dll"))
            .cloned()
            .collect();
        assert_eq!(closure.len(), 7);
        assert_eq!(dlls.iter().map(|d| d.guest.clone()).collect::<BTreeSet<_>>(), closure);
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let sizes_text = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let mut images = Vec::new();
        for d in &dlls {
            let (size, sha) = &list[&d.guest];
            let name = d.guest.strip_prefix("Shared\\ffmpeg\\x64\\").unwrap();
            assert_eq!(
                d.key,
                format!("ffmpeg.{name}"),
                "{}: the key is ffmpeg.<file name>",
                d.guest
            );
            assert_eq!(
                (d.size, &d.sha256),
                (*size, sha),
                "{}: the row is the installer's",
                d.key
            );
            assert!(
                !d.main && d.hook == Hook::None && d.args == ["--pdata"] && d.omit.is_empty(),
                "{}",
                d.key
            );
            let line = sizes_text
                .lines()
                .find(|l| l.split('\t').next() == Some(d.sha256.as_str()))
                .unwrap_or_else(|| panic!("{}: no SizeOfImage row", d.key));
            let image: u64 = line.split('\t').nth(2).unwrap().parse().unwrap();
            let row = table
                .iter()
                .find(|r| r.content_key == d.key)
                .unwrap_or_else(|| panic!("{}: no row in {BASES_TABLE}", d.key));
            assert_eq!(
                (row.aligned_size, row.guest.as_str()),
                (align_up(image, ALIGN), d.guest.as_str()),
                "{}",
                d.key
            );
            images.push((d, row.base));
        }
        let first = table
            .iter()
            .position(|row| row.content_key.starts_with("ffmpeg."))
            .unwrap();
        assert!(first > 0, "the FFmpeg block follows the existing bases");
        for pair in table[first - 1..first + dlls.len()].windows(2) {
            assert!(pair[1].content_key.starts_with("ffmpeg."));
            assert_eq!(pair[1].base, pair[0].base + pair[0].aligned_size);
        }

        // lazy-start.ts schedules these three generated paths after the first idle.
        let pack = pack_args(
            include_str!("../../../harness/web/pack.args"),
            &images,
            &dlls.iter().collect::<Vec<_>>(),
            &[],
            engine_args_max(),
        )
        .unwrap();
        for (d, base) in images {
            let stem = d.key.strip_suffix(".dll").unwrap();
            let wasm = format!("{stem}.{base:x}.wasm");
            let seed = format!("lift/out-idle1/inputs/install/Shared/ffmpeg/{}", d.key);
            assert!(pack.contains(&format!("\n--lazy-dll\n{stem}.{base:x}.dll\n")));
            assert!(pack.contains(&format!("\n--lazy-file\n{HOST_DIR}/{seed}=seed/{seed}\n")));
            assert!(pack.contains(&format!("\n--lazy-file\n{XMOD_DIR}/{wasm}={wasm}\n")));
        }
    }

    #[test]
    fn bad_rows_stop_the_plugins() {
        let good = "key\tguest\trole\tsha256\tsize\thook\targs\tomit\n";
        let row = |k: &str, role: &str, sha: &str, size: &str, hook: &str| {
            format!("{good}{k}\tPlugins\\Fruity\\Effects\\X\\X_x64.dll\t{role}\t{sha}\t{size}\t{hook}\t\t-\n")
        };
        let sha = "a".repeat(64);
        assert!(parse_plugin("x", &row("a.b", "本体", &sha, "10", "none")).is_ok());
        assert!(parse_plugin("x", &row("a.b", "主", &sha, "10", "none")).is_err());
        assert!(parse_plugin("x", &row("a.b", "本体", &sha, "0", "none")).is_err());
        assert!(parse_plugin("x", &row("a.b", "本体", &sha, "10", "rva:0x1,0x2")).is_err());
        assert!(parse_plugin("x", &row("a.b", "本体", &sha, "10", "maybe")).is_err());
        let twice = parse_plugin("x", &row("a.b", "本体", &sha, "10", "none")).unwrap();
        let mut both = twice.clone();
        both.extend(twice);
        assert!(validate(&both).is_err());
        assert!(validate(&parse_plugin("x", &row("A.b", "本体", &sha, "10", "none")).unwrap()).is_err());
        assert!(validate(&parse_plugin("x", &row("a.b", "本体", "XY", "10", "none")).unwrap()).is_err());
    }

    #[test]
    fn the_omit_column_is_rvas_or_a_dash_and_the_row_has_eight_fields() {
        let row = |omit: &str| {
            format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\na.b\tPlugins\\Fruity\\Effects\\X\\X_x64.dll\t本体\t{}\t10\tnone\t\t{omit}\n", "a".repeat(64))
        };
        assert_eq!(
            parse_plugin("x", &row("0x2c13a0,0x10")).unwrap()[0].omit,
            vec![0x2c13a0, 0x10]
        );
        assert!(parse_plugin("x", &row("-")).unwrap()[0].omit.is_empty());
        assert!(parse_plugin("x", &row("")).is_err());
        assert!(parse_plugin("x", &row("zz")).is_err());
        let seven = format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\na.b\tPlugins\\Fruity\\Effects\\X\\X_x64.dll\t本体\t{}\t10\tnone\t\n", "a".repeat(64));
        assert!(parse_plugin("x", &seven).is_err());
        let no_column = format!("key\tguest\trole\tsha256\tsize\thook\targs\na.b\tPlugins\\Fruity\\Effects\\X\\X_x64.dll\t本体\t{}\t10\tnone\t\t-\n", "a".repeat(64));
        assert!(parse_plugin("x", &no_column).is_err());
    }

    #[test]
    fn vas_text_formats_hex_list_or_dash() {
        assert_eq!(vas_text(&[0x2c13a0, 0x6ac13a0]), "0x2c13a0,0x6ac13a0");
        assert_eq!(vas_text(&[]), "-");
    }

    #[test]
    fn the_global_base_is_the_one_of_the_link() {
        let link = include_str!("../../../harness/web/link.rsp");
        assert!(
            link.lines().any(|l| l == format!("--global-base={GLOBAL_BASE}")),
            "link.rsp must have --global-base={GLOBAL_BASE}"
        );
        assert!(
            link.lines()
                .any(|l| l == format!("--initial-memory={}", GLOBAL_BASE + 128 * 1024 * 1024)),
            "link.rsp must have --initial-memory = GLOBAL_BASE + 128 MiB"
        );
    }

    /// Issue #3376: the built-in DLLs that the table does not have are the installer's DLL rows less Data, the first wave, the folders of
    /// inputs/vfx-deferred.tsv, the table's own DLLs and their aliases (the same SHA-256 as a table image, so they share its image). Each is packed
    /// after the table's end at its SizeOfImage (inputs/plugin-image-sizes.tsv, by SHA-256) aligned up, and the packed images end below GLOBAL_BASE.
    /// The list is read from the inputs, so no DLL is named here, and an exclusion list is not needed. The image area grows by 80 MiB at most.
    #[test]
    fn the_built_in_dlls_outside_the_table_fit_the_image_area() {
        const {
            assert!(
                GLOBAL_BASE <= 0x4800_0000 + 0x0500_0000,
                "the image area grows by 80 MiB at most"
            );
        }
        assert_eq!(GLOBAL_BASE % ALIGN, 0);
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let classes = installer_classes();
        let deferred = deferred_folders();
        let table_guests: BTreeSet<String> = table.iter().map(|r| r.guest.to_lowercase()).collect();
        let table_shas: BTreeSet<String> = classes
            .iter()
            .filter(|(g, _, _)| table_guests.contains(&g.to_lowercase()))
            .map(|(_, _, sha)| sha.clone())
            .collect();
        let sizes_text = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let mut seen = BTreeSet::new();
        let mut named: Vec<(String, u64)> = Vec::new();
        for (guest, _, sha) in &classes {
            let lower = guest.to_lowercase();
            if !lower.ends_with(".dll")
                || lower.split('\\').nth(4) == Some("data")
                || first_wave_folder(guest)
                || deferred.contains(&folder_of(guest).to_lowercase())
                || table_guests.contains(&lower)
                || table_shas.contains(sha)
                || !seen.insert(sha.clone())
            {
                continue;
            }
            let line = sizes_text
                .lines()
                .find(|l| l.split('\t').next() == Some(sha.as_str()))
                .unwrap_or_else(|| panic!("{guest}: no SizeOfImage row"));
            named.push((lower, line.split('\t').nth(2).unwrap().parse().unwrap()));
        }
        assert!(!named.is_empty());
        let end = table.last().map(|r| r.base + r.aligned_size).unwrap();
        let bases = assign_bases(0xC1CF000, &table, &named)
            .expect("the built-in DLLs outside the table fit the image area after the table's end");
        for (base, (key, size)) in bases.iter().zip(&named) {
            assert!(
                *base >= end && base + align_up(*size, ALIGN) <= GLOBAL_BASE,
                "{key} is outside the image area after the table's end"
            );
        }
    }

    /// Issue #1573: the rows of modules.tsv may be 512 (the realmod table, the cursor handles, the main's arrays). The VirtualQuery table (VQ_MAX_IMAGES) is
    /// checked by plugin_table_capacity.rs. The unwinder's image table (ss_seh.c) has no fixed bound: it grows with the mapped images (PIN-04; the growth
    /// itself is checked by seh_image_table_holds_more_images_than_the_former_fixed_bound in c_runtime_fixes.rs).
    #[test]
    fn the_row_limits_are_512_and_the_unwinder_table_has_no_fixed_bound() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
        for (path, needle) in LIMITS {
            assert_eq!(limit_of(&format!("{root}/{path}"), needle).unwrap(), 512, "{path}");
        }
        let seh = fs::read_to_string(format!("{root}/lift/runtime/ss_seh.c")).unwrap();
        assert!(
            !seh.contains("#define IMG_MAX"),
            "ss_seh.c must not bound the image table"
        );
    }

    /// Issue #1905: the --args value is split at its spaces into engine.args, and each argument is at most the manifest's maxLength. The DLL list of
    /// the plugins is the last argument: a list that ends at the limit is packed, one character over it is refused.
    #[test]
    fn an_engine_argument_up_to_the_manifest_limit_is_packed_and_one_character_over_is_refused() {
        let limit = engine_args_max();
        assert_eq!(limit, 16384);
        let d = balance();
        let base = 0x6a00000;
        let suffix = format!(":@/data/seed/{REALMODS_LIST}");
        let fixed = |len: usize| format!("--args\n/data/FLEngine_x64.dll {}\n", "x".repeat(len));
        let at_limit = limit - suffix.len();
        let pack = pack_args(&fixed(at_limit), &[(&d, base)], &[&d], &[], limit).unwrap();
        let value = pack.lines().nth(1).unwrap();
        assert!(value.ends_with(&suffix));
        assert_eq!(value.split_whitespace().last().unwrap().len(), limit);
        let err = pack_args(&fixed(at_limit + 1), &[(&d, base)], &[&d], &[], limit).unwrap_err();
        assert!(
            err.contains(&format!(
                "engine argument 1 is {} characters, over the {limit}",
                limit + 1
            )),
            "{err}"
        );
    }

    /// Issue #3048: the real modules of the images are the response file `@/data/seed/realmods.list`, one line each, not an inline list of the value. So
    /// 300 images (their inline list was over 16 KiB) pack, and the value holds only the reference.
    #[test]
    fn the_images_are_a_response_file_and_not_an_inline_list() {
        let limit = engine_args_max();
        let d = balance();
        let images: Vec<(&Dll, u64)> = (0..300).map(|i| (&d, 0x6000_0000 + i * ALIGN)).collect();
        let inline: usize = images
            .iter()
            .map(|(d, b)| format!(":/data/{}", d.rebased(*b)).len())
            .sum();
        assert!(inline > limit, "the inline list would be over the limit");
        let pack = pack_args("--args\n/data/FLEngine_x64.dll\n", &images, &[], &[], limit).unwrap();
        assert!(pack
            .lines()
            .nth(1)
            .unwrap()
            .ends_with(&format!(":@/data/seed/{REALMODS_LIST}")));
        let list = realmods_list(&images);
        assert_eq!(list.lines().count(), 300);
        assert_eq!(
            list.lines().next(),
            Some(format!("/data/{}", d.rebased(0x6000_0000)).as_str())
        );
        assert!(list.lines().all(|l| l.starts_with("/data/") && l.ends_with(".dll")));
        assert!(pack_args("--args\n/data/FLEngine_x64.dll\n", &[], &[], &[], limit)
            .unwrap()
            .lines()
            .all(|l| !l.contains(REALMODS_LIST)));
    }

    #[test]
    fn the_warm_host_cache_does_not_need_to_contain_new_builtins_and_a_folder_row_stays_on_the_extraction() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-builtin-cache");
        let _scratch = Scratch::new(root);
        let host = format!("{root}/host");
        let source = format!("{root}/host-extra/plugins");
        let guest = "Plugins\\Fruity\\Effects\\New Effect\\Engine_x64.dll";
        let mut d = balance();
        d.guest = guest.to_lowercase();
        d.key = "custom.new-effect.dll".into();
        d.sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into();
        d.size = 3;
        let mut other = balance();
        other.guest = "Shared\\other.dll".into();
        let prefixes = include_str!("../../../../ci/plugin-builtin-prefixes.txt");
        let none = BTreeSet::new();
        let (_, before) = split_builtin_dlls(&[other.clone()], &none, prefixes);
        let (cached, after) = split_builtin_dlls(&[d.clone(), other.clone()], &none, prefixes);
        assert_eq!(before, after, "a new built-in must not change host extraction");
        assert_eq!(cached, [d.clone()]);
        let folder: BTreeSet<String> = [balance().guest.to_lowercase()].into();
        let (folder_cached, folder_rest) = split_builtin_dlls(&[balance()], &folder, prefixes);
        assert!(folder_cached.is_empty(), "a folder's row is not a built-in row");
        assert_eq!(
            folder_rest,
            [balance()],
            "a folder's row stays on the installer's extraction, as in base"
        );

        let source_file = format!("{source}/{}", guest.replace('\\', "/"));
        fs::create_dir_all(Path::new(&source_file).parent().unwrap()).unwrap();
        fs::write(
            format!("{source}/MANIFEST.tsv"),
            format!("guest\tbytes\tsha256\n{guest}\t{}\t{}\n", d.size, d.sha256),
        )
        .unwrap();
        let dll = format!("{host}/{}", d.host_file());
        let seed = format!("{host}/{}", d.seed_file());
        assert!(stage_builtin_dlls(&cached, &host, &source).is_err(), "missing source");
        fs::write(&source_file, "bad").unwrap();
        assert!(stage_builtin_dlls(&cached, &host, &source)
            .unwrap_err()
            .contains("SHA-256"));
        assert!(!Path::new(&dll).exists() && !Path::new(&seed).exists());

        fs::write(&source_file, "abc").unwrap();
        stage_builtin_dlls(&cached, &host, &source).unwrap();
        assert_eq!(fs::read_to_string(&dll).unwrap(), "abc");
        assert_eq!(fs::read_to_string(&seed).unwrap(), "abc");
        fs::write(&dll, "stale image").unwrap();
        fs::write(&seed, "stale seed").unwrap();
        stage_builtin_dlls(&cached, &host, &source).unwrap();
        assert_eq!(fs::read_to_string(&dll).unwrap(), "abc");
        assert_eq!(fs::read_to_string(&seed).unwrap(), "abc");
    }

    /// Issue #3048 (B3-1): the built-in rows are the classes rows that need no hook at all (不要), that no folder names, that the fixed extraction
    /// does not have, and that are not deferred. A 既存 or 要 row is no built-in row: its hook is a reviewed line of a folder's plugin.tsv (ADR-018).
    /// Each row has its measured SizeOfImage and the PE32+ magic (0x20b), and no row carries a hook (L-141). The keys are the ones of
    /// tests/builtin_keys.txt, which spec/plugin-rows.test.mjs reads too.
    #[test]
    fn the_builtin_rows_are_the_classes_that_need_no_hook_at_all() {
        let folders = read_plugins_from(plugins_dir()).unwrap();
        let overridden: BTreeSet<String> = folders.iter().map(|d| d.guest.to_lowercase()).collect();
        let extracted =
            extracted_names(&read_text(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../ci/extract-dlls.tsv")).unwrap());
        let classes = include_str!("../../../../inputs/plugin-classes.tsv");
        let sizes = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let deferred = include_str!("../../../../inputs/vfx-deferred.tsv");
        let rows = builtin_rows(classes, deferred, sizes, &extracted, &overridden).unwrap();
        let (cached, extracted) = split_builtin_dlls(
            &rows,
            &overridden,
            include_str!("../../../../ci/plugin-builtin-prefixes.txt"),
        );
        assert_eq!(
            cached, rows,
            "every discovered DLL comes from the separate plugin cache"
        );
        assert!(extracted.is_empty(), "discovery must not affect host-v2 extraction");
        let got: Vec<&str> = rows.iter().map(|d| d.key.as_str()).collect();
        let expected: Vec<&str> = include_str!("../tests/builtin_keys.txt").lines().collect();
        assert_eq!(
            got, expected,
            "the built-in DLLs without a folder (spec/plugin-rows.test.mjs reads the same keys)"
        );
        for d in &rows {
            let class = classes
                .lines()
                .find(|l| l.split('\t').next() == Some(d.guest.as_str()))
                .unwrap();
            assert_eq!(
                class.split('\t').nth(7),
                Some("不要"),
                "{}: only a 不要 DLL is discovered (a 既存 or 要 DLL needs its own hook)",
                d.key
            );
            let size_row = sizes
                .lines()
                .find(|l| l.split('\t').next() == Some(d.sha256.as_str()))
                .unwrap();
            assert_eq!(
                size_row.split('\t').nth(4),
                Some("0x20b"),
                "{}: a PE32 image is no built-in row",
                d.key
            );
            assert!(!deferred.contains(&d.guest), "{}", d.key);
            assert!(d.args == ["--pdata".to_string()] && d.omit.is_empty(), "{}", d.key);
            assert!(
                !matches!(d.hook, Hook::Rva(_)),
                "{}: a built-in row carries no per-DLL hook (L-141)",
                d.key
            );
            assert_eq!(d.plugin, d.plugin.to_lowercase());
            assert!(d.key.ends_with(".dll") && !d.key.contains(' '), "{}", d.key);
        }
        assert!(rows.iter().all(|d| d.hook == Hook::None), "the 不要 rows have none");
        assert!(!rows.is_empty(), "the 不要 rows are discovered");
        let keys: BTreeSet<&str> = rows.iter().map(|d| d.key.as_str()).collect();
        assert_eq!(keys.len(), rows.len(), "the keys are unique");
    }

    /// Issue #3048: a folder's row of a guest path overrides the built-in row of that path. A 既存 or 要 DLL is left out (its hook is a reviewed
    /// plugin.tsv line, or a per-DLL patch that is not built in), with the whole folder of it, and so is every DLL of a folder that holds a PE32 image (the engine lifts PE32+ only, and the folder's 64-bit DLLs name the 32-bit one).
    #[test]
    fn a_folder_row_overrides_the_builtin_row_and_a_need_for_hooks_or_a_pe32_sibling_leaves_it_out() {
        let header = "パス\t大きさ\tSHA-256\t種別\t本体か補助か\texport 名\timport した DLL\thook の要否\tVFX\t備考\n";
        let row = |guest: &str, sha: &str, role: &str, need: &str| {
            format!("{guest}\t100\t{sha}\tEffects\t{role}\tCreatePlugInstance\tkernel32.dll\t{need}\tno\tnote\n")
        };
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        let classes = format!(
            "{header}{}{}{}{}{}{}{}{}",
            row("Plugins\\Fruity\\Effects\\Alpha\\Alpha_x64.dll", &a, "本体", "要"),
            row("Plugins\\Fruity\\Effects\\Beta\\Beta_x64.dll", &a, "本体", "既存"),
            row("Plugins\\Fruity\\Effects\\Gamma\\Gamma_x64.dll", &a, "補助", "不要"),
            row("Plugins\\Fruity\\Effects\\Delta\\Delta_x64.dll", &a, "本体", "要"),
            row("Plugins\\Fruity\\Effects\\Epsilon\\Epsilon_x64.dll", &a, "本体", "不要"),
            row(
                "Plugins\\Fruity\\Effects\\Epsilon\\Epsilon_helper.dll",
                &a,
                "補助",
                "既存"
            ),
            row("Plugins\\Fruity\\Effects\\Pair\\Pair_x64.dll", &a, "本体", "不要"),
            row("Plugins\\Fruity\\Effects\\Pair\\Pair_engine.dll", &b, "補助", "不要"),
        );
        let sizes =
            format!("sha256\tsize\tSizeOfImage\tguest\tmagic\n{a}\t100\t65536\tx\t0x20b\n{b}\t100\t65536\ty\t0x10b\n");
        let none = BTreeSet::new();
        let rows = builtin_rows(&classes, header, &sizes, &none, &none).unwrap();
        let got: Vec<(&str, Hook, bool)> = rows.iter().map(|d| (d.key.as_str(), d.hook.clone(), d.main)).collect();
        assert_eq!(
            got,
            [("effects.gamma.gamma_x64.dll", Hook::None, false)].to_vec(),
            "Alpha and Delta (要), Beta (既存), the Epsilon folder (a 既存 sibling) and the Pair folder (a PE32 sibling) are left out"
        );
        let gamma = "Plugins\\Fruity\\Effects\\Gamma\\Gamma_x64.dll".to_lowercase();
        let overridden: BTreeSet<String> = [gamma].into();
        let rows = builtin_rows(&classes, header, &sizes, &none, &overridden).unwrap();
        assert!(rows.is_empty(), "the folder's row replaces Gamma");
        let extracted: BTreeSet<String> = ["gamma_x64.dll".to_string()].into();
        let rows = builtin_rows(&classes, header, &sizes, &extracted, &none).unwrap();
        assert!(rows.is_empty(), "the fixed table extracts Gamma");
        let no_size = builtin_rows(&classes, header, header, &none, &none).unwrap_err();
        assert!(no_size.contains("no SizeOfImage row"), "{no_size}");
        let bad_need = classes.replace("\t既存\tno", "\t必要\tno");
        assert!(builtin_rows(&bad_need, header, &sizes, &none, &none)
            .unwrap_err()
            .contains("hook の要否"));
    }

    /// Issue #3048 (B3-1): the built-in images are assigned after the recorded table's end (inputs/plugin-bases.tsv), each at its 64 KiB boundary and
    /// without overlap, and the recorded images keep their bases. The images are those of read_plugins (the folders and the built-in rows), as
    /// generate reads them. Their sizes are the measured ones of inputs/plugin-image-sizes.tsv, which generate checks against the host files
    /// (check_host_sizes), so the sizes here are the ones generate assigns from. The real modules fit the image area (assign_bases) with the
    /// modules of modules.tsv under 512. The fixed end is the constant of the other assign_bases tests (0xC1CF000): generate computes it from the host
    /// files (FLEngine_x64.dll and the fixed modules), which a unit test does not have. assign_bases rejects a recorded base below it.
    #[test]
    fn the_images_of_the_folders_and_the_builtin_rows_get_their_bases_without_overlap() {
        let root = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
        let table = parse_bases(include_str!("../../../../inputs/plugin-bases.tsv")).unwrap();
        let sizes_text = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let dlls = plugin_rows_in(root).unwrap();
        let fixed_modules = fixed_rows(&root.join(FIXED_MODULES).to_string_lossy()).unwrap().len();
        let groups = images(&dlls);
        assert!(
            fixed_modules + groups.len() <= 512,
            "{} modules, the runtime holds 512",
            fixed_modules + groups.len()
        );
        let named: Vec<(String, u64)> = groups
            .iter()
            .map(|g| {
                let lead = &dlls[g[0]];
                let line = sizes_text
                    .lines()
                    .find(|l| l.split('\t').next() == Some(lead.sha256.as_str()))
                    .unwrap_or_else(|| panic!("{}: no SizeOfImage row", lead.key));
                (lead.key.clone(), line.split('\t').nth(2).unwrap().parse().unwrap())
            })
            .collect();
        let bases = assign_bases(0xC1CF000, &table, &named).unwrap();
        for ((key, _), base) in named.iter().zip(&bases) {
            if let Some(row) = table.iter().find(|r| &r.content_key == key) {
                assert_eq!(*base, row.base, "{key} moved");
            }
        }
        let mut placed: Vec<(u64, u64)> = named
            .iter()
            .zip(&bases)
            .map(|((_, size), base)| (*base, align_up(*size, ALIGN)))
            .collect();
        placed.sort();
        assert!(placed.iter().all(|(b, _)| b % ALIGN == 0));
        assert!(placed.windows(2).all(|w| w[0].0 + w[0].1 <= w[1].0), "no overlap");
        let added: Vec<&str> = named
            .iter()
            .map(|(k, _)| k.as_str())
            .filter(|k| !table.iter().any(|r| r.content_key == *k))
            .collect();
        assert!(!added.is_empty(), "the built-in rows are new images");
        assert!(added.windows(2).all(|w| w[0] < w[1]), "the new images are in key order");
    }

    /// Issue #3048: generate reads each image's SizeOfImage from its host file and checks it against inputs/plugin-image-sizes.tsv (the sizes this
    /// test takes from the table are then the host's). A host file of another size, or an image with no measured row, stops the build.
    #[test]
    fn a_host_file_has_the_measured_size_of_its_image() {
        let d = balance();
        let sha = d.sha256.clone();
        let dlls = vec![d];
        let leads = [0usize];
        let measured: BTreeMap<String, Measured> = [(
            sha.clone(),
            Measured {
                size_of_image: 0x20000,
                pe32_plus: true,
            },
        )]
        .into();
        assert!(check_host_sizes(&dlls, &leads, &[0x20000], &measured).is_ok());
        let err = check_host_sizes(&dlls, &leads, &[0x30000], &measured).unwrap_err();
        assert!(err.contains("measured 131072") && err.contains("is 196608"), "{err}");
        let none = BTreeMap::new();
        let err = check_host_sizes(&dlls, &leads, &[0x20000], &none).unwrap_err();
        assert!(err.contains("no SizeOfImage row") && err.contains(&sha), "{err}");
    }

    /// Issue #3048: one SHA-256 with two rows (the same file under two guests, as Wasp and Wasp XT) is measured once, when the measurement agrees. A
    /// different SizeOfImage or magic for the same SHA-256 stops the build: the host file would be checked against one of the two only.
    #[test]
    fn a_sha256_with_two_rows_needs_one_measurement() {
        let sha = "a".repeat(64);
        let head = "sha256\tsize\tSizeOfImage\tguest\tmagic\n";
        let same = format!("{head}{sha}\t1\t65536\tA\t0x20b\n{sha}\t1\t65536\tB\t0x20b\n");
        assert_eq!(
            measured_sizes(&same).unwrap().get(&sha),
            Some(&Measured {
                size_of_image: 65536,
                pe32_plus: true
            })
        );
        let differ = format!("{head}{sha}\t1\t65536\tA\t0x20b\n{sha}\t1\t131072\tB\t0x20b\n");
        let err = measured_sizes(&differ).unwrap_err();
        assert!(
            err.contains(&sha) && err.contains("65536") && err.contains("131072"),
            "{err}"
        );
        let magic = format!("{head}{sha}\t1\t65536\tA\t0x20b\n{sha}\t1\t65536\tB\t0x10b\n");
        assert!(measured_sizes(&magic).unwrap_err().contains("pe32_plus: false"));
        let unknown = format!("{head}{sha}\t1\t65536\tA\t0x14c\n");
        assert!(measured_sizes(&unknown).unwrap_err().contains("0x14c"));
        let pe32 = format!("{head}{sha}\t1\t65536\tA\t0x10b\n");
        assert!(!measured_sizes(&pe32).unwrap()[&sha].pe32_plus);
    }

    /// Issue #1559: the linear memory above GLOBAL_BASE after the welcome flows A to D is 1,778,057,216 B on the runner (1,773,600,768 B at the first idle), so
    /// the data and heap are at most 788,398,080 B. Issue #1573: with GLOBAL_BASE 0x48000000 the linear memory after the flows is 2,007,564,288 B, so they are at
    /// most 799,604,736 B. Issue #2244: the page reads the engine's addresses as unsigned up to 4 GiB (`>>> 0`, `>>> 2`: worker.ts, the
    /// wasm runtime, the OS pthread worker, sig-engine.ts), and the link's --max-memory is 4 GiB, so the end must stay below 4 GiB.
    #[test]
    fn start_up_the_measured_data_and_heap_end_below_4_gib() {
        const MEASURED_DATA_AND_HEAP: u64 = 799_604_736;
        const FOUR_GIB: u64 = 0x1_0000_0000;
        const {
            assert!(
                GLOBAL_BASE + MEASURED_DATA_AND_HEAP < FOUR_GIB,
                "GLOBAL_BASE + the measured data and heap is past 4 GiB, the linear memory's maximum (link.rsp --max-memory)"
            );
        }
    }

    /// A scratch folder of a test: it is removed before the test and when the test ends (also when it fails).
    struct Scratch(&'static str);

    impl Scratch {
        fn new(path: &'static str) -> Scratch {
            let _ = fs::remove_dir_all(path);
            Scratch(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.0);
        }
    }

    fn copy_dir(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.path().is_dir() {
                copy_dir(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), &target).unwrap();
            }
        }
    }

    const PLUGIN_HEADER: &str = "key\tguest\trole\tsha256\tsize\thook\targs\tomit\n";

    /// The second wave's folders as pm-work/tools/gen-wave-plugins.mjs writes them: the folder without its kind prefix (with the prefix when
    /// another folder has the same name), and the keys `<kind>.<folder>.<file>`. The table's folders are `<kind>-<folder>` with their keys
    /// `<kind>.<kind>-<folder>.<file>`, so the keys differ, and the guest paths are the same. A folder may be in the copy with only some of its DLLs
    /// (Issue #2099): the rows the copy does not have are appended to its plugin.tsv, and the rows it has keep their folder. The capacity test
    /// models the whole wave even when a plugin registers only its main DLL. Check by guest path rather than folder name because Patcher's two
    /// folders can share the name `patcher` in the copy (Issue #1659).
    fn write_wave_folders(table: &str, state: &str) {
        let copied: BTreeSet<String> = read_rows_from(state)
            .unwrap()
            .iter()
            .map(|d| d.guest.to_lowercase())
            .collect();
        let folders: Vec<String> = fs::read_dir(table)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        let name_of = |folder: &str| folder.split_once('-').unwrap().1.to_string();
        for folder in &folders {
            let kind = folder.split_once('-').unwrap().0;
            let text = fs::read_to_string(format!("{table}/{folder}/plugin.tsv")).unwrap();
            let rows = parse_plugin(folder, &text).unwrap();
            if rows.iter().all(|d| copied.contains(&d.guest.to_lowercase())) {
                continue;
            }
            let shared = folders.iter().filter(|f| name_of(f) == name_of(folder)).count() > 1;
            let dir = if shared { folder.clone() } else { name_of(folder) };
            let dest = format!("{state}/{dir}/plugin.tsv");
            let missing = gen_rows(kind, &dir, &text, |guest| !copied.contains(&guest.to_lowercase()));
            if Path::new(&format!("{state}/{dir}")).exists() {
                let mut existing = fs::read_to_string(&dest).unwrap();
                let existing_rows = parse_plugin(&dir, &existing).unwrap();
                assert!(
                    existing_rows
                        .iter()
                        .any(|d| rows.iter().any(|row| row.guest.eq_ignore_ascii_case(&d.guest))),
                    "{dest}: folder name collides with an unrelated plugin"
                );
                if !existing.ends_with('\n') {
                    existing.push('\n');
                }
                existing.push_str(&missing);
                fs::write(dest, existing).unwrap();
            } else {
                fs::create_dir(format!("{state}/{dir}")).unwrap();
                fs::write(dest, format!("{PLUGIN_HEADER}{missing}")).unwrap();
            }
        }
    }

    /// Issue #1659: Patcher's Effects and Generators DLLs as the one folder `patcher` (two rows, with the keys `effects.patcher.*` and
    /// `generators.patcher.*`), from the table's two folders `effects-patcher` and `generators-patcher`. A copy that has the folder already
    /// (lift/plugins/patcher, once #1659 lands) gets the same rows in its plugin.tsv.
    fn write_patcher_folder(table: &str, state: &str) {
        let mut tsv = PLUGIN_HEADER.to_string();
        for kind in ["effects", "generators"] {
            let text = fs::read_to_string(format!("{table}/{kind}-patcher/plugin.tsv")).unwrap();
            tsv.push_str(&gen_rows(kind, "patcher", &text, |_| true));
        }
        fs::create_dir_all(format!("{state}/patcher")).unwrap();
        fs::write(format!("{state}/patcher/plugin.tsv"), tsv).unwrap();
    }

    /// Issue #2099: a table folder with its main DLLs only, as a copy has it when the folder's helper is not in lift/plugins. The folder's plugin.tsv
    /// has the 本体 row, and write_wave_folders appends the 補助 row to it.
    fn write_main_rows_folder(table: &str, state: &str, folder: &str) {
        let text = fs::read_to_string(format!("{table}/{folder}/plugin.tsv")).unwrap();
        let mains: BTreeSet<String> = parse_plugin(folder, &text)
            .unwrap()
            .iter()
            .filter(|d| d.main)
            .map(|d| d.guest.to_lowercase())
            .collect();
        let (kind, dir) = folder.split_once('-').unwrap();
        fs::create_dir_all(format!("{state}/{dir}")).unwrap();
        let rows = gen_rows(kind, dir, &text, |guest| mains.contains(&guest.to_lowercase()));
        fs::write(format!("{state}/{dir}/plugin.tsv"), format!("{PLUGIN_HEADER}{rows}")).unwrap();
    }

    fn gen_rows(kind: &str, dir: &str, text: &str, include: impl Fn(&str) -> bool) -> String {
        let mut out = String::new();
        for line in text.lines().filter(|line| !line.starts_with('#')) {
            let Some((key, rest)) = line.split_once('\t') else {
                continue;
            };
            let guest = rest.split('\t').next().unwrap_or_default();
            if key == "key" || !include(guest) {
                continue;
            }
            let file: String = guest
                .rsplit('\\')
                .next()
                .unwrap_or_default()
                .to_lowercase()
                .chars()
                .map(|c| {
                    if matches!(c, 'a'..='z' | '0'..='9' | '.' | '_' | '-') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            out.push_str(&format!("{kind}.{dir}.{file}\t{rest}\n"));
        }
        out
    }

    /// The installer's DLL rows of inputs/plugin-classes.tsv: the guest path, the size and the SHA-256 (Issue #2243).
    fn installer_classes() -> Vec<(String, u64, String)> {
        include_str!("../../../../inputs/plugin-classes.tsv")
            .lines()
            .skip(1)
            .filter(|l| !l.is_empty())
            .map(|l| {
                let f: Vec<&str> = l.split('\t').collect();
                (f[0].to_string(), f[1].parse().unwrap(), f[2].to_string())
            })
            .collect()
    }

    /// The folders (lower case, the first four parts of the guest path) of inputs/vfx-deferred.tsv's DLLs: a folder with one of them is left out of
    /// the second wave whole, as wave2-plugins.mjs leaves it out (Issue #2243).
    fn deferred_folders() -> BTreeSet<String> {
        include_str!("../../../../inputs/vfx-deferred.tsv")
            .lines()
            .skip(1)
            .filter(|l| !l.is_empty())
            .map(|l| folder_of(l.split('\t').next().unwrap()).to_lowercase())
            .collect()
    }

    fn folder_of(guest: &str) -> String {
        guest.split('\\').take(4).collect::<Vec<&str>>().join("\\")
    }

    /// The second wave (Issue #1379, tools/plugin-layout/wave2-plugins.mjs; Issue #2243: the counts are not written here): the table's rows are the
    /// installer's Plugins\Fruity DLLs that are not Data, not the first wave's, and not in a folder of inputs/vfx-deferred.tsv, each with its
    /// installer size and SHA-256. With SizeOfImage (inputs/plugin-image-sizes.tsv, by SHA-256) they fit the image area: each base is 64 KiB aligned, after the one before
    /// it by that one's size, from the base after oggio's end (0xC1CF000) to below GLOBAL_BASE. A Plugins\Fruity folder that plugin-classes.tsv lists
    /// is in the table by itself, so its plugin.tsv adds no count. A row of lift/plugins that is neither in the table nor a first-wave folder still
    /// means that the table is out of date (second_wave_dlls): a DLL outside Plugins\Fruity needs the first wave's list (first_wave_folder) first.
    /// The wave's folders may be in lift/plugins already (Issue #1479): the test runs on a copy that has them, on a copy that has Patcher's
    /// folder `patcher` (Issue #1659) instead of the two table folders, on a copy that has Vintage Phaser's folder with its 本体 row only (Issue
    /// #2099: write_wave_folders appends the 補助 row), and on lift/plugins as it is.
    #[test]
    fn the_second_wave_fits_the_image_area() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-wave2-plugins");
        let _scratch = Scratch::new(root);
        let tool = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tools/plugin-layout/wave2-plugins.mjs"
        );
        let table = format!("{root}/table");
        assert!(Command::new("node")
            .args([tool, table.as_str()])
            .status()
            .expect("node")
            .success());
        let wave = read_rows_from(&table).unwrap();
        let classes = installer_classes();
        let deferred = deferred_folders();
        let wanted: BTreeSet<String> = classes
            .iter()
            .map(|(guest, _, _)| guest.to_lowercase())
            .filter(|g| {
                g.starts_with("plugins\\fruity\\")
                    && g.split('\\').nth(4) != Some("data")
                    && !first_wave_folder(g)
                    && !deferred.contains(&folder_of(g).to_lowercase())
            })
            .collect();
        let guests: BTreeSet<String> = wave.iter().map(|d| d.guest.to_lowercase()).collect();
        assert_eq!(
            guests, wanted,
            "the table's DLLs are the installer's, less the first wave's and inputs/vfx-deferred.tsv's"
        );
        for guest in [
            r"plugins\fruity\effects\tuner\tuner_x64.dll",
            r"plugins\fruity\effects\tuner\engine_x64.dll",
        ] {
            assert!(
                guests.contains(guest),
                "{guest}: Tuner's 本体 and helper are rows of the table (Issue #2764)"
            );
        }
        for d in &wave {
            let (_, size, sha) = classes
                .iter()
                .find(|(g, _, _)| g.eq_ignore_ascii_case(&d.guest))
                .unwrap();
            assert_eq!(
                (d.size, &d.sha256),
                (*size, sha),
                "{}: the row is the installer's",
                d.key
            );
        }
        let state = format!("{root}/state");
        copy_dir(
            Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")),
            Path::new(&state),
        );
        write_wave_folders(&table, &state);
        let patched = format!("{root}/patched");
        copy_dir(
            Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")),
            Path::new(&patched),
        );
        write_patcher_folder(&table, &patched);
        write_wave_folders(&table, &patched);
        let partial = format!("{root}/partial");
        copy_dir(
            Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")),
            Path::new(&partial),
        );
        write_main_rows_folder(&table, &partial, "effects-vintage-phaser");
        write_wave_folders(&table, &partial);
        let stale = format!("{root}/stale");
        fs::create_dir_all(format!("{stale}/old")).unwrap();
        fs::write(format!("{stale}/old/plugin.tsv"), format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.old.old_x64.dll\tPlugins\\Fruity\\Effects\\Old\\Old_x64.dll\t本体\t{}\t10\tnone\t\t-\n", "a".repeat(64))).unwrap();
        assert!(
            second_wave_dlls(&stale, &wave).unwrap_err().contains("out of date"),
            "a row that is neither in the table nor in the first wave's folders must stop the test"
        );
        let sizes_text = include_str!("../../../../inputs/plugin-image-sizes.tsv");
        let image_of = |d: &Dll| -> u64 {
            let line = sizes_text
                .lines()
                .find(|l| l.split('\t').next() == Some(d.sha256.as_str()))
                .unwrap_or_else(|| panic!("{}: no SizeOfImage row", d.key));
            line.split('\t').nth(2).unwrap().parse().unwrap()
        };
        let table_total: u64 = wave.iter().map(|d| align_up(image_of(d), ALIGN)).sum();
        for plugins in [
            state.as_str(),
            patched.as_str(),
            partial.as_str(),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins"),
        ] {
            let dlls = second_wave_dlls(plugins, &wave).unwrap();
            let first_wave_rows = wave_rows(plugins)
                .unwrap()
                .iter()
                .filter(|d| first_wave_folder(&d.guest))
                .count();
            assert_eq!(
                dlls.len(),
                wave.len() + first_wave_rows,
                "{plugins}: the table's DLLs and the first wave's rows of the copy, each once"
            );
            let sizes: Vec<u64> = dlls.iter().map(image_of).collect();
            let named: Vec<(String, u64)> = dlls.iter().map(|d| d.key.clone()).zip(sizes.iter().copied()).collect();
            let bases = assign_bases(0xC1CF000, &[], &named).expect("the images fit below GLOBAL_BASE");
            assert_eq!(bases[0], 0xC1D0000);
            assert!(bases.iter().all(|b| b % ALIGN == 0));
            for pair in bases.windows(2).zip(sizes.iter()) {
                assert!(
                    pair.0[1] >= pair.0[0] + align_up(*pair.1, ALIGN),
                    "the images at {:#x} and {:#x} overlap",
                    pair.0[0],
                    pair.0[1]
                );
            }
            assert!(*bases.last().unwrap() + align_up(*sizes.last().unwrap(), ALIGN) <= GLOBAL_BASE);
            let wave_total: u64 = dlls
                .iter()
                .filter(|d| !first_wave_folder(&d.guest) && !d.is_exe())
                .map(|d| align_up(image_of(d), ALIGN))
                .sum();
            assert_eq!(
                wave_total, table_total,
                "{plugins}: the wave's images are the table's, each once"
            );
        }
    }

    /// Issue #1838: a copy of lift/plugins with an external module's folder (a 本体 row `VST3\<file>.vst3`, as the external installers' rows are)
    /// gives the same second wave DLLs as the copy without it, and the same count.
    #[test]
    fn the_second_wave_skips_the_external_module_folders() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-wave2-external");
        let _scratch = Scratch::new(root);
        let tool = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tools/plugin-layout/wave2-plugins.mjs"
        );
        let table = format!("{root}/table");
        assert!(Command::new("node")
            .args([tool, table.as_str()])
            .status()
            .expect("node")
            .success());
        let wave = read_rows_from(&table).unwrap();
        let state = format!("{root}/state");
        copy_dir(Path::new(plugins_dir()), Path::new(&state));
        write_wave_folders(&table, &state);
        let without = second_wave_dlls(&state, &wave).unwrap();
        let sha = "8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a";
        fs::create_dir_all(format!("{state}/fresh-air")).unwrap();
        fs::write(
            format!("{state}/fresh-air/plugin.tsv"),
            format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.fresh-air.fresh-air.dll\tVST3\\Fresh Air.vst3\t本体\t{sha}\t3244032\tnone\t\t-\n"),
        )
        .unwrap();
        assert!(read_rows_from(&state).unwrap().iter().any(|d| d.is_external()));
        assert_eq!(second_wave_dlls(&state, &wave).unwrap(), without);
        assert_eq!(wave_rows(&state).unwrap().len(), without.len());
    }

    /// Issue #2649: the seven FFmpeg DLLs of Shared\ffmpeg\x64\ are the first wave's, and ILVideo_x64.dll is not (Issue #2195). A copy of lift/plugins
    /// with a folder `ffmpeg` of the seven rows, each with the installer's SHA-256 and size, passes the second wave's check and adds the seven DLLs. The copy
    /// is taken without lift/plugins's own folder `ffmpeg` (Issue #2649), so the count without it is the one before the rows.
    #[test]
    fn the_ffmpeg_dlls_are_the_first_waves() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-wave2-ffmpeg");
        let _scratch = Scratch::new(root);
        let tool = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tools/plugin-layout/wave2-plugins.mjs"
        );
        let table = format!("{root}/table");
        assert!(Command::new("node")
            .args([tool, table.as_str()])
            .status()
            .expect("node")
            .success());
        let wave = read_rows_from(&table).unwrap();
        let ffmpeg: Vec<(String, (u64, String))> = installer()
            .into_iter()
            .filter(|(g, _)| g.starts_with("Shared\\ffmpeg\\x64\\") && g.to_lowercase().ends_with(".dll"))
            .filter(|(g, _)| !g.ends_with("ILVideo_x64.dll"))
            .collect();
        assert_eq!(ffmpeg.len(), 7, "the FFmpeg closure's DLLs without ILVideo_x64.dll");
        for (guest, _) in &ffmpeg {
            assert!(first_wave_folder(guest), "{guest}: the first wave's");
        }
        assert!(!first_wave_folder(r"Shared\ffmpeg\x64\ILVideo_x64.dll"));
        let state = format!("{root}/state");
        copy_dir(Path::new(plugins_dir()), Path::new(&state));
        fs::remove_dir_all(format!("{state}/ffmpeg")).unwrap();
        write_wave_folders(&table, &state);
        let without = second_wave_dlls(&state, &wave).unwrap();
        let mut tsv = PLUGIN_HEADER.to_string();
        for (guest, (size, sha)) in &ffmpeg {
            let file = guest.rsplit('\\').next().unwrap().to_lowercase();
            tsv.push_str(&format!("ffmpeg.{file}\t{guest}\t補助\t{sha}\t{size}\tnone\t\t-\n"));
        }
        fs::create_dir_all(format!("{state}/ffmpeg")).unwrap();
        fs::write(format!("{state}/ffmpeg/plugin.tsv"), tsv).unwrap();
        let with = second_wave_dlls(&state, &wave).unwrap();
        assert_eq!(with.len(), without.len() + 7);
        assert_eq!(
            with.iter()
                .filter(|d| d.guest.starts_with("Shared\\ffmpeg\\x64\\"))
                .count(),
            7
        );
    }

    /// The rows of a plugins folder that the second wave counts: an external module's row (Issue #1838) is not a row of the table, and the table
    /// is not out of date for it, so it is left out.
    fn wave_rows(dir: &str) -> Result<Vec<Dll>, String> {
        Ok(read_rows_from(dir)?.into_iter().filter(|d| !d.is_external()).collect())
    }

    /// The DLLs of the second wave, from a plugins folder (lift/plugins, or a copy with the wave's folders) and the table's rows. A DLL is counted
    /// once, by its guest path: the folder's row is the one kept (its key is the realmod's name). A row of the folder that is neither in the
    /// table nor in the first wave's folders means that the table is out of date.
    fn second_wave_dlls(plugins: &str, table: &[Dll]) -> Result<Vec<Dll>, String> {
        let rows = wave_rows(plugins)?;
        let table_guests: BTreeSet<String> = table.iter().map(|d| d.guest.to_lowercase()).collect();
        if let Some(d) = rows
            .iter()
            .find(|d| !table_guests.contains(&d.guest.to_lowercase()) && !first_wave_folder(&d.guest))
        {
            return Err(format!(
                "{plugins}: {} ({}) is neither in the table nor in the first wave's folders: the table is out of date",
                d.key, d.guest
            ));
        }
        let folder_guests: BTreeSet<String> = rows.iter().map(|d| d.guest.to_lowercase()).collect();
        let mut dlls = rows;
        dlls.extend(
            table
                .iter()
                .filter(|d| !folder_guests.contains(&d.guest.to_lowercase()))
                .cloned(),
        );
        dlls.sort_by(|a, b| a.key.cmp(&b.key));
        validate(&dlls)?;
        Ok(dlls)
    }

    /// The first wave's folders (tools/plugin-layout/wave2-plugins.mjs, FIRST_WAVE): their DLLs are in lift/plugins, and not in the table.
    /// Reverb_x64.dll (Issue #1429, a helper of Sytrus in Shared) is in lift/plugins too, and not in the table. The Plugin Manager's .exe (Issue #1499)
    /// is in lift/plugins too, and not in the table. The Control Creator's .exe (Issue #1853) is too. LAMEenc_x64.dll (Issue #1512, the MP3 encoder) is too. SG_x64.dll (Issue #1826) is too. wavpackdll_x64.dll (Issue #2293) and elastique_x64.dll (Issue #2333) are too. oggio_x64.dll (Issue #2173) is too.
    /// Fruity Delay 3 (Issue #1694) is in lift/plugins and not in the table: its helper engine_x64.dll is VFX yes, so the table leaves the folder out.
    /// FL Studio Mobile Rack (Issue #2553) is too: its 本体 is a deferred DLL (inputs/vfx-deferred.tsv) that lift/plugins has, so the table leaves the folder out.
    /// FL Studio Mobile (Issue #2554) is too: its 本体 and 補助 are deferred DLLs (inputs/vfx-deferred.tsv) that lift/plugins has, so the table leaves the folder out.
    /// FLEX (Issue #2547) is too: its helpers engine_x64.dll and engineV2_x64.dll are deferred (opengl32.dll), so the table leaves the folder out.
    /// Fruity Slicer 2 (Issue #2971) is too: its helper engine_x64.dll is deferred (opengl32.dll), so the table leaves the folder out.
    /// The seven FFmpeg DLLs of Shared\ffmpeg\x64\ (Issue #2649: lift/plugins/ffmpeg has them, and the second wave's check stops without them) are too, except ILVideo_x64.dll, which #2195 registers when its synthesized module replaces it.
    fn first_wave_folder(guest: &str) -> bool {
        const FIRST_WAVE: &[&str] = &[
            r"Plugins\Fruity\Effects\Fruity Balance",
            r"Plugins\Fruity\Effects\Fruity Filter",
            r"Plugins\Fruity\Effects\Fruity Delay 2",
            r"Plugins\Fruity\Effects\Fruity Delay 3",
            r"Plugins\Fruity\Generators\Sytrus",
            r"Plugins\Fruity\Generators\FL Studio Mobile Rack",
            r"Plugins\Fruity\Generators\FL Studio Mobile",
            r"Plugins\Fruity\Generators\FLEX",
            r"Plugins\Fruity\Generators\Fruity Slicer 2",
            r"Shared\Reverb_x64.dll",
            r"System\Tools\Plugin Manager\PluginManager.exe",
            r"System\Tools\Control Creator\ControlCreator.exe",
            r"Shared\LAMEenc_x64.dll",
            r"Shared\elastique_x64.dll",
            r"Shared\oggio_x64.dll",
            r"Shared\wavpackdll_x64.dll",
            r"Shared\ILSvg_x64.dll",
            r"Shared\SG_x64.dll",
            r"Shared\ffmpeg\x64\avcodec-58.dll",
            r"Shared\ffmpeg\x64\avformat-58.dll",
            r"Shared\ffmpeg\x64\avutil-56.dll",
            r"Shared\ffmpeg\x64\swresample-3.dll",
            r"Shared\ffmpeg\x64\swscale-5.dll",
            r"Shared\ffmpeg\x64\avdevice-58.dll",
            r"Shared\ffmpeg\x64\avfilter-7.dll",
        ];
        let folder = guest.split('\\').take(4).collect::<Vec<&str>>().join("\\");
        FIRST_WAVE.iter().any(|f| f.eq_ignore_ascii_case(&folder))
    }

    #[test]
    fn a_pe_header_gives_its_base_and_size() {
        let mut data = vec![0u8; 0x200];
        data[0] = b'M';
        data[1] = b'Z';
        data[0x3c] = 0x80;
        data[0x80..0x84].copy_from_slice(b"PE\0\0");
        data[0x80 + 24..0x80 + 26].copy_from_slice(&0x20bu16.to_le_bytes());
        data[0x80 + 24 + 24..0x80 + 24 + 32].copy_from_slice(&0x6800000u64.to_le_bytes());
        data[0x80 + 24 + 56..0x80 + 24 + 60].copy_from_slice(&0x3a1000u32.to_le_bytes());
        assert_eq!(pe_image(&data).unwrap(), (0x6800000, 0x3a1000));
    }

    const BLUR_SHA: &str = "5840b4347a0fdbc0dfe37d2fc372a2d181ea00b1fed6c9073268b729ca225030";

    fn installer() -> BTreeMap<String, (u64, String)> {
        installer_list(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../inputs/installer-files.tsv"
        ))
        .unwrap()
    }

    fn plugins_dir() -> &'static str {
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../plugins")
    }

    /// The Data rows of the installer list (Issue #1478): one Edison file. Its seed row, its lazy file in pack.args, and the checks that refuse a wrong row.
    #[test]
    fn a_data_row_is_a_seed_row_and_a_lazy_file_of_its_host_file() {
        let head = "guest\tinstaller\tsha256\tsize\n";
        let guest = "Plugins\\Fruity\\Effects\\Edison\\Data\\Maps\\Blur - alt.fnv";
        let good = format!("{head}{guest}\t{guest}\t{BLUR_SHA}\t152\n");
        let data = parse_data("edison", &good).unwrap();
        validate_data(&data, &[], &installer()).unwrap();
        assert_eq!(data[0].seed_row(), format!("{GUEST_ROOT}{guest}\t@lazy-file:plugins/Plugins/Fruity/Effects/Edison/Data/Maps/Blur_-_alt.fnv\t{BLUR_SHA}"));
        let pack = pack_args("--args\nx\n", &[], &[], &data, engine_args_max()).unwrap();
        assert!(pack.ends_with("--lazy-file\nlift/out-app/host/plugins/Plugins/Fruity/Effects/Edison/Data/Maps/Blur_-_alt.fnv=seed/plugins/Plugins/Fruity/Effects/Edison/Data/Maps/Blur_-_alt.fnv\n"));
        let refused = |text: String| validate_data(&parse_data("edison", &text).unwrap(), &[], &installer()).is_err();
        assert!(
            refused(format!("{head}{guest}\t{guest}\t{}\t152\n", "a".repeat(64))),
            "a sha256 that the list does not have"
        );
        assert!(
            refused(format!("{head}{guest}\t{guest}\t{BLUR_SHA}\t153\n")),
            "a size that the list does not have"
        );
        assert!(
            refused(format!(
                "{head}{guest}\tPlugins\\Fruity\\Effects\\Edison\\Data\\Maps\\Other.fnv\t{BLUR_SHA}\t152\n"
            )),
            "an installer row that is not the guest path"
        );
        assert!(refused(format!("{head}Plugins\\Fruity\\Effects\\Edison\\Data\\Scripts\\Examples\\testdll_x64.dll\tPlugins\\Fruity\\Effects\\Edison\\Data\\Scripts\\Examples\\testdll_x64.dll\t{BLUR_SHA}\t152\n")), "a DLL");
        assert!(
            parse_data("edison", "guest\tinstaller\tsha256\n").is_err(),
            "a header of 3 columns"
        );
        assert!(
            parse_data("edison", &format!("{head}{guest}\t{guest}\t{BLUR_SHA}\t0\n")).is_err(),
            "a size of 0"
        );
        assert!(
            validate_data(&[data[0].clone(), data[0].clone()], &[], &installer()).is_err(),
            "a guest path listed twice"
        );
    }

    /// The Sytrus Data (109 files, lift/plugins/sytrus/data.tsv): the rows the shared seed table had (#1414), with the same host files and SHA-256s.
    /// The checks are on all the Data rows of lift/plugins; the counts are on Sytrus's rows, so another folder's data.tsv does not change them.
    #[test]
    fn the_sytrus_data_rows_are_the_ones_the_seed_table_had() {
        let dlls = read_plugins_from(plugins_dir()).unwrap();
        let all = read_data_from(plugins_dir()).unwrap();
        validate_data(&all, &dlls, &installer()).unwrap();
        let data: Vec<Data> = all.into_iter().filter(|d| d.plugin == "sytrus").collect();
        assert_eq!(data.len(), 109);
        assert_eq!(data.iter().map(|d| d.size).sum::<u64>(), 1_229_971);
        let default = data.iter().find(|d| d.guest.ends_with("\\Data\\Default.dat")).unwrap();
        assert_eq!(default.seed_row(), "C:\\Program Files\\Image-Line\\FL Studio 21\\Plugins\\Fruity\\Generators\\Sytrus\\Data\\Default.dat\t@lazy-file:plugins/Plugins/Fruity/Generators/Sytrus/Data/Default.dat\tadc5842c0d5d63c9dfa93e9ae3f9fb487f656eaafa3e79202ec61c519372430f");
    }

    fn data_row(guest: &str) -> Data {
        let (size, sha256) = installer()[guest].clone();
        Data {
            plugin: "flex".into(),
            guest: guest.into(),
            installer: guest.into(),
            sha256,
            size,
        }
    }

    /// Issue #2547: a Data row may be a file directly in its folder (the FLEX folder's files have no Data\ folder). It is still no DLL, no .exe, and
    /// no file deeper in the folder than its own Data.
    #[test]
    fn a_file_directly_in_a_plugin_folder_is_a_data_row() {
        let guest = "Plugins\\Fruity\\Generators\\FLEX\\cache.json";
        let row = data_row(guest);
        validate_data(std::slice::from_ref(&row), &[], &installer()).unwrap();
        assert_eq!(
            row.seed_row(),
            format!(
                "{GUEST_ROOT}{guest}\t@lazy-file:plugins/Plugins/Fruity/Generators/FLEX/cache.json\t{}",
                row.sha256
            )
        );
        let refused = |guest: &str| {
            let row = Data {
                plugin: "flex".into(),
                guest: guest.into(),
                installer: guest.into(),
                sha256: "a".repeat(64),
                size: 1,
            };
            validate_data(&[row], &[], &installer()).unwrap_err()
        };
        assert!(refused("Plugins\\Fruity\\Generators\\FLEX").contains("(the folder's own files)"));
        assert!(refused("Plugins\\Fruity\\Generators\\FLEX\\sub\\cache.json").contains("(the folder's own files)"));
        assert!(refused("Plugins\\Fruity\\Generators\\FLEX\\Tool.exe").contains("an .exe"));
        assert!(refused("Plugins\\Fruity\\Generators\\FLEX\\engine_x64.dll").contains("a DLL or an .exe"));
    }

    /// Issue #2547: the FLEX lazy table is the FLEX folder's 8 files, the default preset and the 4 initial pack files, each the installer's row
    /// (13 files, 7,381,931 B). A row of another folder, a DLL, or a row that the installer list does not have is refused.
    #[test]
    fn the_flex_lazy_table_is_the_thirteen_installer_files() {
        let rows = parse_data("flex", include_str!("../../../harness/seeds/flex-lazy-data.tsv")).unwrap();
        validate_flex_lazy(&rows, &installer()).unwrap();
        assert_eq!(rows.len(), 13);
        assert_eq!(
            rows.iter()
                .filter(|d| d.guest.starts_with("Plugins\\Fruity\\Generators\\FLEX\\"))
                .count(),
            8
        );
        assert_eq!(rows.iter().filter(|d| d.guest == "Data\\System\\FLEX.fst").count(), 1);
        assert_eq!(
            rows.iter()
                .filter(|d| d.guest.starts_with("Data\\Patches\\Packs\\FLEX\\Packs\\"))
                .count(),
            4
        );
        assert_eq!(rows.iter().map(|d| d.size).sum::<u64>(), 7_381_931);
        let refused = |guest: &str| {
            let row = data_row("Plugins\\Fruity\\Generators\\FLEX\\cache.json");
            let bad = Data {
                guest: guest.into(),
                installer: guest.into(),
                ..row
            };
            validate_flex_lazy(&[bad], &installer()).is_err()
        };
        assert!(refused("Plugins\\Fruity\\Generators\\FLEX\\engine_x64.dll"), "a DLL");
        assert!(
            refused("Plugins\\Fruity\\Generators\\Fruity Balance\\cache.json"),
            "another folder"
        );
        assert!(refused("Data\\System\\Other.fst"), "a file that is not the preset");
        assert!(
            refused("Plugins\\Fruity\\Generators\\FLEX\\a/../../x"),
            "a slash in the guest path"
        );
        assert!(validate_flex_lazy(&[data_row("Data\\System\\FLEX.fst")], &installer()).is_ok());
        let wrong_size = Data {
            size: 1,
            ..data_row("Data\\System\\FLEX.fst")
        };
        assert!(validate_flex_lazy(&[wrong_size], &installer())
            .unwrap_err()
            .contains("the installer list says 3555"));
    }

    /// Issue #2547: the served rows of the two tables are unique by guest path and by host file, as each table is alone.
    #[test]
    fn the_served_rows_of_both_tables_are_unique() {
        let fst = data_row("Data\\System\\FLEX.fst");
        assert!(check_served_unique(std::slice::from_ref(&fst)).is_ok());
        assert!(check_served_unique(&[fst.clone(), fst.clone()])
            .unwrap_err()
            .contains("served by two data rows"));
        let upper = Data {
            guest: "DATA\\SYSTEM\\flex.FST".into(),
            ..fst.clone()
        };
        assert!(check_served_unique(&[fst, upper]).is_err());
    }

    /// Issue #2547: the FLEX lazy rows are served (seed rows, pack.args' --lazy-file, and the staged file) only when lift/plugins has the FLEX plugin.
    #[test]
    fn the_flex_lazy_rows_are_served_only_with_the_flex_plugin() {
        let rows = vec![data_row("Data\\System\\FLEX.fst")];
        assert!(served_flex_rows(false, rows.clone()).is_empty());
        assert_eq!(served_flex_rows(true, rows.clone()), rows);
        let row = &rows[0];
        assert_eq!(
            row.seed_row(),
            format!(
                "{GUEST_ROOT}Data\\System\\FLEX.fst\t@lazy-file:plugins/Data/System/FLEX.fst\t{}",
                row.sha256
            )
        );
        let pack = pack_args("--args\nx\n", &[], &[], &rows, engine_args_max()).unwrap();
        assert!(pack.ends_with(
            "--lazy-file\nlift/out-app/host/plugins/Data/System/FLEX.fst=seed/plugins/Data/System/FLEX.fst\n"
        ));
    }

    /// Issue #2547: a FLEX lazy file is staged from host-extra's plugins folder or else its resources folder, and a file is copied only when its size
    /// and SHA-256 are the row's: a file of another installer stops the build and is not left in the host tree.
    #[test]
    fn a_flex_lazy_file_is_staged_from_host_extra_with_its_row_checked() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-flex-stage");
        let _scratch = Scratch::new(root);
        let (host, extra) = (format!("{root}/host"), format!("{root}/host-extra"));
        let write = |path: &str, bytes: &[u8]| {
            fs::create_dir_all(Path::new(path).parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        };
        let row = |guest: &str, size: u64, sha256: String| Data {
            plugin: "flex".into(),
            guest: guest.into(),
            installer: guest.into(),
            sha256,
            size,
        };
        let cache = "Plugins\\Fruity\\Generators\\FLEX\\cache.json";
        let cache_src = format!("{extra}/plugins/Plugins/Fruity/Generators/FLEX/cache.json");
        write(&cache_src, b"cache");
        let cache_row = row(cache, 5, crate::sha256_hex(&cache_src).unwrap());
        stage_lazy_file(&cache_row, &host, &extra).unwrap();
        let cache_dst = format!("{host}/plugins/Plugins/Fruity/Generators/FLEX/cache.json");
        assert_eq!(fs::read(&cache_dst).unwrap(), b"cache");

        let preset = "Data\\System\\FLEX.fst";
        write(&format!("{extra}/resources/Data/System/FLEX.fst"), b"preset");
        let preset_row = row(
            preset,
            6,
            crate::sha256_hex(&format!("{extra}/resources/Data/System/FLEX.fst")).unwrap(),
        );
        stage_lazy_file(&preset_row, &host, &extra).unwrap();
        assert_eq!(
            fs::read(format!("{host}/plugins/Data/System/FLEX.fst")).unwrap(),
            b"preset"
        );
        stage_lazy_file(&preset_row, &host, &extra).unwrap();

        let other = format!("{root}/host-other");
        let err = stage_lazy_file(&row(preset, 6, "b".repeat(64)), &other, &extra).unwrap_err();
        assert!(err.contains("the row of Data\\System\\FLEX.fst says 6 bytes"), "{err}");
        assert!(!Path::new(&format!("{other}/plugins/Data/System/FLEX.fst")).exists());
        let err = stage_lazy_file(&row(preset, 7, preset_row.sha256.clone()), &other, &extra).unwrap_err();
        assert!(err.contains("6 bytes"), "{err}");
        let missing = "Data\\Patches\\Packs\\FLEX\\Packs\\Core 808s.ini";
        let err = stage_lazy_file(&row(missing, 18, "c".repeat(64)), &other, &extra).unwrap_err();
        assert!(err.contains("not in"), "{err}");
    }

    /// The second wave's Data (Issue #1478): the files of the folders of tools/plugin-layout/wave2-plugins.mjs (plugin-classes.tsv's folders without a VFX DLL,
    /// and not the first wave's; the deferred folders of Issue #2243 have no Data), each one a non-DLL file of the folder's own Data. 551 files, 9,438,441 B
    /// (the drafts of the second wave say 551).
    fn wave2_data_tsv() -> String {
        let classes = include_str!("../../../../inputs/plugin-classes.tsv");
        let list = include_str!("../../../../inputs/installer-files.tsv");
        let first_wave = [
            "Plugins\\Fruity\\Effects\\Fruity Balance",
            "Plugins\\Fruity\\Effects\\Fruity Filter",
            "Plugins\\Fruity\\Effects\\Fruity Delay 2",
            "Plugins\\Fruity\\Generators\\Sytrus",
        ];
        let folder = |path: &str| path.split('\\').take(4).collect::<Vec<&str>>().join("\\");
        let vfx: BTreeSet<String> = classes
            .lines()
            .skip(1)
            .filter_map(|l| {
                let f: Vec<&str> = l.split('\t').collect();
                (f.get(8) == Some(&"yes")).then(|| folder(f[0]))
            })
            .collect();
        let mut out = String::from("guest\tinstaller\tsha256\tsize\n");
        for line in list
            .lines()
            .filter(|l| !l.starts_with('#') && !l.starts_with("guest\t"))
        {
            let f: Vec<&str> = line.split('\t').collect();
            let p: Vec<&str> = f[0].split('\\').collect();
            let own = p.len() >= 6
                && p[0] == "Plugins"
                && p[1] == "Fruity"
                && p[4] == "Data"
                && !f[0].to_lowercase().ends_with(".dll");
            if own && !vfx.contains(&folder(f[0])) && !first_wave.contains(&folder(f[0]).as_str()) {
                out.push_str(&format!("{}\t{}\t{}\t{}\n", f[0], f[0], f[2], f[1]));
            }
        }
        out
    }

    fn wave2_dlls(dir: &str) -> Vec<Dll> {
        let tool = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tools/plugin-layout/wave2-plugins.mjs"
        );
        let _ = fs::remove_dir_all(dir);
        assert!(Command::new("node").args([tool, dir]).status().expect("node").success());
        let wave = read_rows_from(dir);
        let _ = fs::remove_dir_all(dir);
        wave.unwrap()
    }

    /// The counts of the second wave with the Data (Issue #1478): the lazy files of the manifest, the file rows of the seed table (one stream each) and the seed rows
    /// fit the limits that the sources name (manifest.ts maxItems, ss_vfs.c LAZY_MAX_STREAMS, vfs_lazy.h VL_REG_MAX, vfs_seed.h VS_MAX_ENTRIES).
    /// A file that a folder's data.tsv of lift/plugins has (#1439, #1443) is counted once, by its guest path, as the DLLs are (second_wave_dlls).
    #[test]
    fn the_second_wave_with_its_data_fits_the_limits() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-wave2-data");
        let _ = fs::remove_dir_all(dir);
        fs::create_dir_all(format!("{dir}/wave2")).unwrap();
        fs::write(format!("{dir}/wave2/data.tsv"), wave2_data_tsv()).unwrap();
        let wave = read_data_from(dir);
        let _ = fs::remove_dir_all(dir);
        let wave = wave.unwrap();
        assert_eq!(wave.len(), 551);
        assert_eq!(wave.iter().map(|d| d.size).sum::<u64>(), 9_438_441);

        let dlls = second_wave_dlls(
            plugins_dir(),
            &wave2_dlls(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-wave2-count")),
        )
        .unwrap();
        validate(&dlls).unwrap();
        let mut data = read_data_from(plugins_dir()).unwrap();
        let folder_guests: BTreeSet<String> = data.iter().map(|d| d.guest.to_lowercase()).collect();
        data.extend(
            wave.into_iter()
                .filter(|d| !folder_guests.contains(&d.guest.to_lowercase())),
        );
        data.sort_by(|a, b| a.guest.cmp(&b.guest));
        validate_data(&data, &dlls, &installer()).unwrap();
        assert_eq!(data.len(), 660);

        let fixed_seed = read_text(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../harness/seeds/vfs-seed-idle1.tsv"
        ))
        .unwrap();
        let seed = seed_table(&fixed_seed, &dlls, &data);
        let plugins: BTreeSet<&str> = dlls.iter().map(|d| d.plugin.as_str()).collect();
        let plugin_rows = 5 * plugins.len();
        let rows: Vec<&str> = seed
            .lines()
            .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
            .collect();
        let seed_rows = rows.len() + plugin_rows;
        let file_rows = rows
            .iter()
            .filter(|l| {
                l.split('\t')
                    .nth(1)
                    .is_some_and(|h| h != "-" && !h.starts_with("@lazy:"))
            })
            .count()
            + plugin_rows;
        let pairs: Vec<(&Dll, u64)> = dlls.iter().map(|d| (d, 0u64)).collect();
        let fixed_pack = read_text(concat!(env!("CARGO_MANIFEST_DIR"), "/../../harness/web/pack.args")).unwrap();
        let every: Vec<&Dll> = dlls.iter().collect();
        let pack = pack_args(&fixed_pack, &pairs, &every, &data, engine_args_max()).unwrap();
        let lazy_items = pack
            .lines()
            .filter(|l| *l == "--lazy-dll" || *l == "--lazy-file")
            .count()
            + 1;

        let streams = limit_of(
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../runtime/ss_vfs.c"),
            "#define LAZY_MAX_STREAMS ",
        )
        .unwrap();
        let reg = limit_of(
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../harness/vfs_lazy.h"),
            "#define VL_REG_MAX ",
        )
        .unwrap();
        let entries = limit_of(
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../harness/vfs_seed.h"),
            "#define VS_MAX_ENTRIES ",
        )
        .unwrap();
        let items = limit_of(
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../../app/src/bundle/manifest.ts"),
            "lazy: { type: 'array', maxItems: ",
        )
        .unwrap();
        eprintln!("plugins: with the second wave's Data: lazy items {lazy_items} of {items}; seed rows {seed_rows} of {entries}; file rows {file_rows} of {} streams", streams.min(reg));
        assert!(
            file_rows <= streams.min(reg),
            "the file rows of the seed table are one stream each"
        );
        assert!(seed_rows <= entries, "the seed table's rows");
        assert!(lazy_items <= items, "the lazy files of the manifest");
    }

    /// Issue #1395: a seed file that is missing is copied from the host file of its row (a work tree made before the row); the host file's
    /// SHA-256 must be the row's; a seed file that is there is kept (its host file is not read).
    #[test]
    fn a_missing_seed_file_is_copied_from_the_host_file_of_its_row_and_a_seed_file_that_is_there_is_kept() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-seed-copies");
        let _scratch = Scratch::new(root);
        let sha_abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let text = format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\neffects.seedcopy.seedcopy_x64.dll\tPlugins\\Fruity\\Effects\\Seed Copy\\Seed Copy_x64.dll\t本体\t{sha_abc}\t3\tnone\t\t-\n");
        let dlls = parse_plugin("seed-copy", &text).unwrap();
        let d = &dlls[0];
        let tree = format!("{root}/{HOST_DIR}");
        let host = format!("{tree}/{}", d.host_file());
        let seed = format!("{tree}/{}", d.seed_file());
        fs::create_dir_all(Path::new(&host).parent().unwrap()).unwrap();
        fs::write(&host, "abc").unwrap();
        seed_copies(&tree, &dlls).unwrap();
        assert_eq!(fs::read_to_string(&seed).unwrap(), "abc");
        fs::write(&seed, "kept").unwrap();
        fs::write(&host, "xyz").unwrap();
        seed_copies(&tree, &dlls).unwrap();
        assert_eq!(
            fs::read_to_string(&seed).unwrap(),
            "kept",
            "a seed file that is there is not touched"
        );
        fs::remove_file(&seed).unwrap();
        let err = seed_copies(&tree, &dlls).unwrap_err();
        assert!(err.contains("SHA-256") && err.contains(d.key.as_str()), "{err}");
        assert!(
            !Path::new(&seed).exists(),
            "a host file with another SHA-256 is not copied"
        );
        let exe = parse_plugin("pm", &format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\npm.pluginmanager.dll\tSystem\\Tools\\Plugin Manager\\PluginManager.exe\t補助\t{sha_abc}\t3\tnone\t\t-\n")).unwrap();
        seed_copies(&tree, &exe).unwrap();
        assert!(
            !Path::new(&format!("{tree}/{}", exe[0].seed_file())).exists(),
            "an .exe has no seed row, so no seed file"
        );
    }

    /// Issue #2764: Tuner's helper engine_x64.dll is a 補助 row of its own (Issue #2546), so its file is read as any other row's: a helper that is not in
    /// the host tree stops the build (seed_copies reads the file's SHA-256 and fails), and the row is not left out.
    #[test]
    fn a_missing_helper_dll_of_tuner_stops_the_build() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-tuner-helper");
        let _scratch = Scratch::new(root);
        let helper: Vec<Dll> = read_plugins_from(plugins_dir())
            .unwrap()
            .into_iter()
            .filter(|d| d.plugin == "tuner" && !d.main)
            .collect();
        assert_eq!(helper.len(), 1);
        assert_eq!(helper[0].key, "effects.tuner.engine_x64.dll");
        let tree = format!("{root}/{HOST_DIR}");
        fs::create_dir_all(format!("{tree}/lift/out-plugins")).unwrap();
        let err = seed_copies(&tree, &helper).unwrap_err();
        assert!(err.contains("effects.tuner.engine_x64.dll"), "{err}");
    }

    /// Issue #1395 (the args of a plugin row): `--reloc-seeds` and `--rva-tables FILE` reach module_row_of and hyb_row, with the table's path as the row gives it (the repository root).
    #[test]
    fn the_rva_table_args_of_a_row_reach_module_and_hybrid() {
        let text = format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\nreal.lame.lame_x64.dll\tPlugins\\Fruity\\Effects\\Lame\\Lame_x64.dll\t本体\t{}\t10\tnone\t--pdata --reloc-seeds --rva-tables lift/plugins/lame/rva-tables.txt\t-\n", "a".repeat(64));
        let d = parse_plugin("lame", &text).unwrap().remove(0);
        let want = [
            "--pdata",
            "--reloc-seeds",
            "--rva-tables",
            "lift/plugins/lame/rva-tables.txt",
        ];
        assert_eq!(d.args, want);
        let row = module_row_of(&[&d], 0x6800000, None);
        assert!(
            row.contains("\t--pdata --reloc-seeds --rva-tables lift/plugins/lame/rva-tables.txt --extra-imports "),
            "{row}"
        );
        assert_eq!(
            hyb_row(&d, 0x6800000, None),
            format!(
                "{}\t{}\t--pdata --reloc-seeds --rva-tables lift/plugins/lame/rva-tables.txt",
                d.key,
                d.rebased(0x6800000)
            )
        );
    }

    #[test]
    fn build_fruity_fst_produces_valid_flhd_fldt_header() {
        let bytes = build_fruity_fst("Fruity Center", "Effects");
        assert_eq!(&bytes[..4], b"FLhd");
        assert_eq!(&bytes[4..8], &6u32.to_le_bytes());
        assert_eq!(&bytes[8..10], &0x0030u16.to_le_bytes());
        assert_eq!(&bytes[14..18], b"FLdt");
        let data_len = u32::from_le_bytes(bytes[18..22].try_into().unwrap()) as usize;
        assert_eq!(bytes.len(), 22 + data_len);
        // UTF-16LE "Fruity Center\0" must appear in FLdt payload.
        let mut needle = Vec::new();
        for u in "Fruity Center\0".encode_utf16() {
            needle.extend_from_slice(&u.to_le_bytes());
        }
        assert!(bytes[22..].windows(needle.len()).any(|w| w == needle.as_slice()));
    }

    /// Issue #1847: the preset carries the native plugin descriptor (EV_NEW_PLUGIN 212, 52 bytes) after its name; without it, loading the preset into
    /// a Mixer slot or a channel instantiates nothing. u32[2] is 2 (native Fruity); u32[4] is the flags of an effect (0x140) or a generator (0x51).
    #[test]
    fn build_fruity_fst_carries_the_native_plugin_descriptor_after_the_name() {
        for (category, flags) in [("Effects", 0x140u32), ("Generators", 0x51u32)] {
            let bytes = build_fruity_fst("Fruity Center", category);
            let name_at = bytes.iter().position(|&b| b == 0xc9).expect("the EV_PLUGIN_NAME event");
            let at = bytes
                .windows(2)
                .position(|w| w == [0xd4, 0x34])
                .expect("an EV_NEW_PLUGIN event of 52 bytes");
            assert!(name_at < at, "{category}: the descriptor follows the name");
            assert_eq!(bytes.len(), at + 2 + 52, "{category}: the descriptor is the last event");
            let d = &bytes[at + 2..];
            assert_eq!(&d[8..12], &2u32.to_le_bytes(), "{category}: a native Fruity plugin");
            assert_eq!(&d[16..20], &flags.to_le_bytes(), "{category}: the plugin's flags");
        }
    }

    /// Issue #2253: a built-in preset agrees with its Installed descriptor for each category: a generator's preset has the generator bit (0x10) and
    /// the file type 2 (a Channel Rack takes it), an effect's has neither and the file type 1 (a Mixer FX slot takes it).
    #[test]
    fn built_in_fst_flags_agree_with_the_installed_nfo_of_its_category() {
        for (category, is_gen) in [("Effects", false), ("Generators", true)] {
            let bytes = build_fruity_fst("Fruity Center", category);
            let at = bytes
                .windows(2)
                .position(|w| w == [0xd4, 0x34])
                .expect("an EV_NEW_PLUGIN event of 52 bytes");
            let flags = u32::from_le_bytes(bytes[at + 2 + 16..at + 2 + 20].try_into().unwrap());
            assert_eq!(flags & 0x10 != 0, is_gen, "{category}: the generator bit of the flags");
            let nfo = format_installed_nfo(
                "Fruity Center",
                category,
                "Fruity",
                "%FLPath%Plugins\\Fruity\\Fruity Center\\Fruity Center_x64.dll",
                1,
                "Image-Line",
                "Misc",
            );
            let file_type = if is_gen { 2 } else { 1 };
            assert!(
                nfo.contains(&format!("ps_file_type_0={file_type}\r\n")),
                "{category}: the file type"
            );
        }
    }

    /// Issue #1847: `Plugin database (simple)` of the resources extraction (`host_extra_dir`, CI) is indexed and its presets are staged under the host
    /// tree, so that the seed pack reads them; the host tree's own file is used when it has one.
    #[test]
    fn scan_simple_plugin_db_stages_the_presets_of_the_resources_extraction() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-simple-db");
        let _scratch = Scratch::new(root);
        let host = format!("{root}/host");
        let extra = format!("{root}/host-extra");
        let rel_dir = format!("{PLUGIN_DB_SIMPLE_DIR}/Effects/Delay reverb");
        let extra_dir = Path::new(&extra).join(&rel_dir);
        fs::create_dir_all(&extra_dir).unwrap();
        fs::write(extra_dir.join("Fruity Convolver.fst"), b"extra-fst").unwrap();
        fs::write(extra_dir.join("Fruity Convolver.nfo"), b"extra-nfo").unwrap();
        fs::write(extra_dir.join("Fruity Convolver.png"), b"extra-png").unwrap();
        fs::create_dir_all(Path::new(&host)).unwrap();
        let simple = scan_simple_plugin_db(&host, &extra).unwrap();
        let key = ("Effects".to_string(), "fruity convolver".to_string());
        let p = simple.get(&key).expect("a preset of the extraction is indexed");
        assert_eq!(p.stem, "Fruity Convolver");
        assert_eq!(p.subcategory, "Delay reverb");
        let staged = format!("{PLUGIN_DB_HOST}/{rel_dir}/Fruity Convolver");
        assert_eq!(p.fst_host, format!("{staged}.fst"));
        assert_eq!(fs::read(format!("{host}/{}", p.fst_host)).unwrap(), b"extra-fst");
        assert_eq!(p.nfo_host.as_deref(), Some(format!("{staged}.nfo").as_str()));
        assert_eq!(
            fs::read(format!("{host}/{}", p.nfo_host.as_deref().unwrap())).unwrap(),
            b"extra-nfo"
        );
        assert_eq!(p.png_host.as_deref(), Some(format!("{staged}.png").as_str()));

        let host_dir = Path::new(&host).join(&rel_dir);
        fs::create_dir_all(&host_dir).unwrap();
        fs::write(host_dir.join("Fruity Convolver.fst"), b"host-fst").unwrap();
        let simple = scan_simple_plugin_db(&host, &extra).unwrap();
        let p = simple.get(&key).unwrap();
        assert_eq!(p.fst_host, format!("{rel_dir}/Fruity Convolver.fst"));
        assert_eq!(fs::read(format!("{host}/{}", p.fst_host)).unwrap(), b"host-fst");
    }

    /// Issue #1847: `host_resource` uses the host tree's file when it has one (nothing is copied); otherwise it copies the extraction's file under
    /// PLUGIN_DB_HOST and returns that path relative to the host tree; when neither tree has the file, it returns None.
    #[test]
    fn host_resource_prefers_the_host_tree_and_stages_the_extraction_otherwise() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-host-resource");
        let _scratch = Scratch::new(root);
        let host = format!("{root}/host");
        let extra = format!("{root}/host-extra");
        let both = format!("{PLUGIN_DB_SIMPLE_DIR}/Generators/Synths/Fruity Both.nfo");
        let extra_only = format!("{PLUGIN_DB_SIMPLE_DIR}/Generators/Synths/Fruity Extra.nfo");
        let missing = format!("{PLUGIN_DB_SIMPLE_DIR}/Generators/Synths/Fruity Missing.nfo");
        let put = |base: &str, rel: &str, bytes: &[u8]| {
            let path = Path::new(base).join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        };
        put(&host, &both, b"host-nfo");
        put(&extra, &both, b"extra-nfo");
        put(&extra, &extra_only, b"extra-only");

        assert_eq!(
            host_resource(&both, &host, &extra).unwrap().as_deref(),
            Some(both.as_str())
        );
        assert_eq!(fs::read(Path::new(&host).join(&both)).unwrap(), b"host-nfo");
        assert!(!Path::new(&host).join(format!("{PLUGIN_DB_HOST}/{both}")).exists());

        let staged = format!("{PLUGIN_DB_HOST}/{extra_only}");
        assert_eq!(
            host_resource(&extra_only, &host, &extra).unwrap().as_deref(),
            Some(staged.as_str())
        );
        assert_eq!(fs::read(Path::new(&host).join(&staged)).unwrap(), b"extra-only");

        assert_eq!(host_resource(&missing, &host, &extra).unwrap(), None);
        assert!(!Path::new(&host).join(format!("{PLUGIN_DB_HOST}/{missing}")).exists());
    }

    #[test]
    fn format_installed_nfo_sets_fileversion_and_plugclass_for_fruity() {
        let fx = format_installed_nfo(
            "Fruity Balance",
            "Effects",
            "Fruity",
            "%FLPath%Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll",
            123456,
            "Image-Line",
            "Gain",
        );
        assert!(fx.contains("fileversion=2\r\n"));
        assert!(fx.contains("ps_presetfilename=%FLPluginDBPath%\\Installed\\Effects\\Fruity\\Fruity Balance.fst\r\n"));
        assert!(fx.contains("ps_file_plugclass_0=2\r\n"));
        assert!(fx.contains("ps_file_type_0=1\r\n"));
        assert!(fx.contains("ps_file_scanflags_0=1\r\n"));
        assert!(fx.contains("ps_file_size_0=123456\r\n"));
    }

    /// Issue #2949: a VST3 module's NFO is in the VST3 folder, with the plugin class 7 (effect) or 8 (generator) and the null class ID.
    #[test]
    fn format_installed_nfo_sets_the_vst3_plugin_class_and_the_null_class_id() {
        for (category, class) in [("Effects", "7"), ("Generators", "8")] {
            let nfo = format_installed_nfo(
                "OTT",
                category,
                "VST3",
                "C:\\Program Files\\Common Files\\VST3\\OTT.vst3",
                3244032,
                "",
                "",
            );
            assert!(
                nfo.contains(&format!(
                    "ps_presetfilename=%FLPluginDBPath%\\Installed\\{category}\\VST3\\OTT.fst\r\n"
                )),
                "{nfo}"
            );
            assert!(nfo.contains(&format!("ps_file_plugclass_0={class}\r\n")), "{nfo}");
            assert!(
                nfo.contains("ps_file_guid_0={00000000-0000-0000-0000-000000000000}\r\n"),
                "{nfo}"
            );
            assert!(
                nfo.contains("ps_file_filename_0=C:\\Program Files\\Common Files\\VST3\\OTT.vst3\r\n"),
                "{nfo}"
            );
        }
    }

    /// The events of an `.fst` file (after its `FLhd` header and the `FLdt` size): the event number and the payload, in order.
    fn fl_events(fst: &[u8]) -> Vec<(u8, Vec<u8>)> {
        assert_eq!(&fst[..4], b"FLhd");
        assert_eq!(&fst[14..18], b"FLdt");
        let size = u32::from_le_bytes(fst[18..22].try_into().unwrap()) as usize;
        let data = &fst[22..];
        assert_eq!(data.len(), size);
        let mut out = Vec::new();
        let mut at = 0;
        while at < data.len() {
            let id = data[at];
            at += 1;
            let len = match id {
                0..=63 => 1,
                64..=127 => 2,
                128..=191 => 4,
                _ => {
                    let (mut value, mut scale) = (0usize, 1usize);
                    loop {
                        let b = data[at];
                        at += 1;
                        value += (b & 0x7f) as usize * scale;
                        scale *= 128;
                        if b & 0x80 == 0 {
                            break;
                        }
                    }
                    value
                }
            };
            out.push((id, data[at..at + len].to_vec()));
            at += len;
        }
        out
    }

    /// The chunks of the Wrapper.Settings state (event 213): its version, then the tag and the payload of each chunk.
    fn wrapper_chunks(state: &[u8]) -> (u32, Vec<(u32, Vec<u8>)>) {
        let version = u32::from_le_bytes(state[..4].try_into().unwrap());
        let mut out = Vec::new();
        let mut at = 4;
        while at < state.len() {
            let tag = u32::from_le_bytes(state[at..at + 4].try_into().unwrap());
            let len = u64::from_le_bytes(state[at + 4..at + 12].try_into().unwrap()) as usize;
            out.push((tag, state[at + 12..at + 12 + len].to_vec()));
            at += 12 + len;
        }
        (version, out)
    }

    fn utf16_text(data: &[u8]) -> String {
        let units: Vec<u16> = data.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16(&units).unwrap()
    }

    /// Issue #2949: the external module's `.fst` is a Fruity Wrapper preset with the events of FL Studio's Plugin Manager, in their order, and
    /// its state names the module (version 8, the plugin class, the null class ID, the name and the guest path; no vendor when it is empty).
    #[test]
    fn build_vst3_wrapper_fst_writes_the_events_and_the_wrapper_state_of_the_module() {
        let guest = "C:\\Program Files\\Common Files\\VST3\\OTT.vst3";
        for (category, flags, class) in [("Effects", 0u32, 7u32), ("Generators", 0x10, 8)] {
            let fst = build_vst3_wrapper_fst("OTT", category, guest, "", GUID_NULL);
            assert_eq!(&fst[10..12], &2u16.to_le_bytes(), "the channels of FLhd");
            assert_eq!(&fst[12..14], &0x30u16.to_le_bytes(), "the PPQ of FLhd");
            let events = fl_events(&fst);
            let ids: Vec<u8> = events.iter().map(|(id, _)| *id).collect();
            assert_eq!(ids, [0xc7, 0x1c, 0xc9, 0xd4, 0xcb, 0xd5], "{category}");
            assert_eq!(events[0].1, b"21.0.0\0".to_vec());
            assert_eq!(events[1].1, vec![0x01]);
            assert_eq!(utf16_text(&events[2].1), "Fruity Wrapper\0");
            let descriptor = &events[3].1;
            assert_eq!(descriptor.len(), 52);
            assert_eq!(&descriptor[8..12], &2u32.to_le_bytes(), "u32[2] is PLUGIN_KIND_NATIVE");
            assert_eq!(
                &descriptor[16..20],
                &flags.to_le_bytes(),
                "u32[4] is the flags of {category}"
            );
            assert_eq!(utf16_text(&events[4].1), "OTT\0");
            let (version, chunks) = wrapper_chunks(&events[5].1);
            assert_eq!(version, 8);
            let tags: Vec<u32> = chunks.iter().map(|(tag, _)| *tag).collect();
            assert_eq!(
                tags,
                [0x02, 0x32, 0x34, 0x36, 0x37],
                "no vendor chunk when the vendor is empty"
            );
            assert_eq!(chunks[0].1.len(), 25);
            assert_eq!(chunks[0].1[9..13], 0x0050_7d08u32.to_le_bytes());
            assert_eq!(chunks[1].1[..4], class.to_le_bytes(), "the plugin class of {category}");
            assert_eq!(chunks[2].1, GUID_NULL.to_vec());
            assert_eq!(chunks[3].1, b"OTT".to_vec());
            assert_eq!(chunks[4].1, guest.as_bytes().to_vec());
        }
    }

    #[test]
    fn build_vst3_wrapper_fst_writes_the_vendor_when_there_is_one() {
        let fst = build_vst3_wrapper_fst("OTT", "Effects", "C:\\OTT.vst3", "Xfer Records", [7; 16]);
        let (_, chunks) = wrapper_chunks(&fl_events(&fst)[5].1);
        assert_eq!(chunks.last(), Some(&(0x38, b"Xfer Records".to_vec())));
        assert_eq!(chunks[2].1, vec![7; 16]);
    }

    /// Issue #2949: an external module is a Plugin database entry of its own: its category is that of its key, its name is its file's name
    /// without .vst3, and its entry is the VST3 format with the Windows guest path and no vendor.
    #[test]
    fn an_external_module_is_a_vst3_entry_of_its_key_s_category() {
        let sha = "8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a";
        let text = |key: &str| {
            format!("key\tguest\trole\tsha256\tsize\thook\targs\tomit\n{key}\tVST3\\OTT.vst3\t本体\t{sha}\t3244032\tnone\t\t-\n")
        };
        let fx = parse_plugin("ott", &text("effects.ott.ott.dll")).unwrap();
        validate(&fx).unwrap();
        assert_eq!(plugin_db_names(&fx).unwrap(), [("Effects", "OTT")]);
        let gen = parse_plugin("ott", &text("generators.ott.ott.dll")).unwrap();
        assert_eq!(plugin_db_names(&gen).unwrap(), [("Generators", "OTT")]);
        assert!(plugin_db_names(&parse_plugin("ott", &text("tools.ott.ott.dll")).unwrap()).is_err());
        let entries = collect_plugin_db_entries(&fx, HOST_DIR).unwrap();
        let vst3: Vec<(&str, &str, &str, &str, u64)> = entries
            .iter()
            .filter(|e| e.format == "VST3")
            .map(|e| {
                (
                    e.category.as_str(),
                    e.name.as_str(),
                    e.format,
                    e.guest_file.as_str(),
                    e.size,
                )
            })
            .collect();
        assert_eq!(
            vst3,
            [(
                "Effects",
                "OTT",
                "VST3",
                "C:\\Program Files\\Common Files\\VST3\\OTT.vst3",
                3244032
            )]
        );
    }

    #[test]
    fn scan_config_thumbnails_indexes_classic_effect_pngs_case_insensitively() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-config-thumbs");
        let _scratch = Scratch::new(root);
        let host = format!("{root}/host");
        let extra = format!("{root}/host-extra");
        // Absent directories -> empty map (no error).
        assert!(scan_config_thumbnails(&host, &extra).unwrap().is_empty());
        let host_dir = Path::new(&host).join(PLUGIN_DB_THUMBNAILS_DIR);
        let extra_dir = Path::new(&extra).join(PLUGIN_DB_THUMBNAILS_DIR);
        fs::create_dir_all(&host_dir).unwrap();
        fs::create_dir_all(&extra_dir).unwrap();
        fs::write(host_dir.join("Fruity Delay.png"), b"png-delay").unwrap();
        fs::write(extra_dir.join("Fruity 7 Band EQ.PNG"), b"png-eq").unwrap();
        fs::write(extra_dir.join("readme.txt"), b"ignore").unwrap();
        let thumbs = scan_config_thumbnails(&host, &extra).unwrap();
        assert_eq!(thumbs.len(), 2);
        assert_eq!(
            thumbs.get("fruity delay").and_then(|(r, _)| r.as_deref()),
            Some("resources/System/Config/Thumbnails/Fruity Delay.png")
        );
        let (eq_rel, eq_full) = thumbs.get("fruity 7 band eq").unwrap();
        assert!(eq_rel.is_none());
        assert!(eq_full.ends_with("resources/System/Config/Thumbnails/Fruity 7 Band EQ.PNG"));
        assert!(!thumbs.contains_key("readme"));
    }

    /// Issue #2624: the Fruity Favorites are the entries of `Plugin database (simple)` only. A lifted plugin that the Plugin database does not list
    /// (the Fruity Wrapper, Alpha) has no Favorite and no `Classic` folder, and a Favorite takes the official subcategory and file name
    /// (`Luxeverb` is `Effects\Delay reverb\LuxeVerb.fst`, `Soundfont Player` is `Generators\Misc\SoundFont Player.fst`). The Installed tree keeps
    /// every plugin, with no subcategory for an unlisted one.
    #[test]
    fn plugin_db_favorites_are_the_plugin_database_simple_entries() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-plugin-db-favorites");
        let _scratch = Scratch::new(root);
        let host = format!("{root}/host");
        let extra = format!("{root}/host-extra");
        let put = |rel: &str, bytes: &[u8]| {
            let path = Path::new(&host).join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        };
        put(
            &format!("{PLUGIN_DB_SIMPLE_DIR}/Effects/Delay reverb/LuxeVerb.fst"),
            b"luxe-fst",
        );
        put(
            &format!("{PLUGIN_DB_SIMPLE_DIR}/Effects/Delay reverb/LuxeVerb.nfo"),
            b"luxe-nfo",
        );
        put(
            &format!("{PLUGIN_DB_SIMPLE_DIR}/Effects/Delay reverb/LuxeVerb.png"),
            b"luxe-png",
        );
        put(
            &format!("{PLUGIN_DB_SIMPLE_DIR}/Generators/Synth classic/MiniSynth.fst"),
            b"mini-fst",
        );
        put(
            &format!("{PLUGIN_DB_SIMPLE_DIR}/Generators/Misc/SoundFont Player.fst"),
            b"soundfont-fst",
        );

        let main = |plugin: &str, key: &str, guest: &str, size: u64| {
            parse_plugin(
                plugin,
                &format!(
                    "key\tguest\trole\tsha256\tsize\thook\targs\tomit\n{key}\t{guest}\t本体\t{}\t{size}\tnone\t\t-\n",
                    "a".repeat(64)
                ),
            )
            .unwrap()
        };
        let mut dlls = main(
            "luxeverb",
            "effects.luxeverb.luxeverb_x64.dll",
            "Plugins\\Fruity\\Effects\\Luxeverb\\LuxeVerb_x64.dll",
            10,
        );
        dlls.extend(main(
            "wrapper-effect",
            "effects.fruity-wrapper.fruity_wrapper_x64.dll",
            "Plugins\\Fruity\\Effects\\Fruity Wrapper\\Fruity Wrapper_x64.dll",
            20,
        ));
        dlls.extend(main(
            "wrapper-generator",
            "generators.fruity-wrapper.fruity_wrapper_x64.dll",
            "Plugins\\Fruity\\Generators\\Fruity Wrapper\\Fruity Wrapper_x64.dll",
            30,
        ));
        dlls.extend(main(
            "minisynth",
            "generators.minisynth.minisynth_x64.dll",
            "Plugins\\Fruity\\Generators\\Minisynth\\Minisynth_x64.dll",
            40,
        ));
        dlls.extend(main(
            "soundfont",
            "generators.soundfont-player.soundfont_player_x64.dll",
            "Plugins\\Fruity\\Generators\\Soundfont Player\\SoundFont Player_x64.dll",
            45,
        ));
        dlls.extend(main(
            "generator-alpha",
            "generators.alpha.alpha_x64.dll",
            "Plugins\\Fruity\\Generators\\Alpha\\Alpha_x64.dll",
            50,
        ));
        validate(&dlls).unwrap();

        let rows = plugin_db_rows_in(&dlls, &host, &extra).unwrap();
        let guests: Vec<&str> = rows
            .iter()
            .map(|row| row.split('\t').next().unwrap().strip_prefix(PLUGIN_DB_ROOT).unwrap())
            .collect();
        assert!(guests.iter().all(|g| !g.contains("\\Classic\\")), "{guests:?}");
        let favorites: Vec<&str> = guests
            .iter()
            .copied()
            .filter(|g| g.starts_with("Effects\\") || g.starts_with("Generators\\"))
            .collect();
        assert_eq!(
            favorites,
            [
                "Effects\\Delay reverb\\LuxeVerb.fst",
                "Effects\\Delay reverb\\LuxeVerb.nfo",
                "Effects\\Delay reverb\\LuxeVerb.png",
                "Generators\\Synth classic\\MiniSynth.fst",
                "Generators\\Misc\\SoundFont Player.fst",
            ]
        );

        for installed in [
            "Installed\\Effects\\Fruity\\Fruity Wrapper.nfo",
            "Installed\\Effects\\Fruity\\Fruity Wrapper.fst",
            "Installed\\Generators\\Fruity\\Fruity Wrapper.nfo",
            "Installed\\Generators\\Fruity\\Fruity Wrapper.fst",
            "Installed\\Effects\\Fruity\\Luxeverb.fst",
        ] {
            assert!(guests.contains(&installed), "{installed}");
        }
        let wrapper = fs::read_to_string(format!(
            "{host}/{PLUGIN_DB_HOST}/Installed/Effects/Fruity/Fruity Wrapper.nfo"
        ))
        .unwrap();
        assert!(wrapper.contains("ps_file_category_0=\r\n"), "{wrapper}");
        let luxe =
            fs::read_to_string(format!("{host}/{PLUGIN_DB_HOST}/Installed/Effects/Fruity/Luxeverb.nfo")).unwrap();
        assert!(luxe.contains("ps_file_category_0=Delay reverb\r\n"), "{luxe}");
    }

    /// Issue #3206: an external VST3 module has a Favorite in the `Misc` folder of its category, which the Plugin database's list reads. The
    /// Favorite is the module's wrapper `.fst` and its Installed `.nfo`: the files of its Installed rows, which stay too.
    #[test]
    fn an_external_vst3_module_has_its_favorite_in_misc() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../.tmp-plugin-db-vst3-favorites");
        let _scratch = Scratch::new(root);
        let host = format!("{root}/host");
        let extra = format!("{root}/host-extra");
        let dlls = parse_plugin(
            "vital",
            &format!(
                "key\tguest\trole\tsha256\tsize\thook\targs\tomit\ngenerators.vital.vital.dll\tVST3\\Vital.vst3\t本体\t{}\t3244032\tnone\t\t-\n",
                "a".repeat(64)
            ),
        )
        .unwrap();
        validate(&dlls).unwrap();
        let rows = plugin_db_rows_in(&dlls, &host, &extra).unwrap();
        let host_of = |guest: &str| -> String {
            let prefix = format!("{PLUGIN_DB_ROOT}{guest}\t");
            let row = rows
                .iter()
                .find(|row| row.starts_with(&prefix))
                .unwrap_or_else(|| panic!("{guest}: {rows:?}"));
            row.split('\t').nth(1).unwrap().to_string()
        };
        let favorite_fst = host_of("Generators\\Misc\\Vital.fst");
        let favorite_nfo = host_of("Generators\\Misc\\Vital.nfo");
        assert_eq!(favorite_fst, host_of("Installed\\Generators\\VST3\\Vital.fst"));
        assert_eq!(favorite_nfo, host_of("Installed\\Generators\\VST3\\Vital.nfo"));
        assert_eq!(
            fs::read(Path::new(&host).join(&favorite_fst)).unwrap(),
            build_vst3_wrapper_fst("Vital", "Generators", &dlls[0].guest_path(), "", GUID_NULL)
        );
        let nfo = fs::read_to_string(Path::new(&host).join(&favorite_nfo)).unwrap();
        assert!(
            nfo.contains("ps_presetfilename=%FLPluginDBPath%\\Installed\\Generators\\VST3\\Vital.fst\r\n"),
            "{nfo}"
        );
        assert!(!rows
            .iter()
            .any(|row| row.starts_with(&format!("{PLUGIN_DB_ROOT}Effects\\"))));
    }
}
