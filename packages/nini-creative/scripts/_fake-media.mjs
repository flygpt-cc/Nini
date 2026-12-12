/**
 * In-memory `MediaTransport` for the tests: no network, no child process, no
 * real filesystem. Every call is observable (`submitted`, `waited`,
 * `cancelled`) and every job outcome is scriptable:
 *
 *   failOnce     — first submit for that `out` fails, the retry succeeds
 *   failAlways   — every submit for that `out` fails
 *   zeroBytes    — job reports done but writes a 0-byte file
 *   skipWrite    — job reports done with a plausible size but writes nothing
 *   hook         — async hook inside `wait()`, used to drive `cancel()`
 *
 * The artifact store is deliberately injectable so two fake instances can share
 * one work directory across runs (the resume/idempotency tests need that).
 */

export function makeGenerators({ without = [] } = {}) {
  const all = [
    {
      id: 'img-local',
      kind: 'image',
      label: '本地图像',
      available: true,
      reason: null,
      output_ext: '.png',
    },
    {
      id: 'tts-local',
      kind: 'audio',
      label: '本地 TTS',
      available: true,
      reason: null,
      output_ext: '.m4a',
    },
    {
      id: 'ffmpeg-concat',
      kind: 'concat',
      label: '音频拼接',
      available: true,
      reason: null,
      output_ext: '.m4a',
    },
    {
      id: 'ffmpeg-video',
      kind: 'video',
      label: '视频合成',
      available: true,
      reason: null,
      output_ext: '.mp4',
    },
    {
      id: 'bgm-local',
      kind: 'music',
      label: '背景音乐',
      available: true,
      reason: null,
      output_ext: '.m4a',
    },
  ];
  return all
    .filter((generator) => !without.includes(generator.kind) && !without.includes(generator.id))
    .map((generator) => ({ ...generator }));
}

export class FakeMediaTransport {
  constructor({
    generators = makeGenerators(),
    artifacts = new Map(),
    failOnce = [],
    failAlways = [],
    zeroBytes = [],
    skipWrite = [],
    hook = null,
    defaultBytes = 4096,
  } = {}) {
    // `catalog`, not `generators`: the transport method has that name.
    this.catalog = generators.map((generator) => ({ ...generator }));
    this.artifacts = artifacts;
    this.failOnce = new Map(failOnce.map((path) => [path, 1]));
    this.failAlways = new Set(failAlways);
    this.zeroBytes = new Set(zeroBytes);
    this.skipWrite = new Set(skipWrite);
    this.hook = hook;
    this.defaultBytes = defaultBytes;

    this.submitted = [];
    this.statuses = new Map();
    this.waited = [];
    this.cancelled = [];
    this.generatorCalls = 0;
  }

  async generators() {
    this.generatorCalls += 1;
    return this.catalog.map((generator) => ({ ...generator }));
  }

  async submit(job) {
    const spec = {
      ...job,
      inputs: [...job.inputs],
      params: { ...job.params },
    };
    this.submitted.push(spec);
    const jobId = `mjob_${this.submitted.length}`;
    this.statuses.set(jobId, this.decide(spec, jobId));
    return { job_id: jobId, status: 'queued' };
  }

  decide(spec, jobId) {
    const base = {
      job_id: jobId,
      exit_code: 0,
      duration_ms: 120,
      bytes: this.defaultBytes + this.submitted.length,
      error: null,
    };

    if (this.failAlways.has(spec.out)) {
      return { ...base, status: 'failed', exit_code: 1, bytes: null, error: 'renderer exploded' };
    }
    const remaining = this.failOnce.get(spec.out) ?? 0;
    if (remaining > 0) {
      this.failOnce.set(spec.out, remaining - 1);
      return { ...base, status: 'failed', exit_code: 1, bytes: null, error: 'renderer exploded' };
    }
    if (this.zeroBytes.has(spec.out)) {
      this.artifacts.set(spec.out, 0);
      return { ...base, status: 'done', bytes: 0 };
    }
    if (!this.skipWrite.has(spec.out)) {
      this.artifacts.set(spec.out, base.bytes);
    }
    return { ...base, status: 'done' };
  }

  async wait(jobId) {
    this.waited.push(jobId);
    if (this.hook) await this.hook(jobId, this.specOf(jobId));
    const status = this.statuses.get(jobId);
    if (!status) throw new Error(`unknown job ${jobId}`);
    return { ...status };
  }

  async cancel(jobId) {
    this.cancelled.push(jobId);
  }

  async stat(out) {
    if (!this.artifacts.has(out)) return { exists: false, bytes: 0 };
    return { exists: true, bytes: this.artifacts.get(out) };
  }

  specOf(jobId) {
    const position = Number(String(jobId).replace('mjob_', '')) - 1;
    return this.submitted[position];
  }
}
