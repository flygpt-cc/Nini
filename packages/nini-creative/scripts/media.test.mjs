/**
 * Media orchestration: five forms, one fake transport, no network.
 *
 * Every test asserts three things at once on purpose — how many jobs were
 * submitted (`fake.submitted`), which artifact paths came back, and what the
 * ledger says (`meta.media`). A run that produces a file but counts the wrong
 * jobs is a bug too, and a run that pays tokens for a video is a worse one.
 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { FakeTransport, deferred, waitFor } from './_fake-transport.mjs';
import { FakeMediaTransport, makeGenerators } from './_fake-media.mjs';

installWatchdog();

const outDir = buildPackage();
const creative = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const SLUG = '雨夜书店';
const NOW = new Date('2026-12-13T08:00:00.000Z');
const now = () => NOW;

const STORYBOARD = {
  panels: [
    { index: 1, prompt: '雨夜书店门口，暖黄灯', caption: '雨还没停。', duration_ms: 2000 },
    { index: 2, prompt: '柜台后的老人抬头', caption: '你来了。', duration_ms: 3000 },
    { index: 3, prompt: '书页上的手写字', caption: null, duration_ms: 1500 },
  ],
};

const SCRIPT = {
  segments: [
    { index: 1, speaker: '旁白', tone: '低沉', text: '雨夜，书店还亮着灯。', duration_ms: 8000 },
    { index: 2, speaker: '老人', tone: '温和', text: '这本书等了你很久。', duration_ms: 6000 },
  ],
};

async function setup({
  form = 'novel',
  files = {},
  media = {},
  forms,
  capabilities,
  seed,
  metaPatch,
  clock,
} = {}) {
  const transport = new FakeTransport();
  await creative.createWork({
    transport,
    workspace: '/ws',
    slug: SLUG,
    title: SLUG,
    form,
    outline: ['雨夜来客', '旧书秘密', '明日之书'],
    now,
  });
  for (const [path, text] of Object.entries(files)) transport.files.set(path, text);
  if (metaPatch) {
    const meta = JSON.parse(transport.files.get('meta.json'));
    transport.files.set('meta.json', JSON.stringify({ ...meta, ...metaPatch }, null, 2));
  }

  const fake = new FakeMediaTransport(media);
  const orchestrator = new creative.MediaOrchestrator({
    transport,
    media: fake,
    workspace: '/ws',
    slug: SLUG,
    now: clock ?? now,
    ...(forms === undefined ? {} : { forms }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(seed === undefined ? {} : { seed }),
  });
  return { transport, fake, orchestrator };
}

function readJson(transport, path) {
  return JSON.parse(transport.files.get(path));
}

function outs(fake) {
  return fake.submitted.map((job) => job.out);
}

// ── 1. cover ────────────────────────────────────────────────────────────────

test('cover: one image job lands assets/cover.png and fills meta.cover', async () => {
  const { transport, fake, orchestrator } = await setup({ forms: ['cover'] });
  const result = await orchestrator.run();

  assert.equal(fake.submitted.length, 1);
  assert.equal(fake.submitted[0].kind, 'image');
  assert.equal(fake.submitted[0].out, 'assets/cover.png');
  assert.equal(fake.submitted[0].work, SLUG);
  assert.deepEqual(fake.submitted[0].inputs, []);

  const meta = readJson(transport, 'meta.json');
  assert.equal(meta.cover, 'assets/cover.png');
  assert.equal(meta.media.jobs, 1);
  assert.deepEqual(meta.media.artifacts, [
    {
      kind: 'cover',
      path: 'assets/cover.png',
      job_id: 'mjob_1',
      bytes: fake.artifacts.get('assets/cover.png'),
    },
  ]);
  assert.equal(result.status, 'done');
});

// ── 2. storyboard ───────────────────────────────────────────────────────────

test('storyboard: one job per panel and the panel paths land in work.json', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'storyboard',
    files: { 'storyboard.json': JSON.stringify(STORYBOARD) },
    forms: ['storyboard'],
  });
  const result = await orchestrator.run();

  assert.deepEqual(outs(fake), [
    'assets/panel-01.png',
    'assets/panel-02.png',
    'assets/panel-03.png',
  ]);
  assert.ok(fake.submitted.every((job) => job.kind === 'image'));

  const work = readJson(transport, 'work.json');
  assert.deepEqual(
    work.panels.map((panel) => [panel.index, panel.file, panel.status]),
    [
      [1, 'assets/panel-01.png', 'done'],
      [2, 'assets/panel-02.png', 'done'],
      [3, 'assets/panel-03.png', 'done'],
    ],
  );
  // The text plan is still intact: media writes a sibling key, never the chapters.
  assert.equal(work.chapters.length, 3);
  assert.deepEqual(
    work.chapters.map((chapter) => chapter.status),
    ['planned', 'planned', 'planned'],
  );

  const meta = readJson(transport, 'meta.json');
  assert.equal(meta.media.jobs, 3);
  assert.equal(meta.media.artifacts.length, 3);
  assert.equal(result.status, 'done');
});

// ── 3. podcast ──────────────────────────────────────────────────────────────

test('podcast: one audio job per segment then one concat over the landed segments', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'podcast-script',
    files: { 'script.json': JSON.stringify(SCRIPT) },
    forms: ['podcast'],
  });
  await orchestrator.run();

  assert.deepEqual(outs(fake), ['assets/seg-01.m4a', 'assets/seg-02.m4a', 'assets/episode.m4a']);
  assert.deepEqual(
    fake.submitted.map((job) => job.kind),
    ['audio', 'audio', 'concat'],
  );
  assert.deepEqual(fake.submitted[2].inputs, ['assets/seg-01.m4a', 'assets/seg-02.m4a']);
  assert.equal(fake.submitted[0].params.duration, 8, 'segment length goes out in seconds');
  assert.match(fake.submitted[0].prompt, /旁白/);
  assert.match(fake.submitted[0].prompt, /低沉/);

  const meta = readJson(transport, 'meta.json');
  assert.equal(meta.media.jobs, 3);
  assert.deepEqual(
    meta.media.artifacts.map((artifact) => [artifact.kind, artifact.path]),
    [
      ['segment', 'assets/seg-01.m4a'],
      ['segment', 'assets/seg-02.m4a'],
      ['episode', 'assets/episode.m4a'],
    ],
  );
});

// ── 4. video ────────────────────────────────────────────────────────────────

test('video: one job over the generated panels plus a subtitle sidecar', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'storyboard',
    files: { 'storyboard.json': JSON.stringify(STORYBOARD) },
    forms: ['storyboard', 'video'],
  });
  await orchestrator.run();

  assert.deepEqual(outs(fake), [
    'assets/panel-01.png',
    'assets/panel-02.png',
    'assets/panel-03.png',
    'assets/episode.mp4',
  ]);
  const video = fake.submitted[3];
  assert.equal(video.kind, 'video');
  assert.deepEqual(video.inputs, [
    'assets/panel-01.png',
    'assets/panel-02.png',
    'assets/panel-03.png',
  ]);
  assert.equal(video.params.duration, 6.5, '2s + 3s + 1.5s');
  assert.match(video.prompt, /assets\/episode\.srt/);

  const srt = transport.files.get('assets/episode.srt');
  assert.ok(srt, 'subtitle track is written locally');
  assert.match(srt, /00:00:00,000 --> 00:00:02,000\n雨还没停。/);
  assert.match(srt, /00:00:02,000 --> 00:00:05,000\n你来了。/);
  assert.ok(!srt.includes('书页上的手写字'), 'a panel without a caption gets no cue');

  const meta = readJson(transport, 'meta.json');
  assert.deepEqual(meta.media.sidecars, [
    { kind: 'subtitle', path: 'assets/episode.srt', bytes: Buffer.byteLength(srt) },
  ]);
  assert.equal(meta.media.jobs, 4);
});

// ── 5. music ────────────────────────────────────────────────────────────────

test('music: bgm job when a kind=music generator exists', async () => {
  const { transport, fake, orchestrator } = await setup({ forms: ['music'] });
  const result = await orchestrator.run();

  assert.equal(fake.submitted.length, 1);
  assert.equal(fake.submitted[0].kind, 'music');
  assert.equal(fake.submitted[0].out, 'assets/bgm.m4a', 'the backend decides the music extension');
  const meta = readJson(transport, 'meta.json');
  assert.equal(meta.media.artifacts[0].kind, 'bgm');
  assert.equal(result.status, 'done');
});

test('music: no kind=music generator is a skip with a reason, not a silent success', async () => {
  const { transport, fake, orchestrator } = await setup({
    forms: ['cover', 'music'],
    media: { generators: makeGenerators({ without: ['music'] }) },
  });
  const result = await orchestrator.run();

  assert.equal(fake.submitted.length, 1, 'the cover still runs');
  assert.deepEqual(outs(fake), ['assets/cover.png']);
  const meta = readJson(transport, 'meta.json');
  const skip = meta.media.skipped.find((entry) => entry.kind === 'bgm');
  assert.ok(skip, JSON.stringify(meta.media));
  assert.match(skip.reason, /kind=music/);
  assert.equal(meta.media.artifacts.length, 1);
  assert.equal(result.status, 'done');
});

test('podcast without a concat backend delivers the segments and records the skip', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'podcast-script',
    files: { 'script.json': JSON.stringify(SCRIPT) },
    forms: ['podcast'],
    media: { generators: makeGenerators({ without: ['concat'] }) },
  });
  const result = await orchestrator.run();

  assert.deepEqual(outs(fake), ['assets/seg-01.m4a', 'assets/seg-02.m4a']);
  const skip = result.skipped.find((entry) => entry.kind === 'episode');
  assert.ok(skip, JSON.stringify(result.skipped));
  assert.match(skip.reason, /kind=concat/);
  assert.equal(readJson(transport, 'meta.json').media.artifacts.length, 2);
  assert.equal(result.status, 'done');
});

// ── 6. single-unit failure ──────────────────────────────────────────────────

test('one failed panel is retried alone; the other panels are not re-rendered', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'storyboard',
    files: { 'storyboard.json': JSON.stringify(STORYBOARD) },
    forms: ['storyboard'],
    media: { failOnce: ['assets/panel-02.png'] },
  });
  const result = await orchestrator.run();

  assert.deepEqual(outs(fake), [
    'assets/panel-01.png',
    'assets/panel-02.png',
    'assets/panel-02.png',
    'assets/panel-03.png',
  ]);
  assert.equal(result.jobs, 4, 'the retry is counted, nobody hides it');
  assert.deepEqual(result.failed, []);
  assert.equal(readJson(transport, 'meta.json').media.jobs, 4);
  assert.equal(readJson(transport, 'work.json').panels.length, 3);
});

test('a failed segment is retried, and concat only runs after every segment landed', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'podcast-script',
    files: { 'script.json': JSON.stringify(SCRIPT) },
    forms: ['podcast'],
    media: { failOnce: ['assets/seg-02.m4a'] },
  });
  const result = await orchestrator.run();

  assert.deepEqual(outs(fake), [
    'assets/seg-01.m4a',
    'assets/seg-02.m4a',
    'assets/seg-02.m4a',
    'assets/episode.m4a',
  ]);
  assert.equal(fake.submitted[3].kind, 'concat');
  assert.deepEqual(result.failed, []);
  assert.ok(transport.files.has('meta.json'));
  assert.equal(readJson(transport, 'meta.json').media.artifacts.length, 3);
});

test('a segment that never succeeds leaves the episode skipped, not half-built', async () => {
  const { fake, orchestrator } = await setup({
    form: 'podcast-script',
    files: { 'script.json': JSON.stringify(SCRIPT) },
    forms: ['podcast'],
    media: { failAlways: ['assets/seg-02.m4a'] },
  });
  const result = await orchestrator.run();

  assert.deepEqual(outs(fake), ['assets/seg-01.m4a', 'assets/seg-02.m4a', 'assets/seg-02.m4a']);
  assert.equal(result.failed[0].code, 'media_job_failed');
  assert.equal(result.failed[0].attempts, 2);
  const skip = result.skipped.find((entry) => entry.kind === 'episode');
  assert.ok(skip, JSON.stringify(result.skipped));
  assert.match(skip.reason, /assets\/seg-02\.m4a/);
  assert.equal(result.status, 'partial');
});

// ── 7. idempotency ──────────────────────────────────────────────────────────

test('same prompt + seed with a landed artifact submits nothing on the second run', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'storyboard',
    files: { 'storyboard.json': JSON.stringify(STORYBOARD) },
    forms: ['storyboard', 'cover'],
    seed: 7,
  });
  await orchestrator.run();
  assert.equal(fake.submitted.length, 4);

  const second = new creative.MediaOrchestrator({
    transport,
    media: fake,
    workspace: '/ws',
    slug: SLUG,
    now,
    forms: ['storyboard', 'cover'],
    seed: 7,
  });
  const result = await second.run();

  assert.equal(fake.submitted.length, 4, 'no job is submitted twice for the same key');
  assert.equal(result.jobs, 0);
  const meta = readJson(transport, 'meta.json');
  assert.equal(meta.media.jobs, 0, 'jobs counts this run, so a no-op run reports zero');
  assert.equal(meta.media.artifacts.length, 4, 'the artifacts are still reported');
  assert.equal(meta.media.artifacts[0].job_id, 'mjob_1', 'reused artifacts keep their job id');
  assert.equal(result.status, 'done');
});

test('a new seed invalidates the cache and the slot is regenerated', async () => {
  const { transport, fake, orchestrator } = await setup({
    form: 'storyboard',
    files: { 'storyboard.json': JSON.stringify(STORYBOARD) },
    forms: ['cover'],
    seed: 1,
  });
  await orchestrator.run();
  assert.equal(fake.submitted.length, 1);

  const second = new creative.MediaOrchestrator({
    transport,
    media: fake,
    workspace: '/ws',
    slug: SLUG,
    now,
    forms: ['cover'],
    seed: 2,
  });
  await second.run();
  assert.equal(fake.submitted.length, 2, 'hash(prompt + seed) changed, so the job runs again');
});

// ── 8. degradation ──────────────────────────────────────────────────────────

test('media.generate missing leaves the text deliverable alone and marks media unavailable', async () => {
  const text = '# 第 1 章\n\n雨夜，书店还亮着灯。\n';
  for (const capabilities of [{}, { 'media.generate': false }]) {
    const { transport, fake, orchestrator } = await setup({
      files: { 'chapters/ch-01.md': text, 'storyboard.json': JSON.stringify(STORYBOARD) },
      capabilities,
    });
    const result = await orchestrator.run();

    assert.equal(fake.submitted.length, 0, 'no job without the capability bit');
    assert.equal(fake.generatorCalls, 0);
    assert.equal(result.status, 'unavailable');
    assert.match(result.reason, /media\.generate/);

    const meta = readJson(transport, 'meta.json');
    assert.equal(meta.media.status, 'unavailable');
    assert.equal(meta.media.jobs, 0);
    assert.equal(meta.media.skipped[0].kind, 'media');
    assert.match(meta.media.reason, /media\.generate/);
    assert.equal(transport.files.get('chapters/ch-01.md'), text, 'text output untouched');
    assert.equal(meta.cover, null);
  }
});

// ── 9. artifact validation ──────────────────────────────────────────────────

test('a 0-byte artifact is a failure, never a cover', async () => {
  const { transport, fake, orchestrator } = await setup({
    forms: ['cover'],
    media: { zeroBytes: ['assets/cover.png'] },
  });
  const result = await orchestrator.run();

  assert.equal(fake.submitted.length, 2, 'one retry, then stop');
  assert.equal(result.failed[0].code, 'media_artifact_empty');
  assert.equal(result.failed[0].attempts, 2);
  assert.equal(result.status, 'failed');
  const meta = readJson(transport, 'meta.json');
  assert.equal(meta.cover, null);
  assert.equal(meta.media.artifacts.length, 0);
});

test('a job that reports done but writes no file is a missing artifact', async () => {
  const { orchestrator } = await setup({
    forms: ['cover'],
    media: { skipWrite: ['assets/cover.png'] },
  });
  const result = await orchestrator.run();
  assert.equal(result.failed[0].code, 'media_artifact_missing');
  assert.equal(result.status, 'failed');
});

test('a generator whose extension does not match the slot is refused up front', async () => {
  const generators = makeGenerators();
  generators.find((generator) => generator.kind === 'image').output_ext = '.webp';
  const { fake, orchestrator } = await setup({ forms: ['cover'], media: { generators } });
  const result = await orchestrator.run();

  assert.equal(fake.submitted.length, 0, 'refused before spending a job');
  assert.equal(result.failed[0].code, 'media_ext_mismatch');
  assert.equal(result.failed[0].attempts, 0);
  assert.equal(result.status, 'failed');
});

// ── 10. accounting ──────────────────────────────────────────────────────────

test('media never spends tokens: meta.tokens is byte-identical and jobs match submits', async () => {
  let tick = 0;
  const clock = () => new Date(NOW.getTime() + (tick += 7));
  const { transport, fake, orchestrator } = await setup({
    form: 'storyboard',
    files: {
      'storyboard.json': JSON.stringify(STORYBOARD),
      'script.json': JSON.stringify(SCRIPT),
    },
    clock,
    metaPatch: { tokens: { input: 1000, output: 2000, reasoning: 500, total: 3500 } },
  });
  const before = readJson(transport, 'meta.json').tokens;

  const result = await orchestrator.run();

  const after = readJson(transport, 'meta.json').tokens;
  assert.deepEqual(after, before, 'media jobs do not move the token counter');
  assert.equal(result.jobs, fake.submitted.length);
  const meta = readJson(transport, 'meta.json');
  assert.equal(meta.media.jobs, fake.submitted.length);
  assert.equal(
    meta.media.jobs,
    1 + 3 + 2 + 1 + 1 + 1,
    'cover + panels + segments + concat + video + bgm',
  );
  assert.ok(meta.media.wall_ms > 0, 'wall time is measured, not invented');
  assert.deepEqual(meta.media.artifacts.map((artifact) => artifact.kind).sort(), [
    'bgm',
    'cover',
    'episode',
    'panel',
    'panel',
    'panel',
    'segment',
    'segment',
    'video',
  ]);
});

test('the media ledger survives normalizeMeta so a text run cannot erase it', async () => {
  const { transport, orchestrator } = await setup({
    files: { 'storyboard.json': JSON.stringify(STORYBOARD) },
    forms: ['cover', 'storyboard'],
  });
  await orchestrator.run();

  const saved = readJson(transport, 'meta.json');
  const normalized = creative.normalizeMeta(saved);
  assert.equal(normalized.cover, 'assets/cover.png');
  assert.ok(normalized.media, 'meta.media is carried through validation');
  assert.equal(normalized.media.jobs, saved.media.jobs);
  assert.deepEqual(normalized.media.artifacts, saved.media.artifacts);
  assert.deepEqual(normalized.tokens, saved.tokens);

  // A truncated ledger is dropped, not fatal: the text line must still load.
  const broken = creative.normalizeMeta({ ...saved, media: 'not-a-ledger' });
  assert.equal(broken.media, undefined);
});

// ── 11. cancel ──────────────────────────────────────────────────────────────

test('cancel stops the next slot, keeps what landed and cancels the in-flight job', async () => {
  const gate = deferred();
  const { transport, fake, orchestrator } = await setup({
    form: 'storyboard',
    files: { 'storyboard.json': JSON.stringify(STORYBOARD) },
    forms: ['storyboard'],
    media: {
      hook: async (jobId, spec) => {
        if (spec.out === 'assets/panel-02.png') await gate.promise;
      },
    },
  });

  const running = orchestrator.run();
  await waitFor(() => fake.waited.length === 2);
  await orchestrator.cancel();
  gate.resolve();
  const result = await running;

  assert.ok(fake.cancelled.includes('mjob_2'), 'the in-flight job is cancelled');
  assert.equal(fake.submitted.length, 2, 'panel 3 is never submitted after cancel');
  assert.equal(result.status, 'partial');
  assert.ok(result.skipped.some((skip) => skip.reason === 'run cancelled'));
  const work = readJson(transport, 'work.json');
  assert.deepEqual(
    work.panels.map((panel) => panel.index),
    [1, 2],
  );
});
