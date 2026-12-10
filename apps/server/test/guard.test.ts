import "./temp-home.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_REPO_RULES,
  FLIGHT_RUNAWAY,
  GUARD_BODY_LIMIT,
  GUARD_CHECK_PATH,
  GUARD_COMMAND_MAX,
  GUARD_HITS_LIMIT,
  GUARD_HOOK_TIMEOUT_S,
  GUARD_PERMISSION_REFUSED_TEXT,
  GUARD_RULES,
  GUARD_TOO_LONG_TEXT,
  GUARD_UNREACHABLE_TEXT,
  type GuardHitsView,
  gitInsteadText,
  guardAckKey,
  guardDenyOutput,
  guardPermissionOutput,
  HOOK_DEADLINE_MS,
  HOOK_RETRY_ENV,
  HOOK_RETRY_MS,
  LOCK_WAIT_MS,
  lockBusyText,
  MC_TOOLS,
  MCP_PATH,
  PERMISSION_REQUEST_ID,
  TEST_LOCK_UNAVAILABLE_TEXT,
} from "@mc/core";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppDeps, buildApp, crewGuardDeps } from "../src/api.ts";
import { ChangeBus, type Topic } from "../src/bus.ts";
import type { CcConfig } from "../src/config.ts";
import { runawayTrip } from "../src/flight/runaway.ts";
import { grantApproval } from "../src/flight-approvals.ts";
import { type CheckRecorder, lockedCheck } from "../src/guard/check-runs.ts";
import { HOOK_ENTRY, hookMain } from "../src/guard/hook.ts";
import { lockChanged, TestLock } from "../src/guard/lock.ts";
import { RunTokens } from "../src/mcp/tokens.ts";
import { Store } from "../src/store.ts";

const HUB_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HOOK_CLI = join(HUB_ROOT, HOOK_ENTRY);
const URL_OK = "http://127.0.0.1:7420/api/guard/check";
const DENY_UNREACHABLE = guardDenyOutput(GUARD_UNREACHABLE_TEXT);

/** Lets pending I/O and promise callbacks run until `cond` holds (a bounded number of turns). */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

describe("constants", () => {
  it("derive from the largest hook timeout the spike saw honoured (660 s)", () => {
    expect(LOCK_WAIT_MS).toBe(600_000);
    expect(GUARD_HOOK_TIMEOUT_S).toBe(630);
    expect(HOOK_DEADLINE_MS).toBe(620_000);
    expect(GUARD_BODY_LIMIT).toBe(64 * 1024);
  });

  it("keeps the hook's retry window for a restarting hub below its deadline", () => {
    expect(HOOK_RETRY_MS).toBe(60_000);
    expect(HOOK_RETRY_MS).toBeLessThan(HOOK_DEADLINE_MS);
  });
});

describe("TestLock", () => {
  let lock: TestLock;
  let clock: number;
  const live = () => new AbortController().signal;
  beforeEach(() => {
    clock = 1000;
    lock = new TestLock({ now: () => clock });
  });

  describe("stored holds", () => {
    let dir: string;
    let store: Store;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "mc-lock-"));
      store = new Store(join(dir, "mc.sqlite"));
      lock = new TestLock({ now: () => clock, holds: store });
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("keeps queue time and closes holds using the lock clock", async () => {
      await lock.acquire({ runId: "A", toolUseId: "a" }, "guido-1", "test", 300000, live());
      const waiting = lock.acquire(
        { runId: "B", toolUseId: "b" },
        "guido-2",
        "test",
        300000,
        live(),
      );
      clock += 120000;
      lock.releaseRun("A");
      expect(await waiting).toBe(true);
      expect(store.lockRuns(0)).toEqual([
        expect.objectContaining({ runId: "B", queuedAt: 1000, startedAt: 121000, endedAt: null }),
        expect.objectContaining({ runId: "A", endedAt: 121000, outcome: "freed" }),
      ]);
      clock += 3000;
      lock.release({ runId: "B", toolUseId: "b" });
      expect(store.lockRuns(0)[0]).toMatchObject({ endedAt: 124000, outcome: "done" });
    });

    it("stores each held call and deletes it when released", async () => {
      await lock.acquire({ runId: "A", toolUseId: "a1" }, "guido-1", "pnpm -s test", 1000, live());
      await lock.acquire({ runId: "A", toolUseId: "a2" }, "guido-1", "pnpm -s test", 1000, live());
      expect(store.lockHolds()).toEqual([
        { runId: "A", toolUseId: "a1", seatId: "guido-1", command: "pnpm -s test", since: 1000 },
        { runId: "A", toolUseId: "a2", seatId: "guido-1", command: "pnpm -s test", since: 1000 },
      ]);
      lock.release({ runId: "A", toolUseId: "a1" });
      expect(store.lockHolds()).toHaveLength(1);
      const b = lock.acquire(
        { runId: "B", toolUseId: "b1" },
        "guido-2",
        "pnpm -s test",
        1000,
        live(),
      );
      lock.releaseRun("A");
      expect(await b).toBe(true);
      expect(store.lockHolds().map((r) => `${r.runId}/${r.toolUseId}`)).toEqual(["B/b1"]);
      lock.release({ runId: "B", toolUseId: "b1" });
      expect(store.lockHolds()).toEqual([]);
    });

    it("stores the waiting calls granted together with the next holder", async () => {
      await lock.acquire({ runId: "A", toolUseId: "a1" }, "guido-1", "pnpm -s test", 1000, live());
      const wait = (toolUseId: string) =>
        lock.acquire({ runId: "B", toolUseId }, "guido-2", "pnpm -s test", 1000, live());
      const b1 = wait("b1");
      const b2 = wait("b2");
      lock.releaseRun("A");
      expect(await b1).toBe(true);
      expect(await b2).toBe(true);
      expect(store.lockHolds().map((r) => `${r.runId}/${r.toolUseId}`)).toEqual(["B/b1", "B/b2"]);
    });

    it("restores stored holds: the earliest run holds, and others' rows go", async () => {
      const row = (runId: string, toolUseId: string, since: number) => ({
        runId,
        toolUseId,
        seatId: `s-${runId}`,
        command: "pnpm -s test",
        since,
      });
      store.addLockHold(row("A", "a1", 5));
      store.addLockHold(row("A", "a2", 6));
      store.addLockHold(row("C", "c1", 9));
      lock.restore(store.lockHolds());
      expect(lock.state().holder).toEqual({
        runId: "A",
        seatId: "s-A",
        command: "pnpm -s test",
        since: 5,
      });
      expect(store.lockHolds().map((r) => r.runId)).toEqual(["A", "A"]);
      lock.release({ runId: "A", toolUseId: "a1" });
      expect(lock.state().holder).not.toBeNull();
      lock.release({ runId: "A", toolUseId: "a2" });
      expect(lock.state().holder).toBeNull();
    });

    it("does not grant a lock whose hold cannot be stored, and stays free", async () => {
      vi.spyOn(store, "addLockHold").mockImplementation(() => {
        throw new Error("disk full");
      });
      const key = { runId: "A", toolUseId: "a1" };
      await expect(lock.acquire(key, "s-A", "pnpm -s test", 1000, live())).rejects.toThrow(
        "could not record your hold",
      );
      expect(lock.state().holder).toBeNull();
      vi.restoreAllMocks();
      expect(await lock.acquire(key, "s-A", "pnpm -s test", 1000, live())).toBe(true);
    });

    it("restores a pinned hold as pinned: only releaseRun frees it", async () => {
      const key = { runId: "A", toolUseId: "a1" };
      await lock.acquire(key, "s-A", "pnpm -s test", 1000, live());
      lock.pin(key);
      const next = new TestLock({ now: () => 6000, holds: store });
      next.restore(store.lockHolds());
      expect(next.state().holder?.runId).toBe("A");
      next.release(key);
      expect(next.state().holder?.runId).toBe("A");
      next.releaseRun("A");
      expect(next.state().holder).toBeNull();
    });
  });

  it("grants a free lock and reports the holder", async () => {
    expect(lock.state()).toEqual({ holder: null, waiting: [] });
    expect(
      await lock.acquire({ runId: "A", toolUseId: "a1" }, "guido-1", "pnpm -s test", 1000, live()),
    ).toBe(true);
    expect(lock.state()).toEqual({
      holder: { runId: "A", seatId: "guido-1", command: "pnpm -s test", since: 1000 },
      waiting: [],
    });
  });

  it("tells onChange when the holder or the queue changes", async () => {
    let n = 0;
    lock = new TestLock({ now: () => clock, onChange: () => void n++ });
    await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, live());
    expect(n).toBe(1);
    const b = lock.acquire({ runId: "B", toolUseId: "b1" }, "s-b", "pnpm -s test", 60_000, live());
    expect(n).toBe(2);
    lock.release({ runId: "A", toolUseId: "a1" });
    expect(await b).toBe(true);
    expect(n).toBe(3);
    lock.release({ runId: "B", toolUseId: "nope" }); // not a held call: nothing changed
    expect(n).toBe(3);
    lock.releaseRun("B");
    expect(n).toBe(4);
    lock.releaseRun("B");
    expect(n).toBe(4);
    const ac = new AbortController();
    await lock.acquire({ runId: "C", toolUseId: "c1" }, "s-c", "x", 1000, live());
    n = 0;
    void lock.acquire({ runId: "D", toolUseId: "d1" }, "s-d", "x", 60_000, ac.signal);
    ac.abort();
    expect(n).toBe(2);
  });

  it("a queue change tells guard, attention and agents", async () => {
    const bus = new ChangeBus();
    const seen: Topic[] = [];
    bus.subscribe((t) => void seen.push(t));
    lock = new TestLock({ now: () => clock, onChange: lockChanged(bus) });
    await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "x", 1000, live());
    seen.length = 0;
    void lock.acquire({ runId: "B", toolUseId: "b1" }, "s-b", "x", 60_000, live());
    expect(seen.sort()).toEqual(["agents", "attention", "guard"]);
  });

  it("is FIFO across runs", async () => {
    await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, live());
    clock = 2000;
    const b = lock.acquire({ runId: "B", toolUseId: "b1" }, "s-b", "pnpm -s test", 60_000, live());
    clock = 3000;
    const c = lock.acquire({ runId: "C", toolUseId: "c1" }, "s-c", "pnpm -s test", 60_000, live());
    expect(lock.state().waiting).toEqual([
      { runId: "B", seatId: "s-b", command: "pnpm -s test", since: 2000 },
      { runId: "C", seatId: "s-c", command: "pnpm -s test", since: 3000 },
    ]);
    clock = 4000;
    lock.release({ runId: "A", toolUseId: "a1" });
    expect(await b).toBe(true);
    expect(lock.state().holder).toMatchObject({ runId: "B", since: 4000 });
    lock.release({ runId: "B", toolUseId: "b1" });
    expect(await c).toBe(true);
    expect(lock.state()).toMatchObject({ holder: { runId: "C" }, waiting: [] });
    lock.release({ runId: "C", toolUseId: "c1" });
    expect(lock.state().holder).toBeNull();
  });

  it("lets the holder's run re-enter, ahead of waiters; only the matching tool_use_id releases", async () => {
    await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, live());
    const b = lock.acquire({ runId: "B", toolUseId: "b1" }, "s-b", "pnpm -s test", 60_000, live());
    expect(
      await lock.acquire({ runId: "A", toolUseId: "a2" }, "s-a", "pnpm -s test", 1000, live()),
    ).toBe(true);
    lock.release({ runId: "A", toolUseId: "a-other" }); // a parallel Bash call that held nothing
    lock.release({ runId: "B", toolUseId: "a1" }); // the right id, another run
    expect(lock.state().holder).toMatchObject({ runId: "A" });
    lock.release({ runId: "A", toolUseId: "a1" });
    expect(lock.state().holder).toMatchObject({ runId: "A" }); // a2 still runs
    lock.release({ runId: "A", toolUseId: "a2" });
    expect(await b).toBe(true);
    expect(lock.state().holder).toMatchObject({ runId: "B" });
  });

  it("answers false after waitMs and drops the waiter", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, live());
      const b = lock.acquire({ runId: "B", toolUseId: "b1" }, "s-b", "pnpm -s test", 5000, live());
      vi.advanceTimersByTime(4999);
      expect(lock.state().waiting).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(await b).toBe(false);
      expect(lock.state().waiting).toEqual([]);
      lock.release({ runId: "A", toolUseId: "a1" });
      expect(lock.state().holder).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an aborted waiter, so the next grant passes it by", async () => {
    await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, live());
    const hungUp = new AbortController();
    const b = lock.acquire(
      { runId: "B", toolUseId: "b1" },
      "s-b",
      "pnpm -s test",
      60_000,
      hungUp.signal,
    );
    const c = lock.acquire({ runId: "C", toolUseId: "c1" }, "s-c", "pnpm -s test", 60_000, live());
    hungUp.abort();
    expect(await b).toBe(false);
    expect(lock.state().waiting.map((w) => w.runId)).toEqual(["C"]);
    lock.release({ runId: "A", toolUseId: "a1" });
    expect(await c).toBe(true);
    expect(lock.state().holder).toMatchObject({ runId: "C" });
  });

  it("never grants to a waiter whose signal is already aborted", async () => {
    const gone = new AbortController();
    gone.abort();
    expect(
      await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, gone.signal),
    ).toBe(false);
    expect(lock.state()).toEqual({ holder: null, waiting: [] });
  });

  it("releaseRun frees the run's hold and drops its queue", async () => {
    await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, live());
    const b1 = lock.acquire({ runId: "B", toolUseId: "b1" }, "s-b", "pnpm -s test", 60_000, live());
    const c = lock.acquire({ runId: "C", toolUseId: "c1" }, "s-c", "pnpm -s test", 60_000, live());
    const b2 = lock.acquire({ runId: "B", toolUseId: "b2" }, "s-b", "pnpm -s test", 60_000, live());
    lock.releaseRun("B");
    expect(await b1).toBe(false);
    expect(await b2).toBe(false);
    expect(lock.state().waiting.map((w) => w.runId)).toEqual(["C"]);
    lock.releaseRun("A");
    expect(await c).toBe(true);
    lock.releaseRun("C");
    expect(lock.state()).toEqual({ holder: null, waiting: [] });
  });

  it("grants a run's other queued calls along with it", async () => {
    await lock.acquire({ runId: "A", toolUseId: "a1" }, "s-a", "pnpm -s test", 1000, live());
    const b1 = lock.acquire({ runId: "B", toolUseId: "b1" }, "s-b", "pnpm -s test", 60_000, live());
    const c = lock.acquire({ runId: "C", toolUseId: "c1" }, "s-c", "pnpm -s test", 60_000, live());
    const b2 = lock.acquire({ runId: "B", toolUseId: "b2" }, "s-b", "pnpm -s test", 60_000, live());
    lock.release({ runId: "A", toolUseId: "a1" });
    expect(await b1).toBe(true);
    expect(await b2).toBe(true);
    expect(lock.state().waiting.map((w) => w.runId)).toEqual(["C"]);
    lock.release({ runId: "B", toolUseId: "b1" });
    lock.release({ runId: "B", toolUseId: "b2" });
    expect(await c).toBe(true);
  });
});

