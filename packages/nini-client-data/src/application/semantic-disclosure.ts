/**
 * `semantic-disclosure` (application) — the **product-visible** privacy copy for
 * semantic search (design §14.13 #5, requirement §14.13 #1).
 *
 * Pure strings, zero imports, zero platform globals: a settings screen in any
 * shell (web, desktop, mobile) can import this module without pulling the
 * storage layer or a model SDK into the bundle.
 *
 * ## The copy is a hard constraint, not marketing
 *
 * Enabling semantic search sends the **text of the user's conversations** to a
 * model service to be turned into vectors. That is the fact the disclosure has
 * to state, in the user's language, without softening verbs like "improve your
 * experience". Requirement §14.13 #1 makes this a **product-visible constraint**:
 *
 *   - the settings screen **must render these strings verbatim** — do not
 *     paraphrase them at the call site, and do not replace them with a tooltip;
 *   - the copy must keep naming (a) the conversation **body text** that leaves
 *     the device and (b) the **model service** it is sent to. A translation that
 *     drops either half is a different disclosure, and the acceptance test
 *     (`scripts/semantic-disclosure.test.mjs`) fails on it;
 *   - when semantic search is off (the package default) nothing is sent — the
 *     default build has no provider and makes no network request at all, which
 *     is why the switch is the consent point rather than a hidden default.
 *
 * Keep `zh` and `en` semantically identical. They are separate strings instead
 * of one template so each can be reviewed as prose by a native reader, which is
 * what a consent screen deserves.
 */

/**
 * The two localisations of the disclosure. `zh` / `en` are the only keys — a
 * third language is a new key plus a review, never a machine translation on the
 * fly.
 */
export const SEMANTIC_PRIVACY_DISCLOSURE = {
  /** Impersonal, complete: body text → model service → vectors for retrieval. */
  zh: '开启语义搜索后，对话正文会被发送到模型服务，用于生成向量以支持语义检索。关闭后不再发送。',
  /** Same two facts, same order, no euphemism. */
  en: 'When semantic search is on, the message text of your conversations is sent to a model service to generate embeddings for semantic retrieval. Turning it off stops these requests.',
} as const;

/** The languages the disclosure ships today. */
export type SemanticDisclosureLocale = keyof typeof SEMANTIC_PRIVACY_DISCLOSURE;
