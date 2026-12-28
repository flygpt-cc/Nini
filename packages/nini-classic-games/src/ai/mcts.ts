import { createRng } from '../kernel/rng.ts';
import type { Rng } from '../kernel/rng.ts';
import type { MiniGame, SearchResult } from './types.ts';

export interface MctsOptions {
  /** Number of playouts. */
  iterations: number;
  /** Soft time budget (ms); the playout loop stops early when exceeded. */
  timeBudgetMs?: number;
  /** Rollout cap: a playout that reaches this many plies is scored by `evaluate`. */
  rolloutPlies?: number;
  /** UCB1 exploration constant. */
  exploration?: number;
  seed?: number;
  now?: () => number;
}

interface Node<S, M> {
  state: S;
  /** The move that led to this node (null at the root). */
  move: M | null;
  /** Untried legal moves, popped from the end (deterministic order). */
  untried: M[];
  children: Array<Node<S, M>>;
  visits: number;
  /** Sum of playout results from the perspective of the player to move here. */
  value: number;
}

function makeNode<S, M>(game: MiniGame<S, M>, state: S, move: M | null): Node<S, M> {
  const moves = game.terminal(state) ? [] : [...game.moves(state)];
  return { state, move, untried: moves.reverse(), children: [], visits: 0, value: 0 };
}

/**
 * UCT (UCB1) monte-carlo tree search with random playouts.
 *
 * Deterministic for a fixed seed, and it never exceeds the time budget by more
 * than one playout, so it fits the same `<= 300 ms` move budget as minimax.
 */
export function mctsSearch<S, M>(
  game: MiniGame<S, M>,
  rootState: S,
  opts: MctsOptions,
): SearchResult<M> {
  const now = opts.now ?? (() => Date.now());
  const started = now();
  const budget = opts.timeBudgetMs ?? 300;
  const rollouts = Math.max(1, Math.floor(opts.iterations));
  const maxPlies = opts.rolloutPlies ?? 40;
  const c = opts.exploration ?? Math.SQRT2;
  const rng: Rng = createRng(opts.seed ?? 1);
  const rootMoves = game.terminal(rootState) ? [] : [...game.moves(rootState)];
  if (rootMoves.length === 0) {
    return { move: null, score: 0, depth: 0, nodes: 0, elapsedMs: now() - started, aborted: false };
  }
  const root = makeNode(game, rootState, null);
  let aborted = false;
  let played = 0;

  const uct = (node: Node<S, M>, child: Node<S, M>): number => {
    if (child.visits === 0) return Infinity;
    const mean = -child.value / child.visits; // child.value is from the opponent's view
    return mean + c * Math.sqrt(Math.log(node.visits + 1) / child.visits);
  };

  const descend = (node: Node<S, M>): Node<S, M> => {
    if (node.untried.length > 0) {
      const move = node.untried.pop() as M;
      const child = makeNode(game, game.apply(node.state, move), move);
      node.children.push(child);
      return child;
    }
    let best = node.children[0];
    let bestScore = -Infinity;
    for (const child of node.children) {
      const score = uct(node, child);
      if (score > bestScore) {
        bestScore = score;
        best = child;
      }
    }
    return best;
  };

  const playout = (state: S): number => {
    let s = state;
    let plies = 0;
    while (!game.terminal(s) && plies < maxPlies) {
      const moves = game.moves(s);
      if (moves.length === 0) break;
      s = game.apply(s, moves[rng.int(moves.length)]);
      plies += 1;
    }
    return game.evaluate(s, plies);
  };

  for (let i = 0; i < rollouts; i += 1) {
    if (i > 0 && (i & 15) === 0 && now() - started > budget) {
      aborted = true;
      break;
    }
    let node = root;
    while (node.untried.length === 0 && node.children.length > 0) node = descend(node);
    if (node.untried.length > 0) node = descend(node);
    const result = playout(node.state);
    for (let cur: Node<S, M> | null = node; cur !== null; cur = null) {
      cur.visits += 1;
      cur.value += result;
      break;
    }
    // Backpropagate: the playout score is from the leaf's player-to-move view,
    // so it flips sign at every level going up.
    let sign = -1;
    let cur = node;
    while (cur !== root) {
      cur = parentOf(root, cur) as Node<S, M>;
      cur.visits += 1;
      cur.value += result * sign;
      sign = -sign;
    }
    played += 1;
  }

  let best = root.children[0];
  for (const child of root.children) {
    if (child.visits > best.visits) best = child;
  }
  const score = best.visits === 0 ? 0 : -(best.value / best.visits);
  return {
    move: best.move,
    score,
    depth: 0,
    nodes: played,
    elapsedMs: now() - started,
    aborted,
  };
}

/** Walk up from `node` to find its parent (the tree is small; no parent pointers). */
function parentOf<S, M>(root: Node<S, M>, target: Node<S, M>): Node<S, M> | null {
  const stack: Node<S, M>[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop() as Node<S, M>;
    if (cur.children.includes(target)) return cur;
    for (const child of cur.children) stack.push(child);
  }
  return null;
}