describe("POST /api/guard/check", () => {
  let dir: string;
  let store: Store;
  let tokens: RunTokens;
  let lock: TestLock;
  let app: FastifyInstance;
  let tokA: string;
  let tokB: string;
  let tokR: string;
  let topics: Topic[];
  let raws: Map<string, ServerResponse>;
  let reqs: Map<string, IncomingMessage>;
  const NOW = Date.parse("2026-10-20T12:00:00Z");
  const DAY = 24 * 3600e3;

  const config = (): CcConfig => ({
    operator: { id: "operator", timezone: "Europe/London" },
    accounts: [],
    repos: [
      {
        id: "dev",
        github: "o/dev",
        project: 1,
        statusMap: {},
        fullSuite: ["pnpm -s test"],
        autonomy: "draft",
      },
    ],
    loops: [],
    poll: { usageMinutes: 30, githubSeconds: 60 },
    crew: {
      worktrees: join(dir, "crew"),
      maxSeats: 4,
      sessions: [
        {
          id: "s1",
          repoId: "dev",
          checkout: join(dir, "clone"),
          seats: [
            { id: "guido-1", role: "GUIDO", accountId: "a", model: "haiku", area: [] },
            { id: "guido-2", role: "GUIDO", accountId: "a", model: "haiku", area: [] },
            { id: "retro-1", role: "RETRO", accountId: "a", model: "haiku", area: [] },
          ],
        },
      ],
    },
  });

  const build = async (
    over: Partial<AppDeps> = {},
    before: (a: FastifyInstance) => void = () => {},
  ) => {
    const bus = new ChangeBus();
    bus.subscribe((t) => void topics.push(t));
    const modes: Record<string, "writer" | "read-only"> = {
      "guido-1": "writer",
      "guido-2": "writer",
      "retro-1": "read-only",
    };
    const a = buildApp({
      config: config(),
      store,
      bus,
      now: () => NOW,
      tokens,
      lock,
      seatMode: (id) => modes[id] ?? "read-only",
      ...over,
    });
    // the reply each hook request gets, by tool_use_id, so a test can hang the hook up
    a.addHook("preHandler", async (req, reply) => {
      const id = (req.body as { tool_use_id?: unknown } | undefined)?.tool_use_id;
      if (req.url === "/api/guard/check" && typeof id === "string") {
        raws.set(id, reply.raw);
        reqs.set(id, req.raw);
      }
    });
    before(a);
    await a.ready();
    return a;
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "mc-guard-"));
    store = new Store(join(dir, "mc.sqlite"));
    tokens = new RunTokens();
    tokA = tokens.issue("guido-1", "run-a");
    tokB = tokens.issue("guido-2", "run-b");
    tokR = tokens.issue("retro-1", "run-r");
    lock = new TestLock({ now: () => NOW });
    topics = [];
    raws = new Map();
    reqs = new Map();
    app = await build();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const check = (tok: string | null, body: unknown, a: FastifyInstance = app, raw?: string) =>
    a.inject({
      method: "POST",
      url: "/api/guard/check",
      headers: {
        "content-type": "application/json",
        ...(tok === null ? {} : { authorization: `Bearer ${tok}` }),
      },
      payload: raw ?? JSON.stringify(body),
    });
  const pre = (id: string, tool: string, input: Record<string, unknown>) => ({
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_use_id: id,
    tool_input: input,
  });
  const bash = (id: string, command: string) => pre(id, "Bash", { command });
  const post = (id: string, event = "PostToolUse") => ({
    hook_event_name: event,
    tool_name: "Bash",
    tool_use_id: id,
  });
  const reason = (body: string) =>
    (JSON.parse(body) as { hookSpecificOutput: { permissionDecisionReason: string } })
      .hookSpecificOutput.permissionDecisionReason;

  describe("FLIGHT's full profile (#1214)", () => {
    let tokF: string;
    let flight: FastifyInstance;
    beforeEach(async () => {
      tokF = tokens.issue("flight-1", "run-f");
      const cfg = config();
      cfg.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "a",
        model: "haiku",
        area: [],
      });
      flight = await build({ config: cfg });
    });
    afterEach(async () => {
      await flight.close();
    });
    const shell = () => store.flightDecisions(0, 50).filter((d) => d.kind === "shell");
    const complete = async (id: string, command: string, exit = 0) => {
      const before = await check(tokF, { ...bash(id, command), cwd: "/repo" }, flight);
      if (before.body === "{}")
        await check(
          tokF,
          {
            ...post(id, exit === 0 ? "PostToolUse" : "PostToolUseFailure"),
            tool_input: { command },
            cwd: "/repo",
            exit_code: exit,
          },
          flight,
        );
      return before;
    };
    const grant = (rule: "merge-push" | "repo-rules", scope: string) =>
      grantApproval(store, { rule, scope, until: NOW + 60_000, reason: "controller said so" }, NOW);

    it("checks the actual Git branch and only protects CLAUDE.md's Mission Control section", async () => {
      const repo = join(dir, "flight-repo");
      execFileSync("git", ["init", "--initial-branch=feature/work", repo]);
      const command = "git commit -m example";
      expect((await check(tokF, { ...bash("branch1", command), cwd: repo }, flight)).body).toBe(
        "{}",
      );
      execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: repo });
      expect(
        reason((await check(tokF, { ...bash("branch2", command), cwd: repo }, flight)).body),
      ).toContain("main");
      const path = join(repo, "CLAUDE.md");
      writeFileSync(
        path,
        "# Guidance\nKeep it clear.\n\n## Mission Control\n```yaml\nmc:\n  needs: [size]\n```\n",
      );
      expect(
        (
          await check(
            tokF,
            pre("prose", "Edit", {
              file_path: path,
              old_string: "Keep it clear.",
              new_string: "Keep it concise.",
            }),
            flight,
          )
        ).body,
      ).toBe("{}");
      expect(
        reason(
          (
            await check(
              tokF,
              pre("floor", "Edit", {
                file_path: path,
                old_string: "needs: [size]",
                new_string: "needs: []",
              }),
              flight,
            )
          ).body,
        ),
      ).toContain("Mission Control");
    });

    it("lets FLIGHT's shell write and records each write as a shell decision", async () => {
      expect((await check(tokF, bash("f1", "gh pr close 12"), flight)).body).toBe("{}");
      expect(shell()).toEqual([]);
      await check(
        tokF,
        { ...post("f1"), tool_input: { command: "gh pr close 12" }, cwd: "/repo", exit_code: 0 },
        flight,
      );
      expect((await check(tokF, bash("f2", "gh pr view 12"), flight)).body).toBe("{}");
      expect(shell()).toEqual([
        expect.objectContaining({
          about: "gh pr close 12",
          seatId: "flight-1",
          targetRunId: "run-f",
          decision: "Shell completed; exit 0; cwd /repo",
        }),
      ]);
    });

    it("records one shell decision when the same post-tool hook arrives twice at once", async () => {
      let release: (secrets: string[]) => void = () => {};
      const gate = new Promise<string[]>((resolve) => {
        release = resolve;
      });
      const cfg = config();
      cfg.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "a",
        model: "haiku",
        area: [],
      });
      let secretReads = 0;
      const held = await build({
        config: cfg,
        knownSecrets: () => {
          secretReads += 1;
          return gate;
        },
      });
      try {
        const body = {
          ...post("twice"),
          tool_input: { command: "gh pr close 12" },
          cwd: "/repo",
          exit_code: 0,
        };
        const both = Promise.all([check(tokF, body, held), check(tokF, body, held)]);
        await vi.waitFor(() => expect(secretReads).toBeGreaterThan(0));
        release([]);
        await both;
        expect(secretReads).toBe(1);
        expect(shell()).toHaveLength(1);
        expect(store.getSetting("flight-shell-audit:run-f:twice")).toBe("recorded");
      } finally {
        await held.close();
      }
    });

    it("counts shell writes toward the runaway breaker, and holds them once it trips", async () => {
      for (let i = 0; i < FLIGHT_RUNAWAY.sameActionLimit; i++)
        expect((await complete(`r${i}`, "gh pr close 12")).body).toBe("{}");
      expect(runawayTrip(store)).not.toBeNull();
      const held = await check(tokF, bash("r-next", "gh pr close 13"), flight);
      expect(reason(held.body)).toContain("runaway breaker");
      // a read still runs
      expect((await check(tokF, bash("r-read", "git status"), flight)).body).toBe("{}");
    });

    it.each([
      "git fetch origin",
      'sqlite3 -readonly mc.sqlite "select 1"',
      "find . -name x",
      "gh -R o/r pr view 12",
      'sqlite3 -readonly mc.sqlite "select id from runs where started_at > 0"',
      "gh pr list --json number --jq '.[] | select(.number > 5)'",
      "gh search issues stuck",
      "gh project item-list 1 --owner o",
    ])("does not count %s toward the breaker", async (cmd) => {
      for (let i = 0; i < FLIGHT_RUNAWAY.sameActionLimit; i++)
        await check(tokF, bash(`q${i}`, cmd), flight);
      expect(runawayTrip(store)).toBeNull();
    });

    it("does not count a quoted > inside a shell wrapper", async () => {
      for (let i = 0; i < FLIGHT_RUNAWAY.sameActionLimit; i++)
        await check(tokF, bash(`j${i}`, `bash -c "jq '.a > 1' f"`), flight);
      expect(runawayTrip(store)).toBeNull();
    });

    it.each([
      "bash -c 'echo x > f'",
      "eval 'echo x > f'",
      "bash -c 'echo x | tee f'",
      "cp input /outside/file",
      "mv /outside/source inside",
      "rm /outside/file",
      "touch /outside/file",
      "sed -i s/a/b/ /outside/file",
      "sort -o /outside/file input",
      "curl -o /outside/file https://example.test",
    ])("counts %s toward the breaker, and a tripped breaker refuses it", async (cmd) => {
      for (let i = 0; i < FLIGHT_RUNAWAY.sameActionLimit; i++) await complete(`w${i}`, cmd);
      expect(shell()).toHaveLength(FLIGHT_RUNAWAY.sameActionLimit);
      expect(runawayTrip(store)).not.toBeNull();
      expect(reason((await check(tokF, bash("w-next", cmd), flight)).body)).toContain(
        "runaway breaker",
      );
    });

    it("does not count a read toward the breaker", async () => {
      for (let i = 0; i < 8; i++) await check(tokF, bash(`g${i}`, "gh pr view 12"), flight);
      expect(runawayTrip(store)).toBeNull();
    });

    it("redacts a secret from the recorded command", async () => {
      const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
      await complete("f1", `curl -X POST -H "Authorization: Bearer ${token}" http://h`);
      expect(shell()).toHaveLength(1);
      expect(JSON.stringify(shell())).not.toContain(token);
    });

    it("refuses the repo's rules, names the rule, and leaves a guard hit", async () => {
      const r = await check(tokF, bash("f1", "git push origin main"), flight);
      expect(reason(r.body)).toContain(GUARD_RULES["merge-push"]);
      expect(store.guardHits(0).map((h) => h.rule)).toEqual(["merge-push"]);
      expect(shell()).toEqual([]);
    });

    it("lets one matching call through on a recorded approval, then refuses again", async () => {
      const command = "git push origin main";
      grant("merge-push", command);
      expect((await check(tokF, bash("f1", command), flight)).body).toBe("{}");
      expect(store.flightDecisions(0, 50).find((d) => d.kind === "approval")).toMatchObject({
        basis: "controller said so",
        seatId: "flight-1",
      });
      expect(reason((await check(tokF, bash("f2", command), flight)).body)).toContain(
        GUARD_RULES["merge-push"],
      );
    });

    it("takes a repo-rules approval for a file path, and not for another", async () => {
      const file = "/w/.github/workflows/ci.yml";
      grant("repo-rules", file);
      const other = await check(
        tokF,
        pre("f1", "Write", { file_path: "/w/.github/CODEOWNERS" }),
        flight,
      );
      expect(reason(other.body)).toContain(GUARD_RULES["repo-rules"]);
      expect((await check(tokF, pre("f2", "Write", { file_path: file }), flight)).body).toBe("{}");
    });

    describe("always_ask tickets and the board", () => {
      let ask: FastifyInstance;
      beforeEach(async () => {
        const cfg = config();
        cfg.crew?.sessions[0]?.seats.push({
          id: "flight-1",
          role: "FLIGHT",
          accountId: "a",
          model: "haiku",
          area: [],
        });
        const item = (n: number, labels: string[]) => ({
          repoId: "dev",
          issueNumber: n,
          title: `T${n}`,
          status: "Ready",
          state: "planned",
          labels,
          priority: null,
          updatedAt: NOW,
          url: "u",
          stage: null,
          owner: null,
          parent: null,
          subIssues: null,
          blockedBy: [],
          milestone: null,
          size: null,
          closed: false,
          prioritySource: null,
          createdAt: NOW,
          itemId: `I${n}`,
          projectId: "P1",
        });
        store.replaceBoard("dev", [item(7, ["approval:x"]), item(8, [])] as never);
        ask = await build({
          config: cfg,
          repoRules: async () => ({ ...DEFAULT_REPO_RULES, alwaysAsk: ["approval:*"] }),
        });
      });
      afterEach(async () => {
        await ask.close();
      });

      it("refuses an edit or close of an always_ask ticket, and allows an ordinary one", async () => {
        for (const [i, command] of [
          "gh issue edit 7 --add-label x",
          "gh issue close 7",
          "gh issue view 8 && gh issue close 7",
          "gh issue close -c done 7",
          "gh api -X PATCH repos/o/r/issues/7 -f state=closed",
          "gh -R o/r issue close 7",
          "gh issue edit -R o/r 7 --add-label x",
          "gh issue edit 8 7 --add-label x",
        ].entries()) {
          const r = await check(tokF, bash(`a${i}`, command), ask);
          expect(reason(r.body)).toContain("always_ask");
        }
        expect((await check(tokF, bash("ok", "gh issue edit 8 --add-label x"), ask)).body).toBe(
          "{}",
        );
        expect((await check(tokF, bash("rd", "gh issue view 7"), ask)).body).toBe("{}");
      });

      it("allows controller shell commands without a per-command allowlist", async () => {
        const r = await check(tokF, bash("u1", "gh issue edit --add-label x"), ask);
        expect(r.body).toBe("{}");
      });

      it("allows controller project writes through the shell", async () => {
        const r = await check(tokF, bash("p1", "gh project item-edit --id X --field-id Y"), ask);
        expect(r.body).toBe("{}");
      });

      it("refuses a ticket edit when the repo's rules cannot be read", async () => {
        // `flight` was built with no rules reader
        const r = await check(tokF, bash("b1", "gh issue edit 8 --add-label x"), flight);
        expect(reason(r.body)).toContain("could not be read");
      });
    });

    it("allows reading the controller credential file without an approval", async () => {
      expect((await check(tokF, bash("f1", "cat /data/operator-token"), flight)).body).toBe("{}");
    });

    it("keeps a writer seat sandboxed and its denials unchanged, approval or not", async () => {
      grant("merge-push", "git push origin main");
      const r = await check(tokA, bash("w1", "git push origin main"));
      expect(reason(r.body)).toContain(GUARD_RULES["git-write"]);
      expect(reason((await check(tokA, bash("w2", "gh pr close 1"))).body)).toContain(
        GUARD_RULES["gh-cli"],
      );
      expect(shell()).toEqual([]);
    });
  });

  it("confines git paths using the authenticated seat's worktree", async () => {
    execFileSync("git", ["init", "-q", dir]);
    store.setSeatSession({
      seatId: "guido-1",
      runId: null,
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: dir,
      updatedAt: NOW,
    });
    const refused = await check(tokA, bash("outside", "git -C .. log"));
    expect(reason(refused.body)).toBe(
      `${GUARD_RULES["git-env"]}: git directory outside worktree. ${gitInsteadText("log")}`,
    );
    expect(store.guardHits(0).map((h) => h.command)).toEqual(["git -C .. log"]);
    // a restricted seat's Read stops at its worktree too, so the text must not send it there
    expect(reason(refused.body)).not.toMatch(/\bRead\b/);
    expect((await check(tokA, bash("inside", "git -C . log --oneline -3"))).body).toBe("{}");
  });

  // #2606: seats prefix reads with a cd to where they already are, then pipe or chain
  it("allows git after a cd that stays in the seat's worktree", async () => {
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(join(dir, "sub"));
    store.setSeatSession({
      seatId: "guido-1",
      runId: null,
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: dir,
      updatedAt: NOW,
    });
    const run = async (command: string) =>
      (await check(tokA, { ...bash("t", command), cwd: dir })).body;
    for (const command of [
      `cd ${dir} && git log --oneline | head -5`,
      `cd ${dir} && git status && git diff --stat`,
      `cd ${dir}; git status; git log -1`,
      `cd . && git status\ngit log -1`,
      `cd ${dir} || exit 1; git status`,
      "cd sub && git log --oneline | head -5",
      "cd sub && git status 2>&1 && git log -1 | wc -l",
    ])
      expect(await run(command), command).toBe("{}");
    for (const command of [
      "cd .. && git log | head",
      `cd ${dir}/.. ; git status`,
      `cd ${dir}/sub/.. ; git status`,
      // a cd that may fail, or runs in a subshell, leaves git's directory unknown
      "cd sub; git -C .. log",
      "cd sub || git -C .. log",
      "cd sub && ls || git -C .. log",
      "cd sub && ls & git -C .. log",
      "cd sub && ls\ngit -C .. log",
      "cd sub | git -C .. log",
      "cd sub && cd .. && git log",
      `cd ${dir} && cd .. && git log`,
      "cd sub && git log | head && git -C ../.. log",
    ])
      expect(await run(command), command).toContain("git directory outside worktree");
  });

  // #2606: the shapes counted from the transcripts of 3 to 10 Dec, each inside the seat's worktree
  describe("the git reads seats were refused most", () => {
    let run: (command: string, cwd?: string) => Promise<string>;
    beforeEach(() => {
      execFileSync("git", ["init", "-q", dir]);
      mkdirSync(join(dir, "apps/server/src"), { recursive: true });
      mkdirSync(join(dir, "apps/server/test"), { recursive: true });
      store.setSeatSession({
        seatId: "guido-1",
        runId: null,
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: dir,
        updatedAt: NOW,
      });
      run = async (command, cwd = dir) => (await check(tokA, { ...bash("t", command), cwd })).body;
    });

    it("allows a cd to the seat's own worktree followed by ;", async () => {
      for (const command of [
        `cd ${dir}; git log --oneline -5`,
        `cd ${dir}; git status --short; git diff --stat`,
        `cd ${dir}; git diff HEAD~1 | head -50`,
      ]) {
        expect(await run(command), command).toBe("{}");
        // the shell keeps an earlier call's cd, so it may start in a subfolder
        expect(await run(command, join(dir, "apps/server")), command).toBe("{}");
      }
    });

    it("allows a cd into a folder of the worktree, however the line goes on", async () => {
      for (const command of [
        "cd apps/server; git log --oneline -5",
        "cd apps/server\ngit status",
        "cd apps/server && ls; git diff --stat",
        "cd apps/server && ls || true\ngit log -1",
        `cd ${dir}/apps/server; ls | head; git status`,
        `cd apps/server; ls; cd ${dir}; git status`,
      ])
        expect(await run(command), command).toBe("{}");
    });

    it("keeps a cd that leaves the worktree refused", async () => {
      for (const command of [
        `cd ${dir}/..; git status`,
        "cd /; git log",
        "cd ..; git log",
        "cd apps/..; git log",
        "cd ~; git log",
        'cd "$OTHER"; git log',
        "cd; git log",
        "cd -; git log",
        "cd apps; cd /; git log",
        "cd /; cd apps; git log",
        "export CDPATH=/; cd tmp; git log",
        // the cd may fail, leaving git where the shell started
        "cd apps/server; git -C ../.. log",
      ])
        expect(await run(command), command).toContain("git directory outside worktree");
    });

    it("allows git diff pathspecs and ranges that stay in the worktree", async () => {
      for (const command of [
        "git diff HEAD~1 HEAD -- apps/server/src ':!*.test.ts'",
        "git diff --name-only HEAD^1...HEAD^2",
        "git diff --stat origin/main...HEAD -- 'apps/server/test/*'",
        "git diff -- ':(exclude)apps/*'",
      ])
        expect(await run(command), command).toBe("{}");
    });

    it("keeps git diff paths that can leave the worktree refused", async () => {
      for (const command of [
        "git diff -- '/etc/*' /dev/null",
        "git diff -- '../*'",
        "git diff -- 'apps/../../*'",
        "git diff -- apps/.*/x",
        "git diff -- '~/*'",
        "git diff -- $OTHER /dev/null",
        "git diff $a $b",
        "git diff $a^1 /etc/hosts",
        // an unquoted variable splits: m='--no-index /etc/hosts x' would reach git as flags and paths
        "git diff --name-only $m^1...$m^2",
        `git diff --stat ${"$"}{m}^1..${"$"}{m}^2`,
        "git diff ':!../x'",
        "git diff /etc/hosts /dev/null",
        "cd apps/server; git diff ../../x ../../y",
      ])
        expect(await run(command), command).toContain("git diff path outside worktree");
    });

    it("tells a seat refused for a variable in git diff to write its value literally", async () => {
      for (const command of ["git diff --name-only $m^1...$m^2", "git diff $a^1 /etc/hosts"]) {
        const body = await run(command);
        expect(body, command).toContain("git diff path outside worktree");
        expect(body, command).toContain(
          "write the revisions or paths the variables hold, literally",
        );
        expect(body, command).toContain("git diff --name-only 1a2b3c4^1...1a2b3c4^2");
      }
    });

    it("tells a seat refused for a word git diff cannot be checked on how to write it", async () => {
      for (const command of ["git diff apps/*.ts", "git diff HEAD@{1}", "git diff -- '~/*'"]) {
        const body = await run(command);
        expect(body, command).toContain("git diff path outside worktree");
        expect(body, command).toContain("put a file pattern after `--`");
        expect(body, command).toContain("git diff HEAD~1 -- 'apps/*.ts'");
      }
      // the form the refusal names is one the guard allows
      expect(await run("git diff HEAD~1 -- 'apps/*.ts'")).toBe("{}");
    });

    it("tells a seat refused for a path outside the worktree what git diff can read", async () => {
      for (const command of [
        "git diff /etc/hosts /dev/null",
        "git diff -- '/etc/*'",
        "git diff HEAD -- ../x",
        "git diff --no-index /etc/hosts apps",
        "cd apps/server; git diff ../../../x ../../y",
      ]) {
        const body = await run(command);
        expect(body, command).toContain("git diff path outside worktree");
        expect(body, command).toContain("git diff HEAD~1 -- .");
        expect(body, command).not.toContain("on its own");
      }
      // the form the refusal names is one the guard allows, from a subfolder too
      expect(await run("git diff HEAD~1 -- .")).toBe("{}");
      expect(await run("git diff HEAD~1 -- .", join(dir, "apps/server"))).toBe("{}");
    });

    it("tells a seat refused for --no-index to compare the files with diff", async () => {
      for (const command of [
        "git diff --no-index apps/server/src apps/server/test",
        "git difftool --no-index apps/server/src apps/server/test",
      ]) {
        const body = await run(command);
        expect(body, command).toContain("git --no-index");
        expect(body, command).toContain("diff -ru <one> <other>");
        expect(body, command).not.toContain("on its own");
      }
      expect(await run("diff -ru apps/server/src apps/server/test")).toBe("{}");
    });

    it("keeps git inside another command refused, and names what to run instead", async () => {
      for (const command of [
        "npx biome check --write $(git diff --name-only)",
        "pnpm exec biome check --write $(git diff --name-only)",
      ]) {
        const body = await run(command);
        expect(body, command).toContain("git inside a command wrapper");
        expect(body, command).toContain("Instead run `git diff --name-only …` on its own");
      }
    });
  });

  it("records the refused command with secrets redacted and its length capped", async () => {
    const a = await build({ knownSecrets: async () => ["hub-secret-0123456789abcdef"] });
    try {
      const token = `ghp_${"a".repeat(36)}`;
      await check(
        tokA,
        bash("t1", `git push https://x ${token} hub-secret-0123456789abcdef API_KEY=hunter2`),
        a,
      );
      await check(tokA, bash("t2", `git push ${"x".repeat(5000)}`), a);
      const [long, short] = store.guardHits(0).map((h) => h.command);
      expect(short).toBe("git push https://x [redacted] [redacted] API_KEY=[redacted]");
      expect(long).toHaveLength(GUARD_COMMAND_MAX);
    } finally {
      await a.close();
    }
  });

  it("records no command when the secrets to redact cannot be read", async () => {
    const a = await build({
      knownSecrets: async () => {
        throw new Error("no keychain");
      },
    });
    try {
      const r = await check(tokA, bash("t1", "git push"), a);
      expect(reason(r.body)).toContain(GUARD_RULES["git-write"]);
      expect(store.guardHits(0)).toHaveLength(1);
      expect(store.guardHits(0)[0]?.command).toBeUndefined();
    } finally {
      await a.close();
    }
  });

  it("lets a seat read a large unchanged file again", async () => {
    store.setSeatSession({
      seatId: "guido-1",
      runId: null,
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: dir,
      updatedAt: NOW,
    });
    const big = join(dir, "big.ts");
    writeFileSync(big, "x".repeat(64 * 1024));
    const read = (id: string) => check(tokA, pre(id, "Read", { file_path: big }));
    expect((await read("r1")).body).toBe("{}");
    expect((await read("r2")).body).toBe("{}");
  });

  it.each([
    "printf 'pnpm -s test\\n' | crontab -",
    `echo 'do shell script "pnpm -s test"' | osascript`,
  ])("takes the lock for a full suite fed to a launcher on stdin: %s", async (command) => {
    const r = await check(tokA, bash("l1", command));
    expect(r.body).toBe("{}");
    expect(lock.state().holder).not.toBeNull();
  });

  it("serves the guard and MCP routes at the paths a seat is given", async () => {
    const r = await app.inject({
      method: "POST",
      url: GUARD_CHECK_PATH,
      headers: { "content-type": "application/json", authorization: `Bearer ${tokA}` },
      payload: JSON.stringify(bash("t1", "ls")),
    });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("{}");
    const m = await app.inject({
      method: "POST",
      url: MCP_PATH,
      headers: { "content-type": "application/json", authorization: `Bearer ${tokA}` },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(m.statusCode).toBe(200);
  });

  it("refuses a superuser-only tool at the next call once the repo is lowered", async () => {
    const cfg = config();
    for (const r of cfg.repos) r.flightPowers = "superuser";
    const a = await build({ config: cfg, superuserTools: ["promote"] });
    try {
      expect((await check(tokA, pre("m1", "mcp__mc__promote", {}), a)).body).toBe("{}");
      for (const r of cfg.repos) r.flightPowers = "standard";
      const r = await check(tokA, pre("m2", "mcp__mc__promote", {}), a);
      expect(reason(r.body)).toBe(
        `${GUARD_RULES["flight-powers"]}: mcp__mc__promote (needs flight_powers: superuser)`,
      );
    } finally {
      await a.close();
    }
  });

  it("crewGuardDeps (what main.ts passes) judges a seat by its configured role", async () => {
    const deps = crewGuardDeps(config(), tokens, lock, store);
    expect(deps.tokens).toBe(tokens);
    expect(deps.lock).toBe(lock);
    expect(deps.seatMode("guido-1")).toBe("writer");
    expect(deps.seatMode("retro-1")).toBe("read-only");
    expect(deps.seatMode("nobody")).toBe("read-only");
    const a = await build(deps);
    try {
      const commit = (tok: string) => check(tok, pre("m1", MC_TOOLS.commit, {}), a);
      expect((await commit(tokA)).body).toBe("{}");
      expect(reason((await commit(tokR)).body)).toMatch(/^Read-only roles cannot write/);
    } finally {
      await a.close();
    }
  });

  // #2304: Claude's permission dialog in cmux waited on nobody; the guard now answers it
  describe("a permission dialog (PermissionRequest)", () => {
    const ask = (tool: string, input: Record<string, unknown>) => ({
      hook_event_name: "PermissionRequest",
      tool_name: tool,
      tool_use_id: PERMISSION_REQUEST_ID,
      tool_input: input,
    });
    const ALLOW = guardPermissionOutput(null);
    const REFUSE = guardPermissionOutput(GUARD_PERMISSION_REFUSED_TEXT);
    beforeEach(() => {
      execFileSync("git", ["init", "-q", dir]);
      for (const seatId of ["guido-1", "retro-1"])
        store.setSeatSession({
          seatId,
          runId: null,
          cliSessionId: null,
          state: "running",
          reason: null,
          worktree: dir,
          updatedAt: NOW,
        });
    });

    it("allows creating and editing a file inside the seat's worktree, with no dialog", async () => {
      const created = join(dir, "sql", "518_filing_processing_receipts.sql");
      expect((await check(tokA, ask("Write", { file_path: created }))).body).toBe(ALLOW);
      writeFileSync(join(dir, "a.ts"), "x");
      expect((await check(tokA, ask("Edit", { file_path: "a.ts" }))).body).toBe(ALLOW);
      expect(store.guardHits(0)).toEqual([]);
    });

    it("refuses a file outside the worktree, in its git folder, or a protected file", async () => {
      for (const file_path of [
        join(tmpdir(), "elsewhere.ts"),
        join(dir, "..", "next-door.ts"),
        join(dir, ".git", "config"),
        join(dir, ".github", "workflows", "ci.yml"),
      ])
        expect((await check(tokA, ask("Write", { file_path }))).body, file_path).toBe(REFUSE);
    });

    // #2575: the configured flight_powers decides whether the workflow folder is open to a seat
    it("opens .github/workflows to a seat on a superuser repo only, for Edit and Write", async () => {
      const workflow = join(dir, ".github", "workflows", "x.yml");
      const outcome = async (powers: "standard" | "superuser", tool: string) => {
        const cfg = config();
        for (const r of cfg.repos) r.flightPowers = powers;
        const a = await build({ config: cfg });
        try {
          return (await check(tokA, ask(tool, { file_path: workflow }), a)).body;
        } finally {
          await a.close();
        }
      };
      for (const tool of ["Write", "Edit"]) {
        expect(await outcome("standard", tool), `standard ${tool}`).toBe(REFUSE);
        expect(await outcome("superuser", tool), `superuser ${tool}`).toBe(ALLOW);
      }
    });

    it("allows a guard-approved command, but refuses a command outside the seat's rules", async () => {
      expect((await check(tokR, ask("Write", { file_path: join(dir, "a.ts") }))).body).toBe(REFUSE);
      expect((await check(tokA, ask("Bash", { command: "ls" }))).body).toBe(ALLOW);
      expect(
        (
          await check(
            tokA,
            ask("Bash", { command: "git push origin feature/secret-branch --force" }),
          )
        ).body,
      ).toBe(REFUSE);
      expect((await check(tokA, ask("mcp__mc__promote", {}))).body).toBe(REFUSE);
    });

    it("refuses a Bash request that asks to leave the sandbox", async () => {
      expect(
        (await check(tokA, ask("Bash", { command: "ls", dangerouslyDisableSandbox: true }))).body,
      ).toBe(REFUSE);
    });

    it("keeps a seat to its area: an edit outside it is refused, one inside allowed", async () => {
      const cfg = config();
      const seats = cfg.crew?.sessions[0]?.seats ?? [];
      for (const s of seats) if (s.id === "guido-1") s.area = ["apps/**"];
      const a = await build({ config: cfg });
      try {
        const write = (path: string) =>
          check(tokA, ask("Write", { file_path: join(dir, path) }), a);
        expect((await write("apps/server/x.ts")).body).toBe(ALLOW);
        expect((await write("docs/x.md")).body).toBe(REFUSE);
      } finally {
        await a.close();
      }
    });
  });

  it("allows with {} and records nothing", async () => {
    const r = await check(tokA, bash("t1", "ls -la"));
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("{}");
    expect(store.guardHits(0)).toEqual([]);
    expect(topics).toEqual([]);
  });

  it("denies in the recorded form, records the hit once, and the text holds no argv beyond the subcommand", async () => {
    const r = await check(tokA, bash("t1", "git push origin feature/secret-branch --force"));
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe(guardDenyOutput(`${GUARD_RULES["git-write"]}: git push`));
    const hits = store.guardHits(0);
    expect(hits).toEqual([
      {
        id: expect.any(Number),
        agentId: "guido-1",
        runId: "run-a",
        rule: "git-write",
        text: `${GUARD_RULES["git-write"]}: git push`,
        command: "git push origin feature/secret-branch --force",
        at: NOW,
      },
    ]);
    expect(hits[0]?.text).not.toMatch(/origin|secret-branch|force/);
    expect(topics).toEqual(["guard"]);
  });

  it("denies a read-only seat's Write and records it", async () => {
    const r = await check(tokR, pre("t1", "Write", { file_path: "/w/x.ts" }));
    expect(reason(r.body)).toBe(`${GUARD_RULES["read-only"]}: Write`);
    expect(store.guardHits(0).map((h) => [h.agentId, h.rule])).toEqual([["retro-1", "read-only"]]);
  });

  it("takes the test lock for a full suite and answers {}", async () => {
    const r = await check(tokA, bash("t1", "pnpm -s test"));
    expect(r.body).toBe("{}");
    expect(lock.state().holder).toEqual({
      runId: "run-a",
      seatId: "guido-1",
      command: "pnpm -s test",
      since: NOW,
    });
    expect(store.guardHits(0)).toEqual([]);
  });

  it("answers a waiter that ran out of time with the busy text, unrecorded", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await check(tokA, bash("a1", "pnpm -s test"));
    const b = check(tokB, bash("b1", "pnpm -s test"));
    await until(() => lock.state().waiting.length === 1);
    vi.advanceTimersByTime(LOCK_WAIT_MS);
    const r = await b;
    expect(r.statusCode).toBe(200);
    expect(reason(r.body)).toBe(lockBusyText("GUIDO-1", "pnpm -s test"));
    expect(reason(r.body)).toBe(
      "The test lock is busy: GUIDO-1 is running pnpm -s test. Run the same command with a test file path, or the full suite later. A repo check must run again exactly as written: a changed command is not counted.",
    );
    expect(lock.state()).toMatchObject({ holder: { runId: "run-a" }, waiting: [] });
    expect(store.guardHits(0)).toEqual([]);
  });

  it("grants the next run when PostToolUse releases the holder's tool_use_id, and not before", async () => {
    await check(tokA, bash("a1", "pnpm -s test"));
    const b = check(tokB, bash("b1", "pnpm -s test"));
    await until(() => lock.state().waiting.length === 1);
    expect((await check(tokA, post("a-other"))).body).toBe("{}");
    expect((await check(tokB, post("a1"))).body).toBe("{}"); // the id, but another run's token
    expect(lock.state().holder).toMatchObject({ runId: "run-a" });
    await check(tokA, post("a1"));
    expect((await b).body).toBe("{}");
    expect(lock.state().holder).toMatchObject({ runId: "run-b" });
  });

  it("parallel Bash calls in one run: each holds until its own Post", async () => {
    await check(tokA, bash("a1", "pnpm -s test"));
    expect((await check(tokA, bash("a2", "pnpm -s test"))).body).toBe("{}"); // re-entry
    await check(tokA, post("a1"));
    expect(lock.state().holder).toMatchObject({ runId: "run-a" });
    await check(tokA, post("a2", "PostToolUseFailure"));
    expect(lock.state().holder).toBeNull();
  });

  it("PostToolUseFailure releases", async () => {
    await check(tokA, bash("a1", "pnpm -s test"));
    const r = await check(tokA, post("a1", "PostToolUseFailure"));
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("{}");
    expect(lock.state().holder).toBeNull();
  });

  describe("the check recorder", () => {
    const spy = () => {
      const calls: unknown[][] = [];
      const options: unknown[] = [];
      const checks: CheckRecorder = {
        begin: async (k, c, _aliases, o) => {
          calls.push(["begin", k, c]);
          options.push(o);
        },
        end: async (k, ok) => void calls.push(["end", k, ok]),
        lockedBy: (c) => lockedCheck(c, ["pnpm -s test:related"]),
        dropRun: () => {},
        lost: () => false,
        drops: () => [],
        pending: () => [],
      };
      return { calls, checks, options };
    };

    it("lets two seats run a configured check at once: only a full suite takes the test lock", async () => {
      const { checks } = spy();
      await app.close();
      app = await build({ checks });
      expect((await check(tokA, bash("a1", "pnpm -s typecheck"))).body).toBe("{}");
      expect((await check(tokB, bash("b1", "pnpm -s typecheck"))).body).toBe("{}");
      expect((await check(tokB, bash("b2", "pnpm -s lint"))).body).toBe("{}");
      expect(lock.state().holder).toBeNull();
      expect(lock.state().waiting).toHaveLength(0);
      expect((await check(tokA, bash("a2", "pnpm -s test"))).body).toBe("{}");
      expect(lock.state().holder).toMatchObject({ runId: "run-a", command: "pnpm -s test" });
      const c = check(tokB, bash("b3", "pnpm -s test"));
      await until(() => lock.state().waiting.length === 1);
      await check(tokA, post("a2"));
      expect((await c).body).toBe("{}");
    });

    it.each([
      ["pnpm run test:related &", undefined],
      ["pnpm run test:related", true],
    ])("keeps the lock of a related-tests run left in the background: %s", async (command, bg) => {
      const { checks } = spy();
      await app.close();
      app = await build({ checks });
      await check(tokA, pre("a1", "Bash", { command, run_in_background: bg }));
      expect(lock.state().holder?.runId).toBe("run-a");
      await check(tokA, { ...post("a1"), tool_input: { command }, exit_code: 0 });
      expect(lock.state().holder?.runId).toBe("run-a");
      lock.releaseRun("run-a");
      expect(lock.state().holder).toBeNull();
    });

    it("refuses a second check or test while one runs in the checkout, naming the running one", async () => {
      const { checks } = spy();
      let running: string | null = null;
      checks.admit = async () => running;
      await app.close();
      app = await build({ checks });
      expect((await check(tokA, bash("a1", "pnpm -s lint"))).body).toBe("{}");
      running = "pnpm -s lint";
      const refused = await check(tokA, bash("a2", "pnpm -s typecheck"));
      expect(refused.body).toContain("pnpm -s lint");
      expect(refused.body).toContain("Wait for it");
    });

    it("allows a configured check to run again unchanged: the hook does not refuse", async () => {
      const { checks } = spy();
      await app.close();
      app = await build({ checks });
      for (const id of ["a1", "a2", "a3"]) {
        expect((await check(tokA, bash(id, "pnpm -s lint"))).body).toBe("{}");
        await check(tokA, post(id));
      }
    });

    it("takes the test lock for the related-tests check, however it is spelled, but not for a single test file", async () => {
      const { checks } = spy();
      await app.close();
      app = await build({ checks });
      expect((await check(tokA, bash("a1", "pnpm -s test:related"))).body).toBe("{}");
      expect(lock.state().holder).toMatchObject({
        runId: "run-a",
        command: "pnpm -s test:related",
      });
      // a single test file runs at once while the related run holds the lock
      expect(
        (await check(tokB, bash("b0", "pnpm -s vitest run apps/server/test/a.test.ts"))).body,
      ).toBe("{}");
      expect(lock.state().waiting).toHaveLength(0);
      const b = check(tokB, bash("b1", "pnpm run test:related"));
      await until(() => lock.state().waiting.length === 1);
      await check(tokA, post("a1"));
      expect((await b).body).toBe("{}");
      expect(lock.state().holder).toMatchObject({ runId: "run-b" });
    });

    it("answers a check that waited too long with the busy text, and takes no lock for other commands", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { checks } = spy();
      await app.close();
      app = await build({ checks });
      await check(tokA, bash("a1", "pnpm -s test"));
      const b = check(tokB, bash("b1", "pnpm -s test"));
      await until(() => lock.state().waiting.length === 1);
      vi.advanceTimersByTime(LOCK_WAIT_MS);
      expect(reason((await b).body)).toBe(lockBusyText("GUIDO-1", "pnpm -s test"));
      expect((await check(tokB, bash("b2", "ls"))).body).toBe("{}");
    });

    it("starts a record at PreToolUse of a Bash call and ends it at PostToolUse (ok) or PostToolUseFailure (not ok)", async () => {
      const { calls, checks } = spy();
      await app.close();
      app = await build({ checks });
      await check(tokA, bash("c1", "pnpm -s lint"));
      await check(tokA, post("c1"));
      await check(tokA, bash("c2", "pnpm -s typecheck"));
      await check(tokA, post("c2", "PostToolUseFailure"));
      expect(calls).toEqual([
        ["begin", { runId: "run-a", toolUseId: "c1" }, "pnpm -s lint"],
        ["end", { runId: "run-a", toolUseId: "c1" }, true],
        ["begin", { runId: "run-a", toolUseId: "c2" }, "pnpm -s typecheck"],
        ["end", { runId: "run-a", toolUseId: "c2" }, false],
      ]);
    });

    it("tells the recorder the call's own Bash timeout", async () => {
      const { options, checks } = spy();
      await app.close();
      app = await build({ checks });
      await check(tokA, pre("c1", "Bash", { command: "pnpm -s lint", timeout: 600_000 }));
      await check(tokA, post("c1"));
      expect(options).toEqual([{ background: false, timeoutMs: 600_000 }]);
    });

    it("starts a lock-held check's record only once the lock is granted, and never for one refused as busy", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { calls, checks } = spy();
      await app.close();
      app = await build({ checks });
      await check(tokA, bash("a1", "pnpm -s test"));
      const b = check(tokB, bash("b1", "pnpm -s test"));
      await until(() => lock.state().waiting.length === 1);
      expect(calls).toEqual([["begin", { runId: "run-a", toolUseId: "a1" }, "pnpm -s test"]]);
      vi.advanceTimersByTime(LOCK_WAIT_MS);
      await b;
      expect(calls).toHaveLength(1);
    });

    it("records a held full suite too, and nothing for a denied call or another tool", async () => {
      const { calls, checks } = spy();
      await app.close();
      app = await build({ checks });
      await check(tokA, bash("t1", "pnpm -s test"));
      await check(tokA, bash("d1", "git push origin x"));
      await check(tokA, pre("w1", "Write", { file_path: "/w/x.ts" }));
      expect(calls).toEqual([["begin", { runId: "run-a", toolUseId: "t1" }, "pnpm -s test"]]);
    });
  });

  it("records the suite's pass or fail from the Post hook event", async () => {
    lock = new TestLock({ now: () => NOW, holds: store });
    await app.close();
    app = await build();
    await check(tokA, bash("a1", "pnpm -s test"));
    await check(tokA, post("a1", "PostToolUse"));
    await check(tokB, bash("b1", "pnpm -s test"));
    await check(tokB, post("b1", "PostToolUseFailure"));
    expect(store.lockRuns(0).map((r) => [r.runId, r.outcome])).toEqual([
      ["run-b", "fail"],
      ["run-a", "pass"],
    ]);
  });

  it("ends the lock row by what the hook reports, and never as pass for a wrapped call (#1411)", async () => {
    lock = new TestLock({ now: () => NOW, holds: store });
    await app.close();
    app = await build();
    // the bodies the real hook posts: PostToolUse carries exit_code 0, a failure carries "Exit code N"
    const run = async (
      tok: string,
      id: string,
      command: string,
      event: "PostToolUse" | "PostToolUseFailure",
    ) => {
      await check(tok, bash(id, command));
      await check(tok, {
        ...post(id, event),
        tool_input: { command },
        exit_code: event === "PostToolUse" ? 0 : 1,
      });
      const row = store.lockRuns(0).find((r) => r.runId === (tok === tokA ? "run-a" : "run-b"));
      return row?.outcome;
    };
    expect(await run(tokA, "a1", "pnpm -s test", "PostToolUse")).toBe("pass");
    expect(await run(tokB, "b1", "pnpm -s test", "PostToolUseFailure")).toBe("fail");
    // the seat saw exit 1 from `pnpm -s test`, but the call ended with echo's status
    expect(await run(tokA, "a2", "pnpm -s test; echo exit=$?", "PostToolUse")).toBe("done");
    expect(await run(tokB, "b2", "pnpm -s test | tail -5", "PostToolUse")).toBe("done");
  });

  it("treats a null exit code (an interrupted or background call) as unknown: done, and not ok for the recorder (#1411)", async () => {
    lock = new TestLock({ now: () => NOW, holds: store });
    await app.close();
    const ends: [boolean, number | null | undefined][] = [];
    app = await build({
      checks: {
        begin: async () => {},
        lockedBy: () => null,
        end: async (_key, ok, exitCode) => {
          ends.push([ok, exitCode]);
        },
        dropRun: () => {},
        lost: () => false,
        drops: () => [],
        pending: () => [],
      },
    });
    await check(tokA, bash("a1", "pnpm -s test"));
    await check(tokA, {
      ...post("a1", "PostToolUse"),
      tool_input: { command: "pnpm -s test" },
      exit_code: null,
    });
    expect(store.lockRuns(0)[0]?.outcome).toBe("done");
    expect(ends).toEqual([[false, null]]);
  });

  it("keeps the lock after a call left in the background, until the turn ends", async () => {
    lock = new TestLock({ now: () => NOW, holds: store });
    await app.close();
    const ends: [boolean, number | null | undefined][] = [];
    app = await build({
      checks: {
        begin: async () => {},
        lockedBy: () => null,
        end: async (_key, ok, exitCode) => {
          ends.push([ok, exitCode]);
        },
        dropRun: () => {},
        lost: () => false,
        drops: () => [],
        pending: () => [],
      },
    });
    // a foreground call whose Bash timeout moved it to the background: the Post says so
    await check(tokA, bash("a1", "pnpm -s test"));
    await check(tokA, {
      ...post("a1", "PostToolUse"),
      tool_input: { command: "pnpm -s test" },
      exit_code: null,
      background: true,
    });
    expect(ends).toEqual([[false, null]]);
    expect(lock.state().holder?.seatId).toBe("guido-1");
    expect(store.lockRuns(0).every((r) => r.outcome !== "pass")).toBe(true);
    // a suite started in the background holds it from the start, whatever its call reports
    lock.releaseRun("run-a");
    expect(lock.state().holder).toBeNull();
    await check(tokA, pre("a2", "Bash", { command: "pnpm -s test &" }));
    await check(tokA, {
      ...post("a2", "PostToolUse"),
      tool_input: { command: "pnpm -s test &" },
      exit_code: 0,
    });
    expect(lock.state().holder?.seatId).toBe("guido-1");
    lock.releaseRun("run-a");
    expect(lock.state().holder).toBeNull();
  });

  it("hands the hook's exit code to the check recorder (#1411)", async () => {
    lock = new TestLock({ now: () => NOW, holds: store });
    await app.close();
    const ends: [boolean, number | null | undefined][] = [];
    app = await build({
      checks: {
        begin: async () => {},
        lockedBy: () => null,
        end: async (_key, ok, exitCode) => {
          ends.push([ok, exitCode]);
        },
        dropRun: () => {},
        lost: () => false,
        drops: () => [],
        pending: () => [],
      },
    });
    const command = "pnpm -s test";
    await check(tokA, bash("a1", command));
    await check(tokA, {
      ...post("a1", "PostToolUseFailure"),
      tool_input: { command },
      exit_code: 1,
    });
    await check(tokA, bash("a2", command));
    await check(tokA, { ...post("a2", "PostToolUse"), tool_input: { command }, exit_code: 0 });
    expect(ends).toEqual([
      [false, 1],
      [true, 0],
    ]);
  });

  it("drops a waiter whose hook hung up (its reply closed before an answer)", async () => {
    await check(tokA, bash("a1", "pnpm -s test"));
    const b = check(tokB, bash("b1", "pnpm -s test"));
    await until(() => lock.state().waiting.length === 1);
    const raw = raws.get("b1");
    expect(raw?.writableEnded).toBe(false);
    raw?.emit("close");
    await expect(b).rejects.toThrow("response destroyed before completion");
    expect(lock.state().waiting).toEqual([]);
    await check(tokA, post("a1"));
    expect(lock.state().holder).toBeNull();
  });

  it("releases a grant that lands after its hook hung up", async () => {
    await check(tokA, bash("a1", "pnpm -s test"));
    const b = check(tokB, bash("b1", "pnpm -s test"));
    await until(() => lock.state().waiting.length === 1);
    // the grant and the hang-up in one turn: the route sees the closed reply after the grant
    lock.release({ runId: "run-a", toolUseId: "a1" });
    expect(lock.state().holder).toMatchObject({ runId: "run-b" });
    raws.get("b1")?.emit("close");
    await expect(b).rejects.toThrow("response destroyed before completion");
    await until(() => lock.state().holder === null);
  });

  it("releases a grant answered into a socket that closed before the answer went out", async () => {
    // the hook hangs up in the same turn as the grant: the {} is sent, but never delivered
    const a = await build({}, (x) =>
      x.addHook("onSend", async (req, reply, payload) => {
        const id = (req.body as { tool_use_id?: unknown } | undefined)?.tool_use_id;
        if (id === "d1") reply.raw.emit("close");
        return payload;
      }),
    );
    await check(tokA, bash("d1", "pnpm -s test"), a).catch(() => undefined);
    await until(() => lock.state().holder === null);
    // a grant that was delivered keeps its hold
    expect((await check(tokA, bash("d2", "pnpm -s test"), a)).body).toBe("{}");
    await new Promise((r) => setImmediate(r));
    expect(lock.state().holder).toMatchObject({ runId: "run-a" });
    await a.close();
  });

  it("does not take the request's own close (the body was read) for a hang-up", async () => {
    await check(tokA, bash("a1", "pnpm -s test"));
    const b = check(tokB, bash("b1", "pnpm -s test"));
    await until(() => lock.state().waiting.length === 1);
    reqs.get("b1")?.emit("close");
    await new Promise((r) => setImmediate(r));
    expect(lock.state().waiting).toHaveLength(1);
    await check(tokA, post("a1"));
    expect((await b).body).toBe("{}");
    expect(lock.state().holder).toMatchObject({ runId: "run-b" });
  });

  it("refuses a missing or unknown token with 401, before reading the body", async () => {
    expect((await check(null, bash("t1", "ls"))).statusCode).toBe(401);
    const r = await check("f".repeat(64), bash("t1", "ls"));
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: "unknown run" });
    // an unknown caller's oversized body is refused as unknown, not read
    expect((await check(null, {}, app, "x".repeat(GUARD_BODY_LIMIT + 10))).statusCode).toBe(401);
  });

  it("refuses a revoked token", async () => {
    tokens.revoke("run-a");
    expect((await check(tokA, bash("t1", "ls"))).statusCode).toBe(401);
  });

  it("takes a body over the global 16 KiB, and refuses one over 64 KiB with 413", async () => {
    const mid = await check(tokA, bash("t1", `echo ${"x".repeat(30 * 1024)}`));
    expect(mid.statusCode).toBe(200);
    const big = await check(tokA, bash("t2", `echo ${"x".repeat(GUARD_BODY_LIMIT)}`));
    expect(big.statusCode).toBe(413);
  });

  it.each([
    [{ ...bash("t1", "ls"), hook_event_name: "PermissionDenied" }],
    [{ ...bash("t1", "ls"), extra: 1 }],
    [{ ...bash("t1", "ls"), tool_input: { command: "ls", content: 123 } }],
    [{ hook_event_name: "PreToolUse", tool_name: "Bash" }],
    [{ ...bash("t1", "ls"), tool_input: { command: 5 } }],
  ])("answers a body it cannot read with 400 { error }", async (body) => {
    const r = await check(tokA, body);
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: expect.any(String) });
  });

  it("denies a full suite when the server has no test lock", async () => {
    const a = await build({ lock: undefined });
    const r = await check(tokA, bash("t1", "pnpm -s test"), a);
    expect(r.statusCode).toBe(200);
    expect(reason(r.body)).toBe(TEST_LOCK_UNAVAILABLE_TEXT);
    await a.close();
  });

  it("refuses every token when the server has no tokens", async () => {
    const a = await build({ tokens: undefined });
    expect((await check(tokA, bash("t1", "ls"), a)).statusCode).toBe(401);
    await a.close();
  });

  it("GET /api/test-lock shows the holder and the waiting", async () => {
    await check(tokA, bash("a1", "pnpm -s test"));
    void check(tokB, bash("b1", "pnpm -s test"));
    await until(() => lock.state().waiting.length === 1);
    const r = await app.inject({ method: "GET", url: "/api/test-lock" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      holder: {
        runId: "run-a",
        seatId: "guido-1",
        command: "pnpm -s test",
        label: "dev full suite",
        since: NOW,
        usualMs: null,
      },
      waiting: [
        {
          runId: "run-b",
          seatId: "guido-2",
          command: "pnpm -s test",
          label: "dev full suite",
          since: NOW,
        },
      ],
    });
    lock.releaseRun("run-b");
  });

  it("GET /api/test-lock without a lock is empty", async () => {
    const a = await build({ lock: undefined });
    const r = await a.inject({ method: "GET", url: "/api/test-lock" });
    expect(r.json()).toEqual({ holder: null, waiting: [] });
    await a.close();
  });

  it("GET /api/guard/hits?days=7 lists the week's hits and counts them by rule", async () => {
    store.addGuardHit({
      agentId: "guido-1",
      runId: "r",
      rule: "unreadable",
      text: "n: curl",
      at: NOW - 8 * DAY,
    });
    await check(tokA, bash("t1", "git push"));
    await check(tokA, bash("t2", "git commit -m x"));
    await check(tokA, bash("t3", "gh pr close 1"));
    const r = await app.inject({ method: "GET", url: "/api/guard/hits?days=7" });
    expect(r.statusCode).toBe(200);
    const view = r.json<GuardHitsView>();
    expect(view.hits.map((h) => h.text)).toEqual([
      `${GUARD_RULES["gh-cli"]}: gh pr close`,
      `${GUARD_RULES["git-write"]}: git commit`,
      `${GUARD_RULES["git-write"]}: git push`,
    ]);
    expect(view.counts).toEqual({
      "git-write": 2,
      "codex-allowlist": 0,
      "git-env": 0,
      "gh-cli": 1,
      "merge-push": 0,
      "flight-powers": 0,
      "full-suite": 0,
      "read-only": 0,
      "repo-rules": 0,
      unreadable: 0,
      secret: 0,
    });
    const all = await app.inject({ method: "GET", url: "/api/guard/hits?days=9" });
    expect(all.json<GuardHitsView>().counts.unreadable).toBe(1);
    expect((await app.inject({ method: "GET", url: "/api/guard/hits" })).json()).toEqual(view);
    // each hit says whether its guard:{id} key is acknowledged; acking one tells the HUD
    expect(view.hits.map((h) => h.acked)).toEqual([false, false, false]);
    const id = (view.hits[0] as { id: number }).id;
    topics.length = 0;
    const ack = await app.inject({
      method: "POST",
      url: "/api/attention/ack",
      payload: { keys: [guardAckKey(id)] },
      headers: { origin: "http://localhost", "content-type": "application/json" },
    });
    expect(ack.statusCode).toBe(200);
    expect(topics).toContain("guard");
    const after = (
      await app.inject({ method: "GET", url: "/api/guard/hits?days=7" })
    ).json<GuardHitsView>();
    expect(after.hits.map((h) => h.acked)).toEqual([true, false, false]);
  });

  it("GET /api/guard/hits lists at most the newest GUARD_HITS_LIMIT hits; counts cover the window", async () => {
    for (let i = 0; i <= GUARD_HITS_LIMIT; i++) {
      store.addGuardHit({
        agentId: "guido-1",
        runId: "r",
        rule: "unreadable",
        text: `n${i}`,
        at: NOW - i,
      });
    }
    const view = (
      await app.inject({ method: "GET", url: "/api/guard/hits" })
    ).json<GuardHitsView>();
    expect(GUARD_HITS_LIMIT).toBe(500);
    expect(view.hits).toHaveLength(GUARD_HITS_LIMIT);
    expect(view.hits[0]?.text).toBe("n0");
    expect(view.hits.at(-1)?.text).toBe(`n${GUARD_HITS_LIMIT - 1}`);
    expect(view.counts.unreadable).toBe(GUARD_HITS_LIMIT + 1);
  });

  it.each(["0", "x", "1.5", "31", "-1"])("GET /api/guard/hits?days=%s is a 400", async (d) => {
    const r = await app.inject({ method: "GET", url: `/api/guard/hits?days=${d}` });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: expect.any(String) });
  });
});

