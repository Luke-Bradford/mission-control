import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_LOCK_WAIT_MS,
  type CrewMode,
  GUARD_RULES,
  MC_MCP_SERVER,
  MC_TOOL_NAMES,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CcConfig } from "../src/config.ts";
import { type CheckRecorder, lockedCheck } from "../src/guard/check-runs.ts";
import { TestLock } from "../src/guard/lock.ts";
import { CODEX_ESCALATION_TEXT, createCodexApprover } from "../src/runtime/codex-approval.ts";
import { CODEX_MCP_ELICITATION } from "../src/runtime/codex-session.ts";

let cwd: string;
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "mc-codex-approval-")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function approver(
  mode: CrewMode = "writer",
  grants: string[] = [],
  runGrants?: () => readonly string[],
  checks?: CheckRecorder,
  lock = new TestLock(),
  fullAccess = false,
  tell?: (text: string) => void,
  knownSecrets?: () => Promise<readonly string[]>,
) {
  const config: CcConfig = {
    operator: { id: "op", timezone: "UTC" },
    accounts: [],
    repos: [
      {
        id: "repo",
        github: "o/r",
        project: 1,
        statusMap: {},
        autonomy: "draft",
        fullSuite: ["pnpm -s test"],
      },
    ],
    loops: [],
    poll: { usageMinutes: 30, githubSeconds: 60 },
  };
  const record = vi.fn();
  const seatGrants = vi.fn(() => grants);
  const approve = createCodexApprover({
    config,
    repoId: "repo",
    seatId: "seat",
    runId: "run",
    mode,
    fullAccess,
    area: ["apps/**"],
    cwd,
    lock,
    record,
    seatGrants,
    ...(runGrants === undefined ? {} : { runGrants }),
    ...(checks === undefined ? {} : { checks }),
    ...(tell === undefined ? {} : { tell }),
    ...(knownSecrets === undefined ? {} : { knownSecrets }),
  });
  return { approve, record, seatGrants, config };
}

const elicitation = (tool: string = MC_TOOL_NAMES.commit, server: string = MC_MCP_SERVER) => ({
  id: 1,
  method: CODEX_MCP_ELICITATION,
  params: {
    serverName: server,
    mode: "form",
    _meta: { codex_approval_kind: "mcp_tool_call" },
    requestedSchema: { type: "object", properties: {} },
  },
  mcpCall: { itemId: "item", server, tool },
});
const signal = () => new AbortController().signal;
const commandRequest = (command: string) => ({
  id: 1,
  method: "item/commandExecution/requestApproval",
  params: {
    kind: "command",
    cwd,
    command: `/bin/zsh -lc "${command}"`,
  },
});

