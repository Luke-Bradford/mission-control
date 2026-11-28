import { agentIds, type CcConfig } from "../config.ts";
import type { Store } from "../store.ts";

export const UNCONFIGURED_RUN_REASON = "its agent is no longer configured";

/**
 * Ends every open run whose agent is in neither `crew` nor `loops` (a loop or seat removed from
 * config.yaml), `endedBy: hub`, with the reason in Activity. Nothing else can end them: the run API
 * answers "unknown seat", and an open run keeps its ticket from starting. A set-aside run is left
 * to the crew reloader, which ends it and drops its worktree. Returns the ids it ended.
 */
export function endUnconfiguredRuns(i: { config: CcConfig; store: Store; at: number }): string[] {
  const { config, store, at } = i;
  const agents = new Set(agentIds(config));
  const ended: string[] = [];
  for (const run of store.runsActiveSince(Number.MAX_SAFE_INTEGER)) {
    if (run.endedAt !== null || agents.has(run.agentId) || run.loop?.hold?.worktree) continue;
    store.setRunEnded(run.id, at, "unknown", "hub");
    const about = run.ticket === null ? run.id : `${run.id} (${run.ticket})`;
    store.addHubEvent(`Ended run ${about}: ${UNCONFIGURED_RUN_REASON}.`, at);
    ended.push(run.id);
  }
  return ended;
}
