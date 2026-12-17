import clsx from 'clsx';
import { useEffect, useRef, useState } from 'react';

import { fetchSessionChildren, type NiniClient } from '../lib/api';
import { t } from '../lib/i18n';
import { parseMessage, rec } from '../lib/parse';
import {
  isSubagentSession,
  statusDotClass,
  subagentCopy,
  subagentSummaryOf,
  type SubagentChild,
  type SubagentSummary,
} from '../lib/sessions';
import type { Message, Session } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { Markdown } from './Markdown';
import '../styles/subagents.css';

/**
 * Sub-session folding (N146) — the 「全部子代理」 sheet and the read-only child
 * transcript, plus the raw-row index the timeline needs.
 *
 * Why the index: the store hydrates sessions through `parseSession`, which keeps
 * the fields *it* knows (`id/title/cwd/model/status/…`) and drops the rest, so
 * `parent_id` / `subagent_summary` never reach `state.sessions`. Instead of
 * widening the store (or the parser) this module asks for the very same first
 * page the store asks for — `GET /api/sessions?limit=30` — and reads the optional
 * fields off the raw rows. The path is byte-identical to `useStore`'s
 * `SESSION_PAGE`, so the SDK's in-flight merge + 3 s cache folds the two calls
 * into one request (see `packages/nini-sdk-ts/src/request-cache.ts`).
 *
 * Degradation is the whole point:
 *   - no `parent_id` anywhere        → empty index, the UI renders nothing new;
 *   - `parent_id` but no summary      → the child row is hidden, the parent gets
 *                                       no badge (never a broken `↳ 0`);
 *   - `/children` 404 (older service) → the sheet falls back to the children
 *                                       that travelled in `subagent_summary`.
 */

/** Same page size as `useStore`'s `SESSION_PAGE` — shares its cache entry. */
const SUBAGENT_LIST_LIMIT = 30;

export interface SubagentIndex {
  /** parent id → foldable summary (only parents that have one). */
  summaries: Map<string, SubagentSummary>;
  /** Every row that is a sub-session, whether or not its parent has a summary. */
  childIds: Set<string>;
}

const EMPTY_INDEX: SubagentIndex = { summaries: new Map(), childIds: new Set() };

/**
 * Raw session rows → foldable index. Total on purpose: a row without `id` is
 * skipped, and `sessions.ts` accessors already treat missing fields as "none".
 */
export function buildSubagentIndex(rows: readonly unknown[]): SubagentIndex {
  const summaries = new Map<string, SubagentSummary>();
  const childIds = new Set<string>();
  for (const row of rows) {
    const id = rec(row).id;
    if (typeof id !== 'string' || !id) continue;
    if (isSubagentSession(row)) childIds.add(id);
    const summary = subagentSummaryOf(row);
    if (summary) summaries.set(id, summary);
  }
  return { summaries, childIds };
}

/**
 * One extra session-list read per connection (see the module comment for why it
 * is free in direct/relay mode). Any failure is silent: no index means no fold
 * UI, which is exactly what an older service should look like.
 */
export function useSubagentIndex(transport: NiniClient | null): SubagentIndex {
  const [index, setIndex] = useState<SubagentIndex>(EMPTY_INDEX);

  useEffect(() => {
    if (!transport) {
      setIndex(EMPTY_INDEX);
      return;
    }
    let alive = true;
    transport
      .listSessions(SUBAGENT_LIST_LIMIT)
      .then((page) => {
        if (!alive) return;
        const rows: unknown[] = [...page];
        const pinned = (page as { pinned?: unknown }).pinned;
        if (Array.isArray(pinned)) rows.push(...pinned);
        setIndex(buildSubagentIndex(rows));
      })
      .catch(() => {
        if (alive) setIndex(EMPTY_INDEX);
      });
    return () => {
      alive = false;
    };
  }, [transport]);

  return index;
}

type LoadState = 'loading' | 'ready' | 'error';

