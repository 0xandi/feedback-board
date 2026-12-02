import { TrackerRejectedError } from "../types.js";

/**
 * Connection errors that mean the request never reached the tracker.
 * UND_ERR_CONNECT_TIMEOUT is undici's connect timeout (TCP and TLS handshake):
 * a host that drops packets fails with it before any request byte is sent.
 */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

function codeOf(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** A connect that timed out (ETIMEDOUT from the connect syscall) also never sent the request. */
function connectFailed(error: unknown): boolean {
  const code = codeOf(error);
  if (code !== undefined && NEVER_SENT.has(code)) return true;
  return code === "ETIMEDOUT" && (error as { syscall?: unknown }).syscall === "connect";
}

/** Whether a failed fetch never reached the server (also every attempt of a multi-address connect). */
function neverSent(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof AggregateError) return cause.errors.length > 0 && cause.errors.every(connectFailed);
  return connectFailed(cause) || connectFailed(error);
}

/**
 * fetch, with a connection the tracker never received turned into a
 * TrackerRejectedError (nothing was filed). A timeout or a connection lost
 * after sending stays a plain error: the request may have been processed.
 */
export async function send(doFetch: typeof fetch, name: string, url: string, init: RequestInit): Promise<Response> {
  try {
    return await doFetch(url, init);
  } catch (error) {
    if (neverSent(error)) throw new TrackerRejectedError(`${name}: tracker unreachable (${codeOf(error instanceof Error ? error.cause : error) ?? "connection failed"})`);
    throw error;
  }
}

/** A 4xx answer is a refusal the tracker made on purpose; 408 (timeout) and 429 (busy) are not. */
export const refused = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;