describe("hookMain", () => {
  let dir: string;
  let tokenFile: string;
  const TOKEN = "a".repeat(64);
  let posts: { url: string; token: string; body: string }[];
  const answer =
    (status: number, body: string) => async (url: string, token: string, b: string) => {
      posts.push({ url, token, body: b });
      return { status, body };
    };
  const stdinFor = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      session_id: "s",
      transcript_path: "/x.jsonl",
      cwd: "/w",
      prompt_id: "p",
      permission_mode: "default",
      effort: { level: "medium" },
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_1",
      tool_input: { command: "ls", description: "list" },
      ...over,
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-hook-"));
    tokenFile = join(dir, "run.token");
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    posts = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it("posts only what the guard needs, with the token from the file, and passes {} through", async () => {
    const r = await hookMain(stdinFor(), [tokenFile, URL_OK], answer(200, "{}"));
    expect(r).toEqual({ out: "{}", exit: 0 });
    expect(posts).toEqual([
      {
        url: URL_OK,
        token: TOKEN,
        body: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_use_id: "toolu_1",
          cwd: "/w",
          tool_input: { command: "ls" },
        }),
      },
    ]);
  });

  it("passes the recorded deny shape through, rebuilt in code", async () => {
    const deny = guardDenyOutput("git writes only: git push");
    const spaced = JSON.stringify(JSON.parse(deny), null, 2);
    expect(await hookMain(stdinFor(), [tokenFile, URL_OK], answer(200, spaced))).toEqual({
      out: deny,
      exit: 0,
    });
  });

  it("asks about a permission dialog, which has no tool_use_id, and passes the two answers through", async () => {
    const stdin = JSON.parse(
      stdinFor({ hook_event_name: "PermissionRequest", tool_name: "Write" }),
    );
    delete stdin.tool_use_id;
    stdin.tool_input = { file_path: "/w/a.sql", content: "secret body" };
    stdin.permission_suggestions = [{ type: "setMode", mode: "acceptEdits" }];
    for (const said of [
      guardPermissionOutput(null),
      guardPermissionOutput(GUARD_PERMISSION_REFUSED_TEXT),
    ]) {
      posts = [];
      const r = await hookMain(JSON.stringify(stdin), [tokenFile, URL_OK], answer(200, said));
      expect(r).toEqual({ out: said, exit: 0 });
      expect(JSON.parse(posts[0]?.body ?? "")).toEqual({
        hook_event_name: "PermissionRequest",
        tool_name: "Write",
        tool_use_id: PERMISSION_REQUEST_ID,
        cwd: "/w",
        tool_input: { file_path: "/w/a.sql" },
      });
    }
    // a PreToolUse answer to a permission dialog, or a permission answer to a tool call, is no answer
    expect(
      (
        await hookMain(
          JSON.stringify(stdin),
          [tokenFile, URL_OK],
          answer(200, guardDenyOutput("x")),
        )
      ).exit,
    ).toBe(2);
    expect(
      (await hookMain(stdinFor(), [tokenFile, URL_OK], answer(200, guardPermissionOutput(null))))
        .exit,
    ).toBe(2);
  });

  it("forwards a Bash sandbox escalation request for the guard to refuse", async () => {
    const stdin = JSON.parse(stdinFor({ hook_event_name: "PermissionRequest", tool_name: "Bash" }));
    delete stdin.tool_use_id;
    stdin.tool_input = { command: "ls", dangerouslyDisableSandbox: true };
    await hookMain(
      JSON.stringify(stdin),
      [tokenFile, URL_OK],
      answer(200, guardPermissionOutput(null)),
    );
    expect(JSON.parse(posts[0]?.body ?? "")).toMatchObject({
      tool_input: { command: "ls", dangerouslyDisableSandbox: true },
    });
  });

  it("refuses a block answer to a tool event", async () => {
    const block = JSON.stringify({ decision: "block", reason: "x" });
    expect((await hookMain(stdinFor(), [tokenFile, URL_OK], answer(200, block))).exit).toBe(2);
  });

  it("sends run_in_background, timeout and file_path when the call has them, and drops other fields", async () => {
    await hookMain(
      stdinFor({
        tool_input: { command: "pnpm -s test", run_in_background: true, timeout: 5, other: 1 },
      }),
      [tokenFile, URL_OK],
      answer(200, "{}"),
    );
    expect(JSON.parse(posts[0]?.body ?? "")).toEqual({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_1",
      cwd: "/w",
      tool_input: { command: "pnpm -s test", run_in_background: true, timeout: 5 },
    });
  });

  it("sends a Read's range as numbers", async () => {
    await hookMain(
      stdinFor({
        tool_name: "Read",
        tool_input: { file_path: "/w/a.ts", offset: 5, limit: "20" },
      }),
      [tokenFile, URL_OK],
      answer(200, "{}"),
    );
    expect(JSON.parse(posts[0]?.body ?? "").tool_input).toEqual({
      file_path: "/w/a.ts",
      offset: 5,
      limit: 20,
    });
  });

  it("sends a Read's pages and a subagent's id", async () => {
    await hookMain(
      stdinFor({
        tool_name: "Read",
        agent_id: "sub-1",
        tool_input: { file_path: "/w/a.pdf", pages: "1-5" },
      }),
      [tokenFile, URL_OK],
      answer(200, "{}"),
    );
    const sent = JSON.parse(posts[0]?.body ?? "");
    expect(sent.tool_input).toEqual({ file_path: "/w/a.pdf", pages: "1-5" });
    expect(sent.agent_id).toBe("sub-1");
  });

  it("turns a 1 MB Write's PreToolUse into a small request", async () => {
    const stdin = stdinFor({
      tool_name: "Write",
      tool_input: { file_path: "/w/big.txt", content: "x".repeat(1024 * 1024) },
    });
    expect(stdin.length).toBeGreaterThan(1024 * 1024);
    expect(await hookMain(stdin, [tokenFile, URL_OK], answer(200, "{}"))).toEqual({
      out: "{}",
      exit: 0,
    });
    expect(posts[0]?.body.length).toBeLessThan(200);
    expect(JSON.parse(posts[0]?.body ?? "").tool_input).toEqual({ file_path: "/w/big.txt" });
  });

  it("sends bounded Bash post metadata without raw tool output", async () => {
    const stdin = stdinFor({
      hook_event_name: "PostToolUse",
      tool_response: { stdout: "y".repeat(2 * 1024 * 1024) },
      duration_ms: 5,
    });
    expect(await hookMain(stdin, [tokenFile, URL_OK], answer(200, "{}"))).toEqual({
      out: "{}",
      exit: 0,
    });
    expect(JSON.parse(posts[0]?.body ?? "")).toEqual({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_1",
      cwd: "/w",
      exit_code: 0,
      tool_input: { command: "ls" },
    });
  });

  it("tells the hub a Bash call moved to the background on its timeout is no exit", async () => {
    const stdin = stdinFor({
      hook_event_name: "PostToolUse",
      tool_response: { interrupted: false, backgroundTaskId: "b1", timedOutAfterMs: 120000 },
    });
    await hookMain(stdin, [tokenFile, URL_OK], answer(200, "{}"));
    expect(JSON.parse(posts[0]?.body ?? "")).toMatchObject({ exit_code: null, background: true });
  });

  it("answers a Bash call over 64 KiB itself, without posting: a decision, exit 0", async () => {
    const stdin = stdinFor({ tool_input: { command: `echo ${"x".repeat(GUARD_BODY_LIMIT)}` } });
    expect(await hookMain(stdin, [tokenFile, URL_OK], answer(200, "{}"))).toEqual({
      out: guardDenyOutput(GUARD_TOO_LONG_TEXT),
      exit: 0,
    });
    expect(GUARD_TOO_LONG_TEXT).toBe("That command is too long for the guard to check; split it.");
    expect(posts).toEqual([]);
  });

  it.each([
    ["401", 401, JSON.stringify({ error: "unknown run" })],
    ["413", 413, JSON.stringify({ error: "Request body is too large" })],
    ["500", 500, JSON.stringify({ error: "boom" })],
    ["500 carrying {}", 500, "{}"],
    ["400", 400, JSON.stringify({ error: "tool_name: required" })],
    ["a non-JSON body", 200, "<html>ok</html>"],
    ["an empty body", 200, ""],
    [
      "an allow decision",
      200,
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
      }),
    ],
    [
      "a deny with an extra key",
      200,
      JSON.stringify({ ...JSON.parse(guardDenyOutput("x")), continue: true }),
    ],
    [
      "a deny with no reason",
      200,
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      }),
    ],
    ["a deny for another event", 200, guardDenyOutput("x").replace("PreToolUse", "PostToolUse")],
    ["an array", 200, "[]"],
    ["null", 200, "null"],
    ["{} with a key", 200, JSON.stringify({ decision: "approve" })],
  ])("fails closed on %s: the unreachable deny, exit 2", async (_n, status, body) => {
    expect(await hookMain(stdinFor(), [tokenFile, URL_OK], answer(status, body))).toEqual({
      out: DENY_UNREACHABLE,
      exit: 2,
    });
  });

  it("fails closed when the post throws", async () => {
    const r = await hookMain(stdinFor(), [tokenFile, URL_OK], async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(r).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
  });

  describe("while the hub is down", () => {
    const refused = () =>
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    /** Runs the clock forward a second at a time until the hook settles or `ms` have passed. */
    async function settle<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
      let done = false;
      let value: T | undefined;
      void p.then((v) => {
        done = true;
        value = v;
      });
      for (let t = 0; t <= ms && !done; t += 1000) {
        // The token file is read for real, so wait for the hook's next sleep (or its answer).
        // Bound it in real time: a spin count runs out on a loaded runner, losing a retry.
        const giveUpAt = performance.now() + 2000;
        while (!done && vi.getTimerCount() < 2) {
          if (performance.now() > giveUpAt) throw new Error("the hook did not sleep within 2 s");
          await new Promise((r) => setImmediate(r));
        }
        await vi.advanceTimersByTimeAsync(1000);
      }
      await new Promise((r) => setImmediate(r));
      return value;
    }

    it("retries a refused connection and acts on the hub's verdict once it answers", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let calls = 0;
      const r = hookMain(stdinFor(), [tokenFile, URL_OK], async () => {
        if (++calls <= 2) throw refused();
        return { status: 200, body: "{}" };
      });
      expect(await settle(r, 10_000)).toEqual({ out: "{}", exit: 0 });
      expect(calls).toBe(3);
    });

    it("reads the token file again before each try", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const tokens: string[] = [];
      const next = "b".repeat(64);
      const r = hookMain(stdinFor(), [tokenFile, URL_OK], async (_u, token) => {
        tokens.push(token);
        if (tokens.length === 1) {
          writeFileSync(tokenFile, `${next}\n`, { mode: 0o600 });
          throw refused();
        }
        return { status: 200, body: "{}" };
      });
      expect(await settle(r, 10_000)).toEqual({ out: "{}", exit: 0 });
      expect(tokens).toEqual([TOKEN, next]);
    });

    it("denies as unreachable, exit 2, once the hub is still down after the limit", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let calls = 0;
      const r = hookMain(stdinFor(), [tokenFile, URL_OK], async () => {
        calls++;
        throw refused();
      });
      expect(await settle(r, HOOK_RETRY_MS + 5000)).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
      expect(calls).toBeGreaterThan(50);
      expect(calls).toBeLessThanOrEqual(HOOK_RETRY_MS / 1000 + 1);
    });

    it("denies at once on an HTTP answer, with no retry", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let calls = 0;
      const r = hookMain(stdinFor(), [tokenFile, URL_OK], async () => {
        calls++;
        return { status: 401, body: "" };
      });
      expect(await r).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
      expect(calls).toBe(1);
    });
  });

  it("fails closed, without posting, on a missing or malformed token file", async () => {
    const missing = await hookMain(
      stdinFor(),
      [join(dir, "gone.token"), URL_OK],
      answer(200, "{}"),
    );
    expect(missing).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
    writeFileSync(tokenFile, "not-a-token\nAuthorization: x");
    const bad = await hookMain(stdinFor(), [tokenFile, URL_OK], answer(200, "{}"));
    expect(bad).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
    expect(posts).toEqual([]);
  });

  it.each([
    ["a remote host", "http://example.com/api/guard/check"],
    ["https", "https://127.0.0.1:7420/api/guard/check"],
    ["not a URL", "nope"],
  ])("never sends the token to %s", async (_n, url) => {
    const r = await hookMain(stdinFor(), [tokenFile, url], answer(200, "{}"));
    expect(r).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
    expect(posts).toEqual([]);
  });

  it.each([
    ["not JSON", "{not json"],
    ["no tool_use_id", stdinFor({ tool_use_id: undefined })],
    ["a non-string command", stdinFor({ tool_input: { command: ["git", "push"] } })],
    [
      "a non-boolean run_in_background",
      stdinFor({ tool_input: { command: "x", run_in_background: "true" } }),
    ],
    [
      "a non-numeric Read offset",
      stdinFor({ tool_name: "Read", tool_input: { file_path: "/w/a", offset: "later" } }),
    ],
    [
      "a non-string Read pages",
      stdinFor({ tool_name: "Read", tool_input: { file_path: "/w/a", pages: 3 } }),
    ],
    ["an unknown event", stdinFor({ hook_event_name: "SessionStart" })],
  ])("fails closed, without posting, on stdin with %s", async (_n, stdin) => {
    expect(await hookMain(stdin, [tokenFile, URL_OK], answer(200, "{}"))).toEqual({
      out: DENY_UNREACHABLE,
      exit: 2,
    });
    expect(posts).toEqual([]);
  });

  it("fails closed on missing argv", async () => {
    expect(
      await hookMain(stdinFor(), [tokenFile] as unknown as [string, string], answer(200, "{}")),
    ).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
  });

  it("fails closed when its deadline passes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const r = hookMain(stdinFor(), [tokenFile, URL_OK], () => new Promise(() => {}));
    void r.then(() => {
      settled = true;
    });
    await until(() => vi.getTimerCount() > 0);
    vi.advanceTimersByTime(HOOK_DEADLINE_MS - 1);
    await new Promise((res) => setImmediate(res));
    expect(settled).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await r).toEqual({ out: DENY_UNREACHABLE, exit: 2 });
  });
});

