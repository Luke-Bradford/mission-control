/**
 * Branch tidying. GitHub's delete-on-merge removes a branch only when its PR merges, so the hub
 * removes the rest: a branch with no open PR, no live run, no commit for a day and a tip a merged PR
 * carried as its head, or a crew-named branch whose PR closed unmerged over a day ago at that tip,
 * by GitHub's own list of the branch's closed PRs, not the 30-day PR cache (`sweep`). It also drops the local branches of the seat clones that are merged, whose remote is
 * gone, or that a closed crew PR carried once origin's copy is gone (`pruneLocal`). Each closed
 * PR's commits stay restorable from its PR page.
 *
 * Only a branch one of this hub's own work runs worked on is ever deleted (that includes a run that
 * adopted a branch already on origin, whose tip must still be merged): a second hub on the same repo
 * has runs this store cannot see, so a branch with no run here is not proven unused.
 *
 * The GitHub writes are `DELETE /git/refs/heads/<branch>` for a merged tip and, for a closed PR's
 * branch, `updateRefs` with the PR's head as `beforeOid`, so a branch pushed to since is kept
 * (`deleteBranchAt`). A branch is deleted only after reads that all succeeded: a failed read skips
 * the repo or the branch, never guesses.
 */
import { appendFile, mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CcConfig } from "../config.ts";
import { parseJson, rethrowJson } from "../json.ts";
import type { GhRunner } from "../mcp/gh.ts";
import { ownsBranch } from "../queue/ownership.ts";
import { CREW_GIT_SLOW_MS } from "../runtime/checkouts.ts";
import { crewGit } from "../runtime/git.ts";
import { crewDir } from "../store/crew-paths.ts";
import type { Store } from "../store.ts";

/** A branch must have had no commit for this long before the sweep takes it. */
export const SWEEP_MIN_AGE_MS = 24 * 60 * 60_000;
/** The stale sweep takes a branch with no commit for this long. */
export const STALE_BRANCH_MS = 7 * 24 * 60 * 60_000;
/** The sweep runs this often. */
export const SWEEP_EVERY_MS = 24 * 60 * 60_000;
/** The local prune runs this often. */
export const TIDY_EVERY_MS = 10 * 60_000;
/** Branches under this prefix are never touched. */
export const KEEP_PREFIX = "archive/";
/** The hub's own copies of a branch it reset; dropped once their ticket is closed. */
export const BACKUP_PREFIX = "backup/";
/** Ref pages read per repo (100 branches each). */
const MAX_PAGES = 20;
/** A branch name the hub will put in an API path: nothing a path or shell could read differently. */
export const SAFE_BRANCH = /^[A-Za-z0-9._/-]+$/;
/** A crew branch: `feature/`, `fix/`, `chore/` or `docs/` and a ticket number. Only these go with a closed PR. */
export const CREW_BRANCH = /^(?:feature|fix|chore|docs)\/\d+(?:-[A-Za-z0-9._-]*)?$/;

export interface RemoteBranch {
  name: string;
  /** The tip commit's date; null when GitHub gave none. */
  committedAt: number | null;
  /** The tip commit's SHA; null when GitHub gave none. */
  sha: string | null;
}

/** Whether the hub must leave `branch` alone: the default branch, `archive/*`, or the repo's keep-list. */
export function isKept(branch: string, defaultBranch: string, keep: readonly string[]): boolean {
  return (
    branch === defaultBranch ||
    branch.startsWith(KEEP_PREFIX) ||
    keep.some((k) => (k.endsWith("*") ? branch.startsWith(k.slice(0, -1)) : branch === k))
  );
}

export interface BranchTidyDeps {
  config: CcConfig;
  store: Store;
  gh: GhRunner;
  dbPath: string;
  inClone: <T>(checkout: string, fn: () => Promise<T>) => Promise<T>;
  now?: () => number;
  git?: typeof crewGit;
  log?: (line: string) => void;
}

export interface BranchTidy {
  /**
   * Deletes every branch with no open PR, no live run and no commit for 24 hours whose tip a merged
   * PR carried, or a closed crew PR that closed over 24 hours ago.
   */
  sweep(): Promise<string[]>;
  /**
   * Deletes every branch with no open PR, no live run and no commit for 7 days, owned by this hub
   * or not (a controller's evidence push, an old loop's). The tip is archived first (a bundle and a
   * list line under the data folder); a branch that cannot be archived stays. Returns `repo:branch`.
   */
  sweepStale(): Promise<string[]>;
  /** Fetches each seat clone and drops its local branches that are merged, gone, or a closed crew PR's. */
  pruneLocal(): Promise<string[]>;
}

