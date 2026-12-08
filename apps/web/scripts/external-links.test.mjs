#!/usr/bin/env node
/**
 * External link handling (no browser, no bundler).
 *
 *   node apps/web/scripts/external-links.test.mjs
 *
 * Pins the desktop fix: clicking an `http(s)`/`mailto:` anchor must leave the
 * webview (opener plugin) or open a real tab (browser), while SPA routes,
 * fragments, `javascript:` and `file:` stay in-app.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const { isExternalHref, openExternal, installExternalLinkHandler } = await import(
  pathToFileURL(path.join(libDir, 'externalLinks.ts')).href
);

/** Minimal fake document: collects listeners and lets tests dispatch events. */
function makeDoc() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    dispatch(type, event) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
    listenerCount() {
      let total = 0;
      for (const arr of listeners.values()) total += arr.length;
      return total;
    },
    handlers(type) {
      return listeners.get(type) ?? [];
    },
  };
}

function makeAnchor(href) {
  return {
    href,
    getAttribute(name) {
      return name === 'href' ? href : null;
    },
    closest(selector) {
      return selector === 'a[href]' ? this : null;
    },
  };
}

function makeEvent(target, button = 0) {
  return {
    target,
    button,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
  };
}

function setWindow(value) {
  globalThis.window = value;
}

/* ------------------------------------------------ 1. href classification */

test('1. isExternalHref: http(s)/mailto true, routes/hash/js/file false', () => {
  setWindow({ location: { origin: 'https://app.test', protocol: 'https:' } });
  assert.equal(isExternalHref('https://example.com/docs'), true);
  assert.equal(isExternalHref('http://example.com/'), true);
  assert.equal(isExternalHref('mailto:hi@example.com'), true);

  assert.equal(isExternalHref('/sessions/1'), false);
  assert.equal(isExternalHref('#top'), false);
  assert.equal(isExternalHref('javascript:void(0)'), false);
  assert.equal(isExternalHref('file:///etc/passwd'), false);
  // Absolute URL on the current origin is still an in-app route.
  assert.equal(isExternalHref('https://app.test/sessions/1'), false);
});

/* --------------------------------------------------- 2. click interception */

test('2. clicking an external link prevents default and opens the URL', () => {
  setWindow({ location: { origin: 'https://app.test' } });
  const doc = makeDoc();
  const opened = [];
  installExternalLinkHandler(doc, (url) => opened.push(url));

  const event = makeEvent(makeAnchor('https://example.com/x'));
  doc.dispatch('click', event);

  assert.deepEqual(opened, ['https://example.com/x']);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.propagationStopped, true);
});

/* ------------------------------------------------- 3. in-app route untouched */

test('3. clicking a same-app route is not intercepted', () => {
  setWindow({ location: { origin: 'https://app.test' } });
  const doc = makeDoc();
  const opened = [];
  installExternalLinkHandler(doc, (url) => opened.push(url));

  const event = makeEvent(makeAnchor('/sessions/1'));
  doc.dispatch('click', event);

  assert.deepEqual(opened, []);
  assert.equal(event.defaultPrevented, false);
});

/* ------------------------------------------------------- 4. middle click */

test('4. middle-click (auxclick) on an external link opens it too', () => {
  setWindow({ location: { origin: 'https://app.test' } });
  const doc = makeDoc();
  const opened = [];
  installExternalLinkHandler(doc, (url) => opened.push(url));

  const event = makeEvent(makeAnchor('https://example.com/middle'), 1);
  doc.dispatch('auxclick', event);

  assert.deepEqual(opened, ['https://example.com/middle']);
  assert.equal(event.defaultPrevented, true);
});

/* --------------------------------------------- 5. opener vs window.open */

test('5a. openExternal uses __TAURI__.opener.openUrl when present', () => {
  const opened = [];
  let windowOpenCalled = false;
  setWindow({
    location: { origin: 'https://app.test' },
    open() {
      windowOpenCalled = true;
    },
    __TAURI__: {
      opener: {
        openUrl(url) {
          opened.push(url);
          return Promise.resolve();
        },
      },
    },
  });

  openExternal('https://example.com/desktop');

  assert.deepEqual(opened, ['https://example.com/desktop']);
  assert.equal(windowOpenCalled, false);
});

test('5b. openExternal falls back to window.open(..., "_blank", "noopener,noreferrer")', () => {
  const calls = [];
  setWindow({
    location: { origin: 'https://app.test' },
    open(url, target, features) {
      calls.push([url, target, features]);
    },
  });

  openExternal('https://example.com/browser');

  assert.deepEqual(calls, [['https://example.com/browser', '_blank', 'noopener,noreferrer']]);
});

/* ----------------------------------------------------- 6. install is idempotent */

test('6. calling installExternalLinkHandler twice attaches one handler set', () => {
  setWindow({ location: { origin: 'https://app.test' } });
  const doc = makeDoc();
  const opened = [];
  const open = (url) => opened.push(url);

  installExternalLinkHandler(doc, open);
  const afterFirst = doc.listenerCount();
  assert.equal(afterFirst, 2, 'one click + one auxclick listener');

  installExternalLinkHandler(doc, open);
  assert.equal(doc.listenerCount(), afterFirst, 'second install is a no-op');
  assert.equal(doc.handlers('click').length, 1);

  doc.dispatch('click', makeEvent(makeAnchor('https://example.com/once')));
  assert.deepEqual(opened, ['https://example.com/once'], 'handler fires exactly once');
});
