import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEW_LOOP, type Run } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CcConfig } from "../src/config.ts";
import {
  createPublisher,
  gitIdentity,
  MC_MERGE_AUTHOR,
  MERGE_BRANCH_MOVED,
  MERGE_NOT_RUN_BRANCH,
  prDiffKey,
  UPDATE_MERGE_IN_PROGRESS,
  UPDATE_NO_WORKTREE,
  UPDATE_UP_TO_DATE,
} from "../src/engine/publish.ts";
import type { McToolsDeps } from "../src/mcp/tools.ts";
import { Store } from "../src/store.ts";
import { blockedHere } from "./sandbox-gaps.ts";

const installBlocked = await blockedHere("install");
const BRANCH = "feature/7-fix-the-thing";
const START = Date.parse("2026-10-21T10:00:00Z");

let dir: string;
let store: Store;
let clone: string;
let worktree: string;
let tip: string;
let mainSha: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const write = (root: string, path: string, text: string): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

const config = (): CcConfig =>
  ({
    operator: { id: "op", timezone: "Europe/London" },
    accounts: [],
    repos: [{ id: "mc", github: "o/mc", project: 1, statusMap: {}, autonomy: "merge" }],
    loops: [],
    poll: { usageMinutes: 30, githubSeconds: 60 },
    crew: {
      worktrees: join(dir, "worktrees"),
      maxSeats: 8,
      sessions: [
        {
          id: "s",
          repoId: "mc",
          checkout: clone,
          seats: [{ id: "guido-1", role: "GUIDO", accountId: "a", model: "haiku", area: [] }],
        },
      ],
    },
  }) as CcConfig;

const run = (over: Partial<Run> = {}): Run => ({
  id: "r1",
  agentId: "guido-1",
  repoId: "mc",
  seq: 1,
  startedAt: START,
  endedAt: null,
  status: "running",
  sessionId: null,
  model: null,
  branch: BRANCH,
  ticket: "mc#7",
  costUsd: null,
  tokens: null,
  transcriptPath: "",
  prs: [],
  summary: null,
  ...over,
});

const publisher = (now: () => number = () => START) =>
  createPublisher({
    config: config(),
    store,
    bus: { emit: () => {} } as never,
    inClone: (_c, fn) => fn(),
    gh: async () => ({ code: 0, stdout: "", stderr: "" }),
    dbPath: join(dir, "mc.sqlite"),
    knownSecrets: async () => [],
    checks: async () => [],
    now,
  } satisfies McToolsDeps);