describe("Codex MCP approvals", () => {
  it("lets FLIGHT use controller commands and files while retaining repository floors", async () => {
    const h = approver("read-only", [], undefined, undefined, new TestLock(), true);
    for (const command of [
      "gh pr close 7",
      "curl -X POST http://127.0.0.1:7420/api/runs/run/resume",
      "git worktree remove /old",
    ])
      expect(await h.approve(commandRequest(command), undefined, signal())).toBe("accept");
    expect(await h.approve(commandRequest("git push origin main"), undefined, signal())).toBe(
      "decline",
    );
    expect(
      await h.approve(
        { id: 4, method: "item/fileChange/requestApproval", params: {} },
        ["/outside/apps/new.ts"],
        signal(),
      ),
    ).toBe("accept");
    expect(
      await h.approve(
        { id: 5, method: "item/fileChange/requestApproval", params: {} },
        ["/outside/.github/workflows/ci.yml"],
        signal(),
      ),
    ).toBe("decline");
    expect(h.record).toHaveBeenCalledWith("repo-rules", expect.stringContaining(".github"));
  });
  it.each([
    ["writer", MC_TOOL_NAMES.commit, [], "accept"],
    ["writer", MC_TOOL_NAMES.reportEvidence, [], "accept"],
    ["writer", MC_TOOL_NAMES.draftPr, [], "decline"],
    ["read-only", MC_TOOL_NAMES.commit, [MC_TOOL_NAMES.commit], "decline"],
    ["read-only", MC_TOOL_NAMES.reportPlan, [], "decline"],
    ["read-only", MC_TOOL_NAMES.reportPlan, [MC_TOOL_NAMES.reportPlan], "accept"],
    ["scratch", MC_TOOL_NAMES.reportFindings, [], "accept"],
    ["scratch", MC_TOOL_NAMES.commit, [], "decline"],
  ] as const)("checks %s grants for %s (%j)", async (mode, tool, grants, decision) => {
    const h = approver(mode, [...grants]);
    expect(await h.approve(elicitation(tool), undefined, signal())).toBe(decision);
    expect(h.seatGrants).toHaveBeenCalledWith("seat");
  });

  it("accepts report_plan from a planless build run grant", async () => {
    const h = approver("writer", [], () => [MC_TOOL_NAMES.reportPlan]);
    expect(await h.approve(elicitation(MC_TOOL_NAMES.reportPlan), undefined, signal())).toBe(
      "accept",
    );
    expect(h.seatGrants).not.toHaveBeenCalled();
  });

  it("refuses foreign servers, unknown tools and missing or mismatched call context", async () => {
    const h = approver();
    const req = elicitation();
    for (const request of [
      elicitation(MC_TOOL_NAMES.commit, "other"),
      elicitation("unknown"),
      { ...req, mcpCall: undefined },
      { ...req, mcpCall: { ...req.mcpCall, server: "other" } },
      { ...req, params: { ...req.params, serverName: "other" } },
      { ...req, params: { ...req.params, mode: "url" } },
      {
        ...req,
        params: { ...req.params, requestedSchema: { type: "object", properties: { answer: {} } } },
      },
    ])
      expect(await h.approve(request, undefined, signal())).toBe("decline");
    expect(await h.approve(req, undefined, AbortSignal.abort())).toBe("decline");
  });

  it("checks live grants and the shared superuser guard", async () => {
    const grants = [MC_TOOL_NAMES.reportPlan] as string[];
    const h = approver("read-only", grants);
    expect(await h.approve(elicitation(MC_TOOL_NAMES.reportPlan), undefined, signal())).toBe(
      "accept",
    );
    grants.length = 0;
    expect(await h.approve(elicitation(MC_TOOL_NAMES.reportPlan), undefined, signal())).toBe(
      "decline",
    );
    grants.push(MC_TOOL_NAMES.mergePr);
    expect(await h.approve(elicitation(MC_TOOL_NAMES.mergePr), undefined, signal())).toBe(
      "decline",
    );
    expect(h.record).toHaveBeenLastCalledWith(
      "flight-powers",
      expect.stringContaining(MC_TOOL_NAMES.mergePr),
    );
  });
});

