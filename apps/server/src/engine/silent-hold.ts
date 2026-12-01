import { FLIGHT_METRICS_DAY_MS, type PullRequestView, type Run, SILENT_PARK } from "@mc/core";
import type { Store } from "../store.ts";

/**
 * Runs the hub set aside for stopping without reporting whose PR is still open and whose ticket has
 * no newer run: nobody is on the PR and nothing will be until FLIGHT starts a run. The hold ends the
 * run, so the run's seat and the set-aside list no longer show it.
 */
export function silentHeldRuns(store: Store, now: number): { run: Run; pr: PullRequestView }[] {
  return store
    .loopRuns(now - FLIGHT_METRICS_DAY_MS)
    .filter((run) => run.loop?.hold?.kind === SILENT_PARK && run.ticket !== null)
    .flatMap((run) => {
      const number = run.loop?.prNumber;
      const pr = number == null ? null : store.pullRequest(run.repoId, number);
      return pr?.state === "open" && !store.hasNewerRunOnTicket(run) ? [{ run, pr }] : [];
    });
}
