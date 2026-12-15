/**
 * In-memory `CreativeTransport` for the tests: no network, no real filesystem,
 * and every call is observable (`prompts`, `aborts`, `sessions`, `tokenReads`).
 *
 * `tokens()` is cumulative per session, mirroring the daemon's console-log
 * accounting; each `prompt()` consumes a fixed, configurable slice.
 */

export const DEFAULT_TOKENS_PER_PROMPT = { input: 300, output: 600, reasoning: 40 };

export function chapterIndexFromPrompt(text) {
  const matches = [...text.matchAll(/\[\[nini:chapter:(\d+)\]\]/g)];
  return matches.length === 1 ? Number(matches[0][1]) : null;
}

export function chapterPath(index) {
  return `chapters/ch-${String(index).padStart(2, '0')}.md`;
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class FakeTransport {
  constructor({
    files = {},
    tokensPerPrompt = DEFAULT_TOKENS_PER_PROMPT,
    writeChapterOnPrompt = true,
    skipChapterFile = [],
    hook = null,
    failPrompt = null,
    /**
     * `'kill'` (default) = abort really kills the in-flight turn.
     * `'late'` = the turn was already over when the stop arrived, so the daemon
     * answers `aborted: false` and nothing is killed (T820 竞态 1).
     */
    abortMode = 'kill',
    /** Awaited inside `createSession`: models a session that opens slowly. */
    createGate = null,
  } = {}) {
    this.files = new Map(Object.entries(files));
    this.tokensPerPrompt = { ...tokensPerPrompt };
    this.writeChapterOnPrompt = writeChapterOnPrompt;
    this.skipChapterFile = new Set(skipChapterFile);
    this.hook = hook;
    this.failPrompt = failPrompt;
    this.abortMode = abortMode;
    this.createGate = createGate;

    this.prompts = [];
    this.promptSessions = [];
    this.aborts = [];
    this.abortReports = [];
    this.sessions = [];
    this.writes = [];
    this.tokenReads = 0;
    this.tokenTotals = { input: 0, output: 0, reasoning: 0 };
    this.aborted = false;
    this.pending = null;
  }

  async createSession({ cwd, title }) {
    const sessionId = `ses_${this.sessions.length + 1}`;
    this.sessions.push({ sessionId, cwd, title });
    if (this.createGate) await this.createGate;
    return { sessionId };
  }

  async prompt({ sessionId, text }) {
    // `aborted` describes *the current turn* only: a stop must not poison the
    // session for the next run (the real transport is a stateless REST client).
    this.aborted = false;
    this.prompts.push(text);
    this.promptSessions.push(sessionId);

    this.tokenTotals.input += this.tokensPerPrompt.input;
    this.tokenTotals.output += this.tokensPerPrompt.output;
    this.tokenTotals.reasoning += this.tokensPerPrompt.reasoning;

    const chapterIndex = chapterIndexFromPrompt(text);
    const context = { chapterIndex, text, sessionId, transport: this };

    if (this.failPrompt) {
      const error = this.failPrompt(context);
      if (error) throw error;
    }

    const gate = deferred();
    this.pending = gate;
    // The gate only ever rejects (abort). Swallow a late rejection so a settled
    // race cannot become an unhandled rejection.
    gate.promise.catch(() => {});
    try {
      const work = this.hook ? this.hook(context) : Promise.resolve();
      await Promise.race([work, gate.promise]);
    } finally {
      this.pending = null;
    }
    if (this.aborted) throw new Error('prompt aborted');

    if (
      this.writeChapterOnPrompt &&
      chapterIndex !== null &&
      !this.skipChapterFile.has(chapterIndex)
    ) {
      const path = chapterPath(chapterIndex);
      if (!this.files.has(path)) {
        this.files.set(
          path,
          `# 第 ${chapterIndex} 章\n\n这是第 ${chapterIndex} 章的正文。\n\n<!-- nini:chapter:end -->\n`,
        );
      }
    }
  }

  async abort({ sessionId }) {
    this.aborts.push(sessionId);
    // `'late'`: the turn had already finished, so the daemon reports
    // `aborted: false` and kills nothing (T820 竞态 1 — 取消晚到手).
    if (this.abortMode === 'late') {
      this.abortReports.push({ aborted: false });
      return { aborted: false };
    }
    this.aborted = true;
    this.abortReports.push({ aborted: true });
    if (this.pending) this.pending.reject(new Error('aborted'));
    return { aborted: true };
  }

  async readText({ path }) {
    if (!this.files.has(path)) {
      const error = new Error(`ENOENT: no such file, open '${path}'`);
      error.code = 'ENOENT';
      throw error;
    }
    return this.files.get(path);
  }

  async writeText({ path, text }) {
    this.files.set(path, text);
    this.writes.push(path);
  }

  async listDir({ path }) {
    const dir = path === undefined || path === null ? '' : path;
    const prefix = dir === '' || dir === '.' ? '' : `${dir.replace(/\/+$/, '')}/`;
    const dirs = new Map();
    const files = new Map();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash === -1) files.set(rest, 'file');
      else dirs.set(rest.slice(0, slash), 'dir');
    }
    const entries = [
      ...[...dirs.keys()].map((name) => ({ name, kind: 'dir' })),
      ...[...files.keys()].map((name) => ({ name, kind: 'file' })),
    ];
    if (entries.length === 0 && prefix !== '') {
      const error = new Error(`ENOENT: no such directory, scandir '${dir}'`);
      error.code = 'ENOENT';
      throw error;
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  async tokens() {
    this.tokenReads += 1;
    return { ...this.tokenTotals };
  }
}

export async function waitFor(predicate, { timeout = 2000, interval = 5 } = {}) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