const ROLE_KEY: Record<Message['role'], string> = {
  user: 'chat.role.user',
  assistant: 'chat.role.assistant',
  system: 'chat.role.system',
  // A harness-authored `<system-update>` row (ADR-0008); read as a system note.
  synthetic: 'chat.role.system',
};

/** Body of one child transcript row: markdown for text, a chip for a tool call. */
function SubagentMessage({ message }: { message: Message }) {
  const parts = message.parts ?? [];
  return (
    <article className={clsx('subagent-msg', `is-${message.role}`)}>
      <span className="subagent-msg-role">{t(ROLE_KEY[message.role])}</span>
      {parts.map((part) => {
        if (part.type === 'text' || part.type === 'reasoning') {
          return part.text ? <Markdown key={part.id} text={part.text} /> : null;
        }
        if (part.type === 'tool') {
          return (
            <span key={part.id} className="subagent-tool" title={part.tool}>
              ⚙ {part.tool} · {part.state.status}
            </span>
          );
        }
        return null;
      })}
    </article>
  );
}

/**
 * 「全部子代理」 drawer. Two views in one dialog:
 *   - list: every child of `parent`, read-only (no start/stop/reply);
 *   - child: the breadcrumb `父标题 › label`, a 返回 button and the child's
 *     transcript, opened from a list row, an inline row or 「查看全部」.
 *
 * The list prefers `/api/sessions/{id}/children` (complete) and falls back to
 * the `subagent_summary.children` sample when the service has no such route.
 */
