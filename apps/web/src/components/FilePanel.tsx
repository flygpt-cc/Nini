import clsx from 'clsx';
import { FilePreviewDialog } from './FilePreviewDialog';
import { parsePatch } from 'diff';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { MAX_FILE_BYTES, NiniApiError, fileTooLargeHint, isAbortError } from '../lib/api';
import { classifyLine, type DiffLineKind } from '../lib/diffLines';
import {
  applySaveOutcome,
  fileTooLarge,
  hasUnsavedChanges,
  unsavedDiffEntry,
  type EditorState,
  type SaveOutcome,
} from '../lib/editorDiff';
import { errorText } from '../lib/format';
import { t } from '../lib/i18n';
import { mediaCaps, previewMediaArtifact, type MediaArtifact } from '../lib/media';
import { mediaOriginFor } from '../lib/mediaRuntime';
import {
  breadcrumb,
  fetchFileContent,
  fetchFileDiff,
  fetchFileTree,
  fileRootFor,
  parentDir,
  reconcileDirectory,
  writeFileContent,
} from '../lib/sessionPath';
import type { FileNode } from '../lib/types';
import { useStore } from '../store/useStore';

type Mode = 'preview' | 'edit' | 'diff';

/** Keep the CSS classes the panel already shipped with (capture scripts look
 * for `.diff-line.is-add`) and let `context` stay unstyled (default text). */
const KIND_CLASS: Record<DiffLineKind, string> = {
  add: 'is-add',
  del: 'is-del',
  hunk: 'is-hunk',
  meta: 'is-meta',
  context: 'is-context',
};

