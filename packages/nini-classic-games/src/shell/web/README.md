/**
 * classic-web-shell — the 对局 SPA (interface layer).
 *
 * Runs inside an iframe (web) or a WebView (mobile), draws via `classic-render`
 * onto one canvas and talks to its host through `classic.hostbridge/1`.
 * It never touches storage: the host is the single writer of `nini.classic.*`.
 */
