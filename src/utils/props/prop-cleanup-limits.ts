/** Upper bound on messages checked in one run; older posts are reported as unchecked. */
export const PROP_CLEANUP_MAX_SCAN_MESSAGES = 10_000

/** How long after its game started a post is removed without every result. */
export const PROP_CLEANUP_STALE_AFTER_DAYS = 3

/** How long one run may spend asking Khronos about old posts. */
export const PROP_CLEANUP_LOOKUP_BUDGET_MS = 2 * 60 * 1000
