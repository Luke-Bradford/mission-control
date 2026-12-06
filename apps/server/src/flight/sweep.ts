/**
 * The hub's hourly sweep (#2519): the checks the controller ran by hand, as code. Each finding is
 * one FLIGHT call (a `hub` seat call, read at FLIGHT's next wake); a sweep that finds nothing
 * raises nothing and wakes nobody. Failed CI runs and tickets parked on the operator are only
 * reported; stale branches (archived, then deleted) and stale worktrees (removed when clean) are
 * cleared by the hub, and what it cleared or could not clear is reported.
 */
import { WAITING_OPERATOR_LABEL } from "@mc/core";
import type { CcConfig } from "../config.ts";
import { parseJson, rethrowJson } from "../json.ts";
import type { GhRunner } from "../mcp/gh.ts";
import type { Store } from "../store.ts";
import { recordSeatCallForFlight } from "./signals.ts";
import type { StaleWorktrees } from "./tidy.ts";

export const SWEEP_EVERY_MS = 60 * 60_000;
/** A failed run is looked back for at most this long, after a hub that was down. */
const FAILED_RUN_LOOKBACK_MS = 24 * 60 * 60_000;
/** A ticket parked on the operator is raised again after this long. */
export const PARKED_REPEAT_MS = 24 * 60 * 60_000;
/** A branch that ran on `main` or `master` counts as the repo's main. */
const MAIN_BRANCHES = new Set(["main", "master"]);
const SEAT = "hub";
const RUNS_SETTING = (repo: string) => `hub-sweep:runs:${repo}`;
const PARKED_SETTING = (repo: string, n: number) => `hub-sweep:parked:${repo}#${n}`;
const DIRTY_SETTING = (path: string) => `hub-sweep:dirty:${path}`;

export interface HubSweepDeps {
  config: CcConfig;
  store: Store;
  gh: GhRunner;
  /** Where gh runs. */
  cwd: string;
  branches: { sweepStale(): Promise<string[]> };
  worktrees: { sweepStaleWorktrees(now: number): Promise<StaleWorktrees> };
  now?: () => number;
  /** Wakes FLIGHT; called only when a call was raised. */
  attention?: () => void;
  log?: (line: string) => void;
}

