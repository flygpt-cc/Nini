/** Shared validation result shape used by every validator in the contract. */
export interface Issue {
  path: string;
  message: string;
  code?: string;
}

export interface ValidationResult<T = unknown> {
  ok: boolean;
  issues: Issue[];
  value?: T;
}

export function ok<T>(value: T): ValidationResult<T> {
  return { ok: true, issues: [], value };
}

export function fail<T = never>(issues: Issue[]): ValidationResult<T> {
  return { ok: false, issues };
}

export function issue(path: string, message: string, code?: string): Issue {
  return code ? { path, message, code } : { path, message };
}

export function issueList(
  result: ValidationResult<unknown>,
  prefix: string,
): Issue[] {
  return result.issues.map((item) => ({
    path: item.path ? `${prefix}.${item.path}` : prefix,
    message: item.message,
    ...(item.code ? { code: item.code } : {}),
  }));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
