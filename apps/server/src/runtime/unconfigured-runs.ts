import type { Run } from "@mc/core";
import type { Store } from "../store.ts";

export const UNCONFIGURED_RUN_REASON = "its agent is no longer configured";

/** Records in Activity that the hub ended `run` because its agent is no longer configured. */
export function noteUnconfiguredEnd(store: Store, run: Run, at: number): void {
  const about = run.ticket === null ? run.id : `${run.id} (${run.ticket})`;
  store.addHubEvent(`Ended run ${about}: ${UNCONFIGURED_RUN_REASON}.`, at);
}

/**
 * Ends every open run whose agent is not in `agents` (the ids of config.yaml's `crew` and `loops`:
 * a loop or seat removed from it), `endedBy: hub`, with the reason in Activity. Nothing else can
 * end them: the run API answers "unknown seat", and an open run keeps its ticket from starting.
 * A run whose agent still has a process (`busy`) is left: the crew reloader retires that seat once
 * it is free. A set-aside run ends through `endAside`, the supervisor's path that also releases its
 * files; without it, or when it refuses, the run is left. Returns the ids it ended.
 */
export function endUnconfiguredRuns(i: {
  agents: ReadonlySet<string>;
  store: Store;
  at: number;
  busy?: (agentId: string) => boolean;
  endAside?: (runId: string) => boolean;
}): string[] {
  const { agents, store, at } = i;
  const ended: string[] = [];
  for (const run of store.runsActiveSince(Number.MAX_SAFE_INTEGER)) {
    if (run.endedAt !== null || agents.has(run.agentId) || i.busy?.(run.agentId)) continue;
    if (run.loop?.hold?.worktree) {
      if (!i.endAside?.(run.id)) continue;
    } else {
      store.setRunEnded(run.id, at, "unknown", "hub");
    }
    noteUnconfiguredEnd(store, run, at);
    ended.push(run.id);
  }
  return ended;
}
