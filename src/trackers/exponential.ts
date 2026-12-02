import { formatCardForTracker, parseTrackerBody } from "../format.js";
import { refused, send } from "./shared.js";
import {
  TrackerBusyError,
  TrackerRejectedError,
  type OutgoingCard,
  type Stage,
  type Tracker,
  type TrackerStatus,
  type WeightSnapshot,
} from "../types.js";

/**
 * Exponential (exponential.im) as the tracker, through a public form whose
 * `create_insight` destination has "Let the submitter follow the insight's
 * status" (`exposeStatus`) switched on (FB-0005). No API key: cards are filed
 * through the form intake, and every later call is authorised by the signed
 * insight ref the intake returns: the status read, and one write route
 * (`/insights/update`) for vote counts and withdrawals.
 *
 * Exponential limits a form to 5 submissions per minute per IP; the board's
 * sync files at most 4 cards per run and runs at most once a minute.
 */
export interface ExponentialOptions {
  /** e.g. "https://www.exponential.im". Must be https; plain http only for localhost and 127.0.0.1. */
  baseUrl: string;
  /** The form's public slug. */
  formSlug: string;
  /** Form field keys the card goes into. */
  fields: {
    title: string;
    body: string;
    /**
     * The form field the insight destination maps to the insight's category
     * (`fieldMap.category`); receives "feature" or "bug". Bug titles get "[Bug] " either way.
     */
    kind?: string;
  };
  /** Override for tests or non-standard runtimes. */
  fetch?: typeof fetch;
}

/** Exponential's form time trap rejects fills faster than 3 s. */
const MIN_FILL_MS = 3000;
/** Exponential's limit for form text fields. */
const MAX_TEXT = 5000;
/** Exponential's limit per status call and per update call (items in total). */
const MAX_REFS = 50;
const TIMEOUT_MS = 15_000;
/** Bug titles are filed with this prefix; it is removed again from published text. */
const BUG_PREFIX = "[Bug] ";
/** Hosts that may use plain http (a local Exponential in development). */
const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

const INSIGHT_STATUSES = ["INBOX", "TRIAGED", "LINKED", "DISMISSED"] as const;

/** One row of `POST /api/forms/<slug>/insights/status`. For a duplicate, the fields describe the canonical insight. */
export interface InsightStatus {
  ref: string;
  status: string;
  published: boolean;
  parked: boolean;
  duplicate: boolean;
  featureStatuses: string[];
  /** The insight's own publication, also for a duplicate (newer Exponential). */
  selfPublished?: boolean;
  /** The insight's own text, sent only when the insight itself is published (newer Exponential). */
  title?: string;
  body?: string;
  /** For a duplicate, the canonical insight's ref, when Exponential sends one (not sent yet). */
  canonicalRef?: string;
}

/**
 * Maps an insight (and the features it is linked to) onto a board stage.
 * Archived and deprecated features are ignored; a parked insight is reviewing.
 */
export function stageOf(insight: Pick<InsightStatus, "status" | "parked" | "featureStatuses">): Stage {
  if (insight.status === "DISMISSED") return "closed";
  const features = insight.featureStatuses.filter((f) => f !== "ARCHIVED" && f !== "DEPRECATED");
  if (features.includes("SHIPPED")) return "done";
  if (features.includes("IN_PROGRESS")) return "in_progress";
  if (insight.parked) return "reviewing";
  if (features.length > 0 || insight.status === "LINKED") return "planned";
  if (insight.status === "TRIAGED") return "reviewing";
  return "received";
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The board's status for one row, or null when the row is not usable. */
function statusOf(row: Record<string, unknown>): TrackerStatus | null {
  if (!INSIGHT_STATUSES.includes(row.status as (typeof INSIGHT_STATUSES)[number])) return null;
  const featureStatuses = Array.isArray(row.featureStatuses)
    ? row.featureStatuses.filter((f): f is string => typeof f === "string")
    : [];
  const duplicate = row.duplicate === true;
  const status: TrackerStatus = {
    stage: stageOf({ status: row.status as string, parked: row.parked === true, featureStatuses }),
    // A duplicate's `published` is the canonical's; only its own flag may show it (FB-0009).
    published: duplicate ? row.selfPublished === true : row.published === true,
  };
  // Without a canonical ref a duplicate shows with the canonical's stage only; with one, sync links it.
  if (duplicate && typeof row.canonicalRef === "string" && row.canonicalRef.length > 0) status.duplicateOf = row.canonicalRef;
  // Text comes only for an insight published itself, so it is always its own. Filed text is
  // turned back into card text: no user-input notice, no trailer, no bug prefix.
  if (status.published) {
    if (typeof row.title === "string") status.title = row.title.startsWith(BUG_PREFIX) ? row.title.slice(BUG_PREFIX.length) : row.title;
    if (typeof row.body === "string") status.body = parseTrackerBody(row.body);
  }
  return status;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Signed refs go to this URL: https only, plain http only for a local Exponential. */
function checkBaseUrl(baseUrl: string): void {
  let url: URL | null = null;
  try {
    url = new URL(baseUrl);
  } catch {
    // reported below
  }
  const ok = url !== null && (url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname)));
  if (!ok) throw new Error("exponential: baseUrl must be an https URL (plain http only for localhost or 127.0.0.1)");
}

