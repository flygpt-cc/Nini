/**
 * T800 — 「配对管理」: who may connect to **this** machine (contract §49).
 *
 * This is deliberately *not* the 「远程机器」 address book (`RemoteSheet`), which
 * points the other way: machines this window connects **to**. The two are
 * adjacent in 服务 and must never read as one feature:
 *
 *   · 远程机器  → 我连别人（本窗口的地址簿）
 *   · 配对管理  → 别人连我（本机发出的码 + 当前在线客户端）
 *
 * The block renders the card's fixed order — status / code list / generate /
 * rotate / honest note — and `pairingAdminMode` decides which of the three
 * degradation states applies (§49.5 capability bit missing ⇒ the whole block
 * is absent; relay `enabled=false` ⇒ status + one explanation only; empty
 * roster ⇒ 「没有待使用的码」).
 *
 * Presentational on purpose: all I/O lives in `SettingsPage`; this file only
 * reads the parsed shapes from `lib/pairingAdmin.ts`. That keeps
 * `scripts/pairing-admin.test.mjs` able to pin every state with
 * `react-dom/server` and no browser.
 */

import { useState } from 'react';

import { copyText } from '../lib/clipboard';
import { t } from '../lib/i18n';
import {
  PAIRING_TTL_CHOICES,
  formatPairingCode,
  formatStamp,
  pairingAdminMode,
  type GeneratedPairingCode,
  type PairingCodeRow,
  type PairingRoster,
  type PairingTtl,
} from '../lib/pairingAdmin';
import { DangerAction } from './SettingsInfo';

export interface PairingAdminProps {
  /** §49.5 gate: `relay.pairings` **and** actor_role ∈ {host, admin}. */
  visible: boolean;
  /** `null` until the first `GET /api/relay/pairings` answers. */
  roster: PairingRoster | null;
  loading: boolean;
  /** Already-localized failure line, or `null`. */
  error: string | null;
  /** The plaintext code of the last mint — kept **only** here, shown once. */
  generated: GeneratedPairingCode | null;
  busy: boolean;
  onRefresh: () => void;
  onGenerate: (ttl: PairingTtl, singleUse: boolean) => void;
  onRevoke: (row: PairingCodeRow) => void;
  /** T1015 — rename a live row (`PATCH /api/relay/pairings/{pairing_id}`). */
  onRename: (row: PairingCodeRow, label: string) => void;
  /** T1015 — revoke every live code (`POST /api/relay/pairings/revoke-all`). */
  onRevokeAll: () => void;
  onRotate: () => void;
}

/** 撤销 with an inline two-step confirm (no `window.confirm`, §T761). */
function RevokeCodeButton({
  row,
  busy,
  onRevoke,
}: {
  row: PairingCodeRow;
  busy: boolean;
  onRevoke: (row: PairingCodeRow) => void;
}) {
  const [armed, setArmed] = useState(false);
  if (armed) {
    return (
      <div className="pairing-admin-armed" data-testid={`settings-pairing-admin-revoke-${row.pairingId}`}>
        {/* T875: 已开通道不踢；断线后重连被拒、需要重新配对。 */}
        <span className="muted small">{t('settings.pairing.revokeMessage')}</span>
        <span className="pairing-admin-armed-actions">
          <button
            type="button"
            className="btn small danger"
            disabled={busy}
            data-testid={`settings-pairing-admin-revoke-go-${row.pairingId}`}
            onClick={() => {
              setArmed(false);
              onRevoke(row);
            }}
          >
            {t('settings.pairing.revokeConfirm')}
          </button>
          <button
            type="button"
            className="btn small ghost"
            data-testid={`settings-pairing-admin-revoke-cancel-${row.pairingId}`}
            onClick={() => setArmed(false)}
          >
            {t('action.cancel')}
          </button>
        </span>
      </div>
    );
  }
  return (
    <button
      type="button"
      className="btn small ghost"
      disabled={busy}
      data-testid={`settings-pairing-admin-revoke-${row.pairingId}`}
      onClick={() => setArmed(true)}
    >
      {t('settings.pairing.revoke')}
    </button>
  );
}

