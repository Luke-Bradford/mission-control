import type { AuditReport, AuditReportFinding } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAuditPack } from "../src/audit/pack.ts";
import { fileAuditRepeats } from "../src/audit/repeats.ts";
import type { CcConfig } from "../src/config.ts";
import type { Move } from "../src/github/board.ts";
import type { GhRunner } from "../src/mcp/gh.ts";
import type { Store } from "../src/store.ts";
import { auditConfig, finding, HOUR, NOW, newStore } from "./audit-fixtures.ts";

const KEY = "ci-first-pass:mc";
let store: Store;
let calls: string[][];
let moves: Move[];
let edits: { issue: number; fields: unknown }[];
let logs: string[];
let nextIssue: number;
let closed: boolean;

beforeEach(() => {
  closed = false;
  store = newStore();
  calls = [];
  moves = [];
  edits = [];
  logs = [];
  nextIssue = 100;
});
afterEach(() => store.close());

const gh: GhRunner = async (args) => {
  calls.push(args);
  if (args[0] === "issue" && args[1] === "view")
    return { code: 0, stdout: JSON.stringify({ state: closed ? "CLOSED" : "OPEN" }), stderr: "" };
  if (args[0] === "issue" && args[1] === "create")
    return { code: 0, stdout: `https://github.com/o/mc/issues/${nextIssue++}\n`, stderr: "" };
  return { code: 0, stdout: "", stderr: "" };
};

const merge = (): CcConfig => {
  const c = auditConfig();
  return { ...c, repos: c.repos.map((r) => ({ ...r, autonomy: "merge" as const })) };
};

const deps = (config: CcConfig = merge(), canWrite = true) => ({
  config,
  store,
  gh,
  cwd: "/tmp/none",
  board: {
    move: async (m: Move) => {
      moves.push(m);
      return { ok: true as const, changed: true };
    },
    edit: async (_r: string, issue: number, fields: { priority?: string }) => {
      edits.push({ issue, fields });
      return { ok: true as const, changed: true };
    },
  },
  canWrite: () => canWrite,
  textAllowed: async (text: string) =>
    /(^|\s)@[a-z]/i.test(text) ? "it mentions someone with @" : null,
  now: () => NOW,
  log: (l: string) => logs.push(l),
});

/** Saves a report and runs the filer on it, as report_audit does. */
let n = 0;
const report = async (
  findings: AuditReportFinding[],
  d: ReturnType<typeof deps> = deps(),
): Promise<AuditReport> => {
  n += 1;
  store.recordAuditReport({
    repoId: "mc",
    runId: `audit-1:${n}-${Math.random()}`,
    at: NOW + n * 4 * HOUR,
    verdict: "v",
    findings,
  });
  const saved = store.latestAuditReport("mc") as AuditReport;
  await fileAuditRepeats(d, saved);
  return saved;
};
const keyed = (over: Partial<AuditReportFinding> = {}) =>
  finding(1, {
    key: KEY,
    problem: "First-pass CI under 80%",
    evidence: "62% over 7 days",
    ...over,
  });
const created = () => calls.filter((c) => c[0] === "issue" && c[1] === "create");
const comments = () => calls.filter((c) => c[0] === "issue" && c[1] === "comment");

