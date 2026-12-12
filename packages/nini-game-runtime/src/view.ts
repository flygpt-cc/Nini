/**
 * Scope projection (§3.7).
 *
 * The rule is *structural*: a variable appears in a view only if its declared
 * `scope` admits that viewer. A spectator never receives host/seat variables at
 * all — there is no "please don't peek" field the UI could ignore.
 */

import { evalPredicate } from './predicates';
import {
  LIMITS,
  type ChoiceView,
  type GamePack,
  type GameState,
  type GameView,
  type GameValue,
  type SeatView,
  type Viewer,
} from './types';

export function visibleChoices(pack: GamePack, state: GameState): ChoiceView[] {
  const scene = pack.scenes[state.scene];
  const declared: ChoiceView[] = [...(scene?.choices ?? []), ...(scene?.turn?.choices ?? [])].map(
    (choice) => ({
      id: choice.id,
      label: choice.label,
      when: choice.when,
    }),
  );
  const seen = new Set<string>();
  const merged: ChoiceView[] = [];
  for (const choice of [...declared, ...state.offers]) {
    if (seen.has(choice.id)) continue;
    seen.add(choice.id);
    if (choice.when && !evalPredicate(choice.when, { pack, state })) continue;
    merged.push(choice);
  }
  return merged.slice(0, LIMITS.choices + LIMITS.offersPerTurn);
}

function scopeAllows(scope: string, viewer: Viewer): boolean {
  if (scope === 'public') return true;
  if (viewer.kind === 'host' || viewer.kind === 'judge') return true;
  if (viewer.kind === 'seat') return scope === `seat:${viewer.id}`;
  return false;
}

export function projectView(pack: GamePack, state: GameState, viewer: Viewer): GameView {
  const vars: Record<string, GameValue> = {};
  for (const name of Object.keys(pack.vars)) {
    const decl = pack.vars[name];
    if (!scopeAllows(decl.scope, viewer)) continue;
    if (!Object.prototype.hasOwnProperty.call(state.vars, name)) continue;
    const value = state.vars[name];
    vars[name] = Array.isArray(value) ? value.slice() : value;
  }

  const seesRoles = viewer.kind === 'host' || viewer.kind === 'judge';
  const seats: SeatView[] = (pack.players.seats ?? []).map((seat) => {
    const own = viewer.kind === 'seat' && viewer.id === seat.id;
    const view: SeatView = { id: seat.id, alive: state.seats[seat.id]?.alive ?? false };
    if (seat.name !== undefined) view.name = seat.name;
    if (seesRoles || own) {
      if (seat.role !== undefined) view.role = seat.role;
      if (seat.team !== undefined) view.team = seat.team;
    }
    return view;
  });

  const alive: Record<string, number> = { all: 0 };
  for (const seat of pack.players.seats ?? []) {
    if (seat.team !== undefined && alive[seat.team] === undefined) alive[seat.team] = 0;
  }
  for (const seat of pack.players.seats ?? []) {
    if (!state.seats[seat.id]?.alive) continue;
    alive.all += 1;
    if (seat.team !== undefined) alive[seat.team] += 1;
  }

  const scene = pack.scenes[state.scene];
  return {
    dsl: state.dsl,
    packId: pack.id,
    packVersion: pack.version,
    title: pack.title,
    tagline: pack.tagline,
    objective: pack.objective,
    scene: state.scene,
    turn: state.turn,
    viewer,
    vars,
    seats,
    alive,
    choices: visibleChoices(pack, state),
    turnKind: scene?.turn?.kind ?? null,
    ended: state.ended,
    outcome: state.outcome,
  };
}