/** Main moves with `edit`; the branch (in its own worktree) has one commit editing apps/a.ts. */
function setup(mainEdit: (root: string) => void): void {
  const origin = join(dir, "origin.git");
  clone = join(dir, "clone");
  worktree = join(dir, "wt");
  mkdirSync(clone, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git(clone, "init", "-q", "-b", "main");
  git(clone, "config", "user.name", "t");
  git(clone, "config", "user.email", "t@example.com");
  git(clone, "remote", "add", "origin", origin);
  write(clone, "apps/a.ts", "one\ntwo\nthree\n");
  write(clone, "docs/c.md", "doc\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "base");
  git(clone, "push", "-q", "origin", "main");
  git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(clone, "worktree", "add", "-q", "-b", BRANCH, worktree);
  write(worktree, "apps/a.ts", "one\nbranch\nthree\n");
  git(worktree, "commit", "-q", "-am", "branch change");
  tip = git(worktree, "rev-parse", "HEAD");
  mainEdit(clone);
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "main change");
  git(clone, "push", "-q", "origin", "main");
  mainSha = git(clone, "rev-parse", "HEAD");
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mc-update-")));
  store = new Store(join(dir, "mc.sqlite"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("prDiffKey", () => {
  const diff = (index: string, hunk: string, plus: string): string =>
    `diff --git a/x b/x\nindex ${index}\n--- a/x\n+++ b/x\n${hunk} ctx\n-old\n+${plus}\n`;

  it("ignores index lines and hunk numbers, but not the change", () => {
    const a = diff("1111..2222 100644", "@@ -1,3 +1,3 @@", "new");
    expect(prDiffKey(diff("3333..4444 100644", "@@ -10,3 +12,3 @@", "new"))).toBe(prDiffKey(a));
    expect(prDiffKey(diff("1111..2222 100644", "@@ -1,3 +1,3 @@", "other"))).not.toBe(prDiffKey(a));
  });
});

describe("worktreeChanges (real git)", () => {
  it("is [] for a clean worktree, and lists changed, staged and new files", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    expect(await publisher().worktreeChanges(run(), worktree)).toEqual([]);
    write(worktree, "apps/a.ts", "edited\n");
    write(worktree, "apps/new.ts", "new\n");
    git(worktree, "add", "apps/new.ts");
    write(worktree, "apps/deep/loose.ts", "loose\n");
    expect(((await publisher().worktreeChanges(run(), worktree)) as string[]).sort()).toEqual([
      "apps/a.ts",
      "apps/deep/loose.ts",
      "apps/new.ts",
    ]);
  });

  it("refuses a path that is not one of the clone's worktrees", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    const r = await publisher().worktreeChanges(run(), join(dir, "elsewhere"));
    expect(r).toMatchObject({ ok: false });
  });
});

describe("fastForward (real git)", () => {
  /** Someone else pushes a commit on top of the branch tip from another clone; its sha. */
  function outsidePush(edit?: (other: string) => void): string {
    git(worktree, "push", "-q", "origin", BRANCH);
    const other = join(dir, "other");
    git(dir, "clone", "-q", join(dir, "origin.git"), other);
    git(other, "config", "user.name", "o");
    git(other, "config", "user.email", "o@example.com");
    git(other, "checkout", "-q", BRANCH);
    write(other, "docs/c.md", "doc\nedited\n");
    edit?.(other);
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "doc edit");
    git(other, "push", "-q", "origin", BRANCH);
    return git(other, "rev-parse", "HEAD");
  }

  it("fetches the new commit and moves the run's own branch onto it", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const sha = outsidePush();
    expect(await publisher().fastForward(run(), worktree, sha)).toEqual({
      ok: true,
      commits: 1,
    });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(sha);
    expect(git(worktree, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
  });

  it("reports an install that the moved-in commits need but the hub refuses", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const sha = outsidePush((other) => {
      write(other, "package.json", '{"name":"sync-test","private":true}\n');
      write(other, "pnpm-lock.yaml", "garbage: [\n");
    });
    const r = await publisher().fastForward(run(), worktree, sha);
    expect(r).toMatchObject({ ok: true });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(sha);
    expect(r.ok && r.installNote).toContain("dependencies changed; install refused:");
  });

  it("leaves a branch that has diverged from the new commit as it is", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const sha = outsidePush();
    write(worktree, "apps/a.ts", "local\n");
    git(worktree, "commit", "-q", "-am", "local only");
    const before = git(worktree, "rev-parse", "HEAD");
    expect(await publisher().fastForward(run(), worktree, sha)).toMatchObject({ ok: false });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(before);
  });

  it("leaves another branch, or a detached HEAD, as it is", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const sha = outsidePush();
    git(worktree, "switch", "-q", "-c", "other-branch");
    const before = git(worktree, "rev-parse", "HEAD");
    expect(await publisher().fastForward(run(), worktree, sha)).toEqual({
      ok: false,
      text: MERGE_NOT_RUN_BRANCH,
      transient: false,
    });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(before);
    git(worktree, "switch", "-q", "--detach", "HEAD");
    expect(await publisher().fastForward(run(), worktree, sha)).toMatchObject({ ok: false });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("isDescendant (real git)", () => {
  /** A commit another clone pushed to origin on `branch`, started at `from`; its sha. */
  function pushedElsewhere(branch: string, from: string): string {
    git(worktree, "push", "-q", "origin", BRANCH);
    const other = join(dir, "other");
    git(dir, "clone", "-q", join(dir, "origin.git"), other);
    git(other, "config", "user.name", "o");
    git(other, "config", "user.email", "o@example.com");
    git(other, "checkout", "-q", "-B", branch, from);
    write(other, "docs/c.md", `doc\n${branch}\n`);
    git(other, "commit", "-q", "-am", "elsewhere");
    git(other, "push", "-q", "origin", branch);
    return git(other, "rev-parse", "HEAD");
  }
  const has = (sha: string): boolean => {
    try {
      git(clone, "cat-file", "-e", `${sha}^{commit}`);
      return true;
    } catch {
      return false;
    }
  };

  it("fetches a head the clone has not seen, then finds it on top of the push", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const head = pushedElsewhere(BRANCH, tip);
    expect(has(head)).toBe(false);
    expect(await publisher().isDescendant(run(), tip, head)).toBe(true);
    expect(has(head)).toBe(true);
  });

  it("is false for an unseen head that does not descend from the push", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const head = pushedElsewhere("unrelated", mainSha);
    expect(has(head)).toBe(false);
    expect(await publisher().isDescendant(run(), tip, head)).toBe(false);
  });
});

describe("isDescendant fetch retry (real git)", () => {
  it("asks again after a pause when the first fetch failed, and then follows the head", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const other = join(dir, "other2");
    git(dir, "clone", "-q", join(dir, "origin.git"), other);
    git(other, "config", "user.name", "o");
    git(other, "config", "user.email", "o@example.com");
    git(other, "checkout", "-q", "-B", "later", mainSha);
    write(other, "docs/c.md", "doc\nlater\n");
    git(other, "commit", "-q", "-am", "later");
    const head = git(other, "rev-parse", "HEAD");
    let t = START;
    const p = publisher(() => t);
    // not on origin yet: the fetch fails
    expect(await p.isDescendant(run(), mainSha, head)).toBe(false);
    git(other, "push", "-q", "origin", "later");
    // on origin now, but the pause after the failed fetch has not passed
    t += 1000;
    expect(await p.isDescendant(run(), mainSha, head)).toBe(false);
    // after the pause it is fetched and found
    t += 60_000;
    expect(await p.isDescendant(run(), mainSha, head)).toBe(true);
  });
});