interface FailedRun {
  workflowName?: unknown;
  headBranch?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export function createHubSweep(deps: HubSweepDeps): { run(): Promise<number> } {
  const now = deps.now ?? Date.now;
  let lastAt = 0;
  const log = (line: string) => deps.log?.(`hub sweep: ${line}`);

  /** One finding, one FLIGHT call. */
  function raise(repo: string, reason: string, ref: string | null): void {
    // a call's signal key is seat:at, so each call gets its own millisecond
    const at = Math.max(now(), lastAt + 1);
    lastAt = at;
    recordSeatCallForFlight(deps.config, deps.store, repo, { seat: SEAT, reason, ref, at });
  }

  /** Failed runs since the last sweep, grouped by workflow and branch; a repeat or a failure on main is named. */
  async function failedRuns(repoId: string, github: string): Promise<number> {
    const t = now();
    const since = Math.max(
      Number(deps.store.getSetting(RUNS_SETTING(repoId))) || t - SWEEP_EVERY_MS,
      t - FAILED_RUN_LOOKBACK_MS,
    );
    const r = await deps.gh(
      [
        "run",
        "list",
        `--repo=${github}`,
        "--status=failure",
        "--limit=100",
        "--json=workflowName,headBranch,createdAt,updatedAt",
      ],
      { cwd: deps.cwd },
    );
    if (r.code !== 0) {
      log(`${repoId}: runs could not be read`);
      return 0;
    }
    let runs: FailedRun[];
    try {
      const parsed = parseJson<unknown>(r.stdout, undefined, rethrowJson);
      if (!Array.isArray(parsed)) throw new Error("not a list");
      runs = parsed as FailedRun[];
    } catch {
      log(`${repoId}: runs could not be read`);
      return 0;
    }
    const groups = new Map<string, number>();
    for (const run of runs) {
      // when it failed, not when it started: a run that straddles two sweeps still counts once
      const at = Date.parse(String(run.updatedAt ?? run.createdAt));
      if (Number.isNaN(at) || at < since) continue;
      const key = `${String(run.workflowName)}\u0000${String(run.headBranch)}`;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    deps.store.setSetting(RUNS_SETTING(repoId), String(t));
    for (const [key, count] of groups) {
      const [workflow = "", branch = ""] = key.split("\u0000");
      const onMain = MAIN_BRANCHES.has(branch);
      const why =
        onMain && count > 1
          ? " It keeps failing on main."
          : onMain
            ? " It failed on main."
            : count > 1
              ? " It is a repeat on that branch."
              : "";
      raise(
        repoId,
        `${repoId}: ${count} failed ${count === 1 ? "run" : "runs"} of "${workflow}" on ${branch} since the last sweep.${why}`,
        null,
      );
    }
    return groups.size;
  }

  /** Blocked tickets assigned to the operator, or waiting on them, that the repo has not marked operator-only. */
  function parked(repoId: string): number {
    const repo = deps.config.repos.find((x) => x.id === repoId);
    const logins = deps.config.operator.githubLogins ?? [];
    const onlyOperator = new Set(repo?.operatorOnlyLabels ?? []);
    let found = 0;
    for (const item of deps.store.board(repoId)) {
      // crew tickets in progress carry the operator's login too: only Blocked ones are parked
      if (item.closed || item.state !== "blocked") continue;
      if (item.labels.some((l) => onlyOperator.has(l))) continue;
      const assigned = (item.assignees ?? []).some((a) => logins.includes(a));
      if (!assigned && !item.labels.includes(WAITING_OPERATOR_LABEL)) continue;
      const key = PARKED_SETTING(repoId, item.issueNumber);
      const told = Number(deps.store.getSetting(key));
      if (told > 0 && now() - told < PARKED_REPEAT_MS) continue;
      deps.store.setSetting(key, String(now()));
      raise(
        repoId,
        `${repoId}#${item.issueNumber} "${item.title}" is parked on the operator (${
          assigned ? "assigned to them" : "waiting on them"
        }) and is not on the operator-only list. Take it, or decide it.`,
        `${repoId}#${item.issueNumber}`,
      );
      found++;
    }
    return found;
  }

  return {
    async run() {
      let raised = 0;
      const guard = async (what: string, step: () => Promise<number> | number) => {
        try {
          raised += await step();
        } catch (e) {
          log(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      for (const repo of deps.config.repos) {
        await guard(`${repo.id} failed runs`, () => failedRuns(repo.id, repo.github));
        await guard(`${repo.id} parked tickets`, () => parked(repo.id));
      }
      await guard("stale branches", async () => {
        const gone = await deps.branches.sweepStale();
        const byRepo = new Map<string, string[]>();
        for (const entry of gone) {
          const at = entry.indexOf(":");
          const list = byRepo.get(entry.slice(0, at)) ?? [];
          list.push(entry.slice(at + 1));
          byRepo.set(entry.slice(0, at), list);
        }
        for (const [repo, names] of byRepo)
          raise(
            repo,
            `${repo}: deleted ${names.length} stale ${names.length === 1 ? "branch" : "branches"} (no open PR, no commit for 7 days), each archived first: ${names.join(", ")}.`,
            null,
          );
        return byRepo.size;
      });
      await guard("stale worktrees", async () => {
        const result = await deps.worktrees.sweepStaleWorktrees(now());
        let found = 0;
        for (const d of result.dirty) {
          const key = DIRTY_SETTING(d.path);
          if (deps.store.getSetting(key) !== null) continue;
          deps.store.setSetting(key, String(now()));
          const run = deps.store.run(d.runId);
          raise(
            run?.repoId ?? "",
            `Worktree ${d.path} (branch ${d.branch}) is stale but holds uncommitted changes, so the hub left it. Decide what to keep.`,
            run?.ticket ?? null,
          );
          found++;
        }
        return found;
      });
      if (raised > 0) deps.attention?.();
      return raised;
    },
  };
}
