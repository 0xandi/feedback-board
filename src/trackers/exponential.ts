import {
  TrackerBusyError,
  type OutgoingCard,
  type Stage,
  type Tracker,
  type TrackerStatus,
} from "../types.js";

/**
 * Exponential (exponential.im) as the tracker, through a public form whose
 * `create_insight` destination has "Let the submitter follow the insight's
 * status" switched on. No API key: each card is filed through the form intake,
 * and its status is read back with the signed reference the intake returns.
 *
 * Exponential limits a form to 5 submissions per minute per IP, so sync
 * files at most 4 cards per run and runs at most once a minute.
 */
export interface ExponentialOptions {
  /** e.g. "https://www.exponential.im" */
  baseUrl: string;
  /** The form's public slug. */
  formSlug: string;
  /** Form field keys the card goes into. */
  fields: {
    title: string;
    body?: string;
    /** A field that receives "feature" or "bug". Without it, bug titles get a "[Bug]" prefix. */
    kind?: string;
  };
  /** Override for tests or non-standard runtimes. */
  fetch?: typeof fetch;
}

/** Exponential's form time trap rejects fills faster than 3 s. */
const MIN_FILL_MS = 3000;

interface InsightStatus {
  ref: string;
  status: string;
  published: boolean;
  parked: boolean;
  duplicate: boolean;
  featureStatuses: string[];
}

/** Maps an insight (and the features it is linked to) onto a board stage. */
export function stageOf(insight: InsightStatus): Stage {
  if (insight.status === "DISMISSED") return "closed";
  const features = insight.featureStatuses;
  if (features.includes("SHIPPED")) return "done";
  if (features.includes("IN_PROGRESS")) return "in_progress";
  if (insight.status === "LINKED" || features.length > 0) return "planned";
  if (insight.status === "TRIAGED") return "reviewing";
  return "received";
}

export function exponential(options: ExponentialOptions): Tracker {
  const base = options.baseUrl.replace(/\/+$/, "");
  const slug = encodeURIComponent(options.formSlug);
  const doFetch = options.fetch ?? fetch;

  async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await doFetch(`${base}/api/forms/${slug}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 429) throw new TrackerBusyError();
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || json.ok !== true) {
      const error = typeof json.error === "string" ? json.error : `HTTP ${response.status}`;
      throw new Error(`exponential: ${error}`);
    }
    return json;
  }

  return {
    // Weight push arrives with the Tracker interface feature.
    weightCapability: "none",
    async submit(card: OutgoingCard) {
      const { fields } = options;
      const title =
        card.kind === "bug" && !fields.kind ? `[Bug] ${card.title}` : card.title;
      const data: Record<string, string> = { [fields.title]: title };
      if (fields.body && card.body) data[fields.body] = card.body;
      if (fields.kind) data[fields.kind] = card.kind;

      const json = await post("/submit", {
        data,
        honeypot: "",
        elapsedMs: Math.max(card.fillMs ?? 0, MIN_FILL_MS),
      });
      if (typeof json.insightRef !== "string") {
        throw new Error(
          "exponential: no insightRef returned. Switch on \"Let the submitter follow the insight's status\" on the form's insight destination.",
        );
      }
      return { ref: json.insightRef };
    },

    async statuses(refs: string[]) {
      const states = new Map<string, TrackerStatus>();
      if (refs.length === 0) return states;
      const json = await post("/insights/status", { refs });
      const insights = Array.isArray(json.insights) ? (json.insights as InsightStatus[]) : [];
      for (const insight of insights) {
        states.set(insight.ref, { stage: stageOf(insight), published: insight.published === true });
      }
      return states;
    },
  };
}
