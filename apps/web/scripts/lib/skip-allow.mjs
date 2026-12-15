/**
 * T1182 — `SKIP_ALLOW` matching rules (pure; tested without running the suite).
 *
 * T1150 matched with `name.includes(entry.match)`: a wide `match: '390'` would
 * release a whole batch of assertions at once. The schema is now two exact
 * fields:
 *
 *   script     exact script filename, e.g. 'e2e-drawer.mjs'
 *   assertion  exact skip name; a trailing `*` means a **prefix** match (the
 *              prefix must be at least 12 characters, so '390*' is rejected)
 *
 * Every matching entry is returned (not just the first) so the suite summary can
 * list all of them: visible is the constraint.
 */

export const MIN_PREFIX_LENGTH = 12;

function assertionMatches(entry, name) {
  const assertion = String(entry?.assertion ?? '');
  if (!assertion) return false;
  if (assertion.endsWith('*')) {
    const prefix = assertion.slice(0, -1);
    return prefix.length >= MIN_PREFIX_LENGTH && name.startsWith(prefix);
  }
  return assertion === name;
}

/** Every entry in `SKIP_ALLOW` (an array) that matches `(script, name)`. */
export function resolveSkip(entries, script, name) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => entry?.script === script && assertionMatches(entry, name));
}

/**
 * Shape check for `--check-coverage`. `today` is local YYYY-MM-DD.
 * Returns a list of human-readable problems (empty = valid).
 */
export function validateSkipAllow(entries, scripts, today) {
  const problems = [];
  if (!Array.isArray(entries)) return ['SKIP_ALLOW must be an array of entries'];
  const seen = new Set();
  entries.forEach((entry, index) => {
    const where = `${entry?.script ?? `#${index}`} / ${JSON.stringify(entry?.assertion ?? '')}`;
    if (entry?.match !== undefined) {
      problems.push(
        `${where}: \`match\` substring field is gone — use exact \`script\` + \`assertion\``,
      );
    }
    if (!entry?.script) problems.push(`${where}: missing \`script\``);
    else if (!scripts.includes(entry.script)) {
      problems.push(`${where}: \`script\` ${entry.script} is in no tier`);
    }
    const assertion = String(entry?.assertion ?? '');
    if (!assertion) problems.push(`${where}: missing \`assertion\``);
    else if (assertion.endsWith('*') && assertion.length - 1 < MIN_PREFIX_LENGTH) {
      problems.push(
        `${where}: prefix assertion needs ≥${MIN_PREFIX_LENGTH} chars before \`*\` (too wide otherwise)`,
      );
    }
    if (!entry?.reason) problems.push(`${where}: missing \`reason\``);
    if (!entry?.proof) problems.push(`${where}: missing \`proof\``);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry?.review || '')) {
      problems.push(`${where}: \`review\` must be YYYY-MM-DD`);
    } else if (entry.review < today) {
      problems.push(`${where}: stale — review date ${entry.review} has passed`);
    }
    const key = `${entry?.script}\u0000${assertion}`;
    if (seen.has(key)) problems.push(`${where}: duplicate entry`);
    seen.add(key);
  });
  return problems;
}

/** True when at least one matching entry is present and none of them is stale. */
export function skipAllowed(matches, today) {
  if (!Array.isArray(matches) || matches.length === 0) return false;
  return matches.some((entry) => entry.review >= today);
}