describe("Codex refusal records", () => {
  it("accepts an ordinary local read pipeline without recording a refusal", async () => {
    const h = approver();
    expect(
      await h.approve(commandRequest("nl -ba apps/a.ts | sed -n '1,5p'"), undefined, signal()),
    ).toBe("accept");
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each([
    ["git commit -m x", "git-write"],
    ["gh pr view 1", "gh-cli"],
  ] as const)(
    "routes the retained hard gate for %s through the shared guard",
    async (command, rule) => {
      const h = approver();
      expect(await h.approve(commandRequest(command), undefined, signal())).toBe("decline");
      expect(h.record).toHaveBeenCalledWith(rule, expect.stringContaining(command));
    },
  );

  it("redacts secrets in the recorded command", async () => {
    const h = approver();
    const command = `git commit -m ghp_${"a".repeat(36)} API_KEY=hunter2`;
    expect(await h.approve(commandRequest(command), undefined, signal())).toBe("decline");
    expect(h.record).toHaveBeenCalledWith(
      "git-write",
      `${GUARD_RULES["git-write"]}: git commit: git commit -m [redacted] API_KEY=[redacted]`,
    );
  });

  const withSecrets = (knownSecrets: () => Promise<readonly string[]>) =>
    approver("writer", [], undefined, undefined, new TestLock(), false, undefined, knownSecrets);

  it("redacts a configured secret that no pattern matches, before cutting the excerpt", async () => {
    const secret = "hub-secret-0123456789abcdef";
    const h = withSecrets(async () => [secret]);
    // the secret straddles the excerpt's cut: redacting afterwards would keep its first half
    for (const command of [
      `git commit -m ${secret}`,
      `git commit -m ${"x".repeat(170)} ${secret}`,
    ])
      expect(await h.approve(commandRequest(command), undefined, signal())).toBe("decline");
    expect(h.record).toHaveBeenNthCalledWith(
      1,
      "git-write",
      `${GUARD_RULES["git-write"]}: git commit: git commit -m [redacted]`,
    );
    expect(h.record.mock.calls[1]?.[1]).not.toContain("hub-secret");
  });

  it("records no command when the secrets to redact cannot be read", async () => {
    const h = withSecrets(async () => {
      throw new Error("no keychain");
    });
    expect(await h.approve(commandRequest("git commit -m x"), undefined, signal())).toBe("decline");
    expect(h.record).toHaveBeenCalledWith("git-write", `${GUARD_RULES["git-write"]}: git commit`);
  });

  it("includes the whole refused chain, even when its amendment matches an allowed segment", async () => {
    const h = approver();
    const command = "sed -n 1p a && git commit -m x";
    expect(
      await h.approve(
        {
          id: 1,
          method: "item/commandExecution/requestApproval",
          params: {
            kind: "command",
            cwd,
            command: `/bin/zsh -lc '${command}'`,
            proposedExecpolicyAmendment: ["sed", "-n", "1p", "a"],
          },
        },
        undefined,
        signal(),
      ),
    ).toBe("decline");
    expect(h.record).toHaveBeenCalledWith(
      "git-write",
      `${GUARD_RULES["git-write"]}: git commit: ${command}`,
    );
  });

  it.each([false, true])(
    "strips controls and caps command and path details at 200 chars (aborted: %s)",
    async (aborted) => {
      const h = approver();
      const detail = `outside\n\t\u001b\u007f\u0085${"x".repeat(220)}`;
      const expected = `outside${"x".repeat(193)}`;
      const s = aborted ? AbortSignal.abort() : signal();
      for (const [method, params, paths] of [
        [
          "item/commandExecution/requestApproval",
          { kind: "command", cwd, command: detail },
          undefined,
        ],
        ["item/fileChange/requestApproval", {}, [detail, "other.ts"]],
      ] as const) {
        expect(await h.approve({ id: 1, method, params }, paths, s)).toBe("decline");
        expect(h.record).toHaveBeenLastCalledWith(
          "codex-allowlist",
          `${GUARD_RULES["codex-allowlist"]}: ${expected}`,
        );
      }
    },
  );

  it("includes all refused file paths and shared-guard refusals", async () => {
    const h = approver("read-only");
    expect(
      await h.approve(
        { id: 1, method: "item/fileChange/requestApproval", params: {} },
        ["apps/a.ts", "apps/b.ts"],
        signal(),
      ),
    ).toBe("decline");
    expect(h.record).toHaveBeenCalledWith(
      "read-only",
      expect.stringContaining("apps/a.ts, apps/b.ts"),
    );
  });
});

describe("Codex sandbox escalation", () => {
  const request = (id: number, itemId: string, extra: Record<string, unknown> = {}) => ({
    id,
    method: "item/commandExecution/requestApproval",
    params: { kind: "command", cwd, command: "/bin/zsh -lc 'ls apps'", itemId, ...extra },
  });

  it("accepts an ordinary first approval, which carries no reason", async () => {
    const h = approver();
    expect(await h.approve(request(1, "call_1"), undefined, signal())).toBe("accept");
    expect(await h.approve(request(2, "call_2"), undefined, signal())).toBe("accept");
    expect(h.record).not.toHaveBeenCalled();
  });

  it.each([
    "command failed; retry without sandbox?",
    // require_escalated arrives with the model's own justification as the reason
    "Need to write outside the workspace",
  ])("refuses a command approval with a reason: %j", async (reason) => {
    const h = approver();
    expect(await h.approve(request(1, "call_1", { reason }), undefined, signal())).toBe("decline");
    expect(h.record).toHaveBeenCalledWith("codex-allowlist", `${CODEX_ESCALATION_TEXT}: ls apps`);
  });

  it("refuses a second command approval for an item it was already asked about", async () => {
    const h = approver();
    expect(await h.approve(request(1, "call_1"), undefined, signal())).toBe("accept");
    expect(await h.approve(request(2, "call_1"), undefined, signal())).toBe("decline");
    expect(h.record).toHaveBeenCalledWith("codex-allowlist", `${CODEX_ESCALATION_TEXT}: ls apps`);
    // another approver (another run) starts with no items
    expect(await approver().approve(request(1, "call_1"), undefined, signal())).toBe("accept");
  });

  it("keys repeats on approvalId when Codex gives one (callbacks sharing an itemId)", async () => {
    const h = approver();
    expect(await h.approve(request(1, "call_1", { approvalId: "cb-1" }), undefined, signal())).toBe(
      "accept",
    );
    expect(await h.approve(request(2, "call_1", { approvalId: "cb-2" }), undefined, signal())).toBe(
      "accept",
    );
    expect(await h.approve(request(3, "call_1", { approvalId: "cb-1" }), undefined, signal())).toBe(
      "decline",
    );
    expect(h.record).toHaveBeenCalledTimes(1);
  });
});

it("approves a confined Git path relative to the approved command cwd", async () => {
  execFileSync("git", ["init", "-q", cwd]);
  mkdirSync(join(cwd, "apps"));
  const h = approver();
  expect(
    await h.approve(
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          cwd: join(cwd, "apps"),
          command: "/bin/zsh -lc 'git diff -- ../package.json'",
        },
      },
      undefined,
      signal(),
    ),
  ).toBe("accept");
});