function DiffView({ patch }: { patch: string }) {
  if (!patch.trim()) return <p className="muted small">{t('file.diff.empty')}</p>;
  let files: ReturnType<typeof parsePatch>;
  try {
    files = parsePatch(patch);
  } catch {
    files = [];
  }
  if (files.length === 0) return <pre className="diff-raw">{patch}</pre>;
  return (
    <div className="diff">
      {files.map((file, fileIndex) => (
        <div key={`${file.newFileName}-${fileIndex}`} className="diff-file">
          <div className="diff-head">{file.newFileName || file.oldFileName}</div>
          {file.hunks.map((hunk, hunkIndex) => (
            <div key={hunkIndex} className="diff-hunk">
              <div className="diff-hunk-head">
                {`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`}
              </div>
              {hunk.lines.map((line, lineIndex) => (
                <div key={lineIndex} className={clsx('diff-line', KIND_CLASS[classifyLine(line)])}>
                  {line || ' '}
                </div>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * `root` is the absolute directory the panel is showing (`?root=`); `path` is
 * relative to it. Both travel with every read/write so the editor can never
 * drift back to the daemon workspace while the tree is on the session's cwd.
 */
function FileEditor({
  root,
  session,
  path,
  onClose,
}: {
  root: string | null;
  session: string | null;
  path: string;
  onClose: () => void;
}) {
  const transport = useStore((state) => state.transport);
  const [mode, setMode] = useState<Mode>('preview');
  const [content, setContent] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [hash, setHash] = useState('');
  const [diff, setDiff] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  // The local (draft vs disk) diff is computed in the browser and rendered by
  // the same `<DiffView>`; it never travels through the transport.
  const [showUnsaved, setShowUnsaved] = useState(false);
  const unsaved = useMemo(() => unsavedDiffEntry(path, content, draft), [path, content, draft]);
  const dirty = hasUnsavedChanges(content, draft);
  const unsavedOpen = showUnsaved && unsaved !== null;

  // A save (or a reload) clears the dirty flag; the expanded local diff goes
  // with it instead of lingering over fresh content.
  useEffect(() => {
    if (!dirty) setShowUnsaved(false);
  }, [dirty]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!transport) return;
      setLoading(true);
      setNotice(null);
      try {
        const file = await fetchFileContent(transport, { root, session, path, signal });
        const bytes = new TextEncoder().encode(file.content).length;
        if (fileTooLarge(bytes, MAX_FILE_BYTES)) {
          throw new NiniApiError(
            413,
            'file_too_large',
            t('file.tooLarge', {
              hint: fileTooLargeHint(),
              size: (bytes / 1024 / 1024).toFixed(1),
            }),
          );
        }
        setContent(file.content);
        setDraft(file.content);
        setHash(file.hash);
      } catch (error) {
        if (isAbortError(error)) return;
        setNotice({ kind: 'err', text: errorText(error) });
      } finally {
        setLoading(false);
      }
    },
    [transport, root, session, path],
  );

  // Leaving the file (or switching to another one) cancels its read.
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const openDiff = async () => {
    if (!transport) return;
    try {
      const patch = await fetchFileDiff(transport, { root, session, path });
      setDiff(patch);
      setMode('diff');
    } catch (error) {
      setNotice({ kind: 'err', text: t('file.diffFailed', { message: errorText(error) }) });
    }
  };

  const save = async () => {
    if (!transport) return;
    // One reducer owns the state transition; a conflict returns every field
    // unchanged, so the draft survives the 409 instead of being replaced by the
    // server's copy.
    const currentState: EditorState = { content, draft, hash, notice: null };
    const settle = (outcome: SaveOutcome) => {
      const next = applySaveOutcome(currentState, outcome);
      setContent(next.content);
      setDraft(next.draft);
      setHash(next.hash);
    };
    try {
      const result = await writeFileContent(transport, {
        root,
        session,
        path,
        content: draft,
        expected_hash: hash || undefined,
      });
      settle({ ok: true, hash: result.hash });
      setNotice({ kind: 'ok', text: t('files.saved') });
    } catch (error) {
      if (error instanceof NiniApiError && error.status === 409) {
        settle({ ok: false, conflict: true });
        setNotice({ kind: 'err', text: t('files.saveConflict') });
      } else {
        settle({ ok: false });
        setNotice({ kind: 'err', text: t('file.saveFailed', { message: errorText(error) }) });
      }
    }
  };

  return (
    <div className="file-editor">
      <div className="file-toolbar">
        <button type="button" className="icon-btn" onClick={onClose} title={t('file.back')}>
          ←
        </button>
        <span className="file-path" title={path}>
          {path}
        </span>
        <span className="spacer" />
        {mode === 'edit' && unsaved && (
          <button
            type="button"
            className={clsx('btn small', unsavedOpen && 'is-active')}
            aria-pressed={unsavedOpen}
            title={t(unsaved.hintKey)}
            onClick={() => setShowUnsaved((open) => !open)}
          >
            {t(unsaved.labelKey)}
            {unsaved.badge && <span className="diff-badge">{unsaved.badge}</span>}
          </button>
        )}
      </div>

      <div className="file-tabs">
        {(['preview', 'edit', 'diff'] as Mode[]).map((item) => (
          <button
            key={item}
            type="button"
            className={clsx('tab', mode === item && 'is-active')}
            onClick={() => {
              setShowUnsaved(false);
              if (item === 'diff') void openDiff();
              else setMode(item);
            }}
          >
            {item === 'preview'
              ? t('file.tabs.preview')
              : item === 'edit'
                ? t('file.tabs.edit')
                : t('file.tabs.diff')}
          </button>
        ))}
        <span className="spacer" />
        <button type="button" className="btn small" onClick={() => void load()}>
          {t('file.reload')}
        </button>
        <button
          type="button"
          className="btn small primary"
          disabled={!dirty}
          onClick={() => void save()}
        >
          {t('action.save')}
          {dirty ? ' •' : ''}
        </button>
      </div>

      {notice && (
        <div className={clsx('banner', notice.kind === 'err' ? 'is-error' : 'is-ok')}>
          {notice.text}
        </div>
      )}

      <div className="file-body">
        {/* T656：读文件时不再把整个预览区留成一句「加载中…」。给 3 行骨架，
            面板高度与内容形状都在，文件到了直接换文本（不是 spinner/空屏）。 */}
        {loading && (
          <div className="file-skeleton" role="status" aria-label={t('file.loading')} data-testid="file-skeleton">
            {['a', 'b', 'c'].map((row, index) => (
              <span
                key={row}
                className={clsx('file-skeleton-row', index === 2 && 'is-short')}
                aria-hidden="true"
              />
            ))}
          </div>
        )}
        {!loading && mode === 'preview' && <pre className="file-preview">{content ?? ''}</pre>}
        {!loading && mode === 'edit' && unsavedOpen && unsaved && !unsaved.timedOut && (
          <DiffView patch={unsaved.patch} />
        )}
        {!loading && mode === 'edit' && unsavedOpen && unsaved?.timedOut && (
          <p className="muted small">{t('file.unsavedTooLarge')}</p>
        )}
        {!loading && mode === 'edit' && !unsavedOpen && (
          <textarea
            className="file-textarea"
            value={draft}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
          />
        )}
        {!loading && mode === 'diff' && <DiffView patch={diff} />}
      </div>

      {content !== null && (
        <div className="file-foot muted small">
          {t('file.meta', { chars: content.length, hash: hash || '—' })}
        </div>
      )}
    </div>
  );
}

function TreeEntry({
  node,
  depth,
  root,
  session,
  onOpen,
}: {
  node: FileNode;
  depth: number;
  /** Absolute `?root=` the panel opened; `null` = the daemon workspace. */
  root: string | null;
  /** Active session id (`?session=`) so its cwd is a valid root. */
  session: string | null;
  onOpen: (node: FileNode) => void;
}) {
  const transport = useStore((state) => state.transport);
  const [expanded, setExpanded] = useState(false);
  // `parseTree` fills `children: []` for every directory, so an empty array is
  // "not loaded yet", not "empty": treat it as null and fetch on first expand.
  const initialChildren = node.children && node.children.length > 0 ? node.children : null;
  const [children, setChildren] = useState<FileNode[] | null>(initialChildren);
  const [loading, setLoading] = useState(false);

  const toggle = async () => {
    if (node.type !== 'dir') {
      onOpen(node);
      return;
    }
    const next = !expanded;
    setExpanded(next);
    if (next && children === null && transport) {
      setLoading(true);
      try {
        // The nested read must carry the same `?session=`: the server accepts
        // that session's cwd as a root, and dropping it here answered 403
        // root_not_allowed for every directory outside the daemon workspace
        // (user report: 点目录不展开、文件打不开).
        setChildren(
          await fetchFileTree(transport, { root, session, path: node.path, depth: 1 }),
        );
      } catch {
        setChildren([]);
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <li className="tree-entry">
      <button
        type="button"
        className={clsx('tree-row', node.type === 'dir' ? 'is-dir' : 'is-file')}
        style={{ paddingLeft: 8 + depth * 12 }}
        onClick={() => void toggle()}
        title={node.path}
      >
        <span className="tree-caret" aria-hidden="true">
          {node.type === 'dir' ? (expanded ? '▾' : '▸') : '·'}
        </span>
        <span className="tree-name">{node.name}</span>
        {loading && <span className="muted small">…</span>}
      </button>
      {expanded && children && children.length > 0 && (
        <ul className="tree">
          {children.map((child) => (
            <TreeEntry
              key={child.path}
              node={child}
              depth={depth + 1}
              root={root}
              session={session}
              onOpen={onOpen}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function FilePanel() {
  const transport = useStore((state) => state.transport);
  const fileVersion = useStore((state) => state.fileVersion);
  // The panel is 文件面板 of **the open session**, so its tree root is that
  // session's `cwd` (the project path), not the daemon workspace. Read as three
  // primitives so a session switch / a PATCH-cwd move re-renders, but a watcher
  // tick that only bumps `fileVersion` does not.
  const sessionCwd = useStore((state) =>
    state.activeSessionId ? (state.sessions[state.activeSessionId]?.cwd ?? null) : null,
  );
  // T1284: the panel also needs the row's hidden echo-bucket identity
  // (`project_id: null` / engine) so it never prints `$NINI_HOME/echo`.
  const sessionEngine = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId]?.engine : undefined,
  );
  const sessionProjectId = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId]?.project_id : undefined,
  );
  // The server treats this session's cwd as a valid `?root=` even when it sits
  // outside the workspace (an ACP agent can run anywhere), and applies no
  // in-session approval there.
  const activeSessionId = useStore((state) => state.activeSessionId);
  const workspace = useStore((state) => state.server?.workspace ?? null);
  const projects = useStore((state) => state.projects);
  const capabilities = useStore((state) => state.server?.capabilities);
  // 图片 / 视频预览要的字节来源（与 `MediaArtifactPart` 同源，只取原始值）。
  const connectionMode = useStore((state) => state.mode);
  const uploadBaseUrl = useStore((state) => state.uploadBaseUrl);
  const uploadToken = useStore((state) => state.uploadToken);

  const location = fileRootFor(
    { cwd: sessionCwd, engine: sessionEngine, project_id: sessionProjectId },
    { workspace, projects, capabilities },
  );

  const [nodes, setNodes] = useState<FileNode[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  /**
   * The centered preview (用户要求：文件点击预览走居中弹窗). A tree click fills
   * this instead of replacing the tree with the inline editor; the editor is one
   * button away inside the dialog.
   */
  const [preview, setPreview] = useState<{
    path: string;
    text: string;
    loading: boolean;
    error: string | null;
    /** 图片 / 视频预览的产物描述；`null` = 文本预览。 */
    media: MediaArtifact | null;
  } | null>(null);
  const previewSeq = useRef(0);
  const [reload, setReload] = useState(0);
  // The absolute directory currently requested as `?root=`. Navigation (the
  // breadcrumb / 上一级) above the session cwd moves it, but never past
  // `location.ceiling` (the project root) — the service would 403 anyway.
  const [dir, setDir] = useState<string | null>(location.root);
  const rootRef = useRef<string | null>(location.root);

  // Session switched, or the open session was moved to another project: re-open
  // at the new session's cwd. A watcher refresh (same root) keeps the user's
  // navigation where it was.
  useEffect(() => {
    const next = reconcileDirectory(dir, rootRef.current, location.root);
    rootRef.current = location.root;
    if (next === dir) return;
    setDir(next);
    setNodes(null);
    setSelected(null);
  }, [location.root, dir]);

  useEffect(() => {
    if (!transport) return;
    let cancelled = false;
    const controller = new AbortController();
    setError(null);
    // `file.changed` is a watcher firehose (an agent's writes plus the service's
    // own db/log churn can emit dozens per second). Refresh once per quiet
    // window instead of one recursive tree walk per event.
    const timer = setTimeout(
      () => {
        fetchFileTree(transport, {
          // Depth 1: no prefetch. A directory's children load when the user
          // expands it, and only the paths they actually open cost a request.
          root: dir,
          session: activeSessionId ?? null,
          path: '.',
          depth: 1,
          signal: controller.signal,
        })
          .then((result) => {
            if (!cancelled) setNodes(result);
          })
          .catch((cause: unknown) => {
            if (!cancelled && !isAbortError(cause)) setError(errorText(cause));
          });
      },
      fileVersion === 0 ? 0 : 500,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [transport, fileVersion, reload, dir]);

  const openPreview = (node: FileNode) => {
    if (!transport) return;
    const path = node.path;
    const sequence = ++previewSeq.current;
    // 图片 / 视频不读文本：`fetchFileContent` 只会把二进制塞进 `<pre>`。
    // 字节由 `MediaArtifact` 走 `files.raw` + 短命 `mt=` 取（能力位不够时它
    // 自己显示降级原因）。
    const media = previewMediaArtifact(path, node.size ?? 0);
    if (media) {
      setPreview({ path, text: '', loading: false, error: null, media });
      return;
    }
    setPreview({ path, text: '', loading: true, error: null, media: null });
    fetchFileContent(transport, { root: dir, session: activeSessionId ?? null, path })
      .then((file) => {
        if (sequence !== previewSeq.current) return;
        setPreview({ path, text: file.content ?? '', loading: false, error: null, media: null });
      })
      .catch((cause: unknown) => {
        if (sequence !== previewSeq.current) return;
        setPreview({ path, text: '', loading: false, error: errorText(cause), media: null });
      });
  };

  if (selected) {
    return <FileEditor root={dir} session={activeSessionId ?? null} path={selected} onClose={() => setSelected(null)} />;
  }

  const up = parentDir(dir, location.ceiling);
  const crumbs = dir && location.ceiling ? breadcrumb(dir, location.ceiling) : [];
  const go = (next: string) => {
    setDir(next);
    setSelected(null);
  };

  return (
    <div className="file-panel">
      <div className="panel-head">
        <span>{t('files.title')}</span>
        <button
          type="button"
          className="icon-btn"
          title={t('file.refresh')}
          onClick={() => setReload((v) => v + 1)}
        >
          ⟳
        </button>
      </div>
      {crumbs.length > 0 && (
        <div className="file-nav" title={dir ?? undefined}>
          <button
            type="button"
            className="icon-btn file-up"
            title={t('files.up')}
            aria-label={t('files.up')}
            disabled={up === null}
            onClick={() => up && go(up)}
          >
            ↑
          </button>
          <nav className="file-crumbs" aria-label={t('files.location')}>
            {crumbs.map((crumb, index) => (
              <span key={crumb.path} className="file-crumb-item">
                {index > 0 && (
                  <span className="file-crumb-sep" aria-hidden="true">
                    /
                  </span>
                )}
                <button
                  type="button"
                  className={clsx('file-crumb', index === crumbs.length - 1 && 'is-current')}
                  disabled={index === crumbs.length - 1}
                  onClick={() => go(crumb.path)}
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </nav>
        </div>
      )}
      {location.outside && location.cwd ? (
        <div className="banner" data-testid="file-outside-workspace">
          {t('file.outsideWorkspace', { path: location.cwd })}
        </div>
      ) : null}
      {error && <div className="banner is-error">{t('file.treeError', { message: error })}</div>}
      {nodes === null && !error && (
        // T656：文件树首次读取用 3 行骨架代替一句「加载中…」（行内，不遮面板）。
        <div className="file-skeleton" data-testid="file-tree-skeleton">
          {['a', 'b', 'c'].map((row, index) => (
            <span
              key={row}
              className={clsx('file-skeleton-row', index === 2 && 'is-short')}
              aria-hidden="true"
            />
          ))}
        </div>
      )}
      {nodes !== null && nodes.length === 0 && !error && (
        <p className="muted small">{t('empty.files.title')}</p>
      )}
      {nodes !== null && nodes.length > 0 && (
        <ul className="tree root">
          {nodes.map((node) => (
            <TreeEntry key={node.path} node={node} depth={0} root={dir} session={activeSessionId ?? null} onOpen={openPreview} />
          ))}
        </ul>
      )}
      <p className="panel-foot muted small">{t('files.previewHint')}</p>
      {preview && (
        <FilePreviewDialog
          path={preview.path}
          text={preview.text}
          loading={preview.loading}
          error={preview.error}
          media={
            preview.media
              ? {
                  artifact: preview.media,
                  caps: mediaCaps(capabilities),
                  origin: mediaOriginFor({ mode: connectionMode, uploadBaseUrl, uploadToken }),
                }
              : null
          }
          onClose={() => {
            previewSeq.current += 1;
            setPreview(null);
          }}
          onEdit={() => {
            const target = preview.path;
            previewSeq.current += 1;
            setPreview(null);
            setSelected(target);
          }}
        />
      )}
    </div>
  );
}
