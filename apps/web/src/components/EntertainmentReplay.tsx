/**
 * 回放页（T783，窄屏）—— 只读重放一条已完成的对局。
 *
 * 先用 T770 的 hash 链 + 引擎重算校验（`verifyReplayEntry`）：链被改过或
 * 无法复算时明确显示「回放已损坏」，不会把篡改过的叙述当成原局回放。
 */

import { verifyReplayEntry, type ReplayEntry } from '../lib/entertainment/shared';
import { t } from '../lib/i18n';

export interface EntertainmentReplayProps {
  entry: ReplayEntry;
  onBack(): void;
}

export function EntertainmentReplay({ entry, onBack }: EntertainmentReplayProps) {
  const check = verifyReplayEntry(entry);
  return (
    <div className="ent-page ent-replay" data-testid="entertainment-replay">
      <header className="ent-run-head">
        <button
          type="button"
          className="ent-back"
          data-testid="entertainment-replay-back"
          onClick={onBack}
        >
          ‹ {t('entertainment.replay.back')}
        </button>
        <span className="ent-run-title" title={entry.title}>
          {entry.title}
        </span>
        <span className="ent-run-turn">{entry.turns}</span>
      </header>
      {!check.ok ? (
        <p className="ent-banner" data-testid="entertainment-replay-corrupt" role="alert">
          {t(check.messageKey)}
        </p>
      ) : (
        <div className="ent-scroll" data-testid="entertainment-replay-turns">
          <p className="ent-subtitle">{entry.outcomeTitle ?? t('entertainment.run.outcome')}</p>
          {check.timeline.map((turn) => (
            <section
              key={turn.index}
              className="ent-replay-turn"
              data-testid={`entertainment-replay-turn-${turn.index}`}
            >
              <h4 className="ent-section">
                {t('entertainment.replay.turn', { turn: turn.index, label: turn.label })}
              </h4>
              {turn.narration.map((line, index) => (
                <p key={index} className="ent-line is-narration">
                  {line}
                </p>
              ))}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
