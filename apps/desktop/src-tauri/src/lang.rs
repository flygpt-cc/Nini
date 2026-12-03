//! The shell's language: resolution, persistence, and the record shared with
//! the web console.
//!
//! One priority order, used by every native surface:
//!
//! 1. `NINI_LANG=zh|en` — an explicit override (CI, QA screenshots, a user who
//!    wants a language regardless of the machine).
//! 2. the last choice, stored in `<root>/desktop.json` under `lang`. `<root>` is
//!    `$NINI_HOME` (default `~/.nini`), so the record sits at
//!    `~/.nini/desktop.json` on a stock install. The start page and the console's
//!    own `中 / EN` toggle both write it, which is what makes "restart in the
//!    same language" true.
//! 3. the OS locale (`LC_ALL` / `LC_MESSAGES` / `LANG` / `LANGUAGE`, then
//!    `NSLocale` on macOS): `en*` → English, anything else → Chinese.
//! 4. Chinese (the product default).
//!
//! The console is a same-origin webview, so its choice lives in
//! `localStorage["nini.web.lang"]`. [`web_sync_script`] is injected before every
//! console page and does both directions: it reports the stored choice to the
//! shell at load (and on every later write) through `nini_desktop_lang_report`,
//! and it mirrors a native switch back into `localStorage` so a reload starts in
//! the shell's language. Nothing here reloads a live console.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::copy;
use crate::lang::Lang::{En, Zh};
use crate::state::AppState;

/// Shell preferences shared by the native surfaces and the start page.
pub const DESKTOP_FILE: &str = "desktop.json";
/// The key inside that file. Kept next to `desktop-settings.json` /
/// `desktop-recent.json` (both stay in the same root) but separate from them:
/// this file is also the place a future web → native preference lands.
pub const LANG_KEY: &str = "lang";
/// `apps/web/src/lib/i18n.ts` (`LANG_STORAGE_KEY`). Duplicated on purpose: the
/// Rust side must not depend on the web bundle, and both values are asserted by
/// the tests.
pub const WEB_LANG_KEY: &str = "nini.web.lang";
/// The event a native switch broadcasts to every window.
pub const LANG_EVENT: &str = "nini://lang";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Lang {
    Zh,
    En,
}

impl Lang {
    pub fn as_str(self) -> &'static str {
        match self {
            Zh => "zh",
            En => "en",
        }
    }

    /// `<html lang>` — `zh-CN` matches what the console writes.
    pub fn html_lang(self) -> &'static str {
        match self {
            Zh => "zh-CN",
            En => "en",
        }
    }

    /// A stored / IPC value: `zh`, `en`, `zh-CN`, `en-US`… Unknown → `None`
    /// (never silently "Chinese": a typo must not beat a valid later choice).
    pub fn parse(value: &str) -> Option<Self> {
        let head = head_tag(value)?;
        match head.as_str() {
            "zh" => Some(Zh),
            "en" => Some(En),
            _ => None,
        }
    }

    /// A system locale (`en_US.UTF-8`, `zh-Hans-CN`, `en`, `C`…).
    ///
    /// `en*` → English, `zh*` → Chinese, everything else → `None` so the caller
    /// falls back to the product default (`zh`) — the same result as the spec's
    /// "其余 → zh", but without pretending an unknown locale was a real choice.
    pub fn from_locale(tag: &str) -> Option<Self> {
        let head = head_tag(tag)?;
        match head.as_str() {
            "en" => Some(En),
            "zh" => Some(Zh),
            _ => None,
        }
    }
}

/// `en_US.UTF-8` → `en`, `zh-Hans-CN@mod` → `zh`, `` / `C` → `None`.
fn head_tag(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let head = value
        .split(['-', '_', '.', '@', ':'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if head.is_empty() || head == "c" || head == "posix" {
        return None;
    }
    Some(head)
}

/// Where the active language came from — shown in the tray tooltip / logs and
/// used by the injected script (an env override seeds the console instead of
/// accepting its stored value).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Env,
    Stored,
    System,
    Default,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Env => "env",
            Source::Stored => "stored",
            Source::System => "system",
            Source::Default => "default",
        }
    }

    /// The shell is authoritative (seeds the web) instead of following it.
    pub fn forces(self) -> bool {
        matches!(self, Source::Env)
    }
}

