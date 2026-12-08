import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CcConfig } from "../src/config.ts";
import type { GhRunner } from "../src/mcp/gh.ts";
import { createBranchTidy } from "../src/repo/branch-tidy.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const DAY = 24 * 60 * 60_000;
let dir: string;
let store: Store;
let clone: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-stale-"));
  store = new Store(join(dir, "db.sqlite"));
  const origin = join(dir, "origin.git");
  git(dir, "init", "--bare", "-b", "main", origin);
  clone = join(dir, "clone");
  git(dir, "clone", origin, clone);
  writeFileSync(join(clone, "a.txt"), "a");
  git(clone, "add", ".");
  git(clone, "commit", "-m", "main");
  git(clone, "push", "origin", "main");
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const config = {
  repos: [{ id: "mc", github: "o/mc", keepBranches: ["keep/*"] }],
  loops: [],
  crew: { sessions: [{ repoId: "mc", checkout: "" }] },
} as unknown as CcConfig;

/** Pushes a branch whose tip is `days` old. */
function pushBranch(name: string, days: number): string {
  git(clone, "checkout", "-q", "-b", name, "main");
  writeFileSync(join(clone, `${name.replaceAll("/", "_")}.txt`), name);
  git(clone, "add", ".");
  const at = new Date(NOW - days * DAY).toISOString();
  execFileSync("git", ["commit", "-m", name, "--date", at], {
    cwd: clone,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_COMMITTER_DATE: at,
    },
  });
  git(clone, "push", "-q", "origin", name);
  const sha = git(clone, "rev-parse", "HEAD");
  git(clone, "checkout", "-q", "main");
  git(clone, "branch", "-q", "-D", name);
  return sha;
}

/** GitHub as the sweep sees it: the real tips and ages, the open PRs, and the deletes with what existed when each came. */
function fakeGh(branches: Record<string, { sha: string; days: number }>, openHeads: string[]) {
  const deletes: { name: string; before: string; archived: boolean }[] = [];
  const gh: GhRunner = async (args) => {
    if (args.some((a) => a.includes("updateRefs"))) {
      const val = (k: string) => args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1) ?? "";
      const name = val("name").replace(/^refs\/heads\//, "");
      const before = val("before");
      deletes.push({
        name,
        before,
        archived: existsSync(join(dir, "branch-archive", "mc.list")),
      });
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (args[0] === "api" && args[1] === "graphql") {
      const nodes = Object.entries(branches).map(([name, b]) => ({
        name,
        target: { oid: b.sha, committedDate: new Date(NOW - b.days * DAY).toISOString() },
      }));
      const data = {
        repository: {
          id: "R_mc",
          defaultBranchRef: { name: "main" },
          refs: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      };
      return { code: 0, stdout: JSON.stringify({ data }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list")
      return {
        code: 0,
        stdout: JSON.stringify(openHeads.map((h) => ({ headRefName: h, baseRefName: "main" }))),
        stderr: "",
      };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { gh, deletes };
}

const tidyWith = (gh: GhRunner) =>
  createBranchTidy({
    config: {
      ...config,
      crew: { sessions: [{ repoId: "mc", checkout: clone }] },
    } as unknown as CcConfig,
    store,
    gh,
    dbPath: join(dir, "db.sqlite"),
    inClone: (_c, fn) => fn(),
    now: () => NOW,
  });

it("the stale sweep archives a branch tip, then deletes it at that tip, with no run of ours behind it", async () => {
  const sha = pushBranch("evidence/old", 9);
  const { gh, deletes } = fakeGh({ "evidence/old": { sha, days: 9 } }, []);
  expect(await tidyWith(gh).sweepStale()).toEqual(["mc:evidence/old"]);
  // the list was written before GitHub was asked to delete
  expect(deletes).toEqual([{ name: "evidence/old", before: sha, archived: true }]);
  const list = readFileSync(join(dir, "branch-archive", "mc.list"), "utf8");
  expect(list).toContain(`${sha} evidence/old`);
  const bundle = list.trim().split(" ").at(-1) as string;
  expect(existsSync(bundle)).toBe(true);
  // the bundle holds the tip
  expect(git(clone, "bundle", "list-heads", bundle)).toContain(sha);
});

it("the stale sweep keeps a branch with an open PR, a young branch, and the protected names", async () => {
  const open = pushBranch("feature/1-open", 20);
  const young = pushBranch("feature/2-young", 3);
  const kept = pushBranch("keep/me", 30);
  const archived = pushBranch("archive/old", 30);
  const { gh, deletes } = fakeGh(
    {
      "feature/1-open": { sha: open, days: 20 },
      "feature/2-young": { sha: young, days: 3 },
      "keep/me": { sha: kept, days: 30 },
      "archive/old": { sha: archived, days: 30 },
    },
    ["feature/1-open"],
  );
  expect(await tidyWith(gh).sweepStale()).toEqual([]);
  expect(deletes).toEqual([]);
  expect(existsSync(join(dir, "branch-archive"))).toBe(false);
});

it("the stale sweep keeps a branch it could not archive", async () => {
  const sha = pushBranch("evidence/old", 9);
  // GitHub lists a tip the remote does not have, so the fetch fails
  const { gh, deletes } = fakeGh({ "evidence/missing": { sha, days: 9 } }, []);
  expect(await tidyWith(gh).sweepStale()).toEqual([]);
  expect(deletes).toEqual([]);
});
