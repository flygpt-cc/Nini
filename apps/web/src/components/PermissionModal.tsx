import { useCallback, useEffect, useState } from 'react';

import { prettyJSON } from '../lib/format';
import { t } from '../lib/i18n';
import { isGuestConnection, permissionToolLabel } from '../lib/permission';
import {
  permissionKeyAction,
  turnApprovalLabel,
  type PermissionScope,
} from '../lib/permissionScope';
import { useStore } from '../store/useStore';

/**
 * One pending permission at a time, queue order = arrival order.
 *
 * Approval scopes (contract §23):
 *  - 「允许」       scope=once    this one call only
 *  - 「本轮都允许」 scope=turn    this tool for the rest of the turn
 *  - 「更多」       本轮全部允许 (turn + tool="*") / 本会话都允许 (session)
 *
 * The "everything" grants are deliberately harder to reach — wildcard is the
 * weakest outlined item behind the menu, session scope sits in the same menu —
 * so a fast Enter/y can never silently widen an approval.
 *
 * Keys mirror the CLI: `y` allow, `t` this tool this turn, `A` (Shift) every
 * tool this turn, `n` deny, `Esc` close the sheet without deciding.
 */
export function PermissionModal() {
  const entry = useStore((state) => state.permissions.find((item) => !item.decision));
  const resolvePermission = useStore((state) => state.resolvePermission);
  const actorRole = useStore((state) => state.server?.actor_role);
  const connectionMode = useStore((state) => state.connectionMode);
  const effectiveSource = useStore((state) => state.server?.effective?.source);
  const turnCount = useStore((state) =>
    entry ? (state.turnPermissionCount[entry.request.session] ?? 1) : 1,
  );
  const [submitted, setSubmitted] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  /** Esc: the sheet is closed but the request is still pending. */
  const [hidden, setHidden] = useState(false);

  const requestId = entry?.request.id;

  useEffect(() => {
    setSubmitted(false);
    setMenuOpen(false);
    setHidden(false);
  }, [requestId]);

  // T1143: a guest cannot settle a host-only ask — the modal must not offer a
  // button that can only answer 403. The host still gets the full action set.
  const waitingHost =
    entry?.hostOnly === true && isGuestConnection(actorRole, connectionMode, effectiveSource);

  const decide = useCallback(
    (decision: 'allow' | 'deny', scope: PermissionScope, tool?: string) => {
      if (!requestId) return;
      setSubmitted(true);
      void resolvePermission(requestId, decision, scope === 'once' ? undefined : { scope, tool });
    },
    [requestId, resolvePermission],
  );

  /** Raw value: `scope` grants must send exactly what the service asked about. */
  const tool = entry?.request.tool ?? 'tool';
  /** Localised: `external_path` is a pseudo-tool and reads as jargon. */
  const toolLabel = permissionToolLabel(entry?.request.tool);

  const allowOnce = useCallback(() => decide('allow', 'once'), [decide]);
  const allowTurn = useCallback(() => decide('allow', 'turn', tool), [decide, tool]);
  const allowTurnAll = useCallback(() => decide('allow', 'turn', '*'), [decide]);
  const allowSession = useCallback(() => decide('allow', 'session', tool), [decide, tool]);
  const deny = useCallback(() => decide('deny', 'once'), [decide]);

  // Keyboard: bound on `window` so the modal works even when focus is on the
  // body (the composer is not reachable while the dialog is open).
  useEffect(() => {
    if (!entry) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      // Never hijack typing into a field (defensive: the payload <pre> is not one,
      // but a future inline input must not swallow `y`).
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
      const action = permissionKeyAction(event.key, event.shiftKey);
      if (!action) return;
      event.preventDefault();
      if (submitted) return;
      // Waiting on the host: only Escape (hide the sheet) is meaningful.
      if (waitingHost && action !== 'close') return;
      switch (action) {
        case 'allow-once':
          allowOnce();
          break;
        case 'allow-turn':
          allowTurn();
          break;
        case 'allow-turn-all':
          allowTurnAll();
          break;
        case 'deny':
          deny();
          break;
        case 'close':
          setHidden(true);
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [entry, submitted, waitingHost, allowOnce, allowTurn, allowTurnAll, deny]);

  if (!entry) return null;
  const request = entry.request;
  const disabled = submitted || entry.submitting === true;

  if (hidden) {
    // Esc only hides the sheet: the request is still waiting, so offer a way
    // back instead of letting it time out invisibly.
    return (
      <button
        type="button"
        className="permission-reopen"
        onClick={() => setHidden(false)}
        aria-label={t('approval.aria.open')}
      >
        {t('approval.reopen', { n: turnApprovalLabel(turnCount) })}
      </button>
    );
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="permission-title"
    >
      <div className="modal">
        <div className="modal-eyebrow">{t('approval.eyebrow', { n: turnCount })}</div>
        <h2 id="permission-title">{request.title || t('approval.titleFallback')}</h2>
        <div className="modal-meta">
          <span className="tag">{toolLabel}</span>
          <span className="muted">
            {t('approval.params.session', { session: request.session || '—' })}
          </span>
        </div>
        <div className="modal-label">{t('approval.params')}</div>
        <pre className="modal-payload">
          {prettyJSON(request.payload) || t('approval.params.empty')}
        </pre>

        {waitingHost ? (
          <>
            <p className="modal-hint" data-testid="permission-host-waiting">
              {t('approval.hostOnly.waiting')}
            </p>
            <p className="modal-hint">{t('approval.hostOnly.hint')}</p>
          </>
        ) : (
          <>
        <div className="modal-actions">
          <button
            type="button"
            className="btn ghost"
            disabled={disabled}
            onClick={deny}
            title={t('approval.denyTitle')}
          >
            {t('approval.deny.label')} <kbd>n</kbd>
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={disabled}
            onClick={allowOnce}
            title={t('approval.allowTitle')}
          >
            {t('approval.scope.once.label')} <kbd>y</kbd>
          </button>
        </div>

        <div className="modal-scope-row">
          <button
            type="button"
            className="btn outline scope-turn"
            disabled={disabled}
            onClick={allowTurn}
            title={t('approval.turnTitle', { tool })}
          >
            {t('approval.scope.turn.label')}
            <span className="scope-sub">{t('approval.scope.turn.sub', { tool })}</span>
            <kbd>t</kbd>
          </button>
          <button
            type="button"
            className="btn ghost scope-more"
            disabled={disabled}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            onClick={() => setMenuOpen((open) => !open)}
          >
            {t('approval.more')} {menuOpen ? '▴' : '▾'}
          </button>
        </div>

        {menuOpen && (
          <div className="modal-menu" role="menu" aria-label={t('approval.menu')}>
            <button
              type="button"
              role="menuitem"
              className="btn scope-all"
              disabled={disabled}
              onClick={allowTurnAll}
              title={t('approval.turnAllTitle')}
            >
              <span className="scope-name">{t('approval.scope.turnAll.label')}</span>
              <span className="scope-sub">{t('approval.scope.turnAll.sub')}</span>
              <kbd>A</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              className="btn scope-session"
              disabled={disabled}
              onClick={allowSession}
              title={t('approval.sessionTitle', { tool })}
            >
              <span className="scope-name">{t('approval.scope.session.label')}</span>
              <span className="scope-sub">{t('approval.scope.session.sub', { tool })}</span>
            </button>
          </div>
        )}

        <p className="modal-hint">
          {submitted ? t('approval.submitted') : `${t('approval.hint')} ${t('approval.misclick')}`}
        </p>
          </>
        )}
      </div>
    </div>
  );
}