describe("runEnded (real git)", () => {
  it("lets go of a failed fetch when the run ends, so a later one asks at once", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const other = join(dir, "other3");
    git(dir, "clone", "-q", join(dir, "origin.git"), other);
    git(other, "config", "user.name", "o");
    git(other, "config", "user.email", "o@example.com");
    git(other, "checkout", "-q", "-B", "later", mainSha);
    write(other, "docs/c.md", "doc\nlater\n");
    git(other, "commit", "-q", "-am", "later");
    const head = git(other, "rev-parse", "HEAD");
    const t = START;
    const p = publisher(() => t);
    expect(await p.isDescendant(run(), mainSha, head)).toBe(false);
    git(other, "push", "-q", "origin", "later");
    // inside the pause the failure is remembered; once the run has ended it is not
    expect(await p.isDescendant(run(), mainSha, head)).toBe(false);
    p.runEnded(run().id);
    expect(await p.isDescendant(run(), mainSha, head)).toBe(true);
  });
});

describe("updateBranch (real git)", () => {
  it("does not make a pointless merge when main contains the working branch tip", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    git(worktree, "reset", "--hard", "HEAD~1");
    const before = git(worktree, "rev-parse", "HEAD");
    const working = run({ loop: { ...NEW_LOOP } });
    store.upsertRun(working);
    expect(await publisher().mainTip(working)).toEqual({ ok: true, sha: mainSha });
    expect(await publisher().updateBranch(working, mainSha, worktree)).toMatchObject({
      ok: false,
      text: UPDATE_UP_TO_DATE,
    });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(before);
    expect(store.runCommits(working.id)).toEqual([]);
  });

  it("brings a branch with no commits of its own up to main when asked to (mc sync_main)", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    git(worktree, "reset", "--hard", "HEAD~1");
    const before = git(worktree, "rev-parse", "HEAD");
    const working = run({ loop: { ...NEW_LOOP } });
    store.upsertRun(working);
    const r = await publisher().updateBranch(working, mainSha, worktree, { behind: "merge" });
    expect(r).toMatchObject({ ok: true, kind: "merged", parent: before });
    const head = git(worktree, "rev-parse", "HEAD");
    expect(git(worktree, "rev-parse", "HEAD^{tree}")).toBe(
      git(worktree, "rev-parse", `${mainSha}^{tree}`),
    );
    expect(store.runCommits(working.id)).toContain(head);
    // at main already: nothing to do
    git(worktree, "reset", "--hard", mainSha);
    expect(
      await publisher().updateBranch(working, mainSha, worktree, { behind: "merge" }),
    ).toMatchObject({ ok: false, text: UPDATE_UP_TO_DATE });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(mainSha);
  });

  it.each(installBlocked ? ["unsafe", "failed"] : ["installed", "unsafe", "failed"])(
    "handles dependency changes after a recorded merge: %s",
    async (outcome) => {
      setup((root) => {
        write(root, "package.json", '{"name":"sync-test","private":true}\n');
        write(
          root,
          "pnpm-lock.yaml",
          outcome === "failed"
            ? "garbage: [\n"
            : "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n",
        );
      });
      if (outcome === "unsafe") {
        write(worktree, "nested/.npmrc", "unsafe=true\n");
        git(worktree, "add", "-A");
        git(worktree, "commit", "-qm", "branch install input");
      }
      store.upsertRun(run());
      const r = await publisher().updateBranch(run(), mainSha, worktree);
      expect(r).toMatchObject({ ok: true, kind: "merged" });
      if (!r.ok || r.kind !== "merged") throw new Error("expected merge");
      expect(store.runCommits(run().id)).toContain(r.sha);
      if (outcome === "installed") {
        expect(r.installNote).toBeUndefined();
        expect(existsSync(join(worktree, "node_modules"))).toBe(true);
      } else {
        expect(r.installNote).toContain("dependencies changed; install refused:");
        expect(r.installNote).toContain(
          outcome === "unsafe" ? "nested/.npmrc" : "pnpm install failed",
        );
      }
    },
  );

  it("a clean merge makes an engine commit with both parents, and records it", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    const r = await publisher().updateBranch(run(), mainSha, worktree);
    const sha = git(worktree, "rev-parse", "HEAD");
    expect(r).toEqual({ ok: true, kind: "merged", sha, parent: tip, prSame: true });
    expect(git(worktree, "rev-list", "--parents", "-n1", "HEAD").split(" ").slice(1)).toEqual([
      tip,
      mainSha,
    ]);
    // the clone's user.email wins over the hub's fallback
    expect(git(worktree, "log", "-1", "--format=%an|%cn|%ae|%s")).toBe(
      `${MC_MERGE_AUTHOR}|${MC_MERGE_AUTHOR}|t@example.com|Merge main into ${BRANCH}`,
    );
    expect(store.branchCommits("mc", BRANCH).has(sha)).toBe(true);
    expect(readFileSync(join(worktree, "docs/c.md"), "utf8")).toBe("doc\nmore\n");
  });

  it("a clean merge that changes the PR's diff is not prSame", async () => {
    setup((root) => write(root, "apps/a.ts", "one\nbranch\nthree\n"));
    store.upsertRun(run());
    const r = await publisher().updateBranch(run(), mainSha, worktree);
    expect(r).toMatchObject({ ok: true, kind: "merged", prSame: false });
  });

  it("a conflict stays in the worktree with its markers, and names the files", async () => {
    setup((root) => write(root, "apps/a.ts", "one\nmain\nthree\n"));
    store.upsertRun(run());
    const r = await publisher().updateBranch(run(), mainSha, worktree);
    expect(r).toEqual({ ok: true, kind: "conflict", files: ["apps/a.ts"] });
    expect(readFileSync(join(worktree, "apps/a.ts"), "utf8")).toContain("<<<<<<< ");
    expect(git(worktree, "rev-parse", "MERGE_HEAD")).toBe(mainSha);
    expect(git(worktree, "rev-parse", "HEAD")).toBe(tip);
    expect(store.branchCommits("mc", BRANCH).size).toBe(0);
  });

  it("the same conflict, asked again, is reported again", async () => {
    setup((root) => write(root, "apps/a.ts", "one\nmain\nthree\n"));
    store.upsertRun(run());
    await publisher().updateBranch(run(), mainSha, worktree);
    expect(await publisher().updateBranch(run(), mainSha, worktree)).toEqual({
      ok: true,
      kind: "conflict",
      files: ["apps/a.ts"],
    });
  });

  it("another merge in progress is refused", async () => {
    setup((root) => write(root, "apps/a.ts", "one\nmain\nthree\n"));
    store.upsertRun(run());
    await publisher().updateBranch(run(), mainSha, worktree);
    const other = git(clone, "rev-parse", "HEAD~1");
    expect(await publisher().updateBranch(run(), other, worktree)).toEqual({
      ok: false,
      text: UPDATE_MERGE_IN_PROGRESS,
      transient: false,
    });
  });

  it("a worktree with changes waits, and nothing is merged", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    write(worktree, "apps/new.ts", "seat's work\n");
    expect(await publisher().updateBranch(run(), mainSha, worktree)).toEqual({
      ok: true,
      kind: "wait",
    });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(tip);
    expect(existsSync(join(worktree, ".git"))).toBe(true);
    expect(store.branchCommits("mc", BRANCH).size).toBe(0);
  });

  it("a path that is not a worktree of the clone is refused", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    expect(await publisher().updateBranch(run(), mainSha, join(dir, "elsewhere"))).toEqual({
      ok: false,
      text: UPDATE_NO_WORKTREE,
      transient: false,
    });
  });

  it("a branch that is not the run's own is refused", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    const r = await publisher().updateBranch(run({ branch: "main" }), mainSha, worktree);
    expect(r).toMatchObject({ ok: false, transient: false });
  });

  it("a main tip only origin has (a merge made on GitHub) is fetched, then merged", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    const onOrigin = elsewhereOnMain((root) => write(root, "docs/d.md", "new\n"));
    store.upsertRun(run());
    const r = await publisher().updateBranch(run(), onOrigin, worktree);
    expect(r).toMatchObject({ ok: true, kind: "merged" });
    expect(git(worktree, "rev-list", "--parents", "-n1", "HEAD").split(" ").slice(1)).toEqual([
      tip,
      onOrigin,
    ]);
  });
});

