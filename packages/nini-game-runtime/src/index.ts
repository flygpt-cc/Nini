/**
 * `@nini/game-runtime` — the deterministic `nini.game/1` engine.
 *
 * Public surface (pure functions only):
 *   validatePack / assertValidPack / PackError / LIMITS
 *   startRun / step / createState / snapshotState / restoreState
 *   projectView / renderTemplate
 *   createRunLog / playTurn / verifyRunLog
 *   packHash / stateHash / hashTurnPayload / sha256Hex / canonicalJson
 *   validateAnswer / evalPredicate / visibleChoices
 */

export {
  DSL,
  LIMITS,
  RUNTIME_VARS,
  type Ask,
  type AskOutcome,
  type Binding,
  type Choice,
  type ChoiceView,
  type ClassId,
  type Ending,
  type GameEvent,
  type GamePack,
  type GameState,
  type GameValue,
  type GameView,
  type Op,
  type Outcome,
  type Phase,
  type PhaseView,
  type Predicate,
  type PredicateOp,
  type RunLog,
  type RunLogStart,
  type RunOptions,
  type RngState,
  type Scene,
  type SeatView,
  type StepInput,
  type StepResult,
  type StartResult,
  type TallyAgg,
  type Timeout,
  type Turn,
  type TurnRecord,
  type TurnRequest,
  type VarDecl,
  type VarType,
  type VerifyResult,
  type Viewer,
} from './types';

export {
  PackError,
  assertValidPack,
  validatePack,
  type PackIssue,
  type PackValidation,
} from './validate';
export { validateAnswer, checkAnswerSchema, type AnswerValidation } from './answers';
export { canonicalJson, utf8ByteLength, utf8Bytes } from './canonical';
export { sha256Bytes, sha256Hex, toHex } from './sha256';
export { randomUint32, rollDice, type DiceRoll } from './rng';
export {
  evalPredicate,
  aliveCount,
  resolveOperand,
  type EvalEnv,
  type Operand,
} from './predicates';
export { renderTemplate, stringifyValue, type TemplateExtras } from './template';
export {
  createOpContext,
  runOps,
  planBindings,
  applyBindings,
  renderNarration,
  type OpContext,
  type BindingPlan,
  type BindingResult,
} from './ops';
export { createState, startRun, step, snapshotState, restoreState } from './engine';
export { projectView, visibleChoices } from './view';
export { createRunLog, playTurn, verifyRunLog, type VerifyOptions } from './replay';
export { hashTurnPayload, packHash, stateHash, type TurnPayload } from './hash';
