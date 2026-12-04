import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  LAST_TEXT_MAX,
  LIVE_DETAIL_MAX,
  NO_REPORT_REASON_MAX,
  NO_REPORT_TEXT_MAX,
  SEAT_LAST_MESSAGE_MAX,
} from "@mc/core";
import { describe, expect, it, vi } from "vitest";
import { CMUX_CLEAR_MARK, foldTranscript } from "../src/run/streamjson.ts";
import { compactTranscriptLine, deltaHeartbeats } from "../src/runtime/transcript-compact.ts";

const lines = readFileSync(resolve(import.meta.dirname, "fixtures/iteration.sample.log"), "utf8")
  .split("\n")
  .filter((l) => l.length > 0);

describe("foldTranscript", () => {
  it("reads a sanitized aborted_streaming result (retro-1:20260101T000000Z)", () => {
    const line = readFileSync(
      resolve(import.meta.dirname, "fixtures/no-report-result.jsonl"),
      "utf8",
    ).trim();
    const f = foldTranscript(null, [line], 1);
    expect(f).toMatchObject({
      terminalReason: "aborted_streaming",
      resultSubtype: "error_during_execution",
      stopReason: "tool_use",
      numTurns: 9,
      error: null,
    });
  });

  it.each(["completed", "aborted_tools", "aborted_streaming"])(
    "captures terminal reason %s and API status",
    (terminal_reason) => {
      const f = foldTranscript(
        null,
        [JSON.stringify({ type: "result", terminal_reason, api_error_status: 429, num_turns: 4 })],
        1,
      );
      expect(f).toMatchObject({
        terminalReason: terminal_reason,
        apiErrorStatus: 429,
        numTurns: 4,
      });
    },
  );

  it.each(["user", "assistant"])(
    "resets result diagnostics on a new %s frame, across folds",
    (type) => {
      const previous = JSON.stringify({
        type: "result",
        stop_reason: "end_turn",
        subtype: "error_during_execution",
        terminal_reason: "aborted_tools",
        api_error_status: 500,
        errors: ["old error"],
        is_error: true,
        num_turns: 5,
      });
      const start = JSON.stringify({ type, message: { content: [] } });
      const a = foldTranscript(null, [previous], 1);
      const b = foldTranscript(a, [start], 2);
      expect(b).toMatchObject({
        stopReason: null,
        resultSubtype: null,
        terminalReason: "mid-turn (no result)",
        apiErrorStatus: null,
        numTurns: null,
        error: null,
        isError: false,
      });
      expect(b).toEqual(foldTranscript(null, [previous, start], 2));
      expect(a.terminalReason).toBe("aborted_tools");
    },
  );

  it("preserves a turn's stream error through empty result errors, then resets it", () => {
    const assistant = JSON.stringify({
      type: "assistant",
      error: "invalid_request",
      message: { content: [] },
    });
    const result = JSON.stringify({ type: "result", errors: [], is_error: true });
    const f = foldTranscript(null, [assistant, result], 1);
    expect(f.error).toBe("invalid_request");
    expect(
      foldTranscript(f, [JSON.stringify({ type: "user", message: { content: [] } })], 2).error,
    ).toBeNull();
  });

  it.each(["user", "assistant"])(
    "keeps the last assistant text when a %s starts a new turn",
    (type) => {
      const lines = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Last useful text." }] },
        }),
        JSON.stringify({ type: "result", num_turns: 9 }),
      ];
      const previous = foldTranscript(null, lines, 1);
      const start = JSON.stringify({ type, message: { content: [] } });
      const next = foldTranscript(previous, [start], 2);
      expect(next.lastAssistantText).toBe("Last useful text.");
      expect(next.resultCount).toBe(1);
      expect(next).toEqual(foldTranscript(null, [...lines, start], 2));
    },
  );

  it("caps structured reasons at the named limit", () => {
    const long = "x".repeat(NO_REPORT_REASON_MAX + 100);
    const f = foldTranscript(
      null,
      [JSON.stringify({ type: "result", stop_reason: long, subtype: long, terminal_reason: long })],
      1,
    );
    for (const reason of [f.stopReason, f.resultSubtype, f.terminalReason])
      expect(reason).toHaveLength(NO_REPORT_REASON_MAX);
  });

  it("folds the fixture into run facts", () => {
    const f = foldTranscript(null, lines, 123_000);
    expect(f.sessionId).toBe("11111111-2222-4333-8444-555555555555");
    expect(f.model).toBe("claude-opus-5-5");
    expect(f.permissionMode).toBe("acceptEdits");
    expect(f.branch).toBe("fix/3757-fence-reacquire");
    expect(f.costUsd).toBe(2.4711);
    expect(f.resultCount).toBe(1);
    expect(f.isError).toBe(false);
    // Input and cache are the streamed messages (msg_fixture_1 seen twice, last wins); output is
    // the one result line's own count (the streamed 162 is not the final figure).
    expect(f.tokens).toEqual({
      input: 4,
      output: 1,
      cacheRead: 12628 + 70733,
      cacheCreate: 58105 + 3447,
    });
    expect(f.rateLimits).toEqual([
      { window: "5h", utilization: 7, resetsAt: 1792227600_000, at: 123_000 },
      { window: "7d", utilization: 41, resetsAt: 1792548000_000, at: 123_000 },
    ]);
  });

  it("folding in two chunks equals folding in one, including the split duplicate id", () => {
    const whole = foldTranscript(null, lines, 5);
    // split between the two assistant lines that share a message id
    const a = foldTranscript(null, lines.slice(0, 4), 5);
    const b = foldTranscript(a, lines.slice(4), 5);
    expect(b).toEqual(whole);
  });

  it("folding on never changes the earlier facts", () => {
    const a = foldTranscript(null, lines.slice(0, 4), 5);
    const before = structuredClone(a);
    // lines[1] is the rate_limit_event: folding on must push into a copy, not a's list
    foldTranscript(a, [...lines.slice(4), lines[1] as string], 5);
    expect(a).toEqual(before);
  });

  it("skips non-JSON and truncated lines without throwing", () => {
    const f = foldTranscript(
      null,
      ["=== studio-build-loop fire START ===", '{"type":"assistant","mess', ...lines],
      1,
    );
    expect(f.model).toBe("claude-opus-5-5");
    expect(f.tokens.output).toBe(1); // the result line's count, not the streamed 162
  });

  it("uses the last result cost and last branch; flags errors", () => {
    const f = foldTranscript(
      null,
      [
        JSON.stringify({ type: "system", subtype: "vcs_state_changed", kind: "push", branch: "a" }),
        JSON.stringify({ type: "system", subtype: "vcs_state_changed", kind: "push", branch: "b" }),
        JSON.stringify({ type: "system", subtype: "vcs_state_changed", kind: "push" }),
        JSON.stringify({ type: "result", total_cost_usd: 1, is_error: false }),
        JSON.stringify({ type: "result", total_cost_usd: 3, is_error: true }),
      ],
      1,
    );
    expect(f.branch).toBe("b");
    expect(f.costUsd).toBe(3);
    expect(f.resultCount).toBe(2);
    expect(f.isError).toBe(true);
  });

  it("sums the cost across CLI sessions, counting each session's latest figure once", () => {
    const init = (id: string) =>
      JSON.stringify({ type: "system", subtype: "init", session_id: id });
    const result = (id: string, cost: number) =>
      JSON.stringify({ type: "result", session_id: id, total_cost_usd: cost });
    const first = foldTranscript(null, [init("old"), result("old", 4.5)], 1);
    expect(first.costUsd).toBe(4.5);
    const next = foldTranscript(first, [init("new"), result("new", 0.75)], 2);
    expect(next.costUsd).toBe(5.25);
    // the old session resumes: its cumulative figure replaces its earlier one
    expect(foldTranscript(next, [init("old"), result("old", 5)], 3).costUsd).toBe(5.75);
  });

  it("retains the latest top-level stop reason and full cleaned assistant text across folds", () => {
    const assistant = (text: string, stop: string | null, extra = {}) =>
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text }], stop_reason: stop },
        ...extra,
      });
    const a = foldTranscript(null, [assistant("First sentence. Second sentence.", "end_turn")], 1);
    const b = foldTranscript(
      a,
      [
        assistant("child", "max_tokens", { parent_tool_use_id: "child" }),
        JSON.stringify({ type: "result", is_error: false, subtype: "success" }),
      ],
      1,
    );
    expect(b.lastAssistantText).toBe("First sentence. Second sentence.");
    expect(b.stopReason).toBe("end_turn");
    const c = foldTranscript(
      b,
      [
        assistant(`\x1b[31mcontext limit ghp_${"a".repeat(25)}`, "model_context_window_exceeded"),
        JSON.stringify({
          type: "result",
          is_error: true,
          subtype: "error_during_execution",
          errors: ["Context exhausted"],
        }),
      ],
      1,
    );
    expect(c.stopReason).toBe("model_context_window_exceeded");
    expect(c.isError).toBe(true);
    expect(c.error).toBe("Context exhausted");
    expect(c.resultSubtype).toBe("error_during_execution");
    expect(c.lastAssistantText).toBe("context limit [redacted]");
    expect(a.lastAssistantText).toBe("First sentence. Second sentence.");
    const d = foldTranscript(c, [assistant("x".repeat(NO_REPORT_TEXT_MAX + 100), "max_tokens")], 1);
    expect(d.lastAssistantText).toHaveLength(NO_REPORT_TEXT_MAX);
  });

  it("keeps a stream error even when the CLI dies before a result", () => {
    const f = foldTranscript(
      null,
      [
        JSON.stringify({
          type: "assistant",
          error: "invalid_request",
          message: { content: [{ type: "text", text: "Context limit reached" }] },
        }),
      ],
      1,
    );
    expect(f.isError).toBe(true);
    expect(f.error).toBe("invalid_request");
    expect(f.resultSubtype).toBeNull();
  });

  const published = (branch?: string) =>
    JSON.stringify({
      type: "system",
      subtype: "code_change_published",
      provider: "github",
      url: "https://github.com/o/r/pull/1",
      action: "created",
      ...(branch ? { branch } : {}),
    });

  it("takes the branch from the last code_change_published when there is no vcs_state_changed", () => {
    const f = foldTranscript(
      null,
      [published("feat/studio-1600-a"), published(), published("feat/studio-1600-b")],
      1,
    );
    expect(f.branch).toBe("feat/studio-1600-b");
  });

  it("prefers vcs_state_changed over code_change_published, across chunks", () => {
    const vcs = JSON.stringify({
      type: "system",
      subtype: "vcs_state_changed",
      kind: "push",
      branch: "fix/1-vcs",
    });
    const whole = foldTranscript(null, [vcs, published("feat/studio-2-pub")], 1);
    expect(whole.branch).toBe("fix/1-vcs");
    const a = foldTranscript(null, [published("feat/studio-2-pub")], 1);
    expect(a.branch).toBe("feat/studio-2-pub");
    const b = foldTranscript(a, [vcs], 1);
    expect(b.branch).toBe("fix/1-vcs");
    const c = foldTranscript(b, [published("feat/studio-3-later")], 1);
    expect(c.branch).toBe("fix/1-vcs");
  });

  it("cleans branch names from vcs_state_changed and code_change_published", () => {
    const dirty = (subtype: string, branch: string) =>
      JSON.stringify({ type: "system", subtype, kind: "push", branch });
    expect(
      foldTranscript(null, [dirty("vcs_state_changed", "\u001b[31mfix/1-a\u001b[0m")], 1).branch,
    ).toBe("fix/1-a");
    expect(
      foldTranscript(
        null,
        [dirty("code_change_published", "feat/ghp_abcdefghijklmnopqrstuvwxyz0123")],
        1,
      ).branch,
    ).toBe("feat/[redacted]");
    // A branch made only of control characters is no branch.
    expect(foldTranscript(null, [dirty("vcs_state_changed", "\u0007\u0008")], 1).branch).toBeNull();
  });

  it("returns empty facts for no lines", () => {
    const f = foldTranscript(null, [], 1);
    expect(f).toMatchObject({ sessionId: null, costUsd: null, resultCount: 0, rateLimits: [] });
    expect(f.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
  });
});

