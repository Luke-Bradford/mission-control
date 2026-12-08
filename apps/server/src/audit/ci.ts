import {
  CI_FAILED_EVENT_PREFIX,
  CI_FLAKED_EVENT_PREFIX,
  CI_PASSED_EVENT_PREFIX,
  CI_RERUN_FAILED_EVENT_PREFIX,
  FLIGHT_MAIN_SETTING,
  type PullRequestView,
  type Run,
} from "@mc/core";
import { parseJson } from "../json.ts";
import type { Store } from "../store.ts";

/** How many of a repo's most-failed tickets the pack names. */
const CI_WORST_TICKETS = 5;
/** The engine's re-run event repeats the failure prefix; its key carries this marker. */
const RERUN_KEY = ":rerun:";
const NO_RERUN = "no run could be re-run";
/** FLIGHT's re-run on a ruling starts under `{run}:ruling-rerun:{sha}`; its outcome adds `:{outcome}`. */
const RULING_RERUN_START = /:ruling-rerun:[^:]+$/;

/** One repo's CI over the window, as the AUDIT pack carries it. */
export interface CiWeekRow {
  repo: string;
  failures: number;
  reruns: number;
  flakes: number;
  /** Tickets with at least one CI result in the window. */
  ticketsWithCi: number;
  ticketsFailed: number;
  ticketsFailedOver2: number;
  /** Percent of `ticketsWithCi` whose first result passed; null with none. */
  firstPassRate: number | null;
  /**
   * Each PR whose first CI result landed in the window, oldest first: whether that first run
   * passed (a flake that passed on the engine's re-run counts as passed) and whether it merged.
   */
  firstRuns: CiFirstRun[];
  /** Percent of the merged PRs in `firstRuns` whose first CI run passed; null with none. */
  mergedFirstPassRate: number | null;
  worst: { ticket: string; failures: number }[];
  /** Main's CI state as the GitHub collector last stored it, for every repo; null when never read. */
  main: { ci: PullRequestView["ci"]; firstRedSha: string | null; at: number } | null;
}

/** One PR's first CI result. */
export interface CiFirstRun {
  pr: number;
  ticket: string | null;
  passed: boolean;
  merged: boolean;
  at: number;
}

type Kind = "failure" | "rerun" | "flake" | "pass";

function kindOf(key: string, text: string): Kind | null {
  if (RULING_RERUN_START.test(key)) return "rerun";
  if (text.startsWith(CI_FLAKED_EVENT_PREFIX)) return "flake";
  if (text.startsWith(CI_PASSED_EVENT_PREFIX)) return "pass";
  if (text.startsWith(CI_RERUN_FAILED_EVENT_PREFIX)) return "failure";
  if (!text.startsWith(CI_FAILED_EVENT_PREFIX)) return null;
  if (!key.includes(RERUN_KEY)) return "failure";
  return text.includes(NO_RERUN) ? null : "rerun";
}

/**
 * The first CI result of each PR the given runs published, from the whole event history of every
 * run on the ticket that carried the PR: a run that adopted it from an earlier run was not first.
 */
function firstRunsOf(
  store: Store,
  repo: string,
  runIds: Iterable<string>,
  since: number,
): CiFirstRun[] {
  const byPr = new Map<number, { ticket: string | null; passed: boolean; at: number }>();
  const read = new Set<string>();
  const readRun = (run: Run, pr: number) => {
    if (read.has(run.id)) return;
    read.add(run.id);
    for (const e of store.loopEventsOfRun(run.id)) {
      const kind = kindOf(e.key, e.text);
      if (kind !== "pass" && kind !== "failure") continue;
      const seen = byPr.get(pr);
      if (seen === undefined || e.at < seen.at)
        byPr.set(pr, { ticket: run.ticket, passed: kind === "pass", at: e.at });
      break;
    }
  };
  for (const runId of runIds) {
    const run = store.run(runId);
    const pr = run?.loop?.prNumber;
    if (run == null || pr == null) continue;
    const carriers =
      run.ticket === null
        ? [run]
        : store.runsOnTicket(repo, run.ticket).filter((r) => r.loop?.prNumber === pr);
    for (const r of carriers) readRun(r, pr);
    readRun(run, pr);
  }
  return [...byPr]
    .filter(([, f]) => f.at >= since)
    .map(([pr, f]) => ({ pr, ...f, merged: store.pullRequest(repo, pr)?.state === "merged" }))
    .sort((a, b) => a.at - b.at || a.pr - b.pr);
}

/** Each repo's CI failures, re-runs, flakes and first-pass rate since `since`, from the engine's loop events. */
export function ciWeek(store: Store, repoIds: readonly string[], since: number): CiWeekRow[] {
  return repoIds.map((repo) => {
    const ticketOf = new Map<string, string | null>();
    const firstResult = new Map<string, Kind>();
    const failedBy = new Map<string, number>();
    const counts = { failure: 0, rerun: 0, flake: 0 };
    const ciRuns = new Set<string>();
    for (const e of store.loopEvents(since, repo)) {
      const kind = kindOf(e.key, e.text);
      if (kind === null) continue;
      ciRuns.add(e.runId);
      if (kind !== "pass") counts[kind] += 1;
      if (!ticketOf.has(e.runId)) ticketOf.set(e.runId, store.run(e.runId)?.ticket ?? null);
      const ticket = ticketOf.get(e.runId);
      if (ticket == null || (kind !== "pass" && kind !== "failure")) continue;
      if (!firstResult.has(ticket)) firstResult.set(ticket, kind);
      if (kind === "failure") failedBy.set(ticket, (failedBy.get(ticket) ?? 0) + 1);
    }
    const firstPass = [...firstResult.values()].filter((k) => k === "pass").length;
    const firstRuns = firstRunsOf(store, repo, ciRuns, since);
    const merged = firstRuns.filter((f) => f.merged);
    let main: CiWeekRow["main"] = null;
    try {
      const m = parseJson<{
        ci?: PullRequestView["ci"];
        sha?: string;
        at?: number;
        episode?: string | null;
      } | null>(store.getSetting(`${FLIGHT_MAIN_SETTING}:${repo}`), null);
      if (m?.ci !== undefined && typeof m.at === "number")
        main = {
          ci: m.ci,
          firstRedSha: m.ci === "failing" ? (m.episode ?? m.sha ?? null) : null,
          at: m.at,
        };
    } catch {}
    return {
      repo,
      failures: counts.failure,
      reruns: counts.rerun,
      flakes: counts.flake,
      ticketsWithCi: firstResult.size,
      ticketsFailed: failedBy.size,
      ticketsFailedOver2: [...failedBy.values()].filter((n) => n > 2).length,
      firstPassRate:
        firstResult.size === 0 ? null : Math.round((100 * firstPass) / firstResult.size),
      firstRuns,
      mergedFirstPassRate:
        merged.length === 0
          ? null
          : Math.round((100 * merged.filter((f) => f.passed).length) / merged.length),
      worst: [...failedBy]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, CI_WORST_TICKETS)
        .map(([ticket, failures]) => ({ ticket, failures })),
      main,
    };
  });
}