describe("Audit findings that repeat", () => {
  it("opens one P1 ticket in Ready, with both reports' evidence, when a finding repeats", async () => {
    await report([keyed({ evidence: "62% over 7 days" })]);
    expect(created()).toHaveLength(0);
    await report([keyed({ evidence: "58% over 7 days" })]);
    expect(created()).toHaveLength(1);
    const body = (created()[0] ?? []).find((a) => a.startsWith("--body=")) ?? "";
    expect(body).toContain("## Outcome");
    expect(body).toContain("## Done when");
    expect(body).toContain("62% over 7 days");
    expect(body).toContain("58% over 7 days");
    expect(body).toContain(KEY);
    expect(edits).toEqual([{ issue: 100, fields: { priority: "P1" } }]);
    expect(moves).toMatchObject([{ repoId: "mc", issue: 100, column: "Ready" }]);
    expect(calls.some((c) => c[0] === "project" && c[1] === "item-add")).toBe(true);
    expect(store.auditTickets("mc")).toMatchObject([{ key: KEY, issue: 100, state: "open" }]);
  });

  it("updates that ticket on a third report instead of opening another", async () => {
    await report([keyed()]);
    await report([keyed()]);
    await report([keyed({ evidence: "55% over 7 days" })]);
    expect(created()).toHaveLength(1);
    expect(comments()).toHaveLength(1);
    expect(comments()[0]).toContain("100");
    expect((comments()[0] ?? []).join(" ")).toContain("55% over 7 days");
    expect(moves).toHaveLength(1);
  });

  it("records resolved on the ticket when a later report no longer names the finding", async () => {
    await report([keyed()]);
    await report([keyed()]);
    await report([finding(1, { key: "other:mc" })]);
    expect(comments()).toHaveLength(1);
    expect((comments()[0] ?? []).join(" ")).toContain("Resolved");
    expect(store.auditTickets("mc")[0]?.state).toBe("resolved");
    // it returns and repeats again: a new ticket
    await report([keyed()]);
    await report([keyed()]);
    expect(created()).toHaveLength(2);
  });

  it("files nothing for a one-off, a keyless finding, or the same key in another area", async () => {
    await report([keyed(), finding(2)]);
    await report([keyed({ area: "qa" }), finding(2)]);
    expect(created()).toHaveLength(0);
  });

  it("writes nothing when writes are off, and files it at the next report", async () => {
    await report([keyed()]);
    await report([keyed()], deps(merge(), false));
    expect(calls).toHaveLength(0);
    await report([keyed()]);
    expect(created()).toHaveLength(1);
  });

  it("on a draft repo files the issue but leaves the board alone", async () => {
    const d = deps(auditConfig());
    await report([keyed()], d);
    await report([keyed()], d);
    expect(created()).toHaveLength(1);
    expect(moves).toHaveLength(0);
    expect(edits).toHaveLength(0);
  });

  it("writes nothing to GitHub when the text would notify someone", async () => {
    await report([keyed({ evidence: "see @octocat" })]);
    await report([keyed({ evidence: "see @octocat" })]);
    expect(created()).toHaveLength(0);
    expect(logs.join("\n")).toContain("not written to GitHub");
    expect(store.auditTickets("mc")).toHaveLength(0);
  });

  it("holds back a comment that would notify someone", async () => {
    await report([keyed()]);
    await report([keyed()]);
    await report([keyed({ evidence: "see @octocat" })]);
    expect(comments()).toHaveLength(0);
    expect(logs.join("\n")).toContain("not written to GitHub");
  });

  it("reopens a ticket that was closed while Audit still names it, and puts it back in Ready", async () => {
    await report([keyed()]);
    await report([keyed()]);
    closed = true;
    await report([keyed({ evidence: "50% over 7 days" })]);
    const reopen = calls.find((c) => c[0] === "issue" && c[1] === "reopen") ?? [];
    expect(reopen[2]).toBe("100");
    expect(reopen.join(" ")).toContain("50% over 7 days");
    expect(created()).toHaveLength(1);
    expect(moves).toHaveLength(2);
    expect(edits).toHaveLength(2);
  });

  it("gives the next report the open tickets, and each finding's key", async () => {
    await report([keyed()]);
    await report([keyed()]);
    const config = auditConfig();
    const pack = JSON.parse(
      buildAuditPack({ config, store, busy: [], now: NOW + 24 * HOUR, seatId: "audit-1" }),
    ) as {
      tickets: { key: string; issue: number }[];
      previous: { findings: { key?: string }[] };
    };
    expect(pack.tickets).toMatchObject([{ key: KEY, issue: 100 }]);
    expect(pack.previous.findings[0]?.key).toBe(KEY);
  });
});