const agentLines = readFileSync(resolve(import.meta.dirname, "fixtures/stream/agent.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.length > 0);
const T = (iso: string) => Date.parse(iso);
const MIN = 60_000;

describe("foldTranscript digest", () => {
  const d = foldTranscript(null, agentLines, 1).digest;

  it("folding in three chunks equals folding at once", () => {
    // Split inside msg_a1's repeated blocks and between a tool_use and its result.
    const a = foldTranscript(null, agentLines.slice(0, 7), 1);
    const b = foldTranscript(a, agentLines.slice(7, 13), 1);
    const c = foldTranscript(b, agentLines.slice(13), 1);
    expect(c.digest).toEqual(d);
    // Folding on from `a` again is unaffected by the folds that went before.
    expect(foldTranscript(a, agentLines.slice(7), 1).digest).toEqual(d);
  });

  it("counts a message repeated per content block once in turns, turnUsage and minuteTokens", () => {
    expect(d.turns).toBe(4);
    expect(d.turnUsage).toEqual([
      { input: 10, output: 50, cacheRead: 5000 },
      { input: 5, output: 20, cacheRead: 6000 },
      { input: 3, output: 40, cacheRead: 6200 },
      { input: 2, output: 15, cacheRead: 6500 },
    ]);
    // Every frame's de-duplicated usage, subagents included (msg_s1 at 10:02).
    expect(d.minuteTokens).toEqual([
      [T("2026-10-18T10:00:00Z"), 60],
      [T("2026-10-18T10:01:00Z"), 25],
      [T("2026-10-18T10:02:00Z"), 43 + 130],
      [T("2026-10-18T10:05:00Z"), 17],
    ]);
    for (const [at] of d.minuteTokens) expect(at % MIN).toBe(0);
  });

  it("drops minute buckets that end 120 minutes or more before the newest event", () => {
    const later = JSON.stringify({
      type: "assistant",
      message: { id: "msg_late", content: [], usage: { input_tokens: 1, output_tokens: 1 } },
      parent_tool_use_id: null,
      timestamp: "2026-10-18T12:01:30.000Z",
    });
    const f = foldTranscript(null, [...agentLines, later], 1).digest;
    // The window is (10:01:30, 12:01:30]: 10:00 ends before it, 10:01 overlaps it.
    expect(f.minuteTokens).toEqual([
      [T("2026-10-18T10:01:00Z"), 25],
      [T("2026-10-18T10:02:00Z"), 173],
      [T("2026-10-18T10:05:00Z"), 17],
      [T("2026-10-18T12:01:00Z"), 2],
    ]);
  });

  it("counts top-level tool calls and tracks the live tool", () => {
    expect(d.toolCalls).toBe(4);
    expect(d.liveTool).toEqual({
      name: "Bash",
      since: T("2026-10-18T10:05:01Z"),
      detail: "gh pr view 7",
      command: "gh pr view 7",
    });
    // Mid-run: the Agent call is live while its subagent works.
    const mid = foldTranscript(null, agentLines.slice(0, 18), 1).digest;
    expect(mid.liveTool).toEqual({
      name: "Agent",
      since: T("2026-10-18T10:02:00Z"),
      detail: "Explore",
    });
    expect(mid.toolCalls).toBe(3);
  });

  it("records per-tool calls, failures and durations, subagent frames included", () => {
    expect(Object.getPrototypeOf(d.tools)).toBeNull();
    expect({ ...d.tools }).toEqual({
      Bash: {
        calls: 2,
        failed: 0,
        durationsMs: [30_000],
        slowest: { detail: "pnpm test", durationMs: 30_000 },
      },
      Read: {
        calls: 1,
        failed: 1,
        durationsMs: [1000],
        slowest: { detail: "missing.ts", durationMs: 1000 },
      },
      Agent: {
        calls: 1,
        failed: 0,
        durationsMs: [100_000],
        slowest: { detail: "Explore", durationMs: 100_000 },
      },
      Grep: {
        calls: 1,
        failed: 0,
        durationsMs: [1000],
        slowest: { detail: "foldTranscript", durationMs: 1000 },
      },
    });
  });

  it("keeps the last 50 durations per tool and treats __proto__ as a plain tool name", () => {
    const lines: string[] = [];
    for (let i = 0; i < 55; i++) {
      const at = T("2026-10-18T10:00:00Z") + i * MIN;
      lines.push(
        JSON.stringify({
          type: "assistant",
          message: { id: `m${i}`, content: [{ type: "tool_use", id: `t${i}`, name: "__proto__" }] },
          parent_tool_use_id: null,
          timestamp: new Date(at).toISOString(),
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "x" }] },
          parent_tool_use_id: null,
          timestamp: new Date(at + i).toISOString(),
        }),
      );
    }
    const t = foldTranscript(null, lines, 1).digest.tools;
    expect(Object.keys(t)).toEqual(["__proto__"]);
    const p = Object.getOwnPropertyDescriptor(t, "__proto__")?.value as (typeof t)[string];
    expect(p?.calls).toBe(55);
    expect(p?.durationsMs).toHaveLength(50);
    expect(p?.durationsMs[0]).toBe(5);
    expect(p?.durationsMs[49]).toBe(54);
  });

  it("takes the context from the latest top-level usage and the window from the result", () => {
    expect(d.model).toBe("claude-opus-5-5");
    expect(d.contextTokens).toBe(2 + 6500 + 50);
    expect(d.contextWindow).toBe(1_000_000);
    expect(d.lastEventAt).toBe(T("2026-10-18T10:05:01Z"));
  });

  it("has no context window before any result line (a running run)", () => {
    const resultAt = agentLines.findIndex((l) => l.startsWith('{"type":"result"'));
    const running = foldTranscript(null, agentLines.slice(0, resultAt), 1).digest;
    expect(running.contextWindow).toBeNull();
    // The subagent's frames do not move the (top-level) context.
    expect(running.contextTokens).toBe(3 + 6200 + 100);
  });

  it("forgets the context at a cmux /clear, until the new session's first reply", () => {
    const reply = (id: string, input: number) =>
      JSON.stringify({
        type: "assistant",
        message: { id, content: [{ type: "text", text: "ok" }], usage: { input_tokens: input } },
      });
    const clear = JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "s2",
      [CMUX_CLEAR_MARK]: true,
    });
    const user = JSON.stringify({ type: "user", message: { content: "hello" } });
    const cleared = foldTranscript(null, [reply("m1", 90_000), clear, user], 1);
    expect(cleared.digest.contextTokens).toBeNull();
    expect(cleared.sessionId).toBe("s2");
    expect(
      foldTranscript(null, [reply("m1", 90_000), clear, user, reply("m2", 4)], 1).digest
        .contextTokens,
    ).toBe(4);
    // a resume's init in print mode carries the session's context on
    const resumed = JSON.stringify({ type: "system", subtype: "init", session_id: "s1" });
    expect(foldTranscript(null, [reply("m1", 90_000), resumed], 1).digest.contextTokens).toBe(
      90_000,
    );
  });

  it("tracks local_agent subagents only, ending on the notification's final numbers", () => {
    expect(d.subagents).toEqual([
      {
        taskId: "task_sub1",
        type: "Explore",
        description: "Find the fold",
        status: "completed",
        tokens: 98_111,
        toolUses: 12,
        durationMs: 95_000,
      },
      {
        taskId: "task_sub2",
        type: "general-purpose",
        description: "Check CI",
        status: "stopped",
        tokens: null,
        toolUses: null,
        durationMs: null,
      },
    ]);
    const progressAt = agentLines.findIndex((l) => l.includes('"subtype":"task_progress"'));
    const mid = foldTranscript(null, agentLines.slice(0, progressAt + 2), 1).digest;
    // After task_progress and a null-status task_updated: still running, on progress numbers.
    expect(mid.subagents[0]).toMatchObject({ status: "running", tokens: 10_673, toolUses: 1 });
  });

  it("does not let a task_progress after the notification replace its final numbers", () => {
    const progressLine = agentLines.find((l) => l.includes('"subtype":"task_progress"')) ?? "";
    const f = foldTranscript(null, [...agentLines, progressLine], 1).digest;
    expect(f.subagents[0]).toMatchObject({ tokens: 98_111, toolUses: 12, durationMs: 95_000 });
  });

  it("cleans subagent descriptions", () => {
    const start = JSON.stringify({
      type: "system",
      subtype: "task_started",
      task_id: "t9",
      task_type: "local_agent",
      subagent_type: "Explore",
      description: "\u001b[31mred\u001b[0m with ghp_abcdefghijklmnopqrstuvwxyz0123",
    });
    expect(foldTranscript(null, [start], 1).digest.subagents[0]?.description).toBe(
      "red with [redacted]",
    );
  });

  it("ignores a task_updated status that names an Object.prototype member", () => {
    const start = JSON.stringify({
      type: "system",
      subtype: "task_started",
      task_id: "t9",
      task_type: "local_agent",
      subagent_type: "Explore",
      description: "x",
    });
    const patch = (status: string) =>
      JSON.stringify({ type: "system", subtype: "task_updated", task_id: "t9", patch: { status } });
    const note = (status: string) =>
      JSON.stringify({ type: "system", subtype: "task_notification", task_id: "t9", status });
    for (const s of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const f = foldTranscript(null, [start, patch(s), note(s)], 1).digest;
      expect(f.subagents[0]?.status, s).toBe("running");
    }
  });

  it("cleans tool names (tools keys and the live tool) and the model at fold time", () => {
    const dirty = "\u001b[31mBash\u001b[0m ghp_abcdefghijklmnopqrstuvwxyz0123";
    const f = foldTranscript(
      null,
      [
        JSON.stringify({
          type: "system",
          subtype: "init",
          session_id: "s",
          model: "opus\u0007 sk-ant-abcdefghijklmnopqrstuvwxyz",
        }),
        JSON.stringify({
          type: "assistant",
          message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: dirty }] },
          parent_tool_use_id: null,
          timestamp: "2026-10-18T10:00:00.000Z",
        }),
        JSON.stringify({
          type: "result",
          modelUsage: { "opus\u0007 sk-ant-abcdefghijklmnopqrstuvwxyz": { contextWindow: 9 } },
        }),
        JSON.stringify({
          type: "assistant",
          message: { id: "m2", content: [{ type: "tool_use", id: "t2", name: dirty }] },
          parent_tool_use_id: null,
          timestamp: "2026-10-18T10:01:00.000Z",
        }),
      ],
      1,
    );
    expect(f.model).toBe("opus [redacted]");
    expect(f.digest.model).toBe("opus [redacted]");
    // The window lookup still finds the (cleaned) model's entry.
    expect(f.digest.contextWindow).toBe(9);
    expect(Object.keys(f.digest.tools)).toEqual(["Bash [redacted]"]);
    expect(f.digest.liveTool?.name).toBe("Bash [redacted]");
  });

  it("names a tool made only of control characters (unnamed)", () => {
    const f = foldTranscript(
      null,
      [
        JSON.stringify({
          type: "assistant",
          message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "\u0001\u0002" }] },
          parent_tool_use_id: null,
          timestamp: "2026-10-18T10:00:00.000Z",
        }),
      ],
      1,
    );
    expect(Object.keys(f.digest.tools)).toEqual(["(unnamed)"]);
  });

  it("clears the live tool on a result line when the last top-level call never got a result", () => {
    const use = JSON.stringify({
      type: "assistant",
      message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash" }] },
      parent_tool_use_id: null,
      timestamp: "2026-10-18T10:00:00.000Z",
    });
    const result = JSON.stringify({ type: "result", total_cost_usd: 1 });
    expect(foldTranscript(null, [use], 1).digest.liveTool?.name).toBe("Bash");
    expect(foldTranscript(null, [use, result], 1).digest.liveTool).toBeNull();
    // Across chunks too.
    const a = foldTranscript(null, [use], 1);
    expect(foldTranscript(a, [result], 1).digest.liveTool).toBeNull();
    // A late result still records the call's duration.
    const late = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      parent_tool_use_id: null,
      timestamp: "2026-10-18T10:00:05.000Z",
    });
    const f = foldTranscript(null, [use, result, late], 1).digest;
    expect(f.liveTool).toBeNull();
    expect(f.tools.Bash?.durationsMs).toEqual([5000]);
  });

  it("does not treat heartbeat tool_progress lines as frames", () => {
    const hb = JSON.stringify({
      type: "tool_progress",
      tool_use_id: "toolu_4-heartbeat-9",
      tool_name: "Bash",
      parent_tool_use_id: "toolu_4",
      heartbeat: true,
    });
    const f = foldTranscript(null, [...agentLines, hb, hb], 1).digest;
    expect(f).toEqual(d);
  });

  it("skips unknown line types and stream_event lines", () => {
    const withoutNoise = agentLines.filter(
      (l) => !l.includes('"subtype":"informational"') && !l.startsWith('{"type":"stream_event"'),
    );
    expect(foldTranscript(null, withoutNoise, 1).digest).toEqual(d);
    // A stream_event line is skipped by its prefix, before JSON.parse.
    const parse = vi.spyOn(JSON, "parse");
    try {
      foldTranscript(null, ['{"type":"stream_event","event":{}}'], 1);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("keeps folding rate_limit_event and tokens alongside the digest", () => {
    const f = foldTranscript(null, agentLines, 7);
    expect(f.rateLimits.map((r) => r.window)).toEqual(["5h", "7d"]);
    expect(f.tokens).toEqual({ input: 120, output: 1, cacheRead: 25_700, cacheCreate: 1350 });
  });

  it("returns an empty digest for no lines", () => {
    expect(foldTranscript(null, [], 1).digest).toEqual({
      tasks: [],
      attemptUsage: [],
      toolStarts: [],
      toolCalls: 0,
      turns: 0,
      lastEventAt: null,
      lastOutputAt: null,
      model: null,
      contextTokens: null,
      contextWindow: null,
      liveTool: null,
      lastText: null,
      tools: {},
      subagents: [],
      minuteTokens: [],
      turnUsage: [],
      background: [],
      compactions: 0,
      costTokens: null,
      speed: { tokensPerSec: null, turnMs: null, firstTokenMs: null },
    });
  });
});

describe("foldTranscript compactions", () => {
  const boundary = (extra = {}) =>
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 180_000 },
      ...extra,
    });

  it("counts top-level compact_boundary lines and ignores a subagent's", () => {
    const lines = [boundary(), boundary({ parent_tool_use_id: "toolu_9" }), boundary()];
    expect(foldTranscript(null, lines, 1).digest.compactions).toBe(2);
  });

  it("folds in chunks like at once", () => {
    const lines = [boundary(), boundary()];
    const once = foldTranscript(null, lines, 1);
    const chunked = foldTranscript(foldTranscript(null, lines.slice(0, 1), 1), lines.slice(1), 1);
    expect(chunked.digest.compactions).toBe(2);
    expect(chunked.digest).toEqual(once.digest);
  });
});