const REFS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    id
    defaultBranchRef { name }
    refs(refPrefix: "refs/heads/", first: 100, after: $after) {
      nodes { name target { ... on Commit { oid committedDate } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const DELETE_AT_MUTATION = `mutation($repo: ID!, $name: GitRefname!, $before: GitObjectID!) {
  updateRefs(input: { repositoryId: $repo, refUpdates: [
    { name: $name, beforeOid: $before, afterOid: "${"0".repeat(40)}", force: true }
  ] }) { clientMutationId }
}`;

/**
 * Deletes `branch` only while it still points at `sha`: one `updateRefs` with `beforeOid`, so a
 * commit pushed since keeps the branch. `repoId` is the repository's GraphQL node id. False when
 * GitHub refused or the name is not plain.
 */
export async function deleteBranchAt(
  gh: GhRunner,
  cwd: string,
  repoId: string,
  branch: string,
  sha: string,
): Promise<boolean> {
  if (!SAFE_BRANCH.test(branch)) return false;
  const r = await gh(
    [
      "api",
      "graphql",
      "-f",
      `query=${DELETE_AT_MUTATION}`,
      "-f",
      `repo=${repoId}`,
      "-f",
      `name=refs/heads/${branch}`,
      "-f",
      `before=${sha}`,
    ],
    { cwd },
  );
  return r.code === 0;
}

/** Whether to delete a branch, and the tip a conditional delete must still find. */
interface Wanted {
  reason: string;
  /** Delete only while the branch is still at this sha; absent for a plain delete. */
  at?: string;
}

type RepoRef = CcConfig["repos"][number];

/** A branch name as one safe file name: its slashes become `__`. */
const archiveName = (sha: string, branch: string): string =>
  `${sha.slice(0, 12)}-${branch.replaceAll("/", "__")}`;

export function createBranchTidy(deps: BranchTidyDeps): BranchTidy {
  const now = deps.now ?? Date.now;
  const cwd = () => crewDir(deps.dbPath);
  const log = (line: string) => deps.log?.(`branch tidy: ${line}`);

  /** The repo's node id (null when GitHub gave none), remote branches and default branch; null when a page could not be read. */
  async function remoteBranches(
    repo: string,
  ): Promise<{ id: string | null; defaultBranch: string; branches: RemoteBranch[] } | null> {
    const [owner = "", name = ""] = repo.split("/");
    const branches: RemoteBranch[] = [];
    let defaultBranch: string | null = null;
    let id: string | null = null;
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${REFS_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        ...(after === null ? [] : ["-F", `after=${after}`]),
      ];
      const r = await deps.gh(args, { cwd: cwd() });
      if (r.code !== 0) return null;
      let repository: {
        id?: unknown;
        defaultBranchRef?: { name?: unknown } | null;
        refs?: {
          nodes?: { name?: unknown; target?: { oid?: unknown; committedDate?: unknown } | null }[];
          pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
        };
      } | null;
      try {
        repository =
          (
            parseJson<unknown>(r.stdout, undefined, rethrowJson) as {
              data?: { repository?: typeof repository };
            }
          ).data?.repository ?? null;
      } catch {
        return null;
      }
      const refs = repository?.refs;
      if (refs?.nodes === undefined || !Array.isArray(refs.nodes)) return null;
      if (typeof repository?.defaultBranchRef?.name === "string") {
        defaultBranch = repository.defaultBranchRef.name;
      }
      if (typeof repository?.id === "string") id = repository.id;
      for (const n of refs.nodes) {
        if (typeof n?.name !== "string") continue;
        const at = Date.parse(String(n.target?.committedDate));
        const sha = typeof n.target?.oid === "string" ? n.target.oid : null;
        branches.push({ name: n.name, committedAt: Number.isNaN(at) ? null : at, sha });
      }
      if (refs.pageInfo?.hasNextPage !== true) {
        return defaultBranch === null ? null : { id, defaultBranch, branches };
      }
      if (typeof refs.pageInfo.endCursor !== "string") return null;
      after = refs.pageInfo.endCursor;
    }
    return null;
  }

  /** The head and base branches of the repo's open PRs, or null when gh could not say. */
  async function openPrBranches(repo: string): Promise<Set<string> | null> {
    const r = await deps.gh(
      [
        "pr",
        "list",
        `--repo=${repo}`,
        "--state=open",
        "--limit=1000",
        "--json=headRefName,baseRefName",
      ],
      { cwd: cwd() },
    );
    if (r.code !== 0) return null;
    try {
      const parsed: unknown = parseJson<unknown>(r.stdout, undefined, rethrowJson);
      if (!Array.isArray(parsed)) return null;
      const out = new Set<string>();
      for (const p of parsed as { headRefName?: unknown; baseRefName?: unknown }[]) {
        if (typeof p?.headRefName !== "string") return null;
        out.add(p.headRefName);
        // a branch another open PR is stacked on stays
        if (typeof p.baseRefName === "string") out.add(p.baseRefName);
      }
      return out;
    } catch {
      return null;
    }
  }

  /**
   * When each closed-unmerged PR of `branch` closed, by its head sha, from GitHub itself: the store
   * drops a closed PR after 30 days, and a branch held longer must still go. Null when gh could not say.
   */
  async function closedPrHeads(repo: string, branch: string): Promise<Map<string, number> | null> {
    const r = await deps.gh(
      [
        "pr",
        "list",
        `--repo=${repo}`,
        "--state=closed",
        `--head=${branch}`,
        "--limit=100",
        "--json=headRefName,headRefOid,state,closedAt,isCrossRepository",
      ],
      { cwd: cwd() },
    );
    if (r.code !== 0) return null;
    try {
      const parsed: unknown = parseJson<unknown>(r.stdout, undefined, rethrowJson);
      if (!Array.isArray(parsed)) return null;
      const out = new Map<string, number>();
      for (const p of parsed as {
        headRefName?: unknown;
        headRefOid?: unknown;
        state?: unknown;
        closedAt?: unknown;
        isCrossRepository?: unknown;
      }[]) {
        // `--state=closed` lists merged PRs too; --head matches the name, so check it anyway.
        // A fork's same-named branch is not this repo's: only a PR from this repo counts.
        if (p?.state !== "CLOSED" || p.headRefName !== branch || p.isCrossRepository !== false)
          continue;
        const at = Date.parse(String(p.closedAt));
        if (typeof p.headRefOid !== "string" || Number.isNaN(at)) continue;
        out.set(p.headRefOid, Math.max(at, out.get(p.headRefOid) ?? at));
      }
      return out;
    } catch {
      return null;
    }
  }

  /** Whether the crew has a session in the repo and no observed loop works in it. */
  const crewWorks = (repoId: string): boolean =>
    (deps.config.crew?.sessions ?? []).some((x) => x.repoId === repoId) &&
    !deps.config.loops.some((l) => l.repoId === repoId);

  /** The branches of runs that have not ended, per repo. */
  function liveBranches(repoId: string): Set<string> {
    const out = new Set<string>();
    for (const run of deps.store.runsActiveSince(Number.MAX_SAFE_INTEGER)) {
      if (run.repoId === repoId && run.endedAt === null && run.branch !== null) out.add(run.branch);
    }
    return out;
  }

  /** `DELETE /git/refs/heads/<branch>`; a branch already gone counts as deleted. */
  async function deleteBranch(repo: string, branch: string): Promise<boolean> {
    if (!SAFE_BRANCH.test(branch)) return false;
    const path = `repos/${repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
    const r = await deps.gh(["api", "--method", "DELETE", path], { cwd: cwd() });
    return r.code === 0 || /HTTP 422|Reference does not exist/i.test(r.stderr);
  }

  /** Deletes, in each repo, the branches `wanted` gives a reason for that are not kept, open or live. */
  async function tidy(
    wanted: (b: RemoteBranch, repoId: string, github: string) => Promise<Wanted | null>,
    opts: {
      /** Only a branch one of this hub's own runs worked on (default); false for the stale sweep. */
      ownedOnly?: boolean;
      /** Runs before a delete; false keeps the branch. */
      beforeDelete?: (repo: RepoRef, b: RemoteBranch) => Promise<boolean>;
    } = {},
  ): Promise<string[]> {
    const deleted: string[] = [];
    for (const repo of deps.config.repos) {
      // only a repo the crew works in: an observed loop's branches and the operator's are not ours
      if (!crewWorks(repo.id)) continue;
      try {
        const listed = await remoteBranches(repo.github);
        const open = listed === null ? null : await openPrBranches(repo.github);
        if (listed === null || open === null) {
          log(`${repo.id}: branches or PRs could not be read; nothing deleted`);
          continue;
        }
        const live = liveBranches(repo.id);
        // another hub on this repo has runs this store cannot see: only a branch our own run made is ours
        for (const b of listed.branches) {
          if (
            (opts.ownedOnly !== false && !ownsBranch(deps.store, repo.id, b.name)) ||
            isKept(b.name, listed.defaultBranch, repo.keepBranches ?? []) ||
            open.has(b.name) ||
            live.has(b.name)
          ) {
            continue;
          }
          const want = await wanted(b, repo.id, repo.github);
          if (want === null) continue;
          if (opts.beforeDelete !== undefined && !(await opts.beforeDelete(repo, b))) {
            log(`${repo.id}: ${b.name} was not deleted: the pre-delete step failed`);
            continue;
          }
          const gone =
            want.at === undefined
              ? await deleteBranch(repo.github, b.name)
              : listed.id !== null &&
                (await deleteBranchAt(deps.gh, cwd(), listed.id, b.name, want.at));
          if (!gone) {
            log(`${repo.id}: could not delete ${b.name}`);
            continue;
          }
          deps.store.addHubEvent(
            `Deleted branch ${b.name} in ${repo.github}: ${want.reason}`,
            now(),
          );
          deleted.push(`${repo.id}:${b.name}`);
        }
      } catch (e) {
        log(`${repo.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return deleted;
  }

  /**
   * `branch@sha` of each finished (closed or merged) crew PR's head in the repo, the PR's update
   * time as the close. A squash merge leaves the branch's commits out of main, so the merged PR's
   * head is what proves them finished.
   */
  function closedTips(repoId: string): Map<string, number> {
    const out = new Map<string, number>();
    for (const pr of deps.store.pullRequests(repoId)) {
      // a fork's PR, or one stored before the flag, says nothing about this repo's branch
      if (
        (pr.state === "closed" || pr.state === "merged") &&
        pr.isCrossRepository === false &&
        pr.headSha !== null &&
        CREW_BRANCH.test(pr.branch)
      )
        out.set(`${pr.branch}@${pr.headSha}`, pr.updatedAt);
    }
    return out;
  }

  /** The ticket a `backup/*` ref was made for: the first number in its name; null for any other ref. */
  function backupTicket(name: string): number | null {
    if (!name.startsWith(BACKUP_PREFIX)) return null;
    const m = /\d+/.exec(name.slice(BACKUP_PREFIX.length));
    return m === null ? null : Number(m[0]);
  }

  /**
   * Drops the clone's local branches that are merged into origin's default branch, whose remote is
   * gone, or whose tip a closed or merged crew PR carried once origin has no such branch; and the
   * hub's own `backup/*` refs once their ticket is closed. A branch with an open PR, or work that is
   * not in main and whose ticket is open, stays.
   */
  async function pruneClone(
    repoId: string,
    checkout: string,
    live: ReadonlySet<string>,
    closed: ReadonlyMap<string, number>,
    keep: readonly string[],
  ): Promise<string[]> {
    const openPr = new Set(
      deps.store
        .pullRequests(repoId)
        .filter((p) => p.state === "open")
        .map((p) => p.branch),
    );
    const git = deps.git ?? crewGit;
    return deps.inClone(checkout, async () => {
      const common = await realpath(join(checkout, ".git"));
      const g = (a: string[]) =>
        git(checkout, a, common, { gitDir: common, timeoutMs: CREW_GIT_SLOW_MS });
      await g(["fetch", "--quiet", "--prune", "--no-tags", "origin"]);
      const head = (
        await g(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")
      ).trim();
      const base = head === "" ? null : head;
      // branches checked out in a worktree (a live run's) are never dropped
      const busy = new Set(
        (await g(["worktree", "list", "--porcelain"]))
          .split("\n")
          .filter((l) => l.startsWith("branch refs/heads/"))
          .map((l) => l.slice("branch refs/heads/".length)),
      );
      const merged = new Set(
        base === null
          ? []
          : (await g(["for-each-ref", "--format=%(refname:short)", "--merged", base, "refs/heads"]))
              .split("\n")
              .filter(Boolean),
      );
      // a crew branch has no upstream: its remote is gone when origin's ref is, after the prune
      const onOrigin = new Set(
        (await g(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]))
          .split("\n")
          .filter(Boolean)
          .map((r) => r.replace(/^origin\//, "")),
      );
      const dropped: string[] = [];
      const rows = (
        await g([
          "for-each-ref",
          "--format=%(refname:short)%09%(upstream:track)%09%(objectname)",
          "refs/heads",
        ])
      )
        .split("\n")
        .filter(Boolean);
      for (const row of rows) {
        const [name = "", track = "", sha = ""] = row.split("\t");
        const closedHere =
          !onOrigin.has(name) &&
          closed.has(`${name}@${sha}`) &&
          // the default branch is passed over below either way
          !isKept(name, "", keep);
        const ticket = backupTicket(name);
        const backupDone =
          ticket !== null &&
          !onOrigin.has(name) &&
          deps.store.boardItem(repoId, ticket)?.closed === true;
        const gone = track === "[gone]" || closedHere || backupDone;
        if (
          name === "" ||
          busy.has(name) ||
          live.has(name) ||
          openPr.has(name) ||
          (base !== null && name === base.replace(/^origin\//, "")) ||
          !(gone || merged.has(name))
        ) {
          continue;
        }
        try {
          await g(["branch", gone ? "-D" : "-d", "--", name]);
          dropped.push(name);
        } catch {
          // a branch git will not drop stays
        }
      }
      return dropped;
    });
  }

  /**
   * Keeps the branch tip before it goes: `branch-archive/<sha>-<branch>.bundle` and a line in
   * `branch-archive/<repo>.list`, beside the hub's database. False when the tip could not be saved.
   */
  async function archiveTip(repo: RepoRef, b: RemoteBranch): Promise<boolean> {
    const session = (deps.config.crew?.sessions ?? []).find((x) => x.repoId === repo.id);
    if (session === undefined || b.sha === null || !SAFE_BRANCH.test(b.name)) return false;
    const sha = b.sha;
    const dir = join(dirname(deps.dbPath), "branch-archive");
    const file = join(dir, `${repo.id}-${archiveName(sha, b.name)}.bundle`);
    const git = deps.git ?? crewGit;
    const scratch = `refs/mc-archive/${sha}`;
    try {
      await mkdir(dir, { recursive: true });
      await deps.inClone(session.checkout, async () => {
        const common = await realpath(join(session.checkout, ".git"));
        const g = (a: string[]) =>
          git(session.checkout, a, common, { gitDir: common, timeoutMs: CREW_GIT_SLOW_MS });
        try {
          await g(["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${b.name}:${scratch}`]);
          if ((await g(["rev-parse", "--verify", scratch])).trim() !== sha)
            throw new Error("the branch moved");
          await g(["bundle", "create", file, scratch]);
        } finally {
          await g(["update-ref", "-d", scratch]).catch(() => "");
        }
      });
      await appendFile(
        join(dir, `${repo.id}.list`),
        `${new Date(now()).toISOString()} ${sha} ${b.name} ${file}\n`,
      );
      return true;
    } catch (e) {
      log(`${repo.id}: could not archive ${b.name}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  return {
    async sweep() {
      const cutoff = now() - SWEEP_MIN_AGE_MS;
      // a branch's tip is merged only when a merged PR of that branch had this very commit as its head:
      // an idle branch with other commits may hold work nothing else has
      const merged = new Map<string, Set<string>>();
      for (const repo of deps.config.repos) {
        const tips = new Set<string>();
        for (const pr of deps.store.pullRequests(repo.id)) {
          if (pr.state === "merged") tips.add(`${pr.branch}@${pr.headSha}`);
        }
        merged.set(repo.id, tips);
      }
      return tidy(async (b, repoId, github) => {
        if (b.committedAt === null || b.committedAt > cutoff || b.sha === null) return null;
        if (merged.get(repoId)?.has(`${b.name}@${b.sha}`) === true)
          return { reason: "no open PR, no live run, no commit for 24 hours, its tip merged" };
        if (!CREW_BRANCH.test(b.name)) return null;
        const closed = await closedPrHeads(github, b.name);
        if (closed === null) {
          log(`${repoId}: the closed PRs of ${b.name} could not be read; kept`);
          return null;
        }
        const closedAt = closed.get(b.sha);
        if (closedAt === undefined || closedAt > cutoff) return null;
        return {
          reason: "its PR closed unmerged over 24 hours ago, no open PR, no live run",
          at: b.sha,
        };
      });
    },

    async sweepStale() {
      const cutoff = now() - STALE_BRANCH_MS;
      return tidy(
        async (b) =>
          b.name.startsWith(BACKUP_PREFIX) ||
          b.committedAt === null ||
          b.committedAt > cutoff ||
          b.sha === null
            ? null
            : { reason: "no open PR, no live run, no commit for 7 days", at: b.sha },
        { ownedOnly: false, beforeDelete: archiveTip },
      );
    },

    async pruneLocal() {
      const dropped: string[] = [];
      for (const session of deps.config.crew?.sessions ?? []) {
        try {
          const live = liveBranches(session.repoId);
          const closed = closedTips(session.repoId);
          const keep = deps.config.repos.find((r) => r.id === session.repoId)?.keepBranches ?? [];
          for (const b of await pruneClone(session.repoId, session.checkout, live, closed, keep)) {
            dropped.push(`${session.repoId}:${b}`);
          }
        } catch (e) {
          log(`${session.checkout}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return dropped;
    },
  };
}