/// Pure resolution, so the priority order is one line of testable code.
pub fn resolve(env: Option<Lang>, stored: Option<Lang>, system: Option<Lang>) -> (Lang, Source) {
    match (env, stored, system) {
        (Some(lang), _, _) => (lang, Source::Env),
        (None, Some(lang), _) => (lang, Source::Stored),
        (None, None, Some(lang)) => (lang, Source::System),
        (None, None, None) => (Lang::Zh, Source::Default),
    }
}

/// `NINI_LANG`; a value we cannot parse is ignored (and logged once) instead of
/// shadowing a perfectly good stored choice.
pub fn env_lang() -> Option<Lang> {
    let raw = std::env::var("NINI_LANG").ok()?;
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    match Lang::parse(raw) {
        Some(lang) => Some(lang),
        None => {
            eprintln!("[nini-desktop] NINI_LANG={raw:?} 不是 zh|en，忽略");
            None
        }
    }
}

/// The first non-empty locale variable, else the macOS preferred language.
pub fn system_locale() -> Option<String> {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"] {
        if let Ok(value) = std::env::var(key) {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    os_locale()
}

#[cfg(target_os = "macos")]
fn os_locale() -> Option<String> {
    use objc2_foundation::NSLocale;
    // `preferredLanguages` is the UI language list (what the user reordered in
    // System Settings); `currentLocale` is the region, which is a worse signal
    // for "which language do I want the menus in".
    if let Some(first) = NSLocale::preferredLanguages().firstObject() {
        return Some(first.to_string());
    }
    Some(NSLocale::currentLocale().localeIdentifier().to_string())
}

#[cfg(not(target_os = "macos"))]
fn os_locale() -> Option<String> {
    None
}

/// `<root>/desktop.json`.
pub fn desktop_path(root: &Path) -> PathBuf {
    root.join(DESKTOP_FILE)
}

/// The `lang` value of `desktop.json`, if any (invalid JSON / missing key →
/// `None`; the file itself is never rewritten by a read).
pub fn stored_lang(path: &Path) -> Option<Lang> {
    let raw = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let lang = value.get(LANG_KEY)?.as_str()?;
    Lang::parse(lang)
}

/// Merge `lang` into `desktop.json`, preserving every other key (so a future
/// web-synced preference is not clobbered by a language switch).
pub fn write_lang(path: &Path, lang: Lang) -> Result<(), String> {
    let mut map: Map<String, Value> = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    map.insert(LANG_KEY.to_string(), Value::String(lang.as_str().to_string()));
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建 {}：{error}", parent.display()))?;
    }
    let body = serde_json::to_string_pretty(&Value::Object(map))
        .map_err(|error| format!("无法序列化语言设置：{error}"))?;
    std::fs::write(path, body + "\n")
        .map_err(|error| format!("无法写入 {}：{error}", path.display()))
}

/// The live language of one shell process.
#[derive(Clone, Debug)]
pub struct Language {
    lang: Lang,
    source: Source,
    path: PathBuf,
}

impl Language {
    /// Resolve for a root (`$NINI_HOME`): env → stored → OS → Chinese.
    pub fn load(root: &Path) -> Self {
        let path = desktop_path(root);
        let stored = stored_lang(&path);
        let system = system_locale().as_deref().and_then(Lang::from_locale);
        let (lang, source) = resolve(env_lang(), stored, system);
        eprintln!(
            "[nini-desktop] language={} (source={}, desktop.json={})",
            lang.as_str(),
            source.as_str(),
            path.display()
        );
        Self {
            lang,
            source,
            path,
        }
    }

    pub fn get(&self) -> Lang {
        self.lang
    }