describe("foldTranscript background tasks", () => {
  const started = (task_id: string, task_type: string, description: string, extra = {}) =>
    JSON.stringify({
      type: "system",
      subtype: "task_started",
      task_id,
      tool_use_id: `tu_${task_id}`,
      description,
      is_backgrounded: true,
      task_type,
      ...extra,
    });
  const updated = (task_id: string, patch: Record<string, unknown>) =>
    JSON.stringify({ type: "system", subtype: "task_updated", task_id, patch });
  const notified = (task_id: string, status: string) =>
    JSON.stringify({ type: "system", subtype: "task_notification", task_id, status, summary: "s" });
  const result = JSON.stringify({ type: "result", total_cost_usd: 1, is_error: false });

  it("tracks every task in flight, any type, from task_started", () => {
    const f = foldTranscript(
      null,
      [
        started("b1", "local_bash", "pnpm test"),
        started("a1", "local_agent", "Find the fold", { subagent_type: "Explore" }),
      ],
      1,
    ).digest;
    expect(f.background).toEqual([
      { taskId: "b1", description: "pnpm test", type: "local_bash" },
      { taskId: "a1", description: "Find the fold", type: "local_agent" },
    ]);
  });

  // The run #28 shape: a result line, then a background shell still running.
  it("keeps a task open across a result line", () => {
    const f = foldTranscript(null, [started("b1", "local_bash", "long suite"), result], 1).digest;
    expect(f.background.map((b) => b.taskId)).toEqual(["b1"]);
  });

  it("closes a task on task_notification with any status", () => {
    for (const status of ["completed", "failed", "killed", "stopped"]) {
      const f = foldTranscript(null, [started("b1", "local_bash", "x"), notified("b1", status)], 1);
      expect(f.digest.background, status).toEqual([]);
    }
  });

  it("closes a task on task_updated with a final status, not on other patches", () => {
    for (const status of ["completed", "failed", "killed", "stopped"]) {
      const f = foldTranscript(
        null,
        [started("b1", "local_bash", "x"), updated("b1", { status, end_time: 1 })],
        1,
      );
      expect(f.digest.background, status).toEqual([]);
    }
    for (const patch of [{ is_backgrounded: true }, { status: null }, { status: "running" }]) {
      const f = foldTranscript(null, [started("b1", "local_bash", "x"), updated("b1", patch)], 1);
      expect(
        f.digest.background.map((b) => b.taskId),
        JSON.stringify(patch),
      ).toEqual(["b1"]);
    }
    for (const s of ["__proto__", "constructor", "toString"]) {
      const f = foldTranscript(
        null,
        [started("b1", "local_bash", "x"), updated("b1", { status: s })],
        1,
      );
      expect(f.digest.background, s).toHaveLength(1);
    }
  });

  it("folds in chunks like at once; a repeated task_started does not add the task twice", () => {
    const lines = [
      started("b1", "local_bash", "a"),
      started("b2", "local_bash", "b"),
      started("b2", "local_bash", "b"),
      notified("b1", "completed"),
      result,
    ];
    const whole = foldTranscript(null, lines, 1).digest;
    const a = foldTranscript(null, lines.slice(0, 2), 1);
    expect(foldTranscript(a, lines.slice(2), 1).digest).toEqual(whole);
    expect(a.digest.background).toHaveLength(2);
    expect(whole.background).toEqual([{ taskId: "b2", description: "b", type: "local_bash" }]);
  });

  it("cleans the description and type", () => {
    const f = foldTranscript(
      null,
      [
        started(
          "b1",
          "\u001b[31mlocal_bash",
          "\u001b[31mred\u001b[0m ghp_abcdefghijklmnopqrstuvwxyz0123",
        ),
      ],
      1,
    ).digest;
    expect(f.background).toEqual([
      { taskId: "b1", description: "red [redacted]", type: "local_bash" },
    ]);
  });
});

