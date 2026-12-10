/**
 * FLIGHT's crew housekeeping (#1214): remove the worktree of a run that has ended (the branch
 * stays, so a seat can start the ticket again), and drop the seat clones' merged or gone local
 * branches. A clean worktree only: a dirty one, a live run's, or one outside the crew's worktree
 * folder is refused.
 */
import type { Dirent } from "node:fs";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { isScratchName, type Run, scratchName } from "@mc/core";
import type { CcConfig } from "../config.ts";
import { CheckoutError, removeCheckout } from "../runtime/checkouts.ts";
import { crewGit } from "../runtime/git.ts";
import type { Store } from "../store.ts";
import { hubCallAt, recordSeatCallForFlight } from "./signals.ts";

export interface TidyResult {
  ok: boolean;
  text: string;
  /** The worktree was kept because it holds uncommitted changes. */
  dirty?: boolean;
}

/** The hourly sweep takes a worktree whose run ended this long ago. */
export const STALE_WORKTREE_MS = 24 * 60 * 60_000;

export interface StaleWorktrees {
  /** Run ids whose worktree was removed. */
  removed: string[];
  /** Worktrees kept because they hold uncommitted changes, for FLIGHT. */
  dirty: { runId: string; path: string; branch: string }[];
}

export interface CrewTidy {
  /**
   * Removes the clean worktree an ended run's branch is checked out in. The branch is kept, unless
   * the run's PR has merged or closed: then it goes with the worktree.
   */
  removeWorktree(runId: string): Promise<TidyResult>;
  /** Drops the seat clones' local branches that are merged or whose remote is gone. */
  pruneBranches(): Promise<TidyResult>;
}

export interface CrewTidyCycle extends CrewTidy {
  /**
   * One cycle (#1756): removes the worktree of every recently ended run whose PR has merged or
   * closed, and drops `node_modules` from the worktree of an ended run whose work is still open
   * (a set-aside run); the seat reinstalls when the run resumes. Returns the run ids of each.
   */
  tidyFinished(now: number): Promise<{ removed: string[]; trimmed: string[]; unowned: string[] }>;
  /**
   * The hourly sweep's worktrees: a run that ended over a day ago whose PR merged or closed, or
   * whose seat is no longer in config, loses its worktree if it is clean. A dirty one is returned.
   */
  sweepStaleWorktrees(now: number): Promise<StaleWorktrees>;
}

/** An unregistered worktree gets one hourly pass to settle before cleanup. */
export const ORPHAN_WORKTREE_GRACE_MS = 60 * 60_000;

export interface CrewTidyDeps {
  config: CcConfig;
  store: Store;
  /** `BranchTidy.pruneLocal`: the dropped branches, as `repo:branch`. */
  pruneLocal: () => Promise<string[]>;
  /** The supervisor's clone lock (`inClone`): a checkout being prepared holds it. Default: no lock. */
  inClone?: <T>(checkout: string, fn: () => Promise<T>) => Promise<T>;
  /** The supervisor's starting set: a worktree a run is starting in, from install until its seat points at it. */
  isStarting?: (path: string) => boolean;
  /** Stops app panes only when they still run from this worktree. */
  stopApp?: (worktree: string) => Promise<void>;
  orphanGraceMs?: number;
  /** Wakes FLIGHT once a call is recorded for it (the hub's attention bus). Default: none. */
  attention?: () => void;
  git?: typeof crewGit;
  remove?: typeof removeCheckout;
}

type SessionRef = NonNullable<CcConfig["crew"]>["sessions"][number];
const no = (text: string): TidyResult => ({ ok: false, text });

