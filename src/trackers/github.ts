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
 * GitHub Issues as the tracker: each card becomes an issue in one private repo.
 * Labels carry kind, stage and publication; closing the issue ends it; votes
 * live in one bot comment edited in place (FB-0003). The repo must be private:
 * card text is raw user input until the team publishes it (FB-0009).
 *
 * The token is a fine-grained personal access token for this one repo with
 * Issues read and write and Metadata read. The ref of a card is its issue
 * number; the token reads every issue anyway, so a ref grants nothing more.
 */
export interface GitHubIssuesOptions {
  owner: string;
  repo: string;
  /** Fine-grained token for this one repo: Issues read/write, Metadata read. */
  token: string;
  /** Label names. Defaults: "feedback:feature", "feedback:bug", "planned", "in progress", "public". */
  labels?: GitHubLabels;
  /** REST base URL. Default "https://api.github.com"; GitHub Enterprise Server: "https://<host>/api/v3". */
  apiUrl?: string;
  /** Override for tests or non-standard runtimes. */
  fetch?: typeof fetch;
}

export interface GitHubLabels {
  feature?: string;
  bug?: string;
  planned?: string;
  inProgress?: string;
  public?: string;
}

const DEFAULT_LABELS: Required<GitHubLabels> = {
  feature: "feedback:feature",
  bug: "feedback:bug",
  planned: "planned",
  inProgress: "in progress",
  public: "public",
};

/** GitHub's issue body limit is 65,536 characters; leave room for the marker. */
const MAX_BODY = 60_000;
const MAX_TITLE = 256;
/** Issues per GraphQL status query. */
const MAX_REFS = 50;
const TIMEOUT_MS = 15_000;
const BUG_PREFIX = "[Bug] ";
const VOTES_MARKER = "<!-- feedback-board:votes -->";
const CARD_MARKER = /<!-- feedback-board:card:[A-Za-z0-9_-]* -->/;

/** One issue as the status query returns it. */
export interface GitHubIssue {
  state: "OPEN" | "CLOSED";
  stateReason: "COMPLETED" | "NOT_PLANNED" | "DUPLICATE" | "REOPENED" | null;
  labels: string[];
}

/**
 * Maps an issue onto a board stage. Closed as completed (or with no reason,
 * as older issues are) is done; closed as not planned or duplicate is closed.
 * An open issue is in progress or planned by those labels, reviewing once the
 * team set any label besides the kind labels (`public` included), else received.
 */
export function stageOf(issue: GitHubIssue, labels: GitHubLabels = {}): Stage {
  const names = { ...DEFAULT_LABELS, ...labels };
  if (issue.state === "CLOSED") {
    return issue.stateReason === "NOT_PLANNED" || issue.stateReason === "DUPLICATE" ? "closed" : "done";
  }
  const has = new Set(issue.labels.map((l) => l.toLowerCase()));
  if (has.has(names.inProgress.toLowerCase())) return "in_progress";
  if (has.has(names.planned.toLowerCase())) return "planned";
  has.delete(names.feature.toLowerCase());
  has.delete(names.bug.toLowerCase());
  return has.size > 0 ? "reviewing" : "received";
}