describe("foldTranscript PRs and summary", () => {
  const pr = (identifier: unknown, over: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "system",
      subtype: "code_change_published",
      provider: "github",
      url: `https://github.com/Owner-A/repo-b/pull/${String(identifier)}`,
      repo: "Owner-A/repo-b",
      identifier,
      action: "created",
      ...over,
    });
  const result = (text: unknown) =>
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text });

  it("collects each GitHub PR once, in first-seen order, from code_change_published", () => {
    const f = foldTranscript(
      null,
      [
        pr("1767"),
        pr("1767", { action: "pushed" }),
        pr("abc"),
        pr("1769"),
        pr("12", { provider: "gitlab" }),
        pr("13", { repo: undefined }),
      ],
      1,
    );
    expect(f.prs).toEqual([
      { repo: "Owner-A/repo-b", number: 1767 },
      { repo: "Owner-A/repo-b", number: 1769 },
    ]);
  });

  it("folding PRs in chunks equals folding them at once, and never mutates the earlier facts", () => {
    const a = foldTranscript(null, [pr("1767")], 1);
    const b = foldTranscript(a, [pr("1767"), pr("1769")], 1);
    expect(a.prs).toEqual([{ repo: "Owner-A/repo-b", number: 1767 }]);
    expect(b.prs.map((p) => p.number)).toEqual([1767, 1769]);
  });

  it("cleans the repo name", () => {
    const f = foldTranscript(null, [pr("5", { repo: "Owner-A/\u001b[31mrepo-b" })], 1);
    expect(f.prs).toEqual([{ repo: "Owner-A/repo-b", number: 5 }]);
  });

  it("takes the summary from the latest result", () => {
    expect(foldTranscript(null, [pr("1")], 1).summary).toBeNull();
    const f = foldTranscript(
      null,
      [result("First attempt failed. Retrying"), result("**Merged** PR #1767. CI green.")],
      1,
    );
    expect(f.summary).toBe("Merged PR #1767. CI green.");
    const g = foldTranscript(f, [result("Then stopped at quota.\nMore")], 1);
    expect(g.summary).toBe("Then stopped at quota. More");
    expect(f.summary).toBe("Merged PR #1767. CI green.");
  });

  it("skips the DONE marker and describes the work", () => {
    const f = foldTranscript(
      null,
      [result("DONE. The draft PR is #174 (Closes #167). `reconcile` is in place.")],
      1,
    );
    expect(f.summary).toBe("The draft PR is #174 (Closes #167). reconcile is in place.");
    expect(foldTranscript(null, [result("x ".repeat(500))], 1).summary?.length).toBeLessThanOrEqual(
      240,
    );
  });
});

