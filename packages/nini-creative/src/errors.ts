import type { CreativeErrorCode, CreativeErrorInfo } from './types';

/** One error type for every structural failure the line can meet. */
export class CreativeError extends Error {
  readonly code: CreativeErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: CreativeErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CreativeError';
    this.code = code;
    this.details = details;
  }

  toJSON(): CreativeErrorInfo {
    return toCreativeErrorInfo(this);
  }
}

export function isCreativeError(error: unknown): error is CreativeError {
  return error instanceof CreativeError;
}

/**
 * Normalise anything thrown into a serialisable `{ code, message, path?,
 * chapter? }`. Unknown transport/runtime errors get `unknown_error` — callers
 * that cross the transport boundary should wrap first (`transportError`).
 */
export function errorInfo(
  error: unknown,
  extra: { chapter?: number; path?: string } = {},
): CreativeErrorInfo {
  if (isCreativeError(error)) {
    const details = error.details ?? {};
    const path = typeof details.path === 'string' ? details.path : extra.path;
    const chapter = typeof details.chapter === 'number' ? details.chapter : extra.chapter;
    const rest = { ...details };
    delete rest.path;
    delete rest.chapter;
    return {
      code: error.code,
      message: error.message,
      ...(path !== undefined ? { path } : {}),
      ...(chapter !== undefined ? { chapter } : {}),
      ...(Object.keys(rest).length > 0 ? { details: rest } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: 'unknown_error',
    message,
    ...(extra.path !== undefined ? { path: extra.path } : {}),
    ...(extra.chapter !== undefined ? { chapter: extra.chapter } : {}),
  };
}

function toCreativeErrorInfo(error: CreativeError): CreativeErrorInfo {
  return errorInfo(error);
}

/** Wrap a failure that crossed the transport boundary. */
export function transportError(operation: string, cause: unknown, chapter?: number): CreativeError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new CreativeError('transport_error', `transport.${operation} failed: ${message}`, {
    operation,
    ...(chapter !== undefined ? { chapter } : {}),
  });
}
