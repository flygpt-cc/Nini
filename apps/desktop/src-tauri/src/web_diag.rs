//! T1341 — the ES5 webview diagnostics script injected into every shell window.
//!
//! The raw script lives in `web_diag.js` so it can be reviewed and parsed by the
//! node contract test (`apps/web/scripts/boot-diag.test.mjs`) as plain JS. It
//! runs before the page's own scripts and reports early errors to
//! `nini_desktop_web_log` (see `web_log`).

/// ES5 diagnostic bootstrap, injected before the page scripts.
pub const SCRIPT: &str = include_str!("web_diag.js");

pub fn script() -> &'static str {
    SCRIPT
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_diag_script_exposes_the_contract_hooks() {
        for needle in [
            "__NINI_DIAG__",
            "__NINI_DIAG_CLEAR__",
            "nini_desktop_web_log",
            "unhandledrejection",
            "__NINI_BOOTED__",
            "nini-boot-diagnostic",
        ] {
            assert!(SCRIPT.contains(needle), "missing {needle}");
        }
    }

    #[test]
    fn the_diag_script_stays_es5() {
        // The node test parses the file with a real AST; this cheap guard keeps
        // the Rust suite loud too if someone pastes modern syntax.
        for forbidden in ["=>", "const ", "let ", "`", "?."] {
            assert!(
                !SCRIPT.contains(forbidden),
                "web_diag.js must be ES5, found {forbidden:?}"
            );
        }
    }
}