describe("foldTranscript live tool detail and last text", () => {
  const CWD = "/work/repo";
  const init = JSON.stringify({ type: "system", subtype: "init", cwd: CWD });
  const frame = (content: unknown[], at = "2026-10-21T10:00:00.000Z") =>
    JSON.stringify({
      type: "assistant",
      message: { id: `m-${at}`, content },
      parent_tool_use_id: null,
      timestamp: at,
    });
  const use = (name: string, input: unknown) =>
    frame([{ type: "tool_use", id: "t1", name, input }]);
  const detailOf = (name: string, input: unknown) =>
    foldTranscript(null, [init, use(name, input)], 1).digest.liveTool?.detail;

  it("Bash: the first line of the command, cut to 80 characters", () => {
    expect(LIVE_DETAIL_MAX).toBe(80);
    expect(detailOf("Bash", { command: "pnpm -s test\necho done" })).toBe("pnpm -s test");
    expect(detailOf("Bash", { command: "x".repeat(200) })).toBe(`${"x".repeat(79)}…`);
  });
  it("Bash: the live tool keeps the command whole to 200 characters, spaces folded", () => {
    const live = (command: string) =>
      foldTranscript(null, [init, use("Bash", { command })], 1).digest.liveTool;
    expect(live("until [ -s f ]\ndo sleep 5\ndone")?.command).toBe(
      "until [ -s f ] do sleep 5 done",
    );
    expect(live("x".repeat(300))?.command).toBe(`${"x".repeat(199)}…`);
    expect(live(`${"word ".repeat(60)}`.trim())?.command?.endsWith("…")).toBe(true);
    expect(live("x".repeat(200))?.command).toBe("x".repeat(200));
    expect(live(`cd ${CWD} && make`)?.command).toBe("make");
  });
  const progress = (output: string) =>
    JSON.stringify({
      type: "progress",
      parentToolUseID: "t1",
      timestamp: "2026-10-21T10:01:00.000Z",
      data: { type: "bash_progress", fullOutput: output },
    });
  it("a shell loop whose output repeats one line names it as repeating", () => {
    const loop = { command: "until [ -s out ]; do sleep 5; done" };
    const live = (lines: string[]) =>
      foldTranscript(null, [init, use("Bash", loop), ...lines], 1).digest.liveTool;
    expect(
      live([
        progress("zsh: no matches found: a\nzsh: no matches found: a\nzsh: no matches found: a\n"),
      ])?.repeating,
    ).toBe("zsh: no matches found: a");
    expect(live([progress("one\ntwo\nthree\n")])?.repeating ?? null).toBeNull();
    // not a shell loop: a build may print the same line
    const plain = foldTranscript(
      null,
      [init, use("Bash", { command: "make" }), progress("a\na\na\n")],
      1,
    ).digest.liveTool;
    expect(plain?.repeating ?? null).toBeNull();
  });
  it("folds repeated output from the persisted Codex command runtime format", () => {
    const raw = readFileSync(
      resolve(import.meta.dirname, "fixtures/stream/codex-loop.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n");
    const heartbeats = deltaHeartbeats();
    const persisted = raw.flatMap((line) => {
      const kept = compactTranscriptLine(line, heartbeats);
      return kept === null ? [] : [kept];
    });
    expect(foldTranscript(null, persisted, 1, "codex").digest.liveTool).toMatchObject({
      name: "Bash",
      command: "until [ -s out ]; do sleep 5; done",
      repeating: "zsh: no matches found: out",
    });
  });
  it("Bash: skips blank lines, and a command with nothing on its lines has no detail", () => {
    expect(detailOf("Bash", { command: "\n  \n  pnpm -s lint  \nnext" })).toBe("pnpm -s lint");
    expect(detailOf("Bash", { command: "  \n\t\n" })).toBeNull();
  });
  it("Bash: a cut detail ends in … and never in a space, by code point", () => {
    const words = detailOf("Bash", { command: "abcdefg ".repeat(30) }) as string;
    expect(words.length).toBeLessThanOrEqual(LIVE_DETAIL_MAX);
    expect(words.endsWith("abcdefg…")).toBe(true);
    const emoji = detailOf("Bash", { command: "😀".repeat(200) }) as string;
    expect(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(emoji),
    ).toBe(false);
    expect(Array.from(emoji)).toHaveLength(LIVE_DETAIL_MAX);
  });
  it("Bash: drops a leading cd into the run's cwd", () => {
    expect(detailOf("Bash", { command: `cd ${CWD} && git status -sb` })).toBe("git status -sb");
    expect(detailOf("Bash", { command: `cd "${CWD}/" && git log` })).toBe("git log");
    expect(detailOf("Bash", { command: `cd ${CWD}; git diff` })).toBe("git diff");
    expect(detailOf("Bash", { command: `cd ${CWD}\ngit show` })).toBe("git show");
    expect(detailOf("Bash", { command: "cd /elsewhere && git log" })).toBe(
      "cd /elsewhere && git log",
    );
  });
  it("Read, Edit, Write: the path, relative to the cwd when inside it", () => {
    for (const name of ["Read", "Edit", "Write"]) {
      expect(detailOf(name, { file_path: `${CWD}/apps/server/a.ts` })).toBe("apps/server/a.ts");
    }
    expect(detailOf("Read", { file_path: "/etc/hosts" })).toBe("/etc/hosts");
    expect(detailOf("Read", { file_path: `${CWD}-other/a.ts` })).toBe(`${CWD}-other/a.ts`);
  });
  it("Grep and Glob: the pattern", () => {
    expect(detailOf("Grep", { pattern: "liveTool", path: "src" })).toBe("liveTool");
    expect(detailOf("Glob", { pattern: "**/*.ts" })).toBe("**/*.ts");
  });
  it("an mc tool: its name without the prefix", () => {
    expect(detailOf("mcp__mc__commit", { message: "secret words" })).toBe("commit");
  });
  it("anything else, or an input of the wrong shape: null", () => {
    expect(detailOf("Agent", { prompt: "go" })).toBeNull();
    expect(detailOf("Bash", {})).toBeNull();
    expect(detailOf("Read", { file_path: 5 })).toBeNull();
    expect(detailOf("Bash", "ls")).toBeNull();
  });
  it("is cleaned, like the tool name", () => {
    expect(detailOf("Bash", { command: "echo \u001b[31mhi" })).toBe("echo hi");
  });

  it("lastText is the first sentence of the newest assistant text block", () => {
    const result = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      parent_tool_use_id: null,
      timestamp: "2026-10-21T10:00:05.000Z",
    });
    const text = frame(
      [{ type: "text", text: "**Tests** pass now. Next I fix lint." }],
      "2026-10-21T10:00:06.000Z",
    );
    const think = frame(
      [{ type: "thinking", thinking: "Hidden thought. More.", text: "Hidden thought." }],
      "2026-10-21T10:00:07.000Z",
    );
    expect(foldTranscript(null, [use("Bash", { command: "ls" })], 1).digest.lastText).toBeNull();
    const f = foldTranscript(null, [use("Bash", { command: "ls" }), result, text], 1);
    expect(f.digest.lastText).toBe("Tests pass now.");
    // Thinking never counts, and the newest text wins, across chunks too.
    expect(foldTranscript(f, [think], 1).digest.lastText).toBe("Tests pass now.");
    const later = frame([{ type: "text", text: "Done fixing." }], "2026-10-21T10:00:08.000Z");
    expect(foldTranscript(f, [think, later], 1).digest.lastText).toBe("Done fixing.");
  });
  it("lastMessage keeps the newest assistant text whole, up to its cap (#2318)", () => {
    const text = frame([
      { type: "text", text: "All safe work is complete. Waiting on FLIGHT to reset my branch." },
    ]);
    const f = foldTranscript(null, [text], 1);
    expect(f.digest.lastText).toBe("All safe work is complete.");
    expect(f.digest.lastMessage).toBe(
      "All safe work is complete. Waiting on FLIGHT to reset my branch.",
    );
    const long = frame([{ type: "text", text: "word ".repeat(1000) }]);
    const m = foldTranscript(null, [long], 1).digest.lastMessage as string;
    expect(m.length).toBeLessThanOrEqual(SEAT_LAST_MESSAGE_MAX);
    // an empty digest carries no field at all
    expect(foldTranscript(null, [], 1).digest).not.toHaveProperty("lastMessage");
  });
  it("lastMessage joins every text block of the newest message, in one line or several", () => {
    const first = { type: "text", text: "Waiting on FLIGHT to reset my branch." };
    const second = { type: "text", text: "All safe work is complete." };
    const joined = "Waiting on FLIGHT to reset my branch. All safe work is complete.";
    // one line with both blocks
    expect(foldTranscript(null, [frame([first, second])], 1).digest.lastMessage).toBe(joined);
    // one message split over two lines (same id), across two fold chunks too
    const a = frame([first], "2026-10-21T10:00:01.000Z").replace(/m-[^"]+/, "m-one");
    const b = frame([second], "2026-10-21T10:00:02.000Z").replace(/m-[^"]+/, "m-one");
    const f = foldTranscript(null, [a], 1);
    expect(foldTranscript(f, [b], 1).digest.lastMessage).toBe(joined);
    // a newer message starts again, even a bare "Done." that gives no lastText
    const next = frame([{ type: "text", text: "Done." }], "2026-10-21T10:00:03.000Z");
    expect(foldTranscript(null, [a, b, next], 1).digest.lastMessage).toBe("Done.");
  });
  it("lastText ignores a subagent's text and caps at 160 characters", () => {
    const sub = JSON.stringify({
      type: "assistant",
      message: { id: "ms", content: [{ type: "text", text: "Subagent talk." }] },
      parent_tool_use_id: "toolu_x",
    });
    expect(foldTranscript(null, [sub], 1).digest.lastText).toBeNull();
    const long = frame([{ type: "text", text: `${"word ".repeat(80)}end.` }]);
    const t = foldTranscript(null, [long], 1).digest.lastText as string;
    expect(t.length).toBeLessThanOrEqual(LAST_TEXT_MAX);
    expect(t.endsWith("…")).toBe(true);
  });
});

describe("foldTranscript: reply speed and the cost's token count", () => {
  const at = (s: number) => new Date(T("2026-10-22T10:00:00Z") + s * 1000).toISOString();
  const reply = (id: string, s: number, output: number, tool?: string) =>
    JSON.stringify({
      type: "assistant",
      message: {
        id,
        usage: { input_tokens: 10, output_tokens: output },
        content: tool ? [{ type: "tool_use", id: tool, name: "Bash", input: {} }] : [],
      },
      parent_tool_use_id: null,
      timestamp: at(s),
    });
  const ask = (tool: string, s: number, parent: string | null = null) =>
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: tool, content: "ok" }] },
      parent_tool_use_id: parent,
      timestamp: at(s),
    });
  const result = (cost: unknown = 1) => JSON.stringify({ type: "result", total_cost_usd: cost });

  it("measures each reply from its ask to its last frame; the first reply has no ask", () => {
    const f = foldTranscript(
      null,
      [
        reply("m1", 1, 999, "t1"), // the turn's first reply: no ask before it, left out
        ask("t1", 3),
        reply("m2", 5, 100, "t2"), // asked at 3, last frame at 5
        reply("m2", 6, 100), // a later frame of the same message: last frame at 6, 3 s in all
        ask("t2", 8),
        reply("m3", 12, 300), // asked at 8, last frame at 12: 4 s
      ],
      1,
    ).digest;
    // (100 + 300) tokens over (3 + 4) s, and the mean of 3 s and 4 s
    expect(f.speed?.tokensPerSec).toBeCloseTo(400 / 7, 10);
    expect(f.speed?.turnMs).toBe(3500);
  });

  it("is null with no ask, and a result line clears the ask", () => {
    const none = foldTranscript(null, [reply("m1", 1, 50)], 1).digest;
    expect(none.speed).toEqual({ tokensPerSec: null, turnMs: null, firstTokenMs: null });
    const cleared = foldTranscript(null, [ask("t1", 3), result(), reply("m2", 5, 100)], 1).digest;
    expect(cleared.speed).toEqual({ tokensPerSec: null, turnMs: null, firstTokenMs: null });
  });

  it("ignores a subagent's frames, and folds the same in chunks", () => {
    const all = [ask("t1", 3), ask("tx", 4, "toolu_sub"), reply("m2", 6, 90)];
    const whole = foldTranscript(null, all, 1);
    expect(whole.digest.speed).toEqual({ tokensPerSec: 30, turnMs: 3000, firstTokenMs: null });
    const chunked = foldTranscript(foldTranscript(null, all.slice(0, 2), 1), all.slice(2), 1);
    expect(chunked.digest.speed).toEqual(whole.digest.speed);
  });

  it("costTokens is the summed tokens at the latest result with a cost, null before one", () => {
    const m1 = reply("m1", 1, 100);
    const m2 = reply("m2", 5, 200);
    expect(foldTranscript(null, [m1], 1).digest.costTokens).toBeNull();
    const f = foldTranscript(null, [m1, result(), m2], 1);
    expect(f.digest.costTokens).toBe(110);
    expect(foldTranscript(f, [result()], 1).digest.costTokens).toBe(110 + 210);
    // a result with no numeric cost is not one
    expect(foldTranscript(null, [m1, result("x")], 1).digest.costTokens).toBeNull();
  });
});

