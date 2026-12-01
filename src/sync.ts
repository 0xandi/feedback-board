/**
 * Seam for the Tracker interface feature: `sync()` (filing, status read-back,
 * weight push under one lease) and the lazy trigger `afterRead()` that `list`
 * calls. Server core only wires them; the behaviour lands with that feature.
 */
import type { ResolvedConfig } from "./config.js";
import type { Storage } from "./storage.js";
import type { SyncResult } from "./types.js";

export function createSync(config: ResolvedConfig, _storage: Storage) {
  return {
    async sync(_options?: { force?: boolean }): Promise<SyncResult> {
      if (!config.raw.tracker) {
        return { ran: false, reason: "no_tracker", filed: 0, failed: 0, read: 0, changed: 0, weights: 0, throttled: false };
      }
      throw new Error("feedback-board: sync with a tracker is not built yet (Tracker interface feature)");
    },
    /** Called after a list read; never delays it. */
    afterRead(): void {},
  };
}
