import { CreativeError } from './errors';
import type { EstimationOptions, TokenEstimate } from './types';

export const DEFAULT_ESTIMATION = {
  charsPerToken: 4,
  outputTokensPerCall: 800,
  callsPerChapter: 1,
  callsPerOutline: 1,
} as const;

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegative(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function callCount(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback;
}

/**
 * Pre-flight estimate: calls × characters. Deliberately cheap and *local* —
 * the product shows this before a single token is spent.
 */
export function estimatePromptTokens(text: string, options: EstimationOptions = {}): TokenEstimate {
  const charsPerToken = positive(options.charsPerToken, DEFAULT_ESTIMATION.charsPerToken);
  const outputTokensPerCall = nonNegative(
    options.outputTokensPerCall,
    DEFAULT_ESTIMATION.outputTokensPerCall,
  );
  const calls = callCount(options.calls, 1);
  const chars = text.length;
  const tokensIn = Math.ceil(chars / charsPerToken) * calls;
  const tokensOut = outputTokensPerCall * calls;
  return { calls, chars, tokensIn, tokensOut, tokens: tokensIn + tokensOut };
}

export function resolveEstimation(
  options: EstimationOptions = {},
): Required<Omit<EstimationOptions, 'calls'>> {
  return {
    charsPerToken: positive(options.charsPerToken, DEFAULT_ESTIMATION.charsPerToken),
    outputTokensPerCall: nonNegative(
      options.outputTokensPerCall,
      DEFAULT_ESTIMATION.outputTokensPerCall,
    ),
    callsPerChapter: callCount(options.callsPerChapter, DEFAULT_ESTIMATION.callsPerChapter),
    callsPerOutline: callCount(options.callsPerOutline, DEFAULT_ESTIMATION.callsPerOutline),
  };
}

export function assertBudget(tokens: unknown): number {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
    throw new CreativeError('invalid_field', 'budget.tokens must be a positive number');
  }
  return tokens;
}
