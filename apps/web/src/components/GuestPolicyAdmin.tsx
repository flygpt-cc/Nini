/**
 * T805 — 「访客权限」 section (contract §43), rendered **below** the pairing
 * console (`PairingAdmin`, §49) in 服务.
 *
 * Presentational on purpose: every request and poll lives in `SettingsPage`;
 * this file only renders the parsed shapes from `lib/guestPolicy.ts`, so
 * `scripts/guest-policy.test.mjs` can pin every state with
 * `react-dom/server` and no browser.
 *
 * What is real here (all backed by existing daemon routes):
 *   · the 35 guest-toggleable capability bits + the `approval` knobs
 *     → `GET/PUT /api/policy/guest` (§43.6 / T804);
 *   · pending host-only approvals
 *     → `GET /api/permissions` + `POST /api/permissions/{id}` (§43.5.2);
 *   · recent denied attempts
 *     → `GET /api/policy/guest/denied` (§43.7).
 *
 * What the daemon does **not** expose is said out loud, not faked (see the
 * module doc in `lib/guestPolicy.ts`): no relay channel list / per-channel
 * disconnect (§19 layer 3) and no policy-change audit (who / before / after).
 */

import { t, MESSAGES } from '../lib/i18n';
import {
  APPROVAL_MODES,
  POLICY_STATES,
  capabilityDescKey,
  capabilityLabelKey,
  formatAuditStamp,
  groupedPolicyBits,
  policyDirty,
  policyGroupLabelKey,
  splitApprovalQueue,
  type ApprovalMode,
  type DeniedAuditRow,
  type GuestPolicyState,
  type HostOnlyApproval,
  type PolicyState,
} from '../lib/guestPolicy';

export interface GuestPolicyAdminProps {
  /** §43.8 gate: `guest.policy` in `/api/info.capabilities` (and host role). */
  visible: boolean;
  loading: boolean;
  error: string | null;
  notice: string | null;
  saved: GuestPolicyState | null;
  draft: GuestPolicyState | null;
  busy: boolean;
  /** Controlled text of the timeout input (may be invalid while typing). */
  timeoutText: string;
  timeoutInvalid: boolean;
  approvals: HostOnlyApproval[];
  approvalsError: string | null;
  denied: DeniedAuditRow[];
  deniedError: string | null;
  /** Clock for the remaining-seconds countdown. */
  now: number;
  onRefresh: () => void;
  onChangeBit: (capability: string, value: PolicyState) => void;
  onChangeApprovalMode: (mode: ApprovalMode) => void;
  onTimeoutTextChange: (text: string) => void;
  onDiscard: () => void;
  onSave: () => void;
  onDecideApproval: (id: string, decision: 'allow' | 'deny') => void;
}

function bitLabel(capability: string): string {
  const key = capabilityLabelKey(capability);
  return MESSAGES[key] ? t(key) : capability;
}

function bitDescription(capability: string): string {
  const key = capabilityDescKey(capability);
  return MESSAGES[key] ? t(key) : t('settings.guestPolicy.bit.unknownDesc');
}

function requesterLabel(item: HostOnlyApproval): string {
  return (
    item.requestedBy.label ||
    item.requestedBy.channel ||
    t('settings.guestPolicy.pending.unknownRequester')
  );
}

function requestLine(method: string | null, path: string | null): string {
  const joined = [method, path].filter((part): part is string => Boolean(part)).join(' ');
  return joined || '—';
}