describe("hook-cli.ts run as the CLI runs it", () => {
  it("is the entry the hub root names", () => {
    expect(HOOK_ENTRY).toBe("apps/server/src/guard/hook-cli.ts");
    expect(HOOK_CLI).toBe(fileURLToPath(new URL("../src/guard/hook-cli.ts", import.meta.url)));
  });

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mc-hookrun-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (args: string[], input: string) =>
    spawnSync(process.execPath, ["--experimental-strip-types", HOOK_CLI, ...args], {
      input,
      encoding: "utf8",
      timeout: 20_000,
      killSignal: "SIGKILL",
      env: { ...process.env, [HOOK_RETRY_ENV]: "0" },
    });

  it("prints exactly the deny form, one fixed stderr line, and exits 2 when the hub is not there", () => {
    const tokenFile = join(dir, "t");
    writeFileSync(tokenFile, "b".repeat(64), { mode: 0o600 });
    const stdin = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_1",
      tool_input: { command: "ls" },
    });
    // port 1: nothing listens there, so the connection is refused
    const r = run([tokenFile, "http://127.0.0.1:1/api/guard/check"], stdin);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe(DENY_UNREACHABLE);
    expect(r.stderr.trim().split("\n")).toEqual(["mc-guard: no verdict from Mission Control"]);
    expect(r.stdout + r.stderr).not.toContain("b".repeat(64));
  }, 30_000);

  it("runs when imported as a module, not only as the main script (no main-module gate)", () => {
    const tokenFile = join(dir, "t");
    writeFileSync(tokenFile, "c".repeat(64), { mode: 0o600 });
    const stdin = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_1",
      tool_input: { command: "git push origin main" },
    });
    // with -e, process.argv is [node, ...args]: a placeholder keeps argv[2] the token file
    const r = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(pathToFileURL(HOOK_CLI).href)})`,
        "placeholder",
        tokenFile,
        "http://127.0.0.1:1/api/guard/check",
      ],
      {
        input: stdin,
        encoding: "utf8",
        timeout: 20_000,
        killSignal: "SIGKILL",
        env: { ...process.env, [HOOK_RETRY_ENV]: "0" },
      },
    );
    expect(r.status).toBe(2);
    expect(r.stdout).toBe(DENY_UNREACHABLE);
  }, 30_000);

  it("exits 2 with the deny form on a missing token file", () => {
    const stdin = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_1",
      tool_input: { command: "ls" },
    });
    const r = run([join(dir, "none"), "http://127.0.0.1:1/api/guard/check"], stdin);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe(DENY_UNREACHABLE);
  }, 30_000);
});
