#!/usr/bin/env node
/**
 * 媒体（图片 / 音频 / 视频 / 分镜）—— 真实浏览器的视觉与盒子证据（`?mock=1`）。
 *
 *   node apps/web/scripts/capture-media.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-media.mjs
 *
 * 走的是**真实路径**：mock 的 `ses_demo_media` 里四条产物都是 `file` part 的
 * `state.media`，渲染层经 `MediaArtifactPart` → `files.raw`（演示层是 `data:`
 * URL，字节来自 `mockMedia.ts`）挂上 `<img>` / `<audio>` / `<video>`。所以
 * 「图真的解码了」「音频真的有时长」都能用 `naturalWidth` / `duration` 断言，
 * 而不是「看起来像张图」。
 *
 * 五张图（宽 1360×900 / 窄 390×844 各一套）：
 *   t797-media-wide.png / -narrow.png              能力位齐全：封面 + 分镜 + 音频 + 视频
 *   t797-media-wide-blocked.png / -narrow-blocked   `files.raw=off&media.generate=off`：只剩文件名 + 原因
 *   t797-media-range-off.png                        `range=off`：进度条 disabled +「该服务不支持拖动」
 *
 * 盒子级断言（截图不能只说「看着还行」）：
 *   1. 1360 与 390 两个宽度都**没有横向滚动条**（文档 + 每张卡片都量一遍）；
 *   2. 封面 `<img>` 真的解码（`complete && naturalWidth > 0`），且 lazy/async/alt 在；
 *   3. `<audio>` 真的报出时长（> 0），进度条在支持 Range 时可拖；
 *   4. `<video>` 不自动播放、不静音绕过、preload=metadata、有 poster、有全屏键；
 *   5. 分镜竖排 4 格；滚过去之后每格都真的解码（IntersectionObserver 生效）；
 *   6. 两能力位缺失：一个播放器都不挂，只有「此服务不支持预览」+「未配置生成器」；
 *   7. `range=off`：`input[type=range]` 是 `disabled` 的，且写着原因。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  freePort,
  log,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const WIDE = { width: 1360, height: 900 };
/**
 * 量「懒加载」专用的矮视口：媒体块在首屏之外，格子的初始状态才看得见。
 * （900 高的窗口会把 4 格都收进来，那样测的就不是懒加载了。）
 */
const SHORT = { width: 1360, height: 320 };
const NARROW = { width: 390, height: 844 };
const MEDIA_SESSION = 'ses_demo_media';

