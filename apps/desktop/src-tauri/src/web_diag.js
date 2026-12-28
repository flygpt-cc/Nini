/*
 * T1341 — desktop-injected, ES5-only webview diagnostics.
 *
 * Runs before the page's own scripts (Tauri initialization_script). On the
 * older macOS WKWebView an Intel Mac may ship, a module bundle can fail to
 * parse; without this script the window is a silent white screen. It:
 *
 *   - installs window.__NINI_DIAG__ / window.__NINI_DIAG_CLEAR__ (only if
 *     the page did not already define them; index.html has an equivalent
 *     inline bootstrap for the plain-browser build);
 *   - catches early error (capture = resource failures too) and
 *     unhandledrejection;
 *   - writes every entry to ~/Library/Logs/Nini/desktop.log through
 *     nini_desktop_web_log when running in Tauri;
 *   - runs an 8 s watchdog if window.__NINI_BOOTED__ !== true and #root
 *     is still empty.
 *
 * It MUST stay ES5 syntax: var, function expressions, no arrow/const/let/
 * template literals/optional chaining (see boot-diag.test.mjs, which parses
 * this file with the TypeScript AST).
 */
(function () {
  var LOG_PATH = '~/Library/Logs/Nini/desktop.log';

  if (window.__NINI_DESKTOP_DIAG_INSTALLED__ === true) return;
  window.__NINI_DESKTOP_DIAG_INSTALLED__ = true;

  function sliceText(value, limit) {
    var text;
    try {
      text = String(value === null || value === undefined ? '' : value);
    } catch (error) {
      void error;
      text = '';
    }
    if (text.length > limit) text = text.slice(0, limit) + '…';
    return text;
  }

  function tauriInvoke() {
    try {
      if (
        window.__TAURI_INTERNALS__ &&
        typeof window.__TAURI_INTERNALS__.invoke === 'function'
      ) {
        return window.__TAURI_INTERNALS__.invoke;
      }
      if (
        window.__TAURI__ &&
        window.__TAURI__.core &&
        typeof window.__TAURI__.core.invoke === 'function'
      ) {
        return window.__TAURI__.core.invoke;
      }
    } catch (error) {
      void error;
    }
    return null;
  }

  function reportToDesktop(level, message) {
    var invoke = tauriInvoke();
    if (!invoke) return;
    try {
      var result = invoke('nini_desktop_web_log', {
        level: sliceText(level, 16),
        message: sliceText(message, 4000),
      });
      if (result && typeof result.catch === 'function') {
        result.catch(function () {});
      }
    } catch (error) {
      void error;
    }
  }

  window.__NINI_DESKTOP_WEB_LOG__ = function (level, message) {
    reportToDesktop(level || 'info', message);
  };

  function errorMessage(error, depth) {
    if (depth === undefined) depth = 0;
    if (error === null || error === undefined) return '未知错误（no error object）';
    if (typeof error === 'string') return error;
    if (depth > 3) return '（嵌套错误过深，已省略）';
    var parts = [];
    try {
      if (error.message) parts.push(String(error.message));
      if (error.name && String(error.name) !== 'Error') parts.push(String(error.name));
      if (error.filename) {
        parts.push(
          String(error.filename) +
            ':' +
            String(error.lineno || 0) +
            ':' +
            String(error.colno || 0)
        );
      }
      if (error.source) parts.push('source=' + String(error.source));
      if (error.reason && error.reason !== error) {
        parts.push(errorMessage(error.reason, depth + 1));
      }
      if (!parts.length && error.stack) parts.push(String(error.stack));
    } catch (nested) {
      void nested;
    }
    if (parts.length) return parts.join(' | ');
    try {
      return String(error);
    } catch (stringError) {
      void stringError;
      return '未知错误（无法转为文本）';
    }
  }

  function ensurePanel() {
    var panel = document.getElementById('nini-boot-diagnostic');
    if (panel) return panel;
    var host = document.body || document.documentElement;
    if (!host) return null;
    panel = document.createElement('div');
    panel.id = 'nini-boot-diagnostic';
    panel.setAttribute('role', 'alert');
    panel.style.cssText =
      'position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483647;overflow:auto;' +
      'padding:28px;background:#0b0b0b;color:#e6e6e6;text-align:left;' +
      'font:13px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",Arial,sans-serif;';
    var title = document.createElement('h1');
    title.textContent = 'Nini 启动失败 / Nini failed to start';
    title.style.cssText = 'margin:0 0 10px;font-size:18px;color:#ff8a8a;';
    panel.appendChild(title);
    var lead = document.createElement('p');
    lead.style.cssText = 'margin:0 0 14px;';
    lead.textContent =
      '应用前端没有正常启动。常见原因：macOS / WebKit 版本过旧，或前端脚本加载/解析失败。' +
      '请先升级 macOS 到 11 或更高版本再打开；如果仍然失败，请把下面的诊断信息和日志文件发给开发者。';
    panel.appendChild(lead);
    var details = document.createElement('pre');
    details.id = 'nini-boot-diagnostic-details';
    details.style.cssText =
      'margin:0;padding:12px;border:1px solid #2a2a2a;border-radius:8px;background:#111;' +
      'color:#ddd;white-space:pre-wrap;word-break:break-all;';
    panel.appendChild(details);
    host.appendChild(panel);
    return panel;
  }

  var entries = window.__NINI_DIAG_ENTRIES__ || (window.__NINI_DIAG_ENTRIES__ = []);
  var reported = window.__NINI_DIAG_REPORTED__ || (window.__NINI_DIAG_REPORTED__ = {});

  if (typeof window.__NINI_DIAG__ !== 'function') {
    window.__NINI_DIAG__ = function (stage, error) {
      var message = errorMessage(error, 0);
      var stageText = sliceText(stage, 80) || 'error';
      var key = stageText + '\n' + message;
      if (reported[key]) return;
      reported[key] = true;
      var now = new Date();
      entries.push({
        stage: stageText,
        message: message,
        time: now.toISOString(),
      });
      reportToDesktop('error', '[' + stageText + '] ' + message);
      if (window.__NINI_BOOTED__ === true) return;
      var panel = ensurePanel();
      if (!panel) return;
      var details = document.getElementById('nini-boot-diagnostic-details');
      if (!details) return;
      var lines = ['阶段 / stage: ' + stageText];
      for (var i = 0; i < entries.length; i = i + 1) {
        lines.push('- ' + entries[i].message);
      }
      lines.push('UA: ' + String(navigator.userAgent || 'unknown'));
      lines.push('时间 / time: ' + now.toISOString());
      lines.push('日志 / log: ' + LOG_PATH);
      details.textContent = lines.join('\n');
    };
  }

  if (typeof window.__NINI_DIAG_CLEAR__ !== 'function') {
    window.__NINI_DIAG_CLEAR__ = function () {
      var panel = document.getElementById('nini-boot-diagnostic');
      if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
      entries.length = 0;
    };
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener(
      'error',
      function (event) {
        try {
          var target = event && event.target;
          if (target && target !== window && target.tagName) {
            var tag = String(target.tagName).toUpperCase();
            if (tag === 'SCRIPT' || tag === 'LINK') {
              var source = target.src || target.href || '(inline)';
              window.__NINI_DIAG__(
                'resource-error',
                '无法加载 ' + tag + ': ' + String(source)
              );
              return;
            }
          }
          var message = event && event.message ? String(event.message) : '未知脚本错误';
          var where =
            event && event.filename
              ? String(event.filename) +
                ':' +
                String(event.lineno || 0) +
                ':' +
                String(event.colno || 0)
              : '';
          window.__NINI_DIAG__('window.error', where ? message + ' @ ' + where : message);
        } catch (error) {
          void error;
        }
      },
      true
    );

    window.addEventListener('unhandledrejection', function (event) {
      try {
        var reason =
          event && event.reason ? event.reason : '未知 Promise 拒绝（unhandledrejection）';
        window.__NINI_DIAG__('unhandledrejection', reason);
      } catch (error) {
        void error;
      }
    });
  }

  window.setTimeout(function () {
    try {
      if (window.__NINI_BOOTED__ === true) return;
      var root = document.getElementById('root');
      if (root && root.firstChild) return;
      window.__NINI_DIAG__(
        'watchdog',
        new Error(
          '页面脚本在 8 秒内没有完成首屏渲染：前端 bundle 可能未加载、解析失败或与当前 WebKit 不兼容'
        )
      );
    } catch (error) {
      void error;
    }
  }, 8000);

  reportToDesktop(
    'info',
    '[nini-desktop-diag] installed ua=' + sliceText(navigator.userAgent || 'unknown', 300)
  );
})();
