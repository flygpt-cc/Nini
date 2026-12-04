#!/usr/bin/env node
/**
 * Desktop image bridge (`src/lib/desktop.ts`).
 *
 *   node apps/web/scripts/desktop-upload.test.mjs
 *
 * The Rust shell is stubbed through `window.__TAURI__` exactly the way
 * `withGlobalTauri` exposes it, so the command names and payload shapes the
 * renderer sends are pinned without a real Tauri build:
 *
 *   1. `nini_desktop_read_image` gets `{ paths }` and parses the array;
 *   2. a failing / missing command degrades to `[]` (never throws);
 *   3. `nini_desktop_clipboard_image` returns the first image or `null`;
 *   4. the native picker asks for image filters only;
 *   5. broken rows are dropped, not thrown.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const calls = [];
let invokeImpl = async () => null;

globalThis.window = {
  __NINI_DESKTOP__: { shell: 'tauri', mode: 'host' },
  __TAURI__: {
    core: {
      invoke: async (command, args) => {
        calls.push({ command, args });
        return invokeImpl(command, args);
      },
    },
    dialog: {
      open: async (options) => {
        calls.push({ command: 'dialog.open', args: options });
        return ['/tmp/picked.png'];
      },
    },
  },
};

const {
  IMAGE_PICKER_EXTENSIONS,
  desktopImagesFromPayload,
  pickImageFiles,
  readClipboardImage,
  readImageFiles,
} = await import(pathToFileURL(path.join(libDir, 'desktop.ts')).href);

test('readImageFiles sends absolute paths and parses the payload', async () => {
  calls.length = 0;
  invokeImpl = async () => [
    { name: 'a.png', mime: 'image/png', size: 4, base64: 'iVBORw==' },
    { name: 'b.jpg', mime: 'image/jpeg', size: 0, base64: '' },
  ];
  const images = await readImageFiles(['/tmp/a.png', '/tmp/b.jpg']);
  assert.deepEqual(calls[0], {
    command: 'nini_desktop_read_image',
    args: { paths: ['/tmp/a.png', '/tmp/b.jpg'] },
  });
  assert.equal(images.length, 2);
  assert.equal(images[0].base64, 'iVBORw==');
  assert.equal(images[1].size, 0);
});

test('readImageFiles is empty (not throwing) when the command fails', async () => {
  invokeImpl = async () => {
    throw new Error('image read failed');
  };
  assert.deepEqual(await readImageFiles(['/tmp/gone.png']), []);
  assert.deepEqual(await readImageFiles([]), [], 'no paths, no IPC');
});

test('readClipboardImage returns the first image or null', async () => {
  invokeImpl = async () => [{ name: 'clipboard.png', mime: 'image/png', size: 8, base64: 'AA==' }];
  const image = await readClipboardImage();
  assert.equal(image?.name, 'clipboard.png');
  assert.deepEqual(desktopImagesFromPayload(null), []);
  assert.deepEqual(desktopImagesFromPayload([]), []);
  assert.deepEqual(desktopImagesFromPayload([{ nope: true }, 42]), []);
});

test('the native picker only offers the four raster formats', async () => {
  calls.length = 0;
  const picked = await pickImageFiles();
  assert.deepEqual(picked, ['/tmp/picked.png']);
  const call = calls.find((entry) => entry.command === 'dialog.open');
  assert.ok(call, 'dialog.open was called');
  assert.deepEqual(call.args.filters, [
    { name: 'Images', extensions: [...IMAGE_PICKER_EXTENSIONS] },
  ]);
  assert.equal(call.args.multiple, true);
  assert.equal(call.args.directory, false);
});

test('a missing picker is an error, not a silent no-op', async () => {
  const saved = globalThis.window.__TAURI__;
  globalThis.window.__TAURI__ = {};
  try {
    await assert.rejects(() => pickImageFiles(), /unavailable/);
  } finally {
    globalThis.window.__TAURI__ = saved;
  }
});
