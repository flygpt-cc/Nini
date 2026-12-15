//! The native copy table: one row per user-visible string, Chinese + English.
//!
//! Everything the shell renders natively (tray menu, window titles, dialogs,
//! notification titles) comes from here, so "is this surface bilingual?" is a
//! table question instead of a grep through four modules. `{placeholders}` are
//! filled by the caller with `str::replace`.
//!
//! Rules enforced by the tests below:
//! * both languages exist for every key (no key silently falls back to Chinese);
//! * keys are unique;
//! * English carries no CJK (a half-translated item would otherwise look fine);
//! * the brand name `Nini` is never translated.

use serde_json::{Map, Value};

use crate::lang::Lang;

pub struct Entry {
    pub key: &'static str,
    pub zh: &'static str,
    pub en: &'static str,
}

pub const STRINGS: &[Entry] = &[
    // Tray: top-level actions.
    Entry { key: "tray.open", zh: "打开控制台", en: "Open console" },
    Entry { key: "tray.openProject", zh: "打开项目…", en: "Open project…" },
    Entry { key: "tray.connectRemote", zh: "连接远程…", en: "Connect to remote…" },
    Entry { key: "tray.recentRemote", zh: "最近的远程", en: "Recent remotes" },
    Entry { key: "tray.recentRemote.empty", zh: "（无）", en: "(none)" },
    Entry { key: "tray.recentRemote.paired", zh: "已配对", en: "Paired" },
    Entry { key: "tray.recentRemote.expired", zh: "已过期", en: "Expired" },
    Entry { key: "tray.newWindow", zh: "新建本机窗口", en: "New host window" },
    Entry { key: "tray.hostService", zh: "本机服务", en: "Host service" },
    Entry { key: "tray.startService", zh: "启动服务", en: "Start service" },
    Entry { key: "tray.stopService", zh: "停止 nini-service", en: "Stop nini-service" },
    Entry { key: "tray.restartService", zh: "重启服务", en: "Restart service" },
    Entry { key: "tray.openLogs", zh: "打开日志", en: "Open logs" },
    Entry { key: "tray.connectors", zh: "连接器…", en: "Connectors…" },
    Entry { key: "tray.importOpencode", zh: "导入 opencode…", en: "Import opencode…" },
    Entry { key: "tray.screen", zh: "屏幕预览…", en: "Screen preview…" },
    Entry { key: "tray.workspaces", zh: "工作区", en: "Workspaces" },
    Entry { key: "tray.wsNew", zh: "新建工作区…", en: "New workspace…" },
    Entry { key: "tray.wsEdit", zh: "编辑身份…", en: "Edit identity…" },
    Entry { key: "tray.connectLocal", zh: "重置并连接本地服务", en: "Reset and connect to the local service" },
    Entry { key: "tray.shortcut", zh: "全局快捷键 {shortcut}", en: "Global shortcut {shortcut}" },
    Entry { key: "tray.autostart", zh: "开机自启", en: "Launch at login" },
    Entry { key: "tray.language", zh: "语言", en: "Language" },
    Entry { key: "tray.language.zh", zh: "中文", en: "Chinese" },
    Entry { key: "tray.language.en", zh: "English", en: "English" },
    Entry { key: "tray.about", zh: "关于 Nini…", en: "About Nini…" },
    Entry { key: "tray.quit", zh: "退出 Nini", en: "Quit Nini" },

    // Service status line + tooltip.
    Entry { key: "status.running", zh: "● 运行中 :{port}", en: "● Running :{port}" },
    Entry { key: "status.authMismatch", zh: "◐ 运行中 :{port}（token 不匹配）", en: "◐ Running :{port} (token mismatch)" },
    Entry { key: "status.foreign", zh: "⚠ 端口 :{port} 被其他进程占用", en: "⚠ Port :{port} is used by another process" },
    Entry { key: "status.stopped", zh: "○ 未运行 :{port}", en: "○ Not running :{port}" },
    Entry { key: "status.noProject", zh: "○ 未选择项目", en: "○ No project selected" },
    Entry { key: "status.remote", zh: "远程模式 · 无本地服务", en: "Client mode · no local service" },
    Entry { key: "tooltip.app", zh: "Nini", en: "Nini" },
    Entry { key: "tooltip.noProject", zh: "Nini — 未选择项目", en: "Nini — No project selected" },
    Entry { key: "tooltip.status", zh: "Nini — {summary}", en: "Nini — {summary}" },

    // Window titles.
    Entry { key: "title.host", zh: "Nini — 主机", en: "Nini — Host" },
    Entry { key: "title.hostProject", zh: "Nini — 主机 · {name}", en: "Nini — Host · {name}" },
    Entry { key: "title.client", zh: "Nini — 远程", en: "Nini — Client" },
    Entry { key: "title.clientMachine", zh: "Nini — 远程 · {machine}", en: "Nini — Client · {machine}" },
    Entry { key: "title.start", zh: "Nini — 打开项目或连接远程", en: "Nini — Open a project or connect" },
    Entry { key: "title.identity", zh: "Nini — 工作区与身份", en: "Nini — Workspaces & identity" },
    Entry { key: "title.connectors", zh: "Nini — 连接器", en: "Nini — Connectors" },
    Entry { key: "title.import", zh: "Nini — 导入 opencode", en: "Nini — Import opencode" },
    Entry { key: "title.screen", zh: "Nini — 屏幕预览", en: "Nini — Screen preview" },

    // Native dialogs.
    Entry { key: "dialog.chooseProject", zh: "选择项目目录", en: "Choose a project folder" },
    Entry { key: "dialog.chooseHostProject", zh: "选择本机项目", en: "Choose a local project" },
    Entry { key: "dialog.cancel", zh: "取消", en: "Cancel" },
    Entry { key: "dialog.pairingRemoveTitle", zh: "删除配对", en: "Remove pairing" },
    Entry {
        key: "dialog.pairingRemoveBody",
        zh: "删除后，「{machine}」需要重新配对（新的配对码）。",
        en: "After removal, “{machine}” needs a new pairing code.",
    },
    Entry { key: "dialog.pairingRemoveOk", zh: "删除", en: "Remove" },

    // Notification titles + bodies for the tray actions.
    Entry { key: "error.switchWorkspace", zh: "切换工作区失败", en: "Could not switch workspace" },
    Entry { key: "error.openProject", zh: "打开项目失败", en: "Could not open the project" },
    Entry { key: "error.openLogs", zh: "打开日志失败", en: "Could not open the logs" },
    Entry { key: "error.serviceAction", zh: "服务操作失败", en: "Service action failed" },
    Entry { key: "error.shortcut", zh: "无法注册全局快捷键", en: "Could not register the global shortcut" },
    Entry { key: "error.autostart", zh: "切换开机自启失败", en: "Could not toggle launch at login" },
    Entry { key: "error.connectLocal", zh: "无法连接本地服务", en: "Could not connect to the local service" },
    Entry { key: "error.clientNoLocal", zh: "这是远程客户端窗口，不控制本机服务。", en: "This is a remote client window; it does not control the local service." },
    Entry { key: "error.noProject", zh: "还没有选择项目，先在窗口里选择项目目录。", en: "No project yet — choose a project folder in the window first." },
    Entry { key: "error.missingToken", zh: "缺少 {path}。先启动服务（托盘 → 本机服务 → 启动服务）。", en: "Missing {path}. Start the service first (tray → Host service → Start service)." },
    Entry { key: "error.injectLocal", zh: "注入本地连接失败", en: "Could not inject the local connection" },
    Entry { key: "error.openHostWindow", zh: "无法打开项目窗口", en: "Could not open the project window" },
    Entry { key: "error.startService", zh: "无法启动 nini-service", en: "Could not start nini-service" },
    Entry { key: "error.serviceUnavailable", zh: "本地服务不可用", en: "The local service is unavailable" },
    Entry { key: "error.openWindow", zh: "无法打开窗口", en: "Could not open the window" },
    Entry { key: "error.openStart", zh: "无法打开启动页", en: "Could not open the start screen" },
    Entry { key: "error.openIdentity", zh: "无法打开编辑窗口", en: "Could not open the editor window" },
    Entry { key: "error.openConnectors", zh: "无法打开连接器窗口", en: "Could not open the connectors window" },
    Entry { key: "error.openImport", zh: "无法打开导入窗口", en: "Could not open the import window" },
    Entry { key: "error.openScreen", zh: "无法打开屏幕预览窗口", en: "Could not open the screen preview window" },
    Entry { key: "error.openClient", zh: "无法打开远程窗口", en: "Could not open the remote window" },
    Entry { key: "error.openHostProject", zh: "无法打开本机项目", en: "Could not open the local project" },
    Entry { key: "error.stopService", zh: "停止服务失败", en: "Could not stop the service" },
    Entry { key: "error.injectMissingToken", zh: "缺少 {path}（工作区服务还没启动过）", en: "Missing {path} (this workspace's service has never started)" },
    Entry { key: "error.saveLang", zh: "无法保存语言设置", en: "Could not save the language setting" },

    // macOS notification banners (event stream → user).
    Entry { key: "notify.approval.title", zh: "Nini 需要你审批", en: "Nini needs your approval" },
    Entry { key: "notify.approval.body", zh: "工具：{tool}", en: "Tool: {tool}" },
    Entry { key: "notify.turn.title", zh: "回合完成", en: "Turn finished" },
    Entry { key: "notify.turn.body", zh: "Nini 已完成一个回合，点击回到控制台。", en: "Nini finished a turn. Click to return to the console." },
    // Shown once, the first time the last window is hidden to the tray.
    Entry { key: "notify.hiddenToTray.title", zh: "Nini 仍在后台运行", en: "Nini is still running" },
    Entry {
        key: "notify.hiddenToTray.body",
        zh: "Nini 仍在后台运行，nini-service 未停止。要停服务请用托盘菜单「本机服务 → 停止 nini-service」。",
        en: "Nini keeps running in the background; nini-service was not stopped. To stop it, use the tray: Host service → Stop nini-service.",
    },

    // About panel (tray → 关于 / About).
    Entry { key: "about.title", zh: "关于 Nini", en: "About Nini" },
    Entry {
        key: "about.body",
        zh: "Nini 桌面版 {version}\nAgent 留在你的机器上，会话跟着你走。\n语言：中文 · 可在托盘「语言」里切换。",
        en: "Nini desktop {version}\nYour agent stays on your machine. The session goes with you.\nLanguage: English · switch it in the tray under Language.",
    },
];