/** Copy once, say whether it worked — never a silent no-op. */
function CopyCodeButton({ code }: { code: string }) {
  const [outcome, setOutcome] = useState<'idle' | 'ok' | 'fail'>('idle');
  const label =
    outcome === 'ok'
      ? t('settings.pairing.copied')
      : outcome === 'fail'
        ? t('settings.pairing.copyFailed')
        : t('settings.pairing.copy');
  return (
    <button
      type="button"
      className="btn small ghost"
      data-testid="settings-pairing-admin-copy"
      aria-label={t('settings.pairing.copy')}
      onClick={() => {
        void copyText(code).then((ok) => setOutcome(ok ? 'ok' : 'fail'));
      }}
    >
      {label}
    </button>
  );
}

/** 改名 with an inline input (T1015 — same row action the App has). */
function RenameCode({
  row,
  busy,
  onRename,
}: {
  row: PairingCodeRow;
  busy: boolean;
  onRename: (row: PairingCodeRow, label: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(row.label);
  if (editing) {
    return (
      <span
        className="pairing-admin-rename"
        data-testid={`settings-pairing-admin-rename-form-${row.pairingId}`}
      >
        <input
          type="text"
          value={draft}
          maxLength={64}
          autoCapitalize="none"
          aria-label={t('settings.pairing.renameLabel')}
          placeholder={t('settings.pairing.renameLabel')}
          data-testid={`settings-pairing-admin-rename-input-${row.pairingId}`}
          onChange={(event) => setDraft(event.target.value.slice(0, 64))}
        />
        <button
          type="button"
          className="btn small primary"
          disabled={busy}
          data-testid={`settings-pairing-admin-rename-save-${row.pairingId}`}
          onClick={() => {
            setEditing(false);
            onRename(row, draft.trim());
          }}
        >
          {t('settings.pairing.save')}
        </button>
        <button
          type="button"
          className="btn small ghost"
          data-testid={`settings-pairing-admin-rename-cancel-${row.pairingId}`}
          onClick={() => {
            setDraft(row.label);
            setEditing(false);
          }}
        >
          {t('settings.pairing.cancel')}
        </button>
      </span>
    );
  }
  return (
    <button
      type="button"
      className="btn small ghost"
      disabled={busy}
      data-testid={`settings-pairing-admin-rename-${row.pairingId}`}
      onClick={() => {
        setDraft(row.label);
        setEditing(true);
      }}
    >
      {t('settings.pairing.rename')}
    </button>
  );
}

/** Roster row: the local record is qualified — the relay decides the real TTL (T1014). */
function expiryLine(row: PairingCodeRow): string {
  const when = formatStamp(row.expiresAt);
  return when
    ? t('settings.pairing.expiresRelay', { when })
    : t('settings.pairing.forever');
}

/**
 * Mint response: `expires_at` here comes straight from the relay's pair reply,
 * so it is the real expiry. `null` means the daemon/relay reported none — say
 * the relay decides instead of inventing “never” (T1014).
 */
function expiryText(value: string | null): string {
  const when = formatStamp(value);
  return when ? t('settings.pairing.expires', { when }) : t('settings.pairing.forever');
}

export function PairingAdmin({
  visible,
  roster,
  loading,
  error,
  generated,
  busy,
  onRefresh,
  onGenerate,
  onRevoke,
  onRename,
  onRevokeAll,
  onRotate,
}: PairingAdminProps) {
  const [ttl, setTtl] = useState<PairingTtl>('10m');
  const [singleUse, setSingleUse] = useState(false);

  const mode = pairingAdminMode(visible, roster);
  // §49.5: an old daemon (no `relay.pairings`) and a member both get nothing at
  // all — not a disabled control, not an empty list.
  if (mode === 'hidden') return null;

  return (
    <section className="pairing-admin" data-testid="settings-pairing-admin">
      <div className="pairing-admin-head">
        <div>
          <h3 className="pairing-admin-title">{t('settings.pairing.title')}</h3>
          <p className="muted small pairing-admin-subtitle">{t('settings.pairing.subtitle')}</p>
        </div>
        <button
          type="button"
          className="btn small ghost"
          disabled={loading}
          data-testid="settings-pairing-admin-refresh"
          onClick={onRefresh}
        >
          {t('settings.pairing.refresh')}
        </button>
      </div>

      {error && (
        <p className="settings-inline-note is-error" data-testid="settings-pairing-admin-error">
          {error}
        </p>
      )}

      {mode === 'loading' && (
        <p className="muted small" data-testid="settings-pairing-admin-loading">
          {t('settings.pairing.loading')}
        </p>
      )}

      {/* ---- ③ relay 未启用：只留「未启用」+ 一段说明，b/c/d 全不渲染 ---- */}
      {mode === 'disabled' && (
        <div className="pairing-admin-disabled" data-testid="settings-pairing-admin-disabled">
          <p className="pairing-admin-row">
            <span className="muted small">{t('settings.pairing.relay')}</span>
            <span data-testid="settings-pairing-admin-relay">{t('settings.pairing.disabled')}</span>
          </p>
          <p className="muted small">{t('settings.pairing.disabledHint')}</p>
        </div>
      )}

      {mode === 'ready' && roster && (
        <>
          {/* ---- a) 状态行 ---- */}
          <div className="pairing-admin-status" data-testid="settings-pairing-admin-status">
            <p className="pairing-admin-row">
              <span className="muted small">{t('settings.pairing.relay')}</span>
              <span data-testid="settings-pairing-admin-relay">
                {roster.connected
                  ? t('settings.pairing.connected')
                  : t('settings.pairing.disconnected')}
              </span>
            </p>
            <p className="pairing-admin-row">
              <span className="muted small">{t('settings.pairing.relayUrl')}</span>
              <code data-testid="settings-pairing-admin-relay-url">{roster.relayUrl ?? '—'}</code>
            </p>
            <p className="pairing-admin-row">
              <span className="muted small">{t('settings.pairing.machineId')}</span>
              <code data-testid="settings-pairing-admin-machine">{roster.machineId ?? '—'}</code>
            </p>
            <p className="pairing-admin-row">
              <span className="muted small">{t('settings.pairing.clients')}</span>
              <span data-testid="settings-pairing-admin-clients">{roster.pairedClients}</span>
            </p>
          </div>

          {/* ---- b) 配对码列表 ---- */}
          <div className="pairing-admin-list" data-testid="settings-pairing-admin-list">
            <h4 className="pairing-admin-list-title">{t('settings.pairing.listTitle')}</h4>
            {roster.rows.length === 0 ? (
              <p className="muted small" data-testid="settings-pairing-admin-empty">
                {t('settings.pairing.empty')}
              </p>
            ) : (
              roster.rows.map((row) => (
                <div
                  className="pairing-admin-code-row"
                  data-testid={`settings-pairing-admin-row-${row.pairingId}`}
                  key={row.pairingId}
                >
                  <div className="pairing-admin-code-text">
                    <span>
                      {row.label || row.userName || t('settings.pairing.defaultLabel')}
                    </span>
                    <span className="muted small">
                      {row.revokedAt ? t('settings.pairing.revoked') : expiryLine(row)}
                    </span>
                  </div>
                  {row.revokedAt ? null : (
                    <span className="pairing-admin-row-actions">
                      <RenameCode row={row} busy={busy} onRename={onRename} />
                      <RevokeCodeButton row={row} busy={busy} onRevoke={onRevoke} />
                    </span>
                  )}
                </div>
              ))
            )}
          </div>

          {/* ---- c) 生成配对码 ---- */}
          <div className="pairing-admin-generate" data-testid="settings-pairing-admin-generate">
            <h4 className="pairing-admin-list-title">{t('settings.pairing.generate')}</h4>
            <label className="pairing-admin-field">
              <span className="muted small">{t('settings.pairing.ttl')}</span>
              <select
                className="pairing-admin-ttl"
                data-testid="settings-pairing-admin-ttl"
                value={ttl}
                disabled={busy}
                onChange={(event) => setTtl(event.target.value as PairingTtl)}
              >
                {PAIRING_TTL_CHOICES.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {t(choice.labelKey)}
                  </option>
                ))}
              </select>
            </label>
            <label className="pairing-admin-field pairing-admin-check">
              <input
                type="checkbox"
                data-testid="settings-pairing-admin-single"
                checked={singleUse}
                disabled={busy}
                onChange={(event) => setSingleUse(event.target.checked)}
              />
              <span>
                {t('settings.pairing.singleUse')}
                <span className="muted small"> · {t('settings.pairing.singleUseHint')}</span>
              </span>
            </label>
            <p className="muted small pairing-admin-note">{t('settings.pairing.ttlHint')}</p>
            <button
              type="button"
              className="btn small primary"
              data-testid="settings-pairing-admin-mint"
              disabled={busy}
              onClick={() => onGenerate(ttl, singleUse)}
            >
              {t('settings.pairing.generate')}
            </button>

            {generated && (
              <div className="pairing-admin-generated" data-testid="settings-pairing-admin-generated">
                <span className="muted small">{t('settings.pairing.generated')}</span>
                <code
                  className="pairing-admin-plaintext"
                  data-testid="settings-pairing-admin-code"
                >
                  {formatPairingCode(generated.code)}
                </code>
                <span className="muted small">
                  {expiryText(generated.expiresAt)}
                  {' · '}
                  {t('settings.pairing.generatedOnce')}
                </span>
                <div className="pairing-admin-generated-actions">
                  <span>{t('settings.pairing.generatedHint')}</span>
                  <CopyCodeButton code={formatPairingCode(generated.code)} />
                </div>
              </div>
            )}
          </div>

          {/* ---- d) 危险区：全部撤销 / 轮换机器密钥（二次确认） ---- */}
          <div className="pairing-admin-danger" data-testid="settings-pairing-admin-danger">
            <h4 className="pairing-admin-list-title">{t('settings.pairing.danger')}</h4>
            <p className="muted small">{t('settings.pairing.dangerHint')}</p>
            <DangerAction
              testId="settings-pairing-admin-revoke-all"
              label={t('settings.pairing.revokeAll')}
              hint={t('settings.pairing.revokeAllMessage')}
              actionLabel={t('settings.pairing.revokeAll')}
              confirmLabel={t('settings.pairing.revokeAllConfirm')}
              cancelLabel={t('action.cancel')}
              confirmQuestion={t('settings.pairing.revokeAllTitle')}
              busy={busy}
              onConfirm={onRevokeAll}
            />
          </div>
          <DangerAction
            testId="settings-pairing-admin-rotate"
            label={t('settings.pairing.rotate')}
            hint={t('settings.pairing.rotateHint')}
            actionLabel={t('settings.pairing.rotate')}
            confirmLabel={t('settings.pairing.rotateConfirm')}
            cancelLabel={t('action.cancel')}
            confirmQuestion={t('settings.pairing.rotateQuestion')}
            busy={busy}
            onConfirm={onRotate}
          />

          {/* ---- e) 诚实说明：没有设备名，因为没有设备名 ---- */}
          <p className="muted small pairing-admin-note" data-testid="settings-pairing-admin-note">
            {t('settings.pairing.note')}
          </p>
        </>
      )}
    </section>
  );
}