    pub fn source(&self) -> Source {
        self.source
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Switch in memory and persist; the caller re-renders the native surfaces.
    pub fn set(&mut self, lang: Lang) -> Result<(), String> {
        self.lang = lang;
        self.source = Source::Stored;
        write_lang(&self.path, lang)
    }
}

// --------------------------------------------------------------- switching

/// Switch the whole shell: persist, rebuild the tray, retitle every window and
/// broadcast `nini://lang` (the console's injected script mirrors it into
/// `localStorage`; the start page applies it directly).
///
/// Called from the tray's 语言 submenu, the start page's `中 / EN` toggle and the
/// web console's top bar (through `nini_desktop_lang_report`), so all three
/// entry points share one code path.
pub fn apply(app: &AppHandle, lang: Lang) -> Result<Lang, String> {
    let state = app.state::<AppState>();
    let current = state.lang();
    if current == lang {
        return Ok(lang);
    }
    // Switch in memory first: a read-only `NINI_HOME` must not leave the menus
    // in one language and the record in another. The write error is reported
    // after every native surface has already been re-rendered.
    let mut write_error = None;
    match state.language.lock() {
        Ok(mut guard) => {
            if let Err(error) = guard.set(lang) {
                write_error = Some(error);
            }
        }
        Err(_) => write_error = Some("语言状态不可用".to_string()),
    }
    crate::tray::rebuild(app);
    crate::windows::retitle_all(app);
    let _ = app.emit(LANG_EVENT, serde_json::json!({ "lang": lang.as_str() }));
    eprintln!("[nini-desktop] language → {}", lang.as_str());
    match write_error {
        Some(error) => Err(error),
        None => Ok(lang),
    }
}

/// Snapshot for the IPC layer and the start page.
pub fn info(app: &AppHandle) -> Value {
    let state = app.state::<AppState>();
    let lang = state.lang();
    serde_json::json!({
        "lang": lang.as_str(),
        "htmlLang": lang.html_lang(),
        "source": state.lang_source().as_str(),
        "path": state.language_path().display().to_string(),
        // The menu copy in the current language, so a page can show what the
        // tray says without repeating the table.
        "menu": copy::menu_labels(lang),
    })
}

// ------------------------------------------------------------ web injection

/// Runs before any console page script.
///
/// * **native → web**: `localStorage["nini.web.lang"]` is seeded from the shell
///   on a first run or when `NINI_LANG` forces a language.
/// * **web → native**: a page that already has a stored choice reports it, and
///   every later write (`Storage.prototype.setItem` from the top-bar toggle, or
///   a `storage` event from another window) is reported to the shell.
/// * **native → web, live**: the `nini://lang` listener mirrors a tray / start
///   page switch into `localStorage`. The console re-renders on its next load;
///   it is deliberately *not* force-reloaded mid-turn.
pub fn web_sync_script(native: Lang, source: Source) -> String {
    format!(
        r#"(function () {{
  const KEY = '{key}';
  const NATIVE = '{native}';
  const FORCED = {forced};
  if (window.__NINI_LANG_SYNC__) return;
  window.__NINI_LANG_SYNC__ = true;
  const invoke =
    (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
    (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
  const isLang = (value) => value === 'zh' || value === 'en';
  const report = (lang) => {{
    if (!isLang(lang)) return;
    try {{ if (invoke) invoke('nini_desktop_lang_report', {{ lang: lang }}); }} catch (error) {{}}
  }};
  const read = () => {{
    try {{ const value = localStorage.getItem(KEY); return isLang(value) ? value : null; }} catch (error) {{ return null; }}
  }};
  const write = (lang) => {{ try {{ localStorage.setItem(KEY, lang); }} catch (error) {{}} }};
  const stored = read();
  if (FORCED) {{
    // `NINI_LANG` wins over a stored browser value: seed it so the console's
    // own resolver (which reads `localStorage` first) agrees with the menus.
    if (stored !== NATIVE) write(NATIVE);
  }} else if (stored === null) {{
    // First run: the shell's OS-locale answer becomes the console's default.
    write(NATIVE);
  }} else if (stored !== NATIVE) {{
    // The web console was switched last: the native surfaces follow it (this is
    // the "restart in the same language" path — no desktop.json entry needed).
    report(stored);
  }}
  try {{
    const raw = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {{
      raw.call(this, key, value);
      if (key === KEY) report(value);
    }};
  }} catch (error) {{}}
  try {{
    window.addEventListener('storage', (event) => {{
      if (event.key === KEY) report(event.newValue);
    }});
  }} catch (error) {{}}
  try {{
    if (window.__TAURI__ && window.__TAURI__.event) {{
      window.__TAURI__.event.listen('{event}', (event) => {{
        const lang = event && event.payload && event.payload.lang;
        // Only write when it would change something: the write itself is
        // reported back through the patched `setItem` above.
        if (isLang(lang) && read() !== lang) write(lang);
      }});
    }}
  }} catch (error) {{}}
}})();
"#,
        key = WEB_LANG_KEY,
        native = native.as_str(),
        forced = source.forces(),
        event = LANG_EVENT,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A unique empty directory under the system temp dir, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nini-lang-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|value| value.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(&path).expect("temp root");
            Self(path)
        }