export function exponential(options: ExponentialOptions): Tracker {
  checkBaseUrl(options.baseUrl);
  const base = options.baseUrl.replace(/\/+$/, "");
  const slug = encodeURIComponent(options.formSlug);
  const doFetch = options.fetch ?? fetch;

  /**
   * POSTs JSON; 429 is TrackerBusyError. A 4xx, an explicit `ok: false` or an
   * unreachable server is TrackerRejectedError (nothing was done); a timeout,
   * 5xx or unreadable answer is a plain error (the outcome is unknown).
   * Errors name the server's `error` or the HTTP status, never a ref.
   */
  async function post(path: string, body: unknown, what: string): Promise<Record<string, unknown>> {
    const response = await send(doFetch, "exponential", `${base}/api/forms/${slug}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      // A redirect would resend the refs to another URL.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 429) throw new TrackerBusyError();
    const json: unknown = await response.json().catch(() => undefined);
    const answer = isObject(json) ? json : {};
    if (!response.ok || answer.ok !== true) {
      const error = typeof answer.error === "string" ? answer.error.slice(0, 200) : `HTTP ${response.status}`;
      const rejected = refused(response.status) || (response.ok && answer.ok === false);
      throw new (rejected ? TrackerRejectedError : Error)(`exponential: ${what}${error}`);
    }
    return answer;
  }

  return {
    /** Exponential stores the vote count natively (`Insight.votes`); weight stays in the board for now. */
    weightCapability: "native",

    async submit(card: OutgoingCard) {
      const { fields } = options;
      const formatted = formatCardForTracker(card, { maxLength: MAX_TEXT });
      const title = (card.kind === "bug" ? `${BUG_PREFIX}${formatted.title}` : formatted.title).slice(0, MAX_TEXT);
      const data: Record<string, string> = { [fields.title]: title, [fields.body]: formatted.body };
      if (fields.kind) data[fields.kind] = card.kind;

      const json = await post(
        "/submit",
        { data, honeypot: "", elapsedMs: Math.max(card.fillMs ?? 0, MIN_FILL_MS) },
        "",
      );
      // The insight exists but cannot be followed: an unknown outcome for sync, never retried.
      if (typeof json.insightRef !== "string" || json.insightRef.length === 0) {
        throw new Error(
          "exponential: no insightRef returned. Switch on \"Let the submitter follow the insight's status\" (exposeStatus) on the form's insight destination.",
        );
      }
      return { ref: json.insightRef };
    },

    async statuses(refs: string[]) {
      const states = new Map<string, TrackerStatus>();
      const asked = new Set(refs);
      for (const batch of chunks(refs, MAX_REFS)) {
        const json = await post("/insights/status", { refs: batch }, "");
        const rows = Array.isArray(json.insights) ? json.insights : [];
        for (const row of rows) {
          if (!isObject(row) || typeof row.ref !== "string" || !asked.has(row.ref)) continue;
          const status = statusOf(row);
          if (status) states.set(row.ref, status);
        }
      }
      return states;
    },

    /** Sends `count = voters` per ref; Exponential has no weight or segment column yet. */
    async pushWeights(snapshots: WeightSnapshot[]) {
      for (const batch of chunks(snapshots, MAX_REFS)) {
        await post("/insights/update", { votes: batch.map((x) => ({ ref: x.ref, count: x.voters })) }, "vote update failed: ");
      }
    },

    /**
     * Deletes the insight while it is unpublished. A published insight holds
     * team-reviewed text and stays; Exponential answers ok either way, so that
     * counts as done and is not retried.
     */
    async withdraw(ref: string) {
      await post("/insights/update", { withdraw: [ref] }, "withdraw failed: ");
    },
  };
}