describe("Codex check records", () => {
  const recorder = () => {
    const begun: unknown[][] = [];
    const checks: CheckRecorder = {
      begin: async (k, c, aliases) => void begun.push([k, c, aliases ?? []]),
      end: async () => {},
      lockedBy: (c) => lockedCheck(c, ["pnpm -s test:related"]),
      dropRun: () => {},
      lost: () => false,
      drops: () => [],
      pending: () => [],
    };
    return { begun, checks };
  };
  const request = (command: string, params: Record<string, unknown>) => {
    const r = commandRequest(command);
    return { ...r, params: { ...r.params, ...params } };
  };

  it("starts a record for an accepted shell command, keyed as the lock is (approval id, else item id)", async () => {
    const { begun, checks } = recorder();
    const h = approver("writer", [], undefined, checks);
    expect(
      await h.approve(request("pnpm -s lint", { itemId: "item-1" }), undefined, signal()),
    ).toBe("accept");
    expect(
      await h.approve(
        request("pnpm -s typecheck", { itemId: "item-2", approvalId: "appr-2" }),
        undefined,
        signal(),
      ),
    ).toBe("accept");
    expect(begun).toEqual([
      [{ runId: "run", toolUseId: "item-1" }, "pnpm -s lint", []],
      [
        { runId: "run", toolUseId: "appr-2" },
        "pnpm -s typecheck",
        [{ runId: "run", toolUseId: "item-2" }],
      ],
    ]);
  });

  it("declines a check or test while another call holds the checkout, naming it, and starts no record", async () => {
    const { begun, checks } = recorder();
    const held = "pnpm -s vitest run a.test.ts";
    checks.admit = async (k) => (k.toolUseId === "item-0" ? null : held);
    const tell = vi.fn();
    const h = approver("writer", [], undefined, checks, new TestLock(), false, tell);
    expect(await h.approve(request(held, { itemId: "item-0" }), undefined, signal())).toBe(
      "accept",
    );
    for (const [i, command] of ["pnpm -s typecheck", "pnpm -s vitest run b.test.ts"].entries()) {
      expect(
        await h.approve(request(command, { itemId: `item-${i + 1}` }), undefined, signal()),
      ).toBe("decline");
    }
    expect(tell).toHaveBeenCalledTimes(2);
    expect(tell.mock.calls[0]?.[0]).toContain(held);
    expect(tell.mock.calls[0]?.[0]).toContain("Wait for it");
    expect(begun).toHaveLength(1);
  });

  it("tells the seat the rule's text when a guard rule refuses", async () => {
    const tell = vi.fn();
    const h = approver("writer", [], undefined, undefined, new TestLock(), false, tell);
    const out = await h.approve(
      request("git push origin x", { itemId: "item-31" }),
      undefined,
      signal(),
    );
    expect(out).toBe("decline");
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell).toHaveBeenCalledWith(`${GUARD_RULES["git-write"]}: git push`);
  });

  it("tells the seat nothing when the signal is aborted", async () => {
    const tell = vi.fn();
    const h = approver("writer", [], undefined, undefined, new TestLock(), false, tell);
    const stopped = new AbortController();
    stopped.abort();
    expect(await h.approve(request("ls", { itemId: "item-32" }), undefined, stopped.signal)).toBe(
      "decline",
    );
    expect(tell).not.toHaveBeenCalled();
  });

  it("takes the test lock for a full suite but not a configured check, while another seat holds the lock", async () => {
    const { checks } = recorder();
    const lock = new TestLock();
    await lock.acquire(
      { runId: "other", toolUseId: "x" },
      "other-seat",
      "pnpm -s lint",
      1000,
      signal(),
    );
    const h = approver("writer", [], undefined, checks, lock);
    expect(
      await h.approve(request("pnpm -s typecheck", { itemId: "item-8" }), undefined, signal()),
    ).toBe("accept");
    const busy = new AbortController();
    const waiting = h.approve(
      request("pnpm -s test", { itemId: "item-9" }),
      undefined,
      busy.signal,
    );
    busy.abort();
    expect(await waiting).not.toBe("accept");
    // a command that is no check takes no lock
    expect(await h.approve(request("ls", { itemId: "item-10" }), undefined, signal())).toBe(
      "accept",
    );
  });

  it("keeps the lock for a suite sent to the background after the item completes", async () => {
    const lock = new TestLock();
    const h = approver("writer", [], undefined, undefined, lock);
    expect(
      await h.approve(request("pnpm -s test &", { itemId: "item-bg" }), undefined, signal()),
    ).toBe("accept");
    lock.release({ runId: "run", toolUseId: "item-bg" });
    expect(lock.state().holder).not.toBeNull();
    lock.releaseRun("run");
    expect(lock.state().holder).toBeNull();
  });

  it.each([
    "printf 'pnpm -s test\\n' | crontab -",
    `echo 'do shell script "pnpm -s test"' | osascript`,
  ])(
    "declines a full suite fed to a launcher on stdin (a Codex seat cannot pipe at all): %s",
    async (command) => {
      const h = approver("writer", [], undefined, undefined, new TestLock());
      expect(await h.approve(request(command, { itemId: "item-30" }), undefined, signal())).toBe(
        "decline",
      );
    },
  );

  it("keeps the lock of a related-tests run left in the background", async () => {
    const { checks } = recorder();
    const lock = new TestLock();
    const h = approver("writer", [], undefined, checks, lock);
    expect(
      await h.approve(
        request("pnpm run test:related &", { itemId: "item-rel" }),
        undefined,
        signal(),
      ),
    ).toBe("accept");
    lock.release({ runId: "run", toolUseId: "item-rel" });
    expect(lock.state().holder).not.toBeNull();
    lock.releaseRun("run");
    expect(lock.state().holder).toBeNull();
  });

  it("takes the test lock for the related-tests check", async () => {
    const { checks } = recorder();
    const lock = new TestLock();
    await lock.acquire(
      { runId: "other", toolUseId: "x" },
      "other-seat",
      "pnpm -s test",
      1000,
      signal(),
    );
    const h = approver("writer", [], undefined, checks, lock);
    const busy = new AbortController();
    const waiting = h.approve(
      request("pnpm -s test:related", { itemId: "item-11" }),
      undefined,
      busy.signal,
    );
    busy.abort();
    expect(await waiting).not.toBe("accept");
  });

  describe("a check queued behind a long lock hold", () => {
    const holdLock = async () => {
      const lock = new TestLock();
      const key = { runId: "other", toolUseId: "x" };
      await lock.acquire(key, "other-seat", "pnpm -s test", 1000, signal());
      return { lock, key };
    };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("keeps waiting past 10 minutes and runs once the lock frees", async () => {
      const { checks } = recorder();
      const { lock, key } = await holdLock();
      const h = approver("writer", [], undefined, checks, lock);
      const waiting = h.approve(
        request("pnpm -s test", { itemId: "item-20" }),
        undefined,
        signal(),
      );
      await vi.advanceTimersByTimeAsync(13 * 60_000);
      lock.release(key);
      expect(await waiting).toBe("accept");
    });

    it("tells the seat who holds the lock when the wait runs out", async () => {
      const { checks } = recorder();
      const { lock } = await holdLock();
      const tell = vi.fn();
      const h = approver("writer", [], undefined, checks, lock, false, tell);
      const waiting = h.approve(
        request("pnpm -s test", { itemId: "item-21" }),
        undefined,
        signal(),
      );
      await vi.advanceTimersByTimeAsync(CODEX_LOCK_WAIT_MS);
      expect(await waiting).toBe("decline");
      expect(tell).toHaveBeenCalledTimes(1);
      expect(tell.mock.calls[0]?.[0]).toContain("The test lock is busy");
      expect(tell.mock.calls[0]?.[0]).toContain("OTHER-SEAT");
      expect(tell.mock.calls[0]?.[0]).toContain("pnpm -s test");
    });
  });

  it("starts no record for a command run from a subfolder of the worktree", async () => {
    const { begun, checks } = recorder();
    const h = approver("writer", [], undefined, checks);
    mkdirSync(join(cwd, "apps"));
    const sub = request("pnpm -s lint", { itemId: "item-4", cwd: join(cwd, "apps") });
    expect(await h.approve(sub, undefined, signal())).toBe("accept");
    expect(begun).toEqual([]);
  });

  it("starts no record for a refused command", async () => {
    const { begun, checks } = recorder();
    const h = approver("writer", [], undefined, checks);
    const denied = request("git push origin x", { itemId: "item-3" });
    expect(await h.approve(denied, undefined, signal())).toBe("decline");
    expect(begun).toEqual([]);
  });
});