/** Another clone moves origin's main with `edit` (a change, or its own commit), so the session clone lacks the new tip. */
function elsewhereOnMain(edit: (root: string) => void): string {
  const other = join(dir, "other");
  execFileSync("git", ["clone", "-q", join(dir, "origin.git"), other]);
  git(other, "config", "user.name", "t");
  git(other, "config", "user.email", "t@example.com");
  edit(other);
  git(other, "add", "-A");
  if (git(other, "status", "--porcelain") !== "") git(other, "commit", "-q", "-m", "elsewhere");
  git(other, "push", "-q", "origin", "main");
  return git(other, "rev-parse", "HEAD");
}

describe("deleteLocalBranch (real git)", () => {
  it("deletes a branch merged on origin by a merge commit the clone has not fetched", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    git(worktree, "push", "-q", "origin", BRANCH);
    git(clone, "worktree", "remove", "--force", worktree);
    const merged = elsewhereOnMain((root) => {
      git(root, "fetch", "-q", "origin", BRANCH);
      git(root, "merge", "-q", "--no-ff", "--no-edit", "FETCH_HEAD");
    });
    const r = run({ loop: { prNumber: 12, merging: { sha: merged, done: ["merge"] } } as never });
    expect(await publisher().deleteLocalBranch(r)).toEqual({ ok: true });
    expect(git(clone, "branch", "--list", BRANCH)).toBe("");
  });

  it("localBranchGone is false while the branch exists and true once it is deleted", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    git(clone, "worktree", "remove", "--force", worktree);
    expect(await publisher().localBranchGone(run({}))).toBe(false);
    git(clone, "branch", "-D", BRANCH);
    expect(await publisher().localBranchGone(run({}))).toBe(true);
  });
});