it("retains the maximum timed command across chunks and the bounded duration window", () => {
  const frame = (id: string, at: number, result = false) =>
    JSON.stringify({
      type: result ? "user" : "assistant",
      timestamp: new Date(at).toISOString(),
      message: {
        content: [
          result
            ? { type: "tool_result", tool_use_id: id }
            : { type: "tool_use", id, name: "Bash", input: { command: "just test" } },
        ],
      },
    });
  const start = Date.parse("2026-10-17T12:00:00Z");
  const first = foldTranscript(null, [frame("slow", start)], start);
  const rest = [frame("slow", start + 60000, true)];
  for (let i = 0; i < 60; i++)
    rest.push(frame(`fast-${i}`, start), frame(`fast-${i}`, start + 1, true));
  const result = foldTranscript(first, rest, start);
  expect(result.digest.tools.Bash?.slowest).toEqual({ detail: "just test", durationMs: 60000 });
  expect(result.digest.tools.Bash?.durationsMs).toHaveLength(50);
  expect(first.digest.tools.Bash?.slowest).toBeUndefined();
});

it("retains two hours of token buckets for the shared Overview axis", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const lines = [121, 100, 90, 0].map((minutes) =>
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(now - minutes * 60_000).toISOString(),
      message: {
        id: `m${minutes}`,
        role: "assistant",
        content: [],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    }),
  );
  expect(
    foldTranscript(null, lines, now).digest.minuteTokens.map(([at]) => (now - at) / 60_000),
  ).toEqual([100, 90, 0]);
});