/// Look up one row. A missing key returns the key itself (visible in review)
/// instead of silently rendering Chinese in an English menu.
pub fn tr(lang: Lang, key: &'static str) -> &'static str {
    match STRINGS.iter().find(|entry| entry.key == key) {
        Some(entry) => match lang {
            Lang::Zh => entry.zh,
            Lang::En => entry.en,
        },
        None => key,
    }
}

/// Fill `{name}` style placeholders (unknown ones stay visible).
pub fn fill(template: &str, pairs: &[(&str, &str)]) -> String {
    let mut text = template.to_string();
    for (name, value) in pairs {
        text = text.replace(&format!("{{{name}}}"), value);
    }
    text
}

/// Shorthand: `copy::text(lang, "tray.open", &[])`.
pub fn text(lang: Lang, key: &'static str, pairs: &[(&str, &str)]) -> String {
    fill(tr(lang, key), pairs)
}

/// The menu copy as JSON, for the start page (`nini_desktop_lang`).
pub fn menu_labels(lang: Lang) -> Value {
    const MENU_KEYS: &[&str] = &[
        "tray.open",
        "tray.openProject",
        "tray.connectRemote",
        "tray.recentRemote",
        "tray.newWindow",
        "tray.hostService",
        "tray.connectors",
        "tray.importOpencode",
        "tray.screen",
        "tray.workspaces",
        "tray.connectLocal",
        "tray.autostart",
        "tray.quit",
        "tray.language",
        "tray.about",
    ];
    let mut object = Map::new();
    for key in MENU_KEYS {
        object.insert((*key).to_string(), Value::String(tr(lang, key).to_string()));
    }
    Value::Object(object)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_cjk(value: &str) -> bool {
        value.chars().any(|ch| {
            matches!(ch as u32,
                0x3000..=0x303F   // CJK punctuation
                | 0x3400..=0x4DBF // CJK extension A
                | 0x4E00..=0x9FFF // CJK unified ideographs
                | 0xF900..=0xFAFF // CJK compatibility ideographs
                | 0xFF00..=0xFFEF // fullwidth forms
            )
        })
    }

    #[test]
    fn keys_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for entry in STRINGS {
            assert!(seen.insert(entry.key), "duplicate key: {}", entry.key);
        }
    }

    #[test]
    fn every_key_has_both_languages() {
        for entry in STRINGS {
            assert!(!entry.zh.trim().is_empty(), "{} has no Chinese copy", entry.key);
            assert!(!entry.en.trim().is_empty(), "{} has no English copy", entry.key);
        }
    }

    #[test]
    fn english_copy_has_no_cjk() {
        for entry in STRINGS {
            assert!(
                !is_cjk(entry.en),
                "{} still has CJK in English: {:?}",
                entry.key,
                entry.en
            );
        }
    }

    #[test]
    fn chinese_copy_is_actually_chinese_where_it_matters() {
        // A few sentinels: if a row were pasted from the English column the zh
        // column would be pure ASCII and this would catch it. Rows whose value is
        // legitimately ASCII (URL, `Nini`, `English`, `Token`) are skipped.
        for key in [
            "tray.open",
            "tray.quit",
            "title.host",
            "title.client",
            "dialog.cancel",
            "status.noProject",
            "about.title",
            "notify.hiddenToTray.title",
            "notify.hiddenToTray.body",
        ] {
            let zh = tr(Lang::Zh, key);
            assert!(is_cjk(zh), "{key} Chinese copy lost its Chinese: {zh:?}");
        }
    }

    #[test]
    fn closing_the_window_no_longer_asks_about_the_service() {
        // The last host window is hidden to the tray now: there is no three-way
        // "close / keep / stop" prompt left to translate. A missing key returns
        // the key itself, so these resolving to anything else means the dialog
        // copy crept back in.
        for key in ["dialog.closeHost", "dialog.closeKeep", "dialog.closeStop"] {
            assert_eq!(tr(Lang::Zh, key), key, "{key} should be gone from the table");
            assert_eq!(tr(Lang::En, key), key, "{key} should be gone from the table");
        }
    }

    #[test]
    fn the_brand_name_is_never_translated() {
        assert!(tr(Lang::Zh, "tray.quit").contains("Nini"));
        assert!(tr(Lang::En, "tray.quit").contains("Nini"));
        assert!(tr(Lang::Zh, "about.title").contains("Nini"));
        assert!(tr(Lang::En, "about.title").contains("Nini"));
    }

    #[test]
    fn titles_follow_the_documented_shape() {
        assert_eq!(tr(Lang::Zh, "title.host"), "Nini — 主机");
        assert_eq!(tr(Lang::En, "title.host"), "Nini — Host");
        assert_eq!(tr(Lang::Zh, "title.client"), "Nini — 远程");
        assert_eq!(tr(Lang::En, "title.client"), "Nini — Client");
        assert!(tr(Lang::Zh, "title.hostProject").contains("{name}"));
        assert!(tr(Lang::En, "title.clientMachine").contains("{machine}"));
    }

    #[test]
    fn the_menu_pair_is_complete_in_both_languages() {
        for key in [
            "tray.open",
            "tray.hostService",
            "tray.connectRemote",
            "tray.quit",
        ] {
            let labels = menu_labels(Lang::En);
            assert_eq!(labels[key], tr(Lang::En, key));
        }
        assert_eq!(menu_labels(Lang::Zh)["tray.open"], "打开控制台");
        assert_eq!(menu_labels(Lang::En)["tray.open"], "Open console");
        // A key missing from the table would come back as the key itself.
        for lang in [Lang::Zh, Lang::En] {
            let labels = menu_labels(lang);
            for (key, value) in labels.as_object().expect("object") {
                assert_ne!(
                    value.as_str().unwrap_or_default(),
                    key.as_str(),
                    "{key} is not in the copy table"
                );
            }
        }
    }

    #[test]
    fn placeholders_are_filled() {
        assert_eq!(
            text(Lang::En, "title.hostProject", &[("name", "nini")]),
            "Nini — Host · nini"
        );
        assert_eq!(
            text(Lang::Zh, "status.running", &[("port", "4096")]),
            "● 运行中 :4096"
        );
        // An unknown placeholder stays visible instead of disappearing.
        assert_eq!(fill("a {nope} b", &[]), "a {nope} b");
    }

    #[test]
    fn an_unknown_key_returns_the_key() {
        // `'static` + `Send`: a lookup never reaches a non-static key.
        assert_eq!(tr(Lang::En, "does.not.exist"), "does.not.exist");
    }

    /// The start page keeps its two dictionaries in one JSON block so this test,
    /// the page and the headless checker read the same bytes.
    fn start_page() -> (&'static str, Value) {
        let html = include_str!("start_ui.html");
        let marker = r#"<script type="application/json" id="nini-copy">"#;
        let start = html.find(marker).expect("copy table marker") + marker.len();
        let end = start + html[start..].find("</script>").expect("closing tag");
        let table: Value = serde_json::from_str(&html[start..end]).expect("copy table is JSON");
        (html, table)
    }

    #[test]
    fn the_start_page_has_both_languages_with_the_same_keys() {
        let (_html, table) = start_page();
        let zh = table["zh"].as_object().expect("zh table");
        let en = table["en"].as_object().expect("en table");
        let mut zh_keys: Vec<&String> = zh.keys().collect();
        let mut en_keys: Vec<&String> = en.keys().collect();
        zh_keys.sort();
        en_keys.sort();
        assert_eq!(zh_keys, en_keys, "zh / en key sets differ");
        for key in zh_keys {
            assert!(
                !zh[key].as_str().unwrap_or("").trim().is_empty(),
                "{key} has no Chinese copy"
            );
            assert!(
                !en[key].as_str().unwrap_or("").trim().is_empty(),
                "{key} has no English copy"
            );
        }
    }

    #[test]
    fn the_start_page_english_copy_has_no_cjk() {
        let (_html, table) = start_page();
        for (key, value) in table["en"].as_object().expect("en table") {
            let value = value.as_str().unwrap_or("");
            assert!(!is_cjk(value), "start page {key} still has CJK in English: {value:?}");
        }
    }

    #[test]
    fn every_start_page_binding_resolves_to_copy() {
        let (html, table) = start_page();
        for attr in ["data-i18n=\"", "data-i18n-ph=\"", "data-i18n-aria=\""] {
            let mut rest = html;
            while let Some(index) = rest.find(attr) {
                let tail = &rest[index + attr.len()..];
                let end = tail.find('"').expect("closing quote");
                let key = &tail[..end];
                for lang in ["zh", "en"] {
                    assert!(
                        table
                            .get(lang)
                            .and_then(|value| value.get(key))
                            .and_then(Value::as_str)
                            .is_some(),
                        "{lang} is missing the start page key {key:?}"
                    );
                }
                rest = &tail[end..];
            }
        }
        // The two surfaces that must survive a language switch untouched.
        assert!(
            html.contains(r#"value="wss://relay.flygpt.cc""#),
            "the relay field must stay prefilled"
        );
        assert!(html.contains(r#"data-lang-choice="zh""#));
        assert!(html.contains(r#"data-lang-choice="en""#));
        assert!(
            html.contains("document.documentElement.lang"),
            "the page must sync <html lang>"
        );
    }
}
