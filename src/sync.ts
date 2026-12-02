/**
 * Sync (FB-0006): one run at a time across instances and triggers, claimed in
 * a short transaction (advisory lock plus a 5-minute lease in `sync_state`),
 * then run outside any transaction so no connection is held during tracker
 * calls. A run files new cards, reads stage, publication and duplicate links back,
 * pushes changed weight snapshots and retries withdrawals. Each phase stops on
 * its own TrackerBusyError or error and never undoes another phase's writes.
 * Refs never leave the server: not in results, `sync_error` or `last_error`.
 */
import { configFor, type ResolvedConfig } from "./config.js";
import { searchText } from "./search.js";
import { FILING_LEASE, shownToOthers, type Storage } from "./storage.js";
import { createNotifier, pruneEvents, recordStageChange, type CardEvent } from "./updates.js";
import {
  STAGES,
  type CardContext,
  type CardKind,
  type OutgoingCard,
  type Sql,
  type Stage,
  type SyncResult,
  type Tracker,
  type TrackerStatus,
  type VisibilityMode,
  type WeightSnapshot,
} from "./types.js";

export const FILE_PER_RUN = 4;
export const REFS_PER_CALL = 50;
export const READ_CALLS_PER_RUN = 10;
export const COLD_READ_CALLS_PER_RUN = 1;
export const WEIGHT_CALLS_PER_RUN = 4;
export const WITHDRAW_PER_RUN = 4;
/** Minutes before a rejected card is filed again, per failed attempt; then sync stops trying. */
export const FILE_BACKOFF_MINUTES = [1, 5, 30, 120, 720];
/** The first try and one retry per backoff step. */
export const MAX_FILE_ATTEMPTS = FILE_BACKOFF_MINUTES.length + 1;
/** `sync_error` of a card stopped because the tracker may have filed it; `api.refile` clears it. */
export const OUTCOME_UNKNOWN = "outcome unknown";
/** The author's edit window: a card is filed only once it is this old. */
const FILE_AFTER = "5 minutes";
const SYNC_GAP = "60 seconds";
const LEASE = "5 minutes";
const COLD_AFTER = "30 days";
const COLD_READ_EVERY = "24 hours";
const WITHDRAW_RETRY_EVERY = "1 hour";
/** No new phase starts after this long. */
const RUN_BUDGET_MS = 2 * 60_000;
const LAZY_CHECK_EVERY_MS = 60_000;
/** Advisory lock keys under hashtext(schema): 0 migrate, 1 create, 2 sync. */
const SYNC_LOCK_KEY = 2;
const ERROR_MAX = 500;

const num = (v: unknown) => Number(String(v ?? 0));
const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

/** By name too, so an adapter built against another copy of the package still counts. */
const isBusy = (error: unknown) => error instanceof Error && error.name === "TrackerBusyError";
const isRejected = (error: unknown) => error instanceof Error && error.name === "TrackerRejectedError";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The error's message with every ref replaced, cut for storage. */
function safeMessage(error: unknown, refs: readonly string[]): string {
  let message = messageOf(error);
  for (const ref of refs) if (ref) message = message.split(ref).join("<ref>");
  return message.slice(0, ERROR_MAX);
}

/** Rethrows with refs removed from the message (busy errors pass unchanged). */
function scrubbed(error: unknown, refs: readonly string[]): unknown {
  if (isBusy(error)) return error;
  const message = messageOf(error);
  return refs.some((ref) => ref && message.includes(ref)) ? new Error(safeMessage(error, refs)) : error;
}

const emptyResult = (): SyncResult => ({
  ran: false, filed: 0, failed: 0, read: 0, changed: 0, weights: 0, throttled: false,
});

interface ReadRow {
  id: string;
  ref: string;
  space: string;
}