export function GuestPolicyAdmin({
  visible,
  loading,
  error,
  notice,
  saved,
  draft,
  busy,
  timeoutText,
  timeoutInvalid,
  approvals,
  approvalsError,
  denied,
  deniedError,
  now,
  onRefresh,
  onChangeBit,
  onChangeApprovalMode,
  onTimeoutTextChange,
  onDiscard,
  onSave,
  onDecideApproval,
}: GuestPolicyAdminProps) {
  // §43.8: an old daemon has no `guest.policy` bit — the whole block is absent,
  // not a disabled control and not an empty shell.
  if (!visible) return null;

  const dirty = policyDirty(saved, draft);
  const groups = draft
    ? groupedPolicyBits(draft.capabilities.filter((cap) => cap in draft.default))
    : [];
  const queue = splitApprovalQueue(approvals, now);
  const canSave = dirty && !busy && !timeoutInvalid;

  return (
    <section className="guest-policy" data-testid="settings-guest-policy">
      <div className="guest-policy-head">
        <div>
          <h3 className="guest-policy-title">{t('settings.guestPolicy.title')}</h3>
          <p className="muted small guest-policy-subtitle">{t('settings.guestPolicy.subtitle')}</p>
        </div>
        <button
          type="button"
          className="btn small ghost"
          disabled={loading || busy}
          data-testid="guest-policy-refresh"
          onClick={onRefresh}
        >
          {t('settings.guestPolicy.refresh')}
        </button>
      </div>

      {error && (
        <p className="settings-inline-note is-error" data-testid="guest-policy-error">
          {error}
        </p>
      )}
      {/* T1284 / EVAL-20261214-003: the T1141 gate for a visitor-area session
          rebound to Nini — the host must grant agents.tools as well. */}
      <p
        className="settings-inline-note guest-policy-tools-hint"
        data-testid="guest-policy-tools-hint"
      >
        {t('settings.guestPolicy.toolsHint')}
      </p>
      {notice && (
        <p className="settings-inline-note" data-testid="guest-policy-notice">
          {notice}
        </p>
      )}

      {loading && !draft && (
        <p className="muted small" data-testid="guest-policy-loading">
          {t('settings.guestPolicy.loading')}
        </p>
      )}

      {draft && (
        <>
          <div className="guest-policy-groups" data-testid="guest-policy-groups">
            {groups.map((group) => (
              <section
                key={group.key}
                className="guest-policy-group"
                data-testid={`guest-policy-group-${group.key}`}
              >
                <h4 className="guest-policy-group-title">{t(group.labelKey)}</h4>
                {group.bits.map((capability) => (
                  <div
                    key={capability}
                    className="guest-policy-row"
                    data-testid={`guest-policy-row-${capability}`}
                  >
                    <div className="guest-policy-row-text">
                      <span className="guest-policy-bit-label">{bitLabel(capability)}</span>
                      <code className="guest-policy-bit-code">{capability}</code>
                      <p
                        className="muted small guest-policy-desc"
                        data-testid={`guest-policy-desc-${capability}`}
                      >
                        {bitDescription(capability)}
                      </p>
                    </div>
                    <select
                      className="guest-policy-select"
                      aria-label={bitLabel(capability)}
                      data-testid={`guest-policy-bit-${capability}`}
                      value={draft.default[capability] ?? 'deny'}
                      disabled={busy}
                      onChange={(event) =>
                        onChangeBit(capability, event.target.value as PolicyState)
                      }
                    >
                      {POLICY_STATES.map((state) => (
                        <option key={state} value={state}>
                          {t(`settings.guestPolicy.state.${state}`)}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}

                {/* 审批组：能力位之后是 T804 的 `approval` 两个旋钮。 */}
                {group.key === 'approval' && (
                  <div
                    className="guest-policy-approval-policy"
                    data-testid="guest-policy-approval-policy"
                  >
                    {draft.approval ? (
                      <>
                        <div className="guest-policy-row">
                          <div className="guest-policy-row-text">
                            <span className="guest-policy-bit-label">
                              {t('settings.guestPolicy.approval.mode')}
                            </span>
                            <p
                              className="muted small guest-policy-desc"
                              data-testid="guest-policy-desc-approval.mode"
                            >
                              {t(`settings.guestPolicy.approval.mode.${draft.approval.mode}Desc`)}
                            </p>
                          </div>
                          <select
                            className="guest-policy-select"
                            aria-label={t('settings.guestPolicy.approval.mode')}
                            data-testid="guest-policy-approval-mode"
                            value={draft.approval.mode}
                            disabled={busy}
                            onChange={(event) =>
                              onChangeApprovalMode(event.target.value as ApprovalMode)
                            }
                          >
                            {APPROVAL_MODES.map((mode) => (
                              <option key={mode} value={mode}>
                                {t(`settings.guestPolicy.approval.mode.${mode}`)}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="guest-policy-row">
                          <div className="guest-policy-row-text">
                            <span className="guest-policy-bit-label">
                              {t('settings.guestPolicy.approval.timeout')}
                            </span>
                            <p
                              className="muted small guest-policy-desc"
                              data-testid="guest-policy-desc-approval.timeout"
                            >
                              {t('settings.guestPolicy.approval.timeoutDesc')}
                            </p>
                          </div>
                          <input
                            type="number"
                            className="guest-policy-timeout"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            aria-label={t('settings.guestPolicy.approval.timeout')}
                            data-testid="guest-policy-approval-timeout"
                            value={timeoutText}
                            disabled={busy}
                            onChange={(event) => onTimeoutTextChange(event.target.value)}
                          />
                          {timeoutInvalid && (
                            <p
                              className="settings-inline-note is-error"
                              data-testid="guest-policy-timeout-error"
                            >
                              {t('settings.guestPolicy.approval.timeoutInvalid')}
                            </p>
                          )}
                        </div>
                      </>
                    ) : (
                      <p className="muted small" data-testid="guest-policy-approval-unavailable">
                        {t('settings.guestPolicy.approval.unavailable')}
                      </p>
                    )}
                  </div>
                )}
              </section>
            ))}
          </div>

          <div className="guest-policy-actions">
            {dirty && (
              <span className="muted small" data-testid="guest-policy-dirty">
                {t('settings.guestPolicy.dirty')}
              </span>
            )}
            <button
              type="button"
              className="btn small ghost"
              data-testid="guest-policy-discard"
              disabled={!dirty || busy}
              onClick={onDiscard}
            >
              {t('settings.guestPolicy.discard')}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="guest-policy-save"
              disabled={!canSave}
              onClick={onSave}
            >
              {busy ? t('settings.guestPolicy.saving') : t('settings.guestPolicy.save')}
            </button>
          </div>

          {/* 诚实缺口 1（§43.6）：服务端没有策略变更审计，改动只写库不进审计。 */}
          <p className="muted small guest-policy-gap" data-testid="guest-policy-audit-gap">
            {t('settings.guestPolicy.auditGap')}
          </p>

          {/* 诚实缺口 2（§19 层 3）：没有通道列表、没有单通道断开。 */}
          <section className="guest-policy-block" data-testid="guest-policy-online-gap">
            <h4 className="guest-policy-block-title">{t('settings.guestPolicy.online.title')}</h4>
            <p className="muted small">{t('settings.guestPolicy.online.gap')}</p>
          </section>

          {/* ④ T804 host-only 待批准队列 */}
          <section className="guest-policy-block" data-testid="guest-policy-pending">
            <h4 className="guest-policy-block-title">{t('settings.guestPolicy.pending.title')}</h4>
            {approvalsError && (
              <p
                className="settings-inline-note is-error"
                data-testid="guest-policy-approvals-error"
              >
                {approvalsError}
              </p>
            )}
            {queue.pending.length === 0 ? (
              <p className="muted small" data-testid="guest-policy-approvals-empty">
                {t('settings.guestPolicy.pending.empty')}
              </p>
            ) : (
              queue.pending.map(({ item, remainingSeconds }) => (
                <div
                  key={item.id}
                  className="guest-policy-approval-card"
                  data-testid={`guest-policy-approval-${item.id}`}
                >
                  <div className="guest-policy-approval-text">
                    <div className="guest-policy-approval-line">
                      <strong>{requesterLabel(item)}</strong>
                      <code>{item.capability}</code>
                      <span className="muted small">{bitLabel(item.capability)}</span>
                    </div>
                    <p className="muted small guest-policy-approval-title">{item.title}</p>
                    <p className="muted small">
                      {remainingSeconds === null
                        ? t('settings.guestPolicy.pending.noExpiry')
                        : t('settings.guestPolicy.pending.remaining', {
                            seconds: remainingSeconds,
                          })}
                      {item.requestedBy.channel
                        ? ` · ${t('settings.guestPolicy.pending.channel', {
                            channel: item.requestedBy.channel,
                          })}`
                        : ''}
                    </p>
                  </div>
                  <div className="guest-policy-approval-actions">
                    <button
                      type="button"
                      className="btn small ghost"
                      data-testid={`guest-policy-deny-${item.id}`}
                      disabled={busy}
                      onClick={() => onDecideApproval(item.id, 'deny')}
                    >
                      {t('settings.guestPolicy.pending.deny')}
                    </button>
                    <button
                      type="button"
                      className="btn small primary"
                      data-testid={`guest-policy-approve-${item.id}`}
                      disabled={busy}
                      onClick={() => onDecideApproval(item.id, 'allow')}
                    >
                      {t('settings.guestPolicy.pending.allow')}
                    </button>
                  </div>
                </div>
              ))
            )}

            {queue.timedOut.length > 0 && (
              <div className="guest-policy-timeouts" data-testid="guest-policy-timeouts">
                <h5 className="guest-policy-subhead">
                  {t('settings.guestPolicy.pending.timedOutTitle')}
                </h5>
                {queue.timedOut.slice(0, 5).map((item) => (
                  <div
                    key={item.id}
                    className="guest-policy-timeout-row"
                    data-testid={`guest-policy-timeout-${item.id}`}
                  >
                    <span className="tag">{t('settings.guestPolicy.pending.timedOutTag')}</span>
                    <span className="muted small">
                      {t('settings.guestPolicy.pending.timedOutLine', {
                        who: requesterLabel(item),
                        capability: item.capability,
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* ⑤ 最近被拦记录（guest.denied） */}
          <section className="guest-policy-block" data-testid="guest-policy-denied">
            <h4 className="guest-policy-block-title">{t('settings.guestPolicy.denied.title')}</h4>
            {deniedError && (
              <p className="settings-inline-note is-error" data-testid="guest-policy-denied-error">
                {deniedError}
              </p>
            )}
            {denied.length === 0 ? (
              <p className="muted small" data-testid="guest-policy-denied-empty">
                {t('settings.guestPolicy.denied.empty')}
              </p>
            ) : (
              <div className="guest-policy-denied-list">
                {denied.map((row, index) => (
                  <div
                    key={`${row.at ?? 'unknown'}-${index}`}
                    className="guest-policy-denied-row"
                    data-testid={`guest-policy-denied-${index}`}
                  >
                    <span className="guest-policy-denied-group">
                      {t(policyGroupLabelKey(row.capability))}
                    </span>
                    <code className="guest-policy-denied-cap">
                      {row.capability ?? t('settings.guestPolicy.denied.unknownCapability')}
                    </code>
                    <code className="guest-policy-denied-path">
                      {requestLine(row.method, row.path)}
                    </code>
                    <time className="muted small" dateTime={row.at ?? undefined}>
                      {formatAuditStamp(row.at) ?? '—'}
                    </time>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </section>
  );
}