/** The bot comment's text: voters, the source, and segments on one line when present. */
export function votesComment(snapshot: Pick<WeightSnapshot, "voters" | "source" | "segments">): string {
  const lines = [`🗳 ${snapshot.voters} ${snapshot.voters === 1 ? "vote" : "votes"} on the feedback board (${snapshot.source})`];
  const segments = Object.entries(snapshot.segments ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (segments.length > 0) lines.push(`Segments: ${segments.map(([k, v]) => `${k} ${v}`).join(", ")}`);
  return `${lines.join("\n")}\n\n${VOTES_MARKER}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isIssueNumber = (ref: string) => /^[1-9][0-9]{0,9}$/.test(ref);

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const ISSUE_FIELDS = `state stateReason title body labels(first: 50) { nodes { name } } duplicateOf { number repository { nameWithOwner } }`;

export function githubIssues(options: GitHubIssuesOptions): Tracker {
  const labels = { ...DEFAULT_LABELS, ...options.labels };
  const api = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const graphqlUrl = `${api.replace(/\/v3$/, "")}/graphql`;
  const repoPath = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;
  const fullName = `${options.owner}/${options.repo}`.toLowerCase();
  const doFetch = options.fetch ?? fetch;
  /** Bot comment id per ref, so a push usually needs no comment listing. */
  const voteComments = new Map<string, number>();
  let ready: Promise<void> | undefined;

  async function call(method: string, url: string, body?: unknown): Promise<Response> {
    const response = await send(doFetch, "github", url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${options.token}`,
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const limited =
      response.status === 429 ||
      (response.status === 403 && (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0"));
    if (limited) throw new TrackerBusyError("github: rate limited");
    return response;
  }

  /**
   * Reads a JSON answer; a 4xx is TrackerRejectedError, other failures plain errors.
   * Errors name the HTTP status and GitHub's message, never card text, refs or the token.
   */
  async function json(response: Response, what: string): Promise<unknown> {
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = isObject(answer) && typeof answer.message === "string" ? `: ${answer.message.slice(0, 200)}` : "";
      throw new (refused(response.status) ? TrackerRejectedError : Error)(`github: ${what}HTTP ${response.status}${message}`);
    }
    return answer;
  }

  const rest = async (method: string, path: string, what: string, body?: unknown) =>
    json(await call(method, `${api}${repoPath}${path}`, body), what);

  /** One GraphQL call. RATE_LIMITED is busy; NOT_FOUND leaves its alias null; other errors throw. */
  async function graphql(query: string, variables: Record<string, unknown>, what: string): Promise<Record<string, unknown>> {
    const answer = await json(await call("POST", graphqlUrl, { query, variables }), what);
    const errors = isObject(answer) && Array.isArray(answer.errors) ? answer.errors.filter(isObject) : [];
    if (errors.some((e) => e.type === "RATE_LIMITED")) throw new TrackerBusyError("github: rate limited");
    const other = errors.find((e) => e.type !== "NOT_FOUND");
    if (other) throw new Error(`github: ${what}${typeof other.message === "string" ? other.message.slice(0, 200) : "GraphQL error"}`);
    return isObject(answer) && isObject(answer.data) ? answer.data : {};
  }

  /** Startup check, once per instance (retried after a failure): private repo, issue write, labels present. */
  function check(): Promise<void> {
    ready ??= (async () => {
      const response = await call("GET", `${api}${repoPath}`);
      if (response.status === 401) throw new Error("GitHub Issues integration: the token was rejected (HTTP 401).");
      if (response.status === 404) {
        throw new Error(`GitHub Issues integration: repo ${options.owner}/${options.repo} not found, or the token cannot see it.`);
      }
      const repo = await json(response, "repo check failed: ");
      if (!isObject(repo) || repo.private !== true) {
        throw new Error(
          "GitHub Issues integration: the repo is public; card text would be world-readable before review (FB-0009). Use a private repo.",
        );
      }
      const p = isObject(repo.permissions) ? repo.permissions : {};
      if (p.admin !== true && p.maintain !== true && p.push !== true && p.triage !== true) {
        throw new Error("GitHub Issues integration: the token cannot write issues in this repo (needs Issues: read and write).");
      }
      for (const name of new Set(Object.values(labels))) {
        const created = await call("POST", `${api}${repoPath}/labels`, { name, description: "feedback-board" });
        if (created.ok) continue;
        const answer: unknown = await created.json().catch(() => null);
        const exists =
          created.status === 422 && isObject(answer) && Array.isArray(answer.errors) && answer.errors.some((e) => isObject(e) && e.code === "already_exists");
        if (exists) continue;
        if (created.status === 403 || created.status === 404) {
          throw new Error("GitHub Issues integration: the token cannot write issues in this repo (needs Issues: read and write).");
        }
        throw new Error(`github: label setup failed: HTTP ${created.status}`);
      }
    })();
    ready.catch(() => (ready = undefined));
    return ready;
  }

  /** Finds the bot comment by its marker, oldest page first. */
  async function findVotesComment(ref: string): Promise<number | undefined> {
    for (let page = 1; ; page++) {
      const response = await call("GET", `${api}${repoPath}/issues/${ref}/comments?per_page=100&page=${page}`);
      if (response.status === 404 || response.status === 410) return -1; // issue gone: nothing to update
      const comments = await json(response, "comment list failed: ");
      const list = Array.isArray(comments) ? comments.filter(isObject) : [];
      const found = list.find((c) => typeof c.body === "string" && c.body.includes(VOTES_MARKER) && typeof c.id === "number");
      if (found) return found.id as number;
      if (list.length < 100) return undefined;
    }
  }

  async function pushOne(snapshot: WeightSnapshot) {
    if (!isIssueNumber(snapshot.ref)) return;
    const body = { body: votesComment(snapshot) };
    const known = voteComments.get(snapshot.ref);
    if (known !== undefined) {
      const response = await call("PATCH", `${api}${repoPath}/issues/comments/${known}`, body);
      if (response.status !== 404) {
        await json(response, "vote comment update failed: ");
        return;
      }
      voteComments.delete(snapshot.ref); // the comment was deleted by hand: look again
    }
    const id = await findVotesComment(snapshot.ref);
    if (id === -1) return;
    if (id !== undefined) {
      await rest("PATCH", `/issues/comments/${id}`, "vote comment update failed: ", body);
      voteComments.set(snapshot.ref, id);
      return;
    }
    const created = await rest("POST", `/issues/${snapshot.ref}/comments`, "vote comment failed: ", body);
    if (isObject(created) && typeof created.id === "number") voteComments.set(snapshot.ref, created.id);
  }

  return {
    /** Voters go into one bot comment per issue; weight stays in the board. */
    weightCapability: "comment",

    async submit(card: OutgoingCard) {
      try {
        await check();
      } catch (error) {
        // Nothing was filed yet: a failed startup check is a rejection, retried with backoff.
        if (error instanceof TrackerBusyError || error instanceof TrackerRejectedError) throw error;
        throw new TrackerRejectedError(error instanceof Error ? error.message : String(error));
      }
      const formatted = formatCardForTracker(card, { maxLength: MAX_BODY });
      const title = (card.kind === "bug" ? `${BUG_PREFIX}${formatted.title}` : formatted.title).slice(0, MAX_TITLE);
      const key = card.key.replace(/[^A-Za-z0-9_-]/g, "");
      // GitHub has no idempotency key: a retry after a lost answer can file a second issue; the marker identifies it.
      const issue = await rest("POST", "/issues", "issue create failed: ", {
        title,
        body: `${formatted.body}\n\n<!-- feedback-board:card:${key} -->`,
        labels: [card.kind === "bug" ? labels.bug : labels.feature],
      });
      if (!isObject(issue) || typeof issue.number !== "number") throw new Error("github: issue create failed: no issue number");
      return { ref: String(issue.number) };
    },

    async statuses(refs: string[]) {
      await check();
      const states = new Map<string, TrackerStatus>();
      const numbers = [...new Set(refs.filter(isIssueNumber))];
      for (const batch of chunks(numbers, MAX_REFS)) {
        const fields = batch.map((n, i) => `i${i}: issue(number: ${n}) { ${ISSUE_FIELDS} }`).join("\n");
        const data = await graphql(
          `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
          { owner: options.owner, name: options.repo },
          "status read failed: ",
        );
        const repo = isObject(data.repository) ? data.repository : {};
        batch.forEach((ref, i) => {
          const issue = repo[`i${i}`];
          if (!isObject(issue)) return; // deleted or transferred: the board keeps its last state
          const names = isObject(issue.labels) && Array.isArray(issue.labels.nodes)
            ? issue.labels.nodes.filter(isObject).map((l) => String(l.name))
            : [];
          const status: TrackerStatus = {
            stage: stageOf(
              { state: issue.state === "CLOSED" ? "CLOSED" : "OPEN", stateReason: (issue.stateReason ?? null) as GitHubIssue["stateReason"], labels: names },
              labels,
            ),
            published: names.some((l) => l.toLowerCase() === labels.public.toLowerCase()),
          };
          const dup = issue.duplicateOf;
          if (
            issue.stateReason === "DUPLICATE" &&
            isObject(dup) &&
            typeof dup.number === "number" &&
            isObject(dup.repository) &&
            String(dup.repository.nameWithOwner).toLowerCase() === fullName
          ) {
            status.duplicateOf = String(dup.number);
          }
          if (status.published) {
            if (typeof issue.title === "string") {
              status.title = issue.title.startsWith(BUG_PREFIX) ? issue.title.slice(BUG_PREFIX.length) : issue.title;
            }
            if (typeof issue.body === "string") status.body = parseTrackerBody(issue.body);
          }
          states.set(ref, status);
        });
      }
      return states;
    },

    /** One bot comment per issue, found by its marker and edited in place; never a second. */
    async pushWeights(snapshots: WeightSnapshot[]) {
      await check();
      for (const snapshot of snapshots) await pushOne(snapshot);
    },

    /**
     * Deletes the issue when GitHub says the viewer may (`viewerCanDelete`:
     * repo admins) and the delete goes through. Otherwise closes it as not planned with title "[withdrawn]" and only the
     * card marker as body; GitHub's edit history keeps the old text visible to
     * repo members. An issue already gone counts as withdrawn.
     */
    async withdraw(ref: string) {
      await check();
      if (!isIssueNumber(ref)) return;
      const data = await graphql(
        `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { issue(number: ${ref}) { id body viewerCanDelete } } }`,
        { owner: options.owner, name: options.repo },
        "withdraw failed: ",
      );
      const issue = isObject(data.repository) ? data.repository.issue : null;
      if (!isObject(issue)) return;
      if (issue.viewerCanDelete === true) {
        try {
          await graphql(`mutation($id: ID!) { deleteIssue(input: { issueId: $id }) { clientMutationId } }`, { id: issue.id }, "withdraw failed: ");
          voteComments.delete(ref);
          return;
        } catch (error) {
          // An admin's token without the right to delete (e.g. a fine-grained token) still redacts.
          if (error instanceof TrackerBusyError) throw error;
        }
      }
      const marker = typeof issue.body === "string" ? (CARD_MARKER.exec(issue.body)?.[0] ?? "") : "";
      await rest("PATCH", `/issues/${ref}`, "withdraw failed: ", {
        title: "[withdrawn]",
        body: marker,
        state: "closed",
        state_reason: "not_planned",
      });
      voteComments.delete(ref);
    },
  };
}