export function createSync(config: ResolvedConfig, storage: Storage) {
  const { sql, transaction } = storage;
  const s = storage.schema;
  const tracker = config.raw.tracker;
  const notify = createNotifier(config, sql, s);
  let lastLazyCheck = -Infinity;

  function report(error: unknown, where: string, cardId?: string) {
    try {
      config.onError(error, cardId ? { where, cardId } : { where });
    } catch {
      // a throwing onError must not break sync
    }
  }

  /** "ok" with the lease it set (its end in microseconds, the run's token), or why not. */
  async function claim(force: boolean): Promise<{ lease: string } | "running" | "recent"> {
    return transaction(async (q) => {
      const [lock] = await q(`SELECT pg_try_advisory_xact_lock(hashtext($1), ${SYNC_LOCK_KEY}) AS ok`, [s]);
      if (!lock?.ok) return "running";
      const claimed = await q(
        `UPDATE ${s}.sync_state SET last_synced_at = now(), running_until = now() + interval '${LEASE}'
         WHERE (running_until IS NULL OR running_until < now())
           AND ($1::boolean OR last_synced_at IS NULL OR last_synced_at < now() - interval '${SYNC_GAP}')
         RETURNING (extract(epoch FROM running_until) * 1000000)::bigint::text AS lease`,
        [force],
      );
      if (claimed[0]) return { lease: String(claimed[0].lease) };
      const [state] = await q(`SELECT coalesce(running_until >= now(), false) AS running FROM ${s}.sync_state`, []);
      return state?.running ? "running" : "recent";
    });
  }

  /** Clears only the lease this run set: after it expired, another run may hold a newer one. */
  async function release(lease: string, error: string | undefined) {
    await sql(
      `UPDATE ${s}.sync_state SET running_until = NULL, last_error = $1
       WHERE (extract(epoch FROM running_until) * 1000000)::bigint = $2::bigint`,
      [error ?? null, lease],
    );
  }

  /** Queues refs for withdrawal inside the caller's transaction (forgetUser, or a card deleted while filing). */
  async function queueWithdrawals(q: Sql, refs: string[]) {
    if (!tracker?.withdraw || refs.length === 0) return;
    await q(`INSERT INTO ${s}.withdrawals (ref) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [refs]);
  }

  /** One withdraw attempt: success drops the queued ref, failure is recorded and rethrown. */
  async function withdraw(t: Tracker, ref: string) {
    try {
      await t.withdraw!(ref);
    } catch (error) {
      await sql(
        `UPDATE ${s}.withdrawals SET attempts = attempts + 1, attempted_at = now(), last_error = $2 WHERE ref = $1`,
        [ref, isBusy(error) ? "tracker is rate limiting" : safeMessage(error, [ref])],
      );
      throw scrubbed(error, [ref]);
    }
    await sql(`DELETE FROM ${s}.withdrawals WHERE ref = $1`, [ref]);
  }

  /** `events` collects the committed card events for onUpdate. */
  async function run(t: Tracker, events: CardEvent[]): Promise<SyncResult> {
    const result: SyncResult = { ...emptyResult(), ran: true };
    const deadline = Date.now() + RUN_BUDGET_MS;
    const note = (error: unknown, where: string, cardId?: string) => {
      result.error ??= safeMessage(error, []);
      report(error, where, cardId);
    };

    async function phase(name: string, fn: () => Promise<void>) {
      if (Date.now() > deadline) return;
      try {
        await fn();
      } catch (error) {
        if (isBusy(error)) result.throttled = true;
        else note(error, `sync.${name}`);
      }
    }

    // 1. File cards older than the edit window, oldest first. Each card is
    // marked (filing_since) in its own statement before the tracker call, so
    // a concurrent run skips it and the author can no longer edit or delete it.
    // A TrackerRejectedError (the tracker did not file it) is retried after a
    // backoff; any other error may have filed it, so the card stops with
    // OUTCOME_UNKNOWN until the host checks the tracker and calls refile().
    // A mark older than the lease means a run died while filing, possibly
    // after the tracker created the insight: that card stops the same way.
    await phase("file", async () => {
      const interrupted = await sql(
        `UPDATE ${s}.cards SET sync_attempts = sync_attempts + 1, sync_error = $1, filing_since = NULL, next_file_at = NULL
         WHERE tracker_ref IS NULL AND filing_since < now() - interval '${FILING_LEASE}'
         RETURNING id`,
        [OUTCOME_UNKNOWN],
      );
      for (const row of interrupted) {
        result.failed++;
        note(
          new Error(
            `feedback-board: a sync run stopped while filing card ${String(row.id)}; the tracker may have filed it. Not retried. ` +
              "Check the tracker, then call api.refile(cardId) if it is not there.",
          ),
          "sync.file",
          String(row.id),
        );
      }
      // The 'infinity' clause matches cards_unfiled_idx, which leaves out
      // cards sync never files, so old imported cards are not scanned each run.
      const candidates = await sql(
        `SELECT id FROM ${s}.cards
         WHERE tracker_ref IS NULL AND hidden_at IS NULL AND sync_attempts < $1
           AND sync_error IS DISTINCT FROM $2
           AND (next_file_at IS NULL OR next_file_at <= now())
           AND next_file_at IS DISTINCT FROM 'infinity'
           AND created_at < now() - interval '${FILE_AFTER}' AND filing_since IS NULL
         ORDER BY created_at, id LIMIT ${FILE_PER_RUN}`,
        [MAX_FILE_ATTEMPTS, OUTCOME_UNKNOWN],
      );
      for (const candidate of candidates) {
        const id = String(candidate.id);
        const [row] = await sql(
          `UPDATE ${s}.cards SET filing_since = now()
           WHERE id = $1::uuid AND tracker_ref IS NULL AND hidden_at IS NULL AND filing_since IS NULL
           RETURNING kind, title, body, context, locale, fill_ms, shareable, by_team`,
          [id],
        );
        if (!row) continue;
        const card: OutgoingCard = {
          key: id,
          kind: row.kind as CardKind,
          title: String(row.title),
          body: String(row.body),
          context: row.context == null ? null : (json(row.context) as CardContext),
          locale: row.locale == null ? null : String(row.locale),
          fillMs: row.fill_ms == null ? null : num(row.fill_ms),
          shareable: Boolean(row.shareable),
          byTeam: Boolean(row.by_team),
        };
        let ref: unknown;
        try {
          ref = (await t.submit(card))?.ref;
          if (typeof ref !== "string" || ref.length === 0) throw new Error("tracker returned no ref");
        } catch (error) {
          if (isBusy(error)) {
            await sql(`UPDATE ${s}.cards SET filing_since = NULL WHERE id = $1::uuid`, [id]);
            throw error;
          }
          result.failed++;
          if (isRejected(error)) {
            // The backoff step is the number of failed attempts so far (capped at the last step).
            await sql(
              `UPDATE ${s}.cards SET sync_attempts = sync_attempts + 1, sync_error = $2, filing_since = NULL,
                 next_file_at = now() + (ARRAY[${FILE_BACKOFF_MINUTES.join(",")}])[least(sync_attempts + 1, ${FILE_BACKOFF_MINUTES.length})]
                   * interval '1 minute'
               WHERE id = $1::uuid`,
              [id, safeMessage(error, [])],
            );
            note(error, "sync.file", id);
          } else {
            await sql(
              `UPDATE ${s}.cards SET sync_attempts = sync_attempts + 1, sync_error = $2, filing_since = NULL, next_file_at = NULL
               WHERE id = $1::uuid`,
              [id, OUTCOME_UNKNOWN],
            );
            note(
              new Error(
                `feedback-board: the tracker may have filed card ${id} (${safeMessage(error, [])}); not retried. ` +
                  "Check the tracker, then call api.refile(cardId) if it is not there.",
                { cause: error },
              ),
              "sync.file",
              id,
            );
          }
          continue;
        }
        const stored = await sql(
          `UPDATE ${s}.cards SET tracker_ref = $2, sync_error = NULL, filing_since = NULL, next_file_at = NULL
           WHERE id = $1::uuid AND tracker_ref IS NULL RETURNING 1`,
          [id, ref],
        );
        if (stored.length > 0) result.filed++;
        else await queueWithdrawals(sql, [ref as string]); // deleted while it was being filed
      }
    });

    // 2. Read hot cards, least recently read first; 3. cold ones (done or closed for 30 days) once a day.
    await phase("read", async () => {
      const rows = await sql(
        `SELECT id, tracker_ref, space FROM ${s}.cards
         WHERE tracker_ref IS NOT NULL AND hidden_at IS NULL
           AND NOT (stage IN ('done','closed') AND stage_changed_at < now() - interval '${COLD_AFTER}')
         ORDER BY status_read_at NULLS FIRST, created_at, id LIMIT ${READ_CALLS_PER_RUN * REFS_PER_CALL}`,
        [],
      );
      await readAll(t, rows.map(readRow), result, events);
    });
    await phase("read", async () => {
      const rows = await sql(
        `SELECT id, tracker_ref, space FROM ${s}.cards
         WHERE tracker_ref IS NOT NULL AND hidden_at IS NULL
           AND stage IN ('done','closed') AND stage_changed_at < now() - interval '${COLD_AFTER}'
           AND (status_read_at IS NULL OR status_read_at < now() - interval '${COLD_READ_EVERY}')
         ORDER BY status_read_at NULLS FIRST, created_at, id LIMIT ${COLD_READ_CALLS_PER_RUN * REFS_PER_CALL}`,
        [],
      );
      await readAll(t, rows.map(readRow), result, events);
    });

    // 5. Push changed weight snapshots, oldest change first.
    if (t.weightCapability !== "none" && t.pushWeights) {
      await phase("weights", () => pushWeights(t, result));
    }

    // Retry withdrawals that failed before (FB-0011).
    if (t.withdraw) {
      await phase("withdraw", async () => {
        const rows = await sql(
          `SELECT ref FROM ${s}.withdrawals
           WHERE attempted_at IS NULL OR attempted_at < now() - interval '${WITHDRAW_RETRY_EVERY}'
           ORDER BY attempted_at NULLS FIRST, created_at LIMIT ${WITHDRAW_PER_RUN}`,
          [],
        );
        for (const row of rows) {
          try {
            await withdraw(t, String(row.ref));
          } catch (error) {
            if (isBusy(error)) throw error;
            note(error, "sync.withdraw");
          }
        }
      });
    }
    return result;
  }

  const readRow = (r: Record<string, unknown>): ReadRow => ({ id: String(r.id), ref: String(r.tracker_ref), space: String(r.space) });

  async function readAll(t: Tracker, rows: ReadRow[], result: SyncResult, events: CardEvent[]) {
    const visibility = new Map<string, Record<CardKind, VisibilityMode>>();
    for (let i = 0; i < rows.length; i += REFS_PER_CALL) {
      const batch = rows.slice(i, i + REFS_PER_CALL);
      const refs = batch.map((r) => r.ref);
      // The read's start time: a card read or moved after it keeps its newer state.
      const [clock] = await sql(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`, []);
      const startedAt = String(clock!.at); // ISO 8601 with microseconds: exact, whatever the session DateStyle
      let statuses: Map<string, TrackerStatus>;
      try {
        statuses = await t.statuses(refs);
        if (!(statuses instanceof Map)) throw new Error("tracker statuses() must return a Map");
      } catch (error) {
        throw scrubbed(error, refs);
      }
      result.read += batch.length;
      // Omitted refs count as read too, so they rotate to the back. Duplicate links
      // go last, so a receiving card published in the same batch is already shown.
      const linksLast = [...batch.filter((r) => !statuses.get(r.ref)?.duplicateOf), ...batch.filter((r) => statuses.get(r.ref)?.duplicateOf)];
      for (const row of linksLast) {
        const status = statuses.get(row.ref);
        if (!status) continue;
        if (!visibility.has(row.space)) visibility.set(row.space, (await configFor(config, row.space)).visibility);
        if (await apply(row, status, startedAt, events, visibility.get(row.space)!)) result.changed++;
      }
      await sql(
        `UPDATE ${s}.cards SET status_read_at = greatest(status_read_at, $2::timestamptz) WHERE id = ANY($1::uuid[])`,
        [batch.map((r) => r.id), startedAt],
      );
    }
  }

  /**
   * Applies one tracker status to its card in one transaction. A status read
   * before the card was last read or moved is stale and changes nothing, so an
   * overlapping older read never moves a card backwards. Returns whether
   * anything changed; card events go to `events` once committed.
   *
   * FB-0014: a team card keeps its publication and text (the board owns both).
   * A tracker duplicate link merges the card (`merged_by = 'tracker'`) unless
   * an operator merged or unmerged it (`merged_by = 'team'`, with or without
   * `merged_into`); a missing link undoes only the tracker's own merge.
   * A card that stops being published releases the cards merged into it.
   */
  async function apply(
    row: ReadRow,
    status: TrackerStatus,
    startedAt: string,
    events: CardEvent[],
    visibility: Record<CardKind, VisibilityMode>,
  ): Promise<boolean> {
    const { changed, found } = await transaction(async (q) => {
      const found: CardEvent[] = [];
      // The card a duplicate link names, locked with the card and their merges in
      // the one lock order (storage.lockGroup); checked only once locked.
      const linked = await cardOfRef(q, row, status.duplicateOf);
      await storage.lockGroup(q, linked ? [row.id, linked] : [row.id], row.space);
      const [card] = await q(
        `SELECT kind, stage, published_at IS NOT NULL AS published, merged_into, merged_by, by_team, title, body, operator_text,
           (status_read_at > $2::timestamptz OR stage_changed_at > $2::timestamptz) AS stale
         FROM ${s}.cards WHERE id = $1::uuid FOR UPDATE`,
        [row.id, startedAt],
      );
      if (!card || card.stale) return { changed: false, found };
      let changed = false;
      const byTeam = Boolean(card.by_team);

      if (STAGES.includes(status.stage as Stage) && status.stage !== card.stage) {
        const event = await recordStageChange(q, s, row.id, status.stage);
        if (event) {
          found.push(event);
          changed = true;
        }
      }

      // published_at holds the tracker's state; the operator decision
      // (operator_published) overrides it and is never changed here (FB-0009).
      const published = byTeam ? Boolean(card.published) : status.published === true;
      if (published !== Boolean(card.published)) {
        await q(
          `UPDATE ${s}.cards SET published_at = CASE WHEN $2::boolean THEN now() END, updated_at = now() WHERE id = $1::uuid`,
          [row.id, published],
        );
        changed = true;
      }
      // Unpublished, or out of done in a resolved kind: its merged cards stand alone (FB-0014).
      if (changed) found.push(...(await storage.releaseIfNotShown(q, row.id, visibility)));

      if (card.merged_by !== "team") {
        const target = linked && (await mayMergeInto(q, row, String(card.kind), linked, visibility)) ? linked : null;
        const current = card.merged_into == null ? null : String(card.merged_into);
        if (target !== current) {
          const event = target ? await storage.mergeInto(q, row.id, target, "tracker") : await storage.unmerge(q, row.id);
          if (event) found.push(event);
          changed = true;
        }
      }

      // Text the team rewrote in the tracker replaces the card text once published,
      // unless an operator rewrote it on the board (FB-0009).
      if (published && !byTeam && !card.operator_text) {
        const title = typeof status.title === "string" ? status.title.trim().slice(0, config.limits.titleMax) : "";
        const body = typeof status.body === "string" ? status.body.trim().slice(0, config.limits.bodyMax) : undefined;
        const newTitle = title.length > 0 && title !== card.title ? title : undefined;
        const newBody = body !== undefined && body !== card.body ? body : undefined;
        if (newTitle !== undefined || newBody !== undefined) {
          await storage.updateText(q, row.id, {
            title: newTitle,
            body: newBody,
            searchText: searchText(newTitle ?? String(card.title), newBody ?? String(card.body)),
          });
          changed = true;
        }
      }
      return { changed, found };
    });
    events.push(...found);
    return changed;
  }

  /** The other card of the space with tracker ref `ref`, if any (FB-0007). */
  async function cardOfRef(q: Sql, row: ReadRow, ref: unknown): Promise<string | null> {
    if (typeof ref !== "string" || ref.length === 0) return null;
    const [found] = await q(
      `SELECT id FROM ${s}.cards WHERE tracker_ref = $1 AND space = $2 AND id <> $3::uuid ORDER BY created_at LIMIT 1`,
      [ref, row.space, row.id],
    );
    return found ? String(found.id) : null;
  }

  /**
   * Whether a tracker duplicate link may merge `row` into the locked card
   * `target`: same kind, shown to other users (storage.shownToOthers), not
   * merged itself, while nothing is merged into `row` (no chains). Anything
   * else is no link.
   */
  async function mayMergeInto(
    q: Sql,
    row: ReadRow,
    kind: string,
    target: string,
    visibility: Record<CardKind, VisibilityMode>,
  ): Promise<boolean> {
    const other = (await storage.lockCards(q, [target], row.space)).get(target);
    if (!other || other.kind !== kind || other.mergedInto || !shownToOthers(other, visibility)) return false;
    return !(await storage.hasMerges(q, row.id));
  }

  async function pushWeights(t: Tracker, result: SyncResult) {
    const source = config.raw.source as string;
    for (let call = 0; call < WEIGHT_CALLS_PER_RUN; call++) {
      // changed_us is the exact change time in microseconds, so weight_pushed_at gets
      // the value that was read: a vote during the push is pushed next run.
      // A merged card reports 0: its people count once on the card it was merged into (FB-0014),
      // and the segments count the same distinct voters (one segment per person) as `voters`.
      const rows = await sql(
        `SELECT c.id, c.tracker_ref, c.vote_count, c.weight, c.weight_changed_at, c.merged_into IS NOT NULL AS merged,
           (extract(epoch FROM c.weight_changed_at) * 1000000)::bigint::text AS changed_us,
           (SELECT json_object_agg(g.segment, g.n) FROM (
              SELECT y.segment, count(*)::int AS n FROM (
                SELECT x.person, max(x.segment) AS segment FROM (
                  SELECT user_id AS person, segment FROM ${s}.votes WHERE card_id = c.id
                  UNION ALL SELECT v.user_id, v.segment FROM ${s}.votes v JOIN ${s}.cards mc ON mc.id = v.card_id
                    WHERE mc.merged_into = c.id AND mc.hidden_at IS NULL) x
                WHERE x.person IS DISTINCT FROM c.author_id GROUP BY x.person) y
              WHERE y.segment IS NOT NULL GROUP BY y.segment) g) AS segments
         FROM ${s}.cards c
         WHERE c.tracker_ref IS NOT NULL AND c.weight_changed_at IS NOT NULL
           AND (c.weight_pushed_at IS NULL OR c.weight_changed_at > c.weight_pushed_at)
         ORDER BY c.weight_changed_at, c.id LIMIT ${REFS_PER_CALL}`,
        [],
      );
      if (rows.length === 0) return;
      const snapshots: WeightSnapshot[] = rows.map((r) => {
        const merged = Boolean(r.merged);
        const segments = r.segments == null || merged ? null : (json(r.segments) as Record<string, number>);
        return {
          ref: String(r.tracker_ref),
          source,
          voters: merged ? 0 : num(r.vote_count),
          ...(segments && Object.keys(segments).length > 0 ? { segments } : {}),
          weight: merged ? 0 : num(r.weight),
          updatedAt: new Date(r.weight_changed_at as string).toISOString(),
        };
      });
      try {
        await t.pushWeights!(snapshots);
      } catch (error) {
        throw scrubbed(error, snapshots.map((x) => x.ref));
      }
      await sql(
        `UPDATE ${s}.cards c SET weight_pushed_at = timestamptz 'epoch' + v.us::bigint * interval '1 microsecond'
         FROM unnest($1::uuid[], $2::text[]) AS v(id, us) WHERE c.id = v.id`,
        [rows.map((r) => String(r.id)), rows.map((r) => String(r.changed_us))],
      );
      await sql(`UPDATE ${s}.sync_state SET last_weight_push_at = now()`, []);
      result.weights += rows.length;
      if (rows.length < REFS_PER_CALL) return;
    }
  }

  /** Board-wide upkeep that runs with or without a tracker: card event retention. */
  async function housekeeping() {
    await pruneEvents(sql, s);
  }

  async function sync(options?: { force?: boolean }): Promise<SyncResult> {
    const force = options?.force === true;
    const claimed = await claim(force);
    if (typeof claimed === "string") return { ...emptyResult(), reason: claimed };
    let result: SyncResult = { ...emptyResult(), ran: true };
    const events: CardEvent[] = [];
    try {
      // Without a tracker only housekeeping runs, reported as ran: false, reason "no_tracker".
      if (tracker) result = await run(tracker, events);
      else result = { ...emptyResult(), reason: "no_tracker" };
      try {
        await housekeeping();
      } catch (error) {
        result.error ??= safeMessage(error, []);
        report(error, "sync.housekeeping");
      }
    } finally {
      await release(claimed.lease, result.error);
    }
    // After the lease is released; never awaited, so hooks cannot hold up sync.
    notify(events);
    return result;
  }

  return {
    sync,
    queueWithdrawals,

    /** Withdraws refs right after forgetUser committed; failures stay queued for sync. */
    async withdrawNow(ref: string) {
      if (tracker?.withdraw) await withdraw(tracker, ref);
    },

    /**
     * Called after a board read; returns at once. At most once a minute per
     * process it checks `last_synced_at` and, when older than the gap, starts
     * a sync handed to `waitUntil` (or left running). Errors go to onError.
     */
    afterRead(): void {
      const now = Date.now();
      if (now - lastLazyCheck < LAZY_CHECK_EVERY_MS) return;
      lastLazyCheck = now;
      const promise = (async () => {
        const [state] = await sql(
          `SELECT last_synced_at IS NULL OR last_synced_at < now() - interval '${SYNC_GAP}' AS due FROM ${s}.sync_state`,
          [],
        );
        if (state?.due) await sync();
      })().catch((error) => report(error, "sync"));
      try {
        config.raw.waitUntil?.(promise);
      } catch (error) {
        report(error, "waitUntil");
      }
    },
  };
}