describe("a merged branch (real git)", () => {
  const merging = (sha: string) =>
    run({ loop: { prNumber: 12, merging: { sha, done: ["merge"] } } as never });
  /** The PR merges `sha` into origin's main, as GitHub does. */
  const prMerges = (sha: string): string =>
    elsewhereOnMain((root) => {
      git(root, "fetch", "-q", "origin", BRANCH);
      git(root, "merge", "-q", "--no-ff", "--no-edit", sha);
    });
  const remoteTip = (): string => git(clone, "ls-remote", "origin", `refs/heads/${BRANCH}`);

  it("never merges main into a branch whose head is already on main", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    git(worktree, "push", "-q", "origin", BRANCH);
    const merged = prMerges(tip);
    store.upsertRun(run());
    expect(await publisher().updateBranch(run(), merged, worktree)).toMatchObject({
      ok: false,
      transient: true,
    });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(tip);
  });

  it("deletes a branch with only a hub main merge past its merged head, locally and on origin", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    await publisher().updateBranch(run(), mainSha, worktree);
    git(worktree, "push", "-q", "origin", BRANCH);
    prMerges(tip);
    git(clone, "worktree", "remove", "--force", worktree);
    const r = merging(tip);
    expect(await publisher().deleteRemoteBranch(r, tip)).toEqual({ ok: true });
    expect(remoteTip()).toBe("");
    expect(await publisher().deleteLocalBranch(r)).toEqual({ ok: true });
    expect(git(clone, "branch", "--list", BRANCH)).toBe("");
  });

  it("keeps a branch with a seat commit after the merge", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    await publisher().updateBranch(run(), mainSha, worktree);
    write(worktree, "apps/late.ts", "late\n");
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "late work");
    git(worktree, "push", "-q", "origin", BRANCH);
    prMerges(tip);
    git(clone, "worktree", "remove", "--force", worktree);
    const r = merging(tip);
    expect(await publisher().deleteRemoteBranch(r, tip)).toMatchObject({
      ok: false,
      transient: false,
    });
    expect(remoteTip()).not.toBe("");
    expect(await publisher().deleteLocalBranch(r)).toMatchObject({ ok: false, transient: false });
    expect(git(clone, "branch", "--list", BRANCH)).not.toBe("");
  });

  it("keeps a branch whose hub merge sits on a head that is not on main", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    store.upsertRun(run());
    await publisher().updateBranch(run(), mainSha, worktree);
    git(worktree, "push", "-q", "origin", BRANCH);
    git(clone, "worktree", "remove", "--force", worktree);
    expect(await publisher().deleteRemoteBranch(merging(tip), tip)).toMatchObject({
      ok: false,
      transient: false,
    });
    expect(remoteTip()).not.toBe("");
  });

  /** Commits as the hub does, so only the part under test differs from a real hub merge. */
  const asHub = (cwd: string, ...args: string[]): void => {
    execFileSync("git", args, { cwd, env: { ...process.env, ...gitIdentity(MC_MERGE_AUTHOR) } });
  };
  const keptAfter = async (): Promise<void> => {
    git(worktree, "push", "-q", "origin", BRANCH);
    prMerges(tip);
    git(clone, "worktree", "remove", "--force", worktree);
    expect(await publisher().deleteRemoteBranch(merging(tip), tip)).toEqual({
      ok: false,
      text: MERGE_BRANCH_MOVED,
      transient: false,
    });
    expect(remoteTip()).not.toBe("");
  };

  it("keeps a branch whose hub-looking merge has the wrong subject", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    asHub(worktree, "merge", "-q", "--no-ff", "-m", "Merge something else", mainSha);
    await keptAfter();
  });

  it("keeps a branch whose hub-looking commit has one parent", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    write(worktree, "apps/late.ts", "late\n");
    git(worktree, "add", "-A");
    asHub(worktree, "commit", "-q", "-m", `Merge main into ${BRANCH}`);
    await keptAfter();
  });

  it("keeps a branch whose hub-looking merge has three parents", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    asHub(worktree, "merge", "-q", "--no-ff", "-m", `Merge main into ${BRANCH}`, mainSha);
    const octo = execFileSync(
      "git",
      [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD^1",
        "-p",
        "HEAD^2",
        "-p",
        git(worktree, "rev-parse", `${mainSha}~1`),
        "-m",
        `Merge main into ${BRANCH}`,
      ],
      { cwd: worktree, env: { ...process.env, ...gitIdentity(MC_MERGE_AUTHOR) } },
    )
      .toString()
      .trim();
    git(worktree, "reset", "-q", "--hard", octo);
    await keptAfter();
  });

  it("keeps a branch whose hub-looking merge carries an edit that is not the merge", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    git(worktree, "merge", "-q", "--no-ff", "--no-commit", mainSha);
    write(worktree, "apps/smuggled.ts", "not on main\n");
    git(worktree, "add", "-A");
    asHub(worktree, "commit", "-q", "-m", `Merge main into ${BRANCH}`);
    await keptAfter();
  });

  it("keeps a branch whose extra merge is not the hub's", async () => {
    setup((root) => write(root, "docs/c.md", "doc\nmore\n"));
    git(worktree, "merge", "-q", "--no-ff", "-m", `Merge main into ${BRANCH}`, mainSha);
    git(worktree, "push", "-q", "origin", BRANCH);
    prMerges(tip);
    git(clone, "worktree", "remove", "--force", worktree);
    expect(await publisher().deleteRemoteBranch(merging(tip), tip)).toMatchObject({
      ok: false,
      transient: false,
    });
  });
});