it("retains all four token measures and model for attempt attribution", () => {
  const f = foldTranscript(
    null,
    [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-01T00:00:00Z",
        message: {
          id: "msg",
          model: "model-a",
          content: [],
          usage: {
            input_tokens: 2,
            output_tokens: 3,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 20,
          },
        },
      }),
    ],
    1,
  );
  expect(f.digest.attemptUsage?.[0]).toMatchObject({
    tokens: 5,
    usage: { input: 2, output: 3, cacheRead: 100, cacheCreate: 20 },
    model: "model-a",
  });
});

it("records dated tool starts, including subagents, once per call across chunks", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const frame = (id: string, at: number, parent: string | null = null) =>
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(at).toISOString(),
      parent_tool_use_id: parent,
      message: { content: [{ type: "tool_use", id, name: "Read", input: {} }] },
    });
  const first = foldTranscript(null, [frame("a", now - 1000)], now);
  const rest = [frame("a", now - 1000), frame("b", now, "parent")];
  const next = foldTranscript(first, rest, now);
  expect(first.digest.toolStarts).toEqual([now - 1000]);
  expect(next.digest.toolStarts).toEqual([now - 1000, now]);
  expect(next.digest).toEqual(foldTranscript(null, [frame("a", now - 1000), ...rest], now).digest);
  expect(foldTranscript(next, [], now + 60 * 60_000 + 1).digest.toolStarts).toEqual([]);
});

it("retains only the newest 300 tool starts within the last hour", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const lines = Array.from({ length: 305 }, (_, i) =>
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(now - i).toISOString(),
      message: { content: [{ type: "tool_use", id: `t${i}`, name: "Read" }] },
    }),
  );
  lines.push(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "undated", name: "Read" }] },
    }),
  );
  expect(foldTranscript(null, lines, now).digest.toolStarts).toEqual(
    Array.from({ length: 300 }, (_, i) => now - 299 + i),
  );
});

