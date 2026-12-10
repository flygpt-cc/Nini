/**
 * `parts` order, materialised for SQL (infrastructure, shared with Rust).
 *
 * `compareParts` (domain/query-model) sorts `(message_id, seq inside the id,
 * id)`. The middle term is a *parse*, not a column, so SQLite cannot express it
 * — `ORDER BY id` puts `oc_msg_x:10` before `oc_msg_x:2`, which is the on-call
 * bug §4.4 exists to prevent. The write path therefore materialises the seq
 * into `parts.part_seq` and every read orders by:
 *
 *     ORDER BY message_id, part_seq IS NULL, part_seq, id
 *
 * (`part_seq IS NULL` yields 0/1, so rows with a seq sort first; rows without
 * one keep plain id order — the same fallback `comparePartSeq` declines to.)
 *
 * Why the prefix has to equal `message_id`: `comparePartSeq` returns "no
 * opinion" (0) unless both ids share a `<prefix>:<digits>` shape **and the same
 * prefix**, so `oc_a:10` and `oc_b:2` order by id, not by 10 > 2. Materialising
 * the number for any `<x>:<n>` id would put `oc_b:2` first and disagree with
 * the domain comparator. The importer only ever writes `<message_id>:<n>`
 * (apps/nini-service/nini_service/importers/opencode.py), so anchoring the seq
 * to `message_id` keeps every realistic row numeric and every exotic one NULL.
 */

/** Greedy `.*` so the **last** colon wins when a message id contains one. */
const PART_SEQ = /^(.*):(\d+)$/;

/**
 * The numeric suffix of a part id, or `null` when the id is not
 * `<message_id>:<n>`.
 *
 * `null` is not an error: it means "this row has no sequence number", and the
 * SQL order then falls back to `id` exactly like `comparePartSeq` does.
 */
export function partSeqOf(messageId: unknown, id: unknown): number | null {
  if (typeof messageId !== 'string' || typeof id !== 'string') return null;
  const match = PART_SEQ.exec(id);
  if (!match) return null;
  if (match[1] !== messageId) return null;
  const value = Number(match[2]);
  // A 20-digit counter would lose precision as a JS number; such a row keeps
  // `part_seq = NULL` and sorts by id (same length ⇒ same numeric order).
  return Number.isSafeInteger(value) ? value : null;
}
