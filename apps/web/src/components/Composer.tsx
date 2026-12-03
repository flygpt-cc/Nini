/**
 * The message composer.
 *
 * Two inline menus live here, both driven by `lib/composerTrigger.ts`:
 *
 *  - `/` at the start of a word → command palette (`/new`, `/model`, …). It is a
 *    *composer* menu, not a separate screen: the draft stays visible and Esc
 *    simply puts it away.
 *  - `@` at the start of a word → workspace file completion fed by
 *    `GET /api/files/search` (150 ms debounce). Enter inserts `@path`; a
 *    directory inserts `@dir/` and immediately re-opens on the new segment.
 *
 * The menu is anchored above the textarea (`bottom: 100%`) so it never covers
 * what the user is typing, and every row is a real `<button>` for keyboard and
 * screen-reader parity. `@path` is plain text: the wire protocol is untouched.
 */

import clsx from 'clsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import { COMMANDS, commandSearchText, type CommandId } from '../lib/composerCommands';
import {
  applyCompletion,
  fileInsertion,
  findTrigger,
  fuzzyScore,
  type Trigger,
} from '../lib/composerTrigger';
import { listenFileDrop, pickFiles } from '../lib/desktop';
import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';

interface FileHit {
  path: string;
  kind: 'file' | 'dir';
  size?: number;
  mtime?: number;
}

interface MenuRowBase {
  key: string;
  label: string;
  detail?: string;
  icon?: string;
}

type MenuRow =
  | (MenuRowBase & { kind: 'command'; command: CommandId })
  | (MenuRowBase & { kind: 'file'; file: FileHit })
  | (MenuRowBase & { kind: 'hint' });

const FILE_LIMIT = 20;
const DEBOUNCE_MS = 150;

/** Small, monochrome glyph per file type — no emoji, archive-style. */
function fileGlyph(hit: FileHit): string {
  if (hit.kind === 'dir') return '▤';
  const name = hit.path.split('/').pop() ?? hit.path;
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() : '';
  if (
    ['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'rb', 'c', 'cpp', 'sh'].includes(ext ?? '')
  )
    return '‹›';
  if (['md', 'mdx', 'txt'].includes(ext ?? '')) return '¶';
  if (ext === 'json' || ext === 'yaml' || ext === 'yml' || ext === 'toml') return '{}';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext ?? '')) return '▧';
  return '·';
}

