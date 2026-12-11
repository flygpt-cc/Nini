/**
 * Which account a local database belongs to (pure).
 *
 * The account key is the package's own formula — `sha256('<server_id>:<user>')
 * .slice(0, 16)` — not a second copy of it: the database name
 * (`nini-client-<accountKey>`) is what the package's composition root expects,
 * and a private naming scheme here would silently create a second database the
 * read path never opens.
 *
 * The `user` half is `mobile`, the same way the Web boot uses `web`: the same
 * device may talk to several machines (`server_id`), and each one gets its own
 * database. Multiple **user accounts on one machine** are out of scope for this
 * slice (no login exists on the phone yet) — see the task's 「未做」.
 */

import { sha256Hex, type AccountScope } from '@nini/client-data';

/** The `user` half of the account key on this platform. */
export const MOBILE_LOCAL_USER = 'mobile';

/** The production database prefix (§6.2) — `nini-client-<accountKey>`. */
export const LOCAL_DATABASE_PREFIX = 'nini-client-';

export class AccountScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountScopeError';
  }
}

/** `server_id` → the account scope the phone opens. */
export function mobileAccountScope(
  serverId: string,
  userId: string = MOBILE_LOCAL_USER,
): AccountScope {
  const server = typeof serverId === 'string' ? serverId.trim() : '';
  if (!server) {
    throw new AccountScopeError(
      'server_id is required to name the local database (a blank one would put every machine in the same file)',
    );
  }
  const user = userId.trim() || MOBILE_LOCAL_USER;
  return {
    server_id: server,
    user_id: user,
    account_key: sha256Hex(`${server}:${user}`).slice(0, 16),
  };
}

/**
 * `nini-client-<accountKey>` — the package's production name (§6.2).
 *
 * The formula is the package's own (`localDatabaseName` in its composition
 * root), restated here as a string because that composition root is still an
 * uncommitted file in another task's branch. It is one prefix and the account
 * key, and the test pins it (`nini-client-` + 16 hex), so a divergence is a
 * failed test rather than a database nobody opens.
 */
export function mobileDatabaseName(scope: AccountScope): string {
  if (!scope || typeof scope.account_key !== 'string' || !scope.account_key) {
    throw new AccountScopeError('account_key is required to name the local database');
  }
  return `${LOCAL_DATABASE_PREFIX}${scope.account_key}`;
}