describe("Codex digest", () => {
  const lines = readFileSync(resolve(import.meta.dirname, "fixtures/stream/codex.jsonl"), "utf8")
    .trim()
    .split("\n");
  const now = Date.parse("2026-10-24T22:48:00Z");
  it("folds tools, turns, message usage, timing and plans", () => {
    const facts = foldTranscript(null, lines, now, "codex");
    expect(facts).toMatchObject({
      costUsd: null,
      tokens: { input: 120, output: 30, cacheRead: 30, cacheCreate: 0 },
      resultCount: 1,
      numTurns: 1,
      hasResult: true,
      latestPlan: "Checking the change\n[completed] Run tests",
    });
    expect(facts.digest).toMatchObject({
      toolCalls: 3,
      turns: 1,
      lastText: "Tests pass.",
      liveTool: null,
      contextWindow: 200000,
    });
    expect(facts.digest.tools.Bash).toMatchObject({ calls: 1, failed: 0, durationsMs: [1200] });
    expect(facts.digest.toolStarts).toHaveLength(3);
    expect(facts.digest.attemptUsage?.map((u) => u.tokens)).toEqual([90, 60]);
    expect(facts.digest.minuteTokens).toEqual([[Date.parse("2026-10-24T22:47:00Z"), 150]]);
  });

  it("is incremental, replay-safe and rebuilds identically after restart", () => {
    const whole = foldTranscript(null, lines, now);
    expect(whole).toEqual(foldTranscript(null, lines, now, "codex"));
    expect(whole.digest.turns).toBe(1);
    expect(whole.digest.turnUsage).toEqual([{ input: 120, output: 30, cacheRead: 30 }]);
    expect(whole.digest.attemptUsage?.every((u) => !u.id.includes("undefined"))).toBe(true);
    expect(foldTranscript(null, lines.slice(0, 1), now).digest.turns).toBe(0);
    for (let split = 1; split < lines.length; split++) {
      const first = foldTranscript(null, lines.slice(0, split), now);
      expect(foldTranscript(first, lines.slice(split), now)).toEqual(whole);
    }
    expect(foldTranscript(whole, lines, now)).toEqual(whole);
    expect(foldTranscript(null, lines, now + 1000)).toEqual(whole);
  });
});

it("keeps Codex cumulative token deltas in their arrival minutes across turns", () => {
  const at = Date.parse("2026-10-24T22:47:00Z");
  const frame = (method: string, params: object, minute: number) =>
    JSON.stringify({ method, params, timestamp: new Date(at + minute * 60_000).toISOString() });
  const usage = (turnId: string, input: number, output: number, minute: number) =>
    frame(
      "thread/tokenUsage/updated",
      {
        threadId: "t",
        turnId,
        tokenUsage: { total: { inputTokens: input, cachedInputTokens: 0, outputTokens: output } },
      },
      minute,
    );
  const first = foldTranscript(
    null,
    [frame("turn/started", { threadId: "t", turn: { id: "a" } }, 0), usage("a", 100, 10, 0)],
    at,
  );
  const next = foldTranscript(
    first,
    [
      frame("turn/completed", { threadId: "t", turn: { id: "a", status: "completed" } }, 0),
      frame("turn/started", { threadId: "t", turn: { id: "b" } }, 1),
      usage("b", 150, 30, 1),
      usage("b", 150, 30, 1),
      usage("a", 100, 10, 0),
    ],
    at + 60_000,
  );
  expect(next.digest.turns).toBe(2);
  expect(next.digest.minuteTokens).toEqual([
    [at, 110],
    [at + 60_000, 70],
  ]);
  expect(next.digest.attemptUsage?.map((u) => u.tokens)).toEqual([110, 70]);
  expect(first.tokens.input).toBe(100);
});

it("detects Codex initialization replies before the first notification", () => {
  const lines = [
    JSON.stringify({ id: 0, result: {} }),
    JSON.stringify({
      method: "item/completed",
      params: { item: { id: "m", type: "agentMessage", text: "Ready to work." } },
    }),
  ];
  expect(foldTranscript(null, lines, 1).digest.lastText).toBe("Ready to work.");
  expect(foldTranscript(null, lines, 1, "claude").digest.lastText).toBeNull();
});

it("retains separate Codex model steps even when no agent message is emitted", () => {
  const lines = [10, 20].map((outputTokens) =>
    JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "t",
        turnId: "a",
        tokenUsage: {
          total: { inputTokens: outputTokens * 10, cachedInputTokens: 0, outputTokens },
        },
      },
    }),
  );
  const facts = foldTranscript(null, lines, 1);
  expect(facts.digest.attemptUsage?.map((u) => u.tokens)).toEqual([110, 110]);
  expect(foldTranscript(facts, lines, 1).digest.attemptUsage).toEqual(facts.digest.attemptUsage);
});

it("attributes usage without turnId to each thread's current turn without inventing turns", () => {
  const turn = (threadId: string, id: string, method = "turn/started") =>
    JSON.stringify({ method, params: { threadId, turn: { id, status: "completed" } } });
  const usage = (threadId: string, inputTokens: number, turnId?: string) =>
    JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: { total: { inputTokens, cachedInputTokens: 0, outputTokens: 0 } },
      },
    });
  const unassigned = foldTranscript(null, [usage("a", 10), usage("b", 20, "unknown")], 1);
  expect(unassigned.digest.turns).toBe(0);
  expect(unassigned.digest.turnUsage).toEqual([]);
  expect(unassigned.digest.attemptUsage?.every((u) => !u.id.includes("undefined"))).toBe(true);
  const lines = [
    turn("a", "a1"),
    usage("a", 40),
    turn("b", "b1"),
    usage("b", 70),
    turn("a", "a1", "turn/completed"),
    usage("a", 50),
    turn("a", "a2"),
    usage("a", 100),
    usage("b", 80),
    turn("a", "a2", "turn/completed"),
    turn("b", "b1", "turn/completed"),
  ];
  const whole = foldTranscript(unassigned, lines, 1);
  expect(whole.digest.turns).toBe(3);
  expect(whole.digest.turnUsage).toEqual([
    { input: 40, output: 0, cacheRead: 0 },
    { input: 60, output: 0, cacheRead: 0 },
    { input: 50, output: 0, cacheRead: 0 },
  ]);
  for (let split = 1; split < lines.length; split++) {
    expect(
      foldTranscript(foldTranscript(unassigned, lines.slice(0, split), 1), lines.slice(split), 1),
    ).toEqual(whole);
  }
  expect(foldTranscript(whole, lines, 1)).toEqual(whole);
  expect(unassigned.digest.turns).toBe(0);
});

it("defers format inference past unknown objects for Claude as well as Codex", () => {
  const prefix = [JSON.stringify({ type: "bookkeeping" }), "{}"];
  const claude = JSON.stringify({
    type: "assistant",
    message: { id: "m", content: [{ type: "text", text: "Ready." }] },
  });
  const first = foldTranscript(null, prefix, 1);
  expect(foldTranscript(first, [claude], 1)).toEqual(foldTranscript(null, [claude], 1));
});