export function Composer() {
  const session = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  const sending = useStore((state) =>
    state.activeSessionId ? state.sending[state.activeSessionId] === true : false,
  );
  const connected = useStore((state) => state.status === 'connected');
  const client = useStore((state) => state.transport);
  const sendPrompt = useStore((state) => state.sendPrompt);
  const newSession = useStore((state) => state.newSession);
  const notify = useStore((state) => state.notify);
  const abort = useStore((state) => state.abort);

  const [text, setText] = useState('');
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [active, setActive] = useState(0);
  /** Esc closed the menu for this trigger run; typing re-arms it. */
  const [suppressed, setSuppressed] = useState(false);
  /** Same flag as a ref: `keyup` fires before React commits the state update. */
  const suppressedRef = useRef(false);
  const [hits, setHits] = useState<FileHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);

  // Publish the composer's height as `--composer-h` so the phone bottom sheet
  // (permission card) and the floating panel dock can sit exactly above it
  // instead of guessing a magic number.
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const publish = () => {
      document.documentElement.style.setProperty(
        '--composer-h',
        `${Math.ceil(element.getBoundingClientRect().height)}px`,
      );
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const running = sending || session?.status === 'running';
  const canSend = Boolean(session) && connected && !running && text.trim().length > 0;

  // ---------------------------------------------------------------- triggers
  const syncTrigger = useCallback((value: string, caret: number) => {
    setTrigger(findTrigger(value, caret));
  }, []);

  const setMenuSuppressed = useCallback((value: boolean) => {
    suppressedRef.current = value;
    setSuppressed(value);
  }, []);

  const onChange = (value: string, caret: number) => {
    setText(value);
    setMenuSuppressed(false);
    syncTrigger(value, caret);
  };

  /** Caret moved without typing (arrows, click): follow the new position. */
  const onCaretMove = () => {
    const element = textareaRef.current;
    if (!element || suppressedRef.current) return;
    syncTrigger(element.value, element.selectionStart ?? element.value.length);
  };

  // Menu rows: commands are filtered locally, files come from the service.
  const rows = useMemo<MenuRow[]>(() => {
    if (!trigger) return [];
    if (trigger.kind === 'slash') {
      const matched = COMMANDS.map((command) => ({
        command,
        score: fuzzyScore(trigger.query, commandSearchText(command, t(command.descriptionKey))),
      }))
        .filter((entry) => entry.score !== null)
        .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
        .map((entry) => ({
          key: `cmd:${entry.command.id}`,
          kind: 'command' as const,
          label: entry.command.insert,
          detail: t(entry.command.descriptionKey),
          command: entry.command.id,
        }));
      if (matched.length > 0) return matched;
      return [
        {
          key: 'hint:unknown',
          kind: 'hint',
          label: t('composer.menu.unknown', { name: trigger.query }),
          detail: t('composer.menu.unknownHint'),
        },
      ];
    }
    if (trigger.query.trim().length === 0) {
      return [{ key: 'hint:type', kind: 'hint', label: t('composer.menu.filesHint') }];
    }
    if (searching) {
      return [{ key: 'hint:loading', kind: 'hint', label: t('composer.menu.searching') }];
    }
    if (searchError) {
      return [{ key: 'hint:error', kind: 'hint', label: t('composer.menu.searchFailed') }];
    }
    if (hits.length === 0) {
      return [{ key: 'hint:none', kind: 'hint', label: t('composer.menu.noFiles') }];
    }
    return hits.map((hit) => ({
      key: `file:${hit.path}`,
      kind: 'file' as const,
      label: hit.path,
      icon: fileGlyph(hit),
      detail: hit.kind === 'dir' ? t('composer.menu.dirTag') : undefined,
      file: hit,
    }));
  }, [trigger, hits, searching, searchError]);

  // A new trigger (typing, or clicking into another `@`) restarts the cursor.
  useEffect(() => {
    setActive(0);
  }, [trigger?.kind, trigger?.start, trigger?.query]);

  const menuOpen = trigger !== null && !suppressed && rows.length > 0;

  // 150 ms debounce; responses that lost the race are dropped by sequence.
  useEffect(() => {
    if (!trigger || trigger.kind !== 'at' || suppressed) return;
    const query = trigger.query.trim();
    if (!query || !client) {
      setHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchError(false);
    const seq = (requestSeq.current += 1);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const body = await client.transport.request<{ items: FileHit[] }>(
            'GET',
            `/api/files/search?q=${encodeURIComponent(query)}&limit=${FILE_LIMIT}`,
            undefined,
            { cache: false },
          );
          if (seq !== requestSeq.current) return;
          setHits(Array.isArray(body?.items) ? body.items.slice(0, FILE_LIMIT) : []);
          setSearching(false);
        } catch {
          if (seq !== requestSeq.current) return;
          setSearchError(true);
          setSearching(false);
        }
      })();
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [trigger, suppressed, client]);

  // ---------------------------------------------------------------- actions
  const focusEnd = (caret?: number) => {
    window.requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      if (caret !== undefined) element.setSelectionRange(caret, caret);
    });
  };

  const closeMenu = () => {
    setMenuSuppressed(true);
  };

  const insertFile = (hit: FileHit) => {
    const element = textareaRef.current;
    const caret = element?.selectionStart ?? text.length;
    const live = findTrigger(text, caret) ?? trigger;
    if (!live) return;
    const insertion = fileInsertion(hit.path, hit.kind, live.start === 0);
    const next = applyCompletion(text, caret, live, insertion);
    setText(next.text);
    // A directory keeps the menu alive on the new segment (`@src/`); a file
    // closes it so the next Enter sends the prompt.
    setMenuSuppressed(hit.kind !== 'dir');
    focusEnd(next.caret);
    if (hit.kind === 'dir') setTrigger(findTrigger(next.text, next.caret));
  };

  const runCommand = (id: CommandId) => {
    setText('');
    setTrigger(null);
    setMenuSuppressed(true);
    switch (id) {
      case 'new':
        void newSession();
        break;
      case 'sessions':
        window.dispatchEvent(new CustomEvent('nini:open-sessions'));
        break;
      case 'model':
        window.dispatchEvent(new CustomEvent('nini:open-model'));
        break;
      case 'files':
        window.dispatchEvent(new CustomEvent('nini:open-panel', { detail: 'files' }));
        break;
      case 'terminal':
        window.dispatchEvent(new CustomEvent('nini:open-panel', { detail: 'terminal' }));
        break;
      case 'theme':
        // Opens the top-bar appearance menu (three radio options); choosing a
        // row goes through the same `applyTheme` used by the cycle button.
        // The menu takes focus, so do not bounce focus back to the textarea.
        window.dispatchEvent(new CustomEvent('nini:open-appearance'));
        return;
      case 'clear':
        break;
      case 'help':
        notify(t('composer.help.body'));
        break;
      case 'mcp':
        notify(t('composer.notice.mcp'));
        break;
      case 'import':
        notify(t('composer.notice.import'));
        break;
    }
    focusEnd();
  };

  const acceptRow = (row: MenuRow | undefined) => {
    if (!row) return;
    if (row.kind === 'file' && row.file) {
      insertFile(row.file);
      return;
    }
    if (row.kind === 'command' && row.command) {
      runCommand(row.command);
      return;
    }
  };

  /** Tab completes the command *name* into the draft, without executing. */
  const completeRow = (row: MenuRow | undefined) => {
    if (!row) return;
    if (row.kind === 'file' && row.file) {
      insertFile(row.file);
      return;
    }
    if (row.kind === 'command' && trigger) {
      const next = applyCompletion(
        text,
        textareaRef.current?.selectionStart ?? text.length,
        trigger,
        row.label,
      );
      setText(next.text);
      setMenuSuppressed(false);
      focusEnd(next.caret);
      setTrigger({ ...trigger, query: row.label.slice(1), start: trigger.start });
    }
  };

  const unknownCommand = () => {
    const name = trigger?.query ?? '';
    closeMenu();
    notify(t('composer.menu.unknown', { name: `/${name}` }), 'error');
    focusEnd();
  };

  const submit = async () => {
    if (!canSend) return;
    const value = text;
    setText('');
    setTrigger(null);
    await sendPrompt(value);
    focusEnd();
  };

  // ------------------------------------------------------------- desktop glue
  const insertPaths = useCallback(
    (paths: string[]) => {
      const element = textareaRef.current;
      const caret = element?.selectionStart ?? text.length;
      const prefix = caret === 0 || /\s/.test(text[caret - 1]) ? '' : ' ';
      const body = paths.map((path) => `@${path}`).join(' ');
      const next = `${text.slice(0, caret)}${prefix}${body}${text.slice(caret)}`;
      setText(next);
      setTrigger(null);
      setMenuSuppressed(true);
      focusEnd(caret + prefix.length + body.length);
    },
    [text, setMenuSuppressed, setTrigger],
  );

  useEffect(() => {
    let teardown: (() => void) | null = null;
    let cancelled = false;
    void listenFileDrop((paths) => insertPaths(paths)).then((off) => {
      if (cancelled) off();
      else teardown = off;
    });
    return () => {
      cancelled = true;
      teardown?.();
    };
  }, [insertPaths]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const open = menuOpen;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      void pickFiles().then((paths) => {
        if (paths.length > 0) insertPaths(paths);
      });
      return;
    }
    if (open) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive((current) => {
          const size = rows.length;
          const step = event.key === 'ArrowDown' ? 1 : -1;
          return (current + step + size) % size;
        });
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        completeRow(rows[active]);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        if (trigger?.kind === 'slash') {
          const row = rows[active];
          if (row?.kind === 'command') runCommand(row.command);
          else unknownCommand();
          return;
        }
        const row = rows[active];
        if (row?.kind === 'file') insertFile(row.file);
        else closeMenu();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  };

  const placeholder = session
    ? connected
      ? t('composer.placeholder')
      : t('status.offlineComposer')
    : t('composer.placeholder.noSession');

  return (
    <div className="composer" ref={rootRef}>
      {menuOpen && (
        <div
          className="composer-menu"
          data-kind={trigger?.kind}
          role="listbox"
          aria-label={
            trigger?.kind === 'slash' ? t('composer.menu.commands') : t('composer.menu.files')
          }
        >
          <div className="composer-menu-head">
            <span>
              {trigger?.kind === 'slash' ? t('composer.menu.commands') : t('composer.menu.files')}
            </span>
            <span className="composer-menu-keys">{t('composer.menu.keys')}</span>
          </div>
          {rows.map((row, index) => (
            <button
              key={row.key}
              type="button"
              role="option"
              aria-selected={index === active}
              className={clsx(
                'composer-menu-item',
                index === active && 'is-active',
                row.kind === 'hint' && 'is-hint',
              )}
              data-id={row.key}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(index)}
              onClick={() => acceptRow(row)}
            >
              {row.icon ? (
                <span className="composer-menu-icon" aria-hidden="true">
                  {row.icon}
                </span>
              ) : null}
              <span className="composer-menu-label">{row.label}</span>
              {row.detail && <span className="composer-menu-detail">{row.detail}</span>}
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={text}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        placeholder={placeholder}
        disabled={!session || !connected}
        data-composer-input="1"
        onChange={(event) =>
          onChange(event.target.value, event.target.selectionStart ?? event.target.value.length)
        }
        onKeyDown={onKeyDown}
        onKeyUp={onCaretMove}
        onClick={onCaretMove}
      />
      <div className="composer-actions">
        <span className="muted small">{t('composer.hint')}</span>
        {running ? (
          <button type="button" className="btn danger" onClick={() => void abort()}>
            {t('action.stop')}
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={!canSend}
            onClick={() => void submit()}
          >
            {t('action.send')}
          </button>
        )}
      </div>
    </div>
  );
}