        fn root(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn env_beats_stored_and_system() {
        assert_eq!(resolve(Some(En), Some(Zh), Some(Zh)), (En, Source::Env));
        assert_eq!(resolve(Some(Zh), Some(En), Some(En)), (Zh, Source::Env));
    }

    #[test]
    fn stored_beats_system() {
        assert_eq!(resolve(None, Some(En), Some(Zh)), (En, Source::Stored));
        assert_eq!(resolve(None, Some(Zh), Some(En)), (Zh, Source::Stored));
    }

    #[test]
    fn system_is_used_when_nothing_else_is_known() {
        assert_eq!(resolve(None, None, Some(En)), (En, Source::System));
        assert_eq!(resolve(None, None, Some(Zh)), (Zh, Source::System));
    }

    #[test]
    fn chinese_is_the_default() {
        assert_eq!(resolve(None, None, None), (Lang::Zh, Source::Default));
    }

    #[test]
    fn locales_map_the_documented_way() {
        assert_eq!(Lang::from_locale("en"), Some(En));
        assert_eq!(Lang::from_locale("en_US.UTF-8"), Some(En));
        assert_eq!(Lang::from_locale("EN-gb"), Some(En));
        assert_eq!(Lang::from_locale("zh_CN.UTF-8"), Some(Zh));
        assert_eq!(Lang::from_locale("zh-Hans-CN"), Some(Zh));
        // Unknown / C locales are "no signal" → the product default (zh).
        assert_eq!(Lang::from_locale("ja_JP.UTF-8"), None);
        assert_eq!(Lang::from_locale("C"), None);
        assert_eq!(Lang::from_locale("POSIX"), None);
        assert_eq!(Lang::from_locale("  "), None);
    }

    #[test]
    fn stored_values_are_parsed_strictly() {
        assert_eq!(Lang::parse("en"), Some(En));
        assert_eq!(Lang::parse(" zh "), Some(Zh));
        assert_eq!(Lang::parse("en-US"), Some(En));
        assert_eq!(Lang::parse("fr"), None);
        assert_eq!(Lang::parse(""), None);
    }

    #[test]
    fn desktop_json_round_trips_and_keeps_other_keys() {
        let temp = TempDir::new("store");
        let path = desktop_path(temp.root());
        assert_eq!(stored_lang(&path), None);

        write_lang(&path, En).unwrap();
        assert_eq!(stored_lang(&path), Some(En));

        // Another key written later (e.g. by a future sync) survives a switch.
        let mut value: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        value["theme"] = Value::String("dark".to_string());
        std::fs::write(&path, serde_json::to_string_pretty(&value).unwrap()).unwrap();

        write_lang(&path, Zh).unwrap();
        assert_eq!(stored_lang(&path), Some(Zh));
        let value: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(value["theme"], Value::String("dark".to_string()));
        assert_eq!(value["lang"], Value::String("zh".to_string()));
    }

    #[test]
    fn a_corrupted_desktop_json_does_not_break_a_switch() {
        let temp = TempDir::new("corrupt");
        let path = desktop_path(temp.root());
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(stored_lang(&path), None);
        write_lang(&path, En).unwrap();
        assert_eq!(stored_lang(&path), Some(En));
    }

    #[test]
    fn language_remembers_its_source_and_path() {
        let temp = TempDir::new("language");
        let mut language = Language::load(temp.root());
        assert_eq!(language.path(), desktop_path(temp.root()));
        language.set(En).unwrap();
        assert_eq!(language.get(), En);
        assert_eq!(language.source(), Source::Stored);
        // A fresh process reads the stored value back (no env in the test).
        let reloaded = Language::load(temp.root());
        if env_lang().is_none() && system_locale().is_none() {
            assert_eq!(reloaded.get(), En);
            assert_eq!(reloaded.source(), Source::Stored);
        }
    }

    #[test]
    fn the_web_key_matches_the_console() {
        // `apps/web/src/lib/i18n.ts` exports the same literal; a rename on either
        // side would silently split the two language stores.
        assert_eq!(WEB_LANG_KEY, "nini.web.lang");
    }

    #[test]
    fn the_injected_script_reports_and_mirrors() {
        let forced = web_sync_script(En, Source::Env);
        assert!(forced.contains("const KEY = 'nini.web.lang'"));
        assert!(forced.contains("const NATIVE = 'en'"));
        assert!(forced.contains("const FORCED = true"));
        assert!(forced.contains("nini_desktop_lang_report"));
        assert!(forced.contains("nini://lang"));

        let following = web_sync_script(Zh, Source::Stored);
        assert!(following.contains("const FORCED = false"));
        assert!(following.contains("const NATIVE = 'zh'"));
    }
}
