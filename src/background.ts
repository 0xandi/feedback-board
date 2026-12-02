/**
 * Work after the response: errors of background work go to `onError`, and
 * neither a throwing `onError` nor a throwing `waitUntil` ever reaches the
 * caller (whose transaction has committed). Internal; used by board, sync,
 * updates and changelog.
 */

export type ReportError = (error: unknown, where: { where: string; cardId?: string }) => void;

/** Calls `onError`; a throwing `onError` is ignored. */
export function safeReport(onError: ReportError, error: unknown, where: string, cardId?: string): void {
  try {
    onError(error, cardId ? { where, cardId } : { where });
  } catch {
    // a throwing onError must not surface either
  }
}

/**
 * Hands `promise` (which must not reject: catch inside it) to `waitUntil`,
 * or leaves it running without one. A throwing `waitUntil` goes to `onError`.
 */
export function background(
  promise: Promise<unknown>,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  onError: ReportError,
): void {
  try {
    waitUntil?.(promise);
  } catch (error) {
    safeReport(onError, error, "waitUntil");
  }
}