const checks = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass, detail });
  log(`${pass ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
};

/** Open `?mock=1&…`, land on the media session, and wait for the first card. */
async function openMedia(cdp, base, query, size = WIDE) {
  const page = await openPage(cdp, `${base}/?mock=1&lang=zh${query}`);
  // 先固定视口再量懒加载：800×600 的默认窗口会让「视口外」说不清。
  await setViewport(page, size);
  await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
  const listed = await page.waitFor(`!!document.querySelector('.session-item')`, 20000);
  if (!listed) throw new Error('会话列表没渲染');
  await page.evaluate(clickExpression(`[data-session-id="${MEDIA_SESSION}"] .session-item`));
  const loaded = await page.waitFor(
    `document.querySelector('.chat-scroll')?.dataset.loaded !== undefined`,
    25000,
  );
  if (!loaded) throw new Error('媒体会话没有渲染出转录');
  await sleep(700);
  /**
   * 懒加载的**初始证据**：转录打开时会自动滚到底，此时视口外的格必须还是
   * `idle` 且**没有 `<img>`**。这一测量要在下面任何 scrollIntoView 之前做，
   * 否则「滚过去才加载」就无从证明。
   */
  // 量之前先把转录滚到顶：这样「视口外的格」是确定的，不会因为自动滚到底
  // 的位置随布局抖动而时有时无。
  await page.evaluate(
    `(() => {
      const scroller = document.querySelector('.chat-scroll');
      if (scroller) scroller.scrollTop = 0;
      return true;
    })()`,
  );
  await sleep(500);
  const initial = await page.evaluate(`(() => {
    const cells = [...document.querySelectorAll('.media-panel')];
    return {
      cells: cells.length,
      idle: cells.filter((cell) => cell.dataset.panelPhase === 'idle').length,
      idleWithImage: cells.filter(
        (cell) => cell.dataset.panelPhase === 'idle' && cell.querySelector('img'),
      ).length,
      decoded: cells.filter((cell) => {
        const img = cell.querySelector('img');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      }).length,
    };
  })()`);
  // 窄屏可能默认开着右侧面板（一整屏 sheet），它会盖住对话。
  await page
    .evaluate(
      `(() => {
      const close = document.querySelector('.right-panel .sheet-close');
      if (close) close.click();
      return true;
    })()`,
    )
    .catch(() => {});
  await sleep(300);
  await page.evaluate(
    `(() => {
      const first = document.querySelector('.media-artifact, .media-blocked');
      if (first) first.scrollIntoView({ block: 'start' });
      return true;
    })()`,
  );
  await sleep(700);
  return { page, initial };
}

const setViewport = async (page, size) => {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: size.width,
    height: size.height,
    deviceScaleFactor: 2,
    mobile: size === NARROW,
  });
  if (size === NARROW) {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  await sleep(500);
};

/** Widths that must not overflow: the document plus every media box. */
const overflowReport = (page) =>
  page.evaluate(`(() => {
    const doc = document.documentElement;
    const boxes = [...document.querySelectorAll(
      '.media-artifact, .media-blocked, .media-panel, .media-controls, .media-audio, .media-video, .media-generate-row',
    )].map((element) => {
      const rect = element.getBoundingClientRect();
      return {
        cls: element.className,
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
      };
    });
    return {
      docScroll: doc.scrollWidth,
      docClient: doc.clientWidth,
      bodyScroll: document.body.scrollWidth,
      innerWidth: window.innerWidth,
      widest: boxes.reduce((acc, box) => (box.width > acc.width ? box : acc), { width: 0, cls: '' }),
      overflowing: boxes.filter((box) => box.right > window.innerWidth + 1 || box.left < -1),
    };
  })()`);

const main = async () => {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    /* ------------------------------------------------------- A. 能力位齐全 */
    const { page, initial } = await openMedia(cdp, base, '', SHORT);
    await setViewport(page, WIDE);
    await sleep(700);

    // 音频元数据是异步来的；等它报出时长再断言。
    await page.waitFor(
      `(() => {
        const audio = document.querySelector('.media-audio-element');
        return Boolean(audio && audio.duration > 0);
      })()`,
      20000,
    );

    const wide = await page.evaluate(`(() => {
      const img = document.querySelector('.media-artifact[data-media-kind="image"] img');
      const audio = document.querySelector('.media-audio-element');
      const seek = document.querySelector('.media-seek');
      const video = document.querySelector('.media-video-element');
      const panels = [...document.querySelectorAll('.media-panel')];
      const generate = document.querySelector('[data-media-generate="1"]');
      return {
        kinds: [...document.querySelectorAll('.media-artifact')].map(
          (element) => element.dataset.mediaKind,
        ),
        img: img
          ? {
              complete: img.complete,
              naturalWidth: img.naturalWidth,
              loading: img.getAttribute('loading'),
              decoding: img.getAttribute('decoding'),
              alt: img.alt,
            }
          : null,
        audio: audio
          ? { duration: audio.duration, paused: audio.paused, preload: audio.preload, controls: audio.controls }
          : null,
        seek: seek
          ? { disabled: seek.disabled, type: seek.type, max: Number(seek.max), range: seek.dataset.mediaSeek }
          : null,
        video: video
          ? {
              autoplay: video.autoplay,
              paused: video.paused,
              muted: video.muted,
              preload: video.preload,
              poster: video.getAttribute('poster'),
              playsInline: video.hasAttribute('playsinline') || 'playsInline' in video,
              readyState: video.readyState,
              error: video.error ? video.error.code : null,
            }
          : null,
        panels: panels.length,
        fullscreen: Boolean(document.querySelector('[data-fullscreen="1"]')),
        generate: generate ? generate.textContent.trim() : null,
      };
    })()`);

    check(
      '四张卡都在（image / storyboard / audio / video）',
      wide.kinds.join(',') === 'image,storyboard,audio,video',
      wide.kinds.join(','),
    );
    check(
      '封面真的解码了（naturalWidth > 0）',
      Boolean(wide.img && wide.img.complete && wide.img.naturalWidth > 0),
      wide.img ? `${wide.img.naturalWidth}px` : '没有 <img>',
    );
    check(
      '封面 lazy + async + 有意义的 alt',
      wide.img?.loading === 'lazy' &&
        wide.img?.decoding === 'async' &&
        /封面/.test(wide.img?.alt ?? ''),
      `${wide.img?.loading} / ${wide.img?.decoding} / ${wide.img?.alt}`,
    );
    check(
      '音频报出真实时长（> 0）且没在自动播',
      Boolean(wide.audio && wide.audio.duration > 0 && wide.audio.paused && wide.audio.controls),
      wide.audio
        ? `${wide.audio.duration.toFixed(1)}s, preload=${wide.audio.preload}`
        : '没有 <audio>',
    );
    check(
      'mock 支持 Range：进度条可拖',
      wide.seek?.disabled === false &&
        wide.seek?.type === 'range' &&
        wide.seek?.range === 'enabled',
      `disabled=${wide.seek?.disabled} max=${wide.seek?.max}`,
    );
    check(
      '视频：不自动播放、不静音绕过、metadata-only、有封面与全屏键',
      Boolean(
        wide.video &&
        wide.video.autoplay === false &&
        wide.video.paused === true &&
        wide.video.muted === false &&
        wide.video.preload === 'metadata' &&
        Boolean(wide.video.poster) &&
        wide.fullscreen,
      ),
      wide.video
        ? `autoplay=${wide.video.autoplay} paused=${wide.video.paused} muted=${wide.video.muted} preload=${wide.video.preload} poster=${wide.video.poster ? 'yes' : 'no'} readyState=${wide.video.readyState}`
        : '没有 <video>',
    );
    check('「生成」入口在（media.generate 在）', wide.generate === '生成', wide.generate ?? '');
    check('分镜是 4 格竖排', wide.panels === 4, `${wide.panels} 格`);

    const wideOverflow = await overflowReport(page);
    check(
      '1360px 没有横向滚动条',
      wideOverflow.docScroll <= wideOverflow.docClient + 1 && wideOverflow.overflowing.length === 0,
      `scroll=${wideOverflow.docScroll} client=${wideOverflow.docClient} widest=${wideOverflow.widest.width}px(${wideOverflow.widest.cls})`,
    );

    check(
      '懒加载是真的：初始有格还在 idle 且没有 <img>（没进视口就不请求）',
      initial.cells === 4 &&
        initial.idle >= 1 &&
        initial.idleWithImage === 0 &&
        initial.decoded < 4,
      `idle=${initial.idle} 带图=${initial.idleWithImage} 已解码=${initial.decoded}/4`,
    );

    const wideFile = await shoot(page, 't797-media-wide.png');

    // 第二张宽屏：音频 + 视频 + 「生成」入口（同一页，往下滚一屏）。
    await page.evaluate(
      `document.querySelector('.media-audio')?.scrollIntoView({ block: 'start' })`,
    );
    await sleep(600);
    const playersFile = await shoot(page, 't797-media-wide-players.png');

    /* 分镜逐格懒加载：滚过去，每一格都必须真的解码 */
    const lazyLoaded = await page.evaluate(`(async () => {
      const list = document.querySelector('.media-storyboard');
      if (!list) return { panels: 0, decodedBefore: 0, decodedAfter: 0 };
      const cells = [...list.querySelectorAll('.media-panel')];
      const decoded = () =>
        cells.filter((cell) => {
          const img = cell.querySelector('img');
          return Boolean(img && img.complete && img.naturalWidth > 0);
        }).length;
      const before = decoded();
      // 一格格滚过去，让 IntersectionObserver 依次点亮。
      for (const cell of cells) {
        cell.scrollIntoView({ block: 'center' });
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
      return { panels: cells.length, decodedBefore: before, decodedAfter: decoded() };
    })()`);
    check(
      '分镜逐格懒加载：滚动后 4 格全部解码（观察器生效）',
      lazyLoaded.panels === 4 && lazyLoaded.decodedAfter === 4,
      `before=${lazyLoaded.decodedBefore} after=${lazyLoaded.decodedAfter}`,
    );
    /* ------------------------------------------------------------ 窄屏 */
    await setViewport(page, NARROW);
    await page.evaluate(
      `document.querySelector('.media-artifact')?.scrollIntoView({ block: 'start' })`,
    );
    await sleep(700);
    const narrowOverflow = await overflowReport(page);
    check(
      '390px 没有横向滚动条',
      narrowOverflow.docScroll <= narrowOverflow.docClient + 1 &&
        narrowOverflow.overflowing.length === 0,
      `scroll=${narrowOverflow.docScroll} client=${narrowOverflow.docClient} widest=${narrowOverflow.widest.width}px(${narrowOverflow.widest.cls})`,
    );
    const narrowFile = await shoot(page, 't797-media-narrow.png');

    // 任务里点名的两个断点：宽屏 ≥1024、窄屏 ≤900。两个都不许横向溢出。
    for (const width of [1024, 900]) {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 800,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await sleep(500);
      await page.evaluate(
        `document.querySelector('.media-artifact')?.scrollIntoView({ block: 'start' })`,
      );
      await sleep(400);
      const report = await overflowReport(page);
      check(
        `${width}px 没有横向滚动条`,
        report.docScroll <= report.docClient + 1 && report.overflowing.length === 0,
        `scroll=${report.docScroll} client=${report.docClient} widest=${report.widest.width}px`,
      );
    }
    await setViewport(page, WIDE);

    /* 单格失败重试：把第 3 格换成坏 URL，重试按钮必须只出现在那一格 */
    const retry = await page.evaluate(`(async () => {
      const cells = [...document.querySelectorAll('.media-panel')];
      const broken = cells[2];
      if (!broken) return null;
      const img = broken.querySelector('img');
      if (!img) return null;
      img.src = 'data:image/png;base64,AAAA';
      await new Promise((resolve) => setTimeout(resolve, 500));
      const failed = broken.dataset.panelPhase;
      const retryButton = broken.querySelector('.media-image-retry');
      const others = cells.filter((cell, index) => index !== 2 && cell.querySelector('.media-image-failed')).length;
      retryButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { failed, retry: Boolean(retryButton), others };
    })()`);
    check(
      '单格失败只让那一格变成「重试」',
      retry?.failed === 'error' && retry?.retry === true && retry?.others === 0,
      `phase=${retry?.failed} retry=${retry?.retry} 其它失败格=${retry?.others}`,
    );

    /* ------------------------------------------------ B. 两张能力位都缺席 */
    const { page: blocked } = await openMedia(cdp, base, '&files.raw=off&media.generate=off');
    await setViewport(blocked, WIDE);
    await sleep(700);
    const blockedState = await blocked.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.media-blocked')];
      const body = document.querySelector('.msg-body');
      return {
        cards: cards.length,
        reasons: cards.map((card) => card.dataset.mediaBlocked),
        text: cards[0] ? cards[0].textContent : '',
        players: body ? body.querySelectorAll('img, audio, video').length : -1,
        generator: document.querySelector('.media-generator-missing')?.textContent.trim() ?? null,
        buttons: body ? body.querySelectorAll('button[data-media-generate]').length : -1,
      };
    })()`);
    check(
      'files.raw 缺席：四张卡都降级成「文件名 + 大小 + 此服务不支持预览」',
      blockedState.cards === 4 &&
        blockedState.reasons.every((reason) => reason === 'service') &&
        /此服务不支持预览/.test(blockedState.text) &&
        /封面 · 雨夜书店/.test(blockedState.text) &&
        /KB/.test(blockedState.text),
      `${blockedState.cards} 张 · 首个原因 ${blockedState.reasons[0]}`,
    );
    check(
      '降级时不挂任何播放器（没有坏图）',
      blockedState.players === 0,
      `img/audio/video = ${blockedState.players}`,
    );
    check(
      'media.generate 缺席：只有「未配置生成器」，没有按钮',
      blockedState.generator === '未配置生成器' && blockedState.buttons === 0,
      `生成器行=${blockedState.generator} 按钮=${blockedState.buttons}`,
    );
    const blockedFile = await shoot(blocked, 't797-media-wide-blocked.png');

    await setViewport(blocked, NARROW);
    await blocked.evaluate(
      `document.querySelector('.media-blocked')?.scrollIntoView({ block: 'start' })`,
    );
    await sleep(600);
    const blockedNarrowOverflow = await overflowReport(blocked);
    check(
      '390px 降级卡片也不溢出',
      blockedNarrowOverflow.docScroll <= blockedNarrowOverflow.docClient + 1 &&
        blockedNarrowOverflow.overflowing.length === 0,
      `scroll=${blockedNarrowOverflow.docScroll} client=${blockedNarrowOverflow.docClient}`,
    );
    const blockedNarrowFile = await shoot(blocked, 't797-media-narrow-blocked.png');

    /* --------------------------------------------- C. 服务不支持 Range（拖动） */
    const { page: ranged } = await openMedia(cdp, base, '&range=off');
    await setViewport(ranged, WIDE);
    await ranged.waitFor(
      `(() => {
        const audio = document.querySelector('.media-audio-element');
        return Boolean(audio && audio.duration > 0);
      })()`,
      20000,
    );
    // 截图要的是**音频卡**（进度条 + 原因），不是封面。
    await ranged.evaluate(
      `document.querySelector('.media-audio')?.scrollIntoView({ block: 'start' })`,
    );
    await sleep(600);
    const rangeOff = await ranged.evaluate(`(() => {
      const seek = document.querySelector('.media-seek');
      const copy = [...document.querySelectorAll('[data-range]')].map((node) => node.textContent).join(' ');
      const back = document.querySelector('[data-seek-step="-15"]');
      return {
        disabled: seek ? seek.disabled : null,
        state: seek ? seek.dataset.mediaSeek : null,
        stepDisabled: back ? back.disabled : null,
        copy,
      };
    })()`);
    check(
      'range=off：进度条 disabled +「该服务不支持拖动」+ ±15 也禁用',
      rangeOff.disabled === true &&
        rangeOff.state === 'disabled' &&
        rangeOff.stepDisabled === true &&
        /该服务不支持拖动/.test(rangeOff.copy),
      `disabled=${rangeOff.disabled} step=${rangeOff.stepDisabled}`,
    );
    const rangeFile = await shoot(ranged, 't797-media-range-off.png');

    const failed = checks.filter((item) => !item.pass);
    log('');
    log(`结果：${checks.length - failed.length}/${checks.length} 通过`);
    for (const file of [
      wideFile,
      playersFile,
      narrowFile,
      blockedFile,
      blockedNarrowFile,
      rangeFile,
    ]) {
      log(`· 截图：${path.relative(WEB_DIR, file)}`);
    }
    if (failed.length > 0) {
      process.exitCode = 1;
      throw new Error(`失败 ${failed.length} 条：${failed.map((item) => item.name).join(' / ')}`);
    }
  } finally {
    cdp.close();
    chrome.proc.kill();
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