export function SubagentSheet({
  parent,
  summary,
  initialChildId = null,
  onClose,
}: {
  /** The parent session whose subagents are listed. */
  parent: Session;
  /** The summary the timeline already holds; seeds the list before the fetch. */
  summary: SubagentSummary | null;
  /** Open straight into a child's transcript (inline row click). */
  initialChildId?: string | null;
  onClose: () => void;
}) {
  const transport = useStore((state) => state.transport);
  // Copy flips with the language switch (`useLang` re-renders, `subagentCopy()` reads it).
  useLang();
  const copy = subagentCopy();

  const [load, setLoad] = useState<LoadState>('loading');
  const [children, setChildren] = useState<SubagentChild[]>(summary?.children ?? []);
  const [child, setChild] = useState<SubagentChild | null>(null);
  const [transcript, setTranscript] = useState<{ state: LoadState; messages: Message[] }>({
    state: 'loading',
    messages: [],
  });
  /** Retry counter: bumping it re-runs the children request. */
  const [attempt, setAttempt] = useState(0);
  const sheetRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    const seed = summary?.children ?? [];
    setLoad('loading');
    setChildren(seed);
    if (!transport) {
      setLoad(seed.length > 0 ? 'ready' : 'error');
      return () => {
        alive = false;
      };
    }
    fetchSessionChildren(transport, parent.id)
      .then((items) => {
        if (!alive) return;
        // An empty (or paginated) answer still leaves the inline sample usable.
        setChildren(items.length > 0 ? items : seed);
        setLoad('ready');
      })
      .catch(() => {
        if (!alive) return;
        setChildren(seed);
        setLoad(seed.length > 0 ? 'ready' : 'error');
      });
    return () => {
      alive = false;
    };
    // `summary` is memoised by the caller, so it is stable across renders.
  }, [parent.id, transport, summary, attempt]);

  // `查看全部` / inline row: land on the requested child as soon as it resolves.
  useEffect(() => {
    if (!initialChildId) return;
    const match = children.find((item) => item.id === initialChildId);
    if (match) setChild(match);
  }, [initialChildId, children]);

  const childId = child?.id ?? null;

  useEffect(() => {
    if (!childId) return;
    if (!transport) {
      setTranscript({ state: 'error', messages: [] });
      return;
    }
    let alive = true;
    setTranscript({ state: 'loading', messages: [] });
    transport
      .snapshot(childId)
      .then((snapshot) => {
        if (!alive) return;
        const messages = snapshot.messages
          .map((message) => parseMessage(message, childId))
          .filter((message): message is Message => message !== null);
        setTranscript({ state: 'ready', messages });
      })
      .catch(() => {
        if (alive) setTranscript({ state: 'error', messages: [] });
      });
    return () => {
      alive = false;
    };
  }, [childId, transport]);

  // Esc: back to the list first, then close (same order as the breadcrumb).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (child) setChild(null);
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [child, onClose]);

  useEffect(() => {
    sheetRef.current?.focus();
  }, []);

  return (
    <>
      <button
        type="button"
        className="subagent-sheet-scrim"
        aria-label={copy.close}
        data-testid="subagent-scrim"
        onClick={onClose}
      />
      <div
        ref={sheetRef}
        className="subagent-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={copy.sheetTitle(parent.title)}
        data-testid="subagent-sheet"
        data-view={child ? 'child' : 'list'}
        tabIndex={-1}
      >
        {child ? (
          <>
            <div className="subagent-crumb">
              <button
                type="button"
                className="subagent-crumb-back"
                data-testid="subagent-back"
                onClick={() => setChild(null)}
              >
                ← {copy.back}
              </button>
              <span className="subagent-crumb-trail" title={`${parent.title} › ${child.label}`}>
                {parent.title}
                <span className="subagent-crumb-sep" aria-hidden="true">
                  ›
                </span>
                <strong>{child.label}</strong>
              </span>
              <span className="subagent-readonly">{copy.readOnly}</span>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.close}
                data-testid="subagent-close"
                onClick={onClose}
              >
                ×
              </button>
            </div>
            <div className="subagent-sheet-body">
              <div className="subagent-transcript">
                {transcript.state === 'loading' && (
                  <p className="subagent-sheet-loading" role="status">
                    {copy.loading}
                  </p>
                )}
                {transcript.state === 'error' && (
                  <p className="subagent-sheet-empty">{copy.transcriptFailed}</p>
                )}
                {transcript.state === 'ready' && transcript.messages.length === 0 && (
                  <p className="subagent-sheet-empty">{copy.transcriptEmpty}</p>
                )}
                {transcript.messages.map((message) => (
                  <SubagentMessage key={message.id} message={message} />
                ))}
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="subagent-sheet-head">
              <div>
                <h2>{copy.sheetTitle(parent.title)}</h2>
                <p className="subagent-sheet-hint">{copy.sheetHint}</p>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.close}
                data-testid="subagent-close"
                onClick={onClose}
              >
                ×
              </button>
            </div>
            <div className="subagent-sheet-body">
              {load === 'loading' && (
                <p className="subagent-sheet-loading" role="status">
                  {copy.loading}
                </p>
              )}
              {load === 'error' && (
                <div className="subagent-sheet-retry" role="alert">
                  <span>{copy.retryHint}</span>
                  <button
                    type="button"
                    className="btn small ghost"
                    data-testid="subagent-retry"
                    onClick={() => setAttempt((value) => value + 1)}
                  >
                    {copy.retry}
                  </button>
                </div>
              )}
              {load === 'ready' && children.length === 0 && (
                <p className="subagent-sheet-empty">{copy.empty}</p>
              )}
              {children.length > 0 && (
                <ul className="subagent-sheet-list">
                  {children.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="subagent-sheet-row"
                        data-testid={`subagent-sheet-row-${item.id}`}
                        onClick={() => setChild(item)}
                      >
                        <span
                          className={clsx('dot', statusDotClass(item.status))}
                          aria-hidden="true"
                        />
                        <span className="subagent-sheet-label">{item.label}</span>
                        <span
                          className={clsx(
                            'subagent-sheet-status',
                            item.status === 'running' && 'is-running',
                          )}
                        >
                          {copy.status(item.status)}
                        </span>
                        <span className="subagent-sheet-meta">
                          {[copy.startedAt(item), copy.meta(item)].filter(Boolean).join(' · ')}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}