export function createCrewTidy(deps: CrewTidyDeps): CrewTidyCycle {
  const git = deps.git ?? crewGit;
  const remove = deps.remove ?? removeCheckout;

  const inClone: NonNullable<CrewTidyDeps["inClone"]> = deps.inClone ?? ((_c, fn) => fn());
  const orphanGraceMs = deps.orphanGraceMs ?? ORPHAN_WORKTREE_GRACE_MS;
  const sessionOf = (run: Run): SessionRef | undefined => {
    const sessions = (deps.config.crew?.sessions ?? []).filter((s) => s.repoId === run.repoId);
    return sessions.find((s) => s.seats.some((x) => x.id === run.agentId)) ?? sessions[0];
  };
  /** Set aside at review: not ended, but no seat runs it. */
  const isAside = (r: Run): boolean => r.endedAt === null && r.loop?.hold?.worktree != null;
  /** The run's ticket (`repo#number`) is Done on the board: its work is finished, PR or not. */
  const ticketDone = (run: Run): boolean => {
    const m = /^(.+)#([1-9][0-9]*)$/.exec(run.ticket ?? "");
    if (m === null) return false;
    const item = deps.store.boardItem(m[1], Number(m[2]));
    return item !== null && (item.state === "done" || item.closed);
  };

  /** The worktree an ended run's branch is checked out in, or why there is none to touch. */
  async function locate(run: Run): Promise<{ session: SessionRef; path: string } | string> {
    const branch = run.branch as string;
    const sessions = (deps.config.crew?.sessions ?? []).filter((s) => s.repoId === run.repoId);
    const session = sessions.find((s) => s.seats.some((x) => x.id === run.agentId)) ?? sessions[0];
    if (session === undefined) return "The crew has no checkout for that repo.";
    const root = deps.config.crew?.worktrees;
    if (root === undefined) return "The crew has no worktree folder.";
    const common = await realpath(join(session.checkout, ".git"));
    const listed = await git(session.checkout, ["worktree", "list", "--porcelain"], common, {
      gitDir: common,
    });
    const block = listed
      .split("\n\n")
      .find((b) => b.split("\n").includes(`branch refs/heads/${branch}`));
    const path = block
      ?.split("\n")
      .find((l) => l.startsWith("worktree "))
      ?.slice("worktree ".length);
    if (path === undefined) return "No worktree holds that branch.";
    const real = await realpath(path).catch(() => resolve(path));
    const base = await realpath(root).catch(() => resolve(root));
    if (!real.startsWith(base + sep)) return "That worktree is not in the crew's folder.";
    // a seat that still points at the worktree is using it
    if (
      deps.config.crew?.sessions
        .flatMap((s) => s.seats)
        .some((x) => deps.store.seatSession(x.id)?.worktree === path)
    )
      return "A seat still holds that worktree.";
    if (deps.store.checkoutPending(path)) return "A checkout is being prepared there.";
    if (deps.isStarting?.(path) === true) return "A run is starting in that worktree.";
    return { session, path };
  }

  /** Removes old folders the clone no longer recognises, without touching active or starting work. */
  async function removeOrphans(now: number): Promise<string[]> {
    const root = deps.config.crew?.worktrees;
    if (root === undefined) return [];
    const protectedPaths = () => {
      const paths = new Set<string>();
      for (const { worktree } of deps.store.liveSeatRuns())
        if (worktree !== null) paths.add(resolve(worktree));
      for (const session of deps.config.crew?.sessions ?? [])
        for (const seat of session.seats) {
          const worktree = deps.store.seatSession(seat.id)?.worktree;
          if (worktree !== null && worktree !== undefined) paths.add(resolve(worktree));
        }
      for (const run of deps.store.runsActiveSince(0)) {
        const worktree = run.loop?.hold?.worktree;
        if (isAside(run) && worktree !== null && worktree !== undefined)
          paths.add(resolve(worktree));
      }
      return paths;
    };
    const registeredPaths = async (session: SessionRef): Promise<Set<string>> => {
      const common = await realpath(join(session.checkout, ".git"));
      const listed = await git(session.checkout, ["worktree", "list", "--porcelain"], common, {
        gitDir: common,
      });
      return new Set(
        listed
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => resolve(line.slice("worktree ".length))),
      );
    };
    const claimed = (path: string, registered: ReadonlySet<string>) =>
      registered.has(resolve(path)) ||
      protectedPaths().has(resolve(path)) ||
      deps.store.checkoutPending(path) ||
      deps.isStarting?.(path) === true;
    const removed: string[] = [];
    for (const session of deps.config.crew?.sessions ?? []) {
      const directory = join(root, session.id);
      try {
        await inClone(session.checkout, async () => {
          const entries: Dirent<string>[] = await readdir(directory, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const path = join(directory, entry.name);
            if ((await stat(path)).mtimeMs > now - orphanGraceMs) continue;
            if (claimed(path, await registeredPaths(session))) continue;
            await deps.stopApp?.(path);
            if (claimed(path, await registeredPaths(session))) continue;
            await rm(path, { recursive: true, force: true });
            removed.push(path);
          }
        });
      } catch {
        // A failed clone read, app shutdown or concurrent change gets another chance next hour.
      }
    }
    return removed;
  }

  /** The ticket number of a crew worktree: from its branch (`feature/2486-...`), else its folder (`guido-1-2486`). */
  const worktreeTicket = (path: string, branch: string | null): number | null => {
    const folder = basename(path);
    const m =
      /^[a-z]+\/(\d+)(?:-|$)/.exec(branch ?? "") ??
      (isScratchName(folder) ? null : /-(\d+)$/.exec(folder));
    return m === null ? null : Number(m[1]);
  };

  /**
   * Worktrees in the crew's folder that no seat, live run, set-aside run, review or start owns. One
   * whose ticket is closed is removed (clean only; its branch is the local prune's); any other is said once
   * in a hub event, never on every pass. Returns the paths removed.
   */
  async function removeUnowned(): Promise<string[]> {
    const root = deps.config.crew?.worktrees;
    if (root === undefined) return [];
    const base = await realpath(root).catch(() => resolve(root));
    const removed: string[] = [];
    for (const session of deps.config.crew?.sessions ?? []) {
      try {
        await inClone(session.checkout, async () => {
          const common = await realpath(join(session.checkout, ".git"));
          const listed = await git(session.checkout, ["worktree", "list", "--porcelain"], common, {
            gitDir: common,
          });
          const owned = new Set<string>();
          for (const { worktree } of deps.store.liveSeatRuns())
            if (worktree !== null) owned.add(resolve(worktree));
          for (const seat of deps.config.crew?.sessions.flatMap((x) => x.seats) ?? []) {
            const w = deps.store.seatSession(seat.id)?.worktree;
            if (w !== null && w !== undefined) owned.add(resolve(w));
          }
          for (const run of deps.store.runsActiveSince(0)) {
            const w = run.loop?.hold?.worktree;
            if (run.endedAt === null && w != null) owned.add(resolve(w));
          }
          // a review's worktree is known by its name; one that has reported may still have its run
          const reviews = new Set(
            [
              ...deps.store.reviewsIn(["queued", "starting", "running"]),
              ...deps.store.reviewsWithLiveRun(),
            ].map((r) => scratchName(r.seatId, r.id)),
          );
          for (const block of listed.split("\n\n")) {
            const lines = block.split("\n");
            const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
            if (path === undefined) continue;
            const real = await realpath(path).catch(() => resolve(path));
            if (!real.startsWith(base + sep)) continue;
            const branch =
              lines
                .find((l) => l.startsWith("branch refs/heads/"))
                ?.slice("branch refs/heads/".length) ?? null;
            if (
              owned.has(resolve(path)) ||
              reviews.has(basename(path)) ||
              (branch !== null &&
                deps.store
                  .runsActiveSince(Number.MAX_SAFE_INTEGER)
                  .some(
                    (r) => r.endedAt === null && r.repoId === session.repoId && r.branch === branch,
                  )) ||
              deps.store.checkoutPending(path) ||
              deps.isStarting?.(path) === true
            )
              continue;
            const ticket = worktreeTicket(path, branch);
            const item = ticket === null ? null : deps.store.boardItem(session.repoId, ticket);
            if (item?.closed === true) {
              await deps.stopApp?.(path);
              try {
                await remove(session.checkout, path);
                removed.push(path);
              } catch {
                // dirty or busy: it stays, and the next pass looks again
              }
              continue;
            }
            const key = `unowned-worktree:${path}`;
            if (deps.store.getSetting(key) !== null) continue;
            // a durable FLIGHT call (read at its next wake); the once-only mark follows delivery
            const at = hubCallAt(Date.now());
            recordSeatCallForFlight(deps.config, deps.store, session.repoId, {
              seat: "hub",
              reason: `Worktree ${path} has no owner: no seat or run holds it and its ticket is ${ticket === null ? "unknown" : "not closed"}. Decide whether to remove it.`,
              ref: ticket === null ? null : `${session.repoId}#${ticket}`,
              at,
            });
            deps.store.setSetting(key, "reported");
            deps.store.addHubEvent(`Worktree ${path} has no owner; FLIGHT was told.`, at);
            deps.attention?.();
          }
        });
      } catch {
        // a failed clone read gets another chance next pass
      }
    }
    return removed;
  }

  return {
    async removeWorktree(runId) {
      const run = deps.store.run(runId);
      if (run === null) return no("Unknown run.");
      if (run.endedAt === null) return no("The run has not ended; end it first.");
      if (run.branch === null) return no("The run has no branch, so no worktree to find.");
      const branch = run.branch;
      const live = deps.store
        .runsActiveSince(Number.MAX_SAFE_INTEGER)
        .some((r) => r.endedAt === null && r.repoId === run.repoId && r.branch === branch);
      if (live) return no("Another run is live on that branch; its worktree is in use.");
      try {
        const found = await locate(run);
        if (typeof found === "string") return no(found);
        const { session, path } = found;
        await deps.stopApp?.(path);
        const pr = deps.store.pullRequestOfBranch(run.repoId, branch);
        const finished = pr?.state === "merged" || (pr?.state === "closed" && ticketDone(run));
        await remove(session.checkout, path, finished ? { deleteBranch: branch } : {});
        return {
          ok: true,
          text: finished
            ? `Removed the worktree of ${runId} and its branch ${branch}: the PR is finished.`
            : `Removed the worktree of ${runId}; the branch ${branch} is kept.`,
        };
      } catch (e) {
        if (e instanceof CheckoutError && e.code === "dirty")
          return {
            ...no("The worktree has uncommitted changes; nothing was removed."),
            dirty: true,
          };
        return no("The worktree could not be removed.");
      }
    },

    async tidyFinished(_now) {
      const seen = new Set<string>();
      const out = { removed: [] as string[], trimmed: [] as string[], unowned: [] as string[] };
      const runs = deps.store
        // Finished worktrees must be found even when a hub was offline for more than a month.
        .runsActiveSince(0)
        // an ended run, or one set aside at review (no end, its seat freed): both wait for days
        .filter((r) => (r.endedAt !== null || isAside(r)) && r.branch !== null)
        .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
      for (const run of runs) {
        const key = `${run.repoId}:${run.branch}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const checkout = sessionOf(run)?.checkout;
        if (checkout === undefined) continue;
        // Under the clone lock, as a resuming run's checkout is: the live-run check and the removal
        // must not fall between its install and the run row that makes it live.
        await inClone(checkout, async () => {
          const live = deps.store
            .runsActiveSince(Number.MAX_SAFE_INTEGER)
            .some(
              (r) =>
                r.endedAt === null &&
                r.repoId === run.repoId &&
                r.branch === run.branch &&
                !isAside(r),
            );
          if (live) return;
          const pr = deps.store.pullRequestOfBranch(run.repoId, run.branch as string);
          // a set-aside run is the engine's to end: its worktree is trimmed, never removed here
          if (!isAside(run) && ((pr !== null && pr.state !== "open") || ticketDone(run))) {
            if ((await this.removeWorktree(run.id)).ok) out.removed.push(run.id);
            return;
          }
          try {
            const found = await locate(run);
            if (typeof found === "string") return;
            const modules = join(found.path, "node_modules");
            if (!(await stat(modules).catch(() => null))?.isDirectory()) return;
            await rm(modules, { recursive: true, force: true });
            out.trimmed.push(run.id);
          } catch {
            // left as it is; the next cycle looks again
          }
        });
      }
      await removeOrphans(_now);
      out.unowned = await removeUnowned();
      return out;
    },

    async sweepStaleWorktrees(now) {
      const out: StaleWorktrees = { removed: [], dirty: [] };
      const seats = new Set(
        (deps.config.crew?.sessions ?? []).flatMap((s) => s.seats.map((x) => x.id)),
      );
      const seen = new Set<string>();
      const runs = deps.store
        .runsActiveSince(0)
        .filter(
          (r) =>
            r.endedAt !== null &&
            r.endedAt <= now - STALE_WORKTREE_MS &&
            r.branch !== null &&
            r.reviewId == null,
        )
        .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
      for (const run of runs) {
        const branch = run.branch as string;
        const key = `${run.repoId}:${branch}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const pr = deps.store.pullRequestOfBranch(run.repoId, branch);
        const finished = pr !== null && pr.state !== "open";
        if (!finished && seats.has(run.agentId)) continue;
        const checkout = sessionOf(run)?.checkout;
        if (checkout === undefined) continue;
        await inClone(checkout, async () => {
          const r = await this.removeWorktree(run.id);
          if (r.ok) out.removed.push(run.id);
          else if (r.dirty === true) {
            const found = await locate(run).catch(() => null);
            if (found !== null && typeof found !== "string")
              out.dirty.push({ runId: run.id, path: found.path, branch });
          }
        });
      }
      return out;
    },

    async pruneBranches() {
      try {
        const dropped = await deps.pruneLocal();
        return {
          ok: true,
          text:
            dropped.length === 0
              ? "No local branch was merged or gone."
              : `Dropped ${dropped.length} local ${dropped.length === 1 ? "branch" : "branches"}: ${dropped.join(", ")}.`,
        };
      } catch {
        return no("The local branches could not be pruned.");
      }
    },
  };
}
