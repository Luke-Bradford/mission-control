import { AUDIT_REPEAT_PRIORITY, type AuditReport, type AuditReportFinding } from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAuditPack } from "../src/audit/pack.ts";
import { type AuditRepeatDeps, fileAuditRepeats } from "../src/audit/repeats.ts";
import type { CcConfig } from "../src/config.ts";
import type { Move } from "../src/github/board.ts";
import type { GhRunner } from "../src/mcp/gh.ts";
import { prTextProblem } from "../src/mcp/tools.ts";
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
/** How the test gh reports the audit ticket's close: its reason, its comments, and whether the issue it points to is open. */
let closeReason: string | null;
let closeComments: string[];
let replacementOpen: boolean;
/** Open issues the test gh lists, as a ticket FLIGHT wrote would be. */
let openIssues: { number: number; title: string; body: string }[];
/** Issues the test gh has transferred: `owner/repo/issues/n` to the new issue's URL. */
let transferred: Map<string, string>;

beforeEach(() => {
  closed = false;
  closeReason = null;
  closeComments = [];
  replacementOpen = true;
  openIssues = [];
  transferred = new Map();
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
  if (args[0] === "issue" && args[1] === "view") {
    if (args[2] === "200")
      return {
        code: 0,
        stdout: JSON.stringify({ state: replacementOpen ? "OPEN" : "CLOSED", comments: [] }),
        stderr: "",
      };
    return {
      code: 0,
      stdout: JSON.stringify({
        state: closed ? "CLOSED" : "OPEN",
        stateReason: closed ? closeReason : null,
        comments: closeComments.map((body) => ({ body })),
      }),
      stderr: "",
    };
  }
  if (args[0] === "issue" && args[1] === "list")
    return { code: 0, stdout: JSON.stringify(openIssues), stderr: "" };
  if (args[0] === "issue" && args[1] === "create") {
    const repo = args.find((a) => a.startsWith("--repo="))?.slice("--repo=".length) ?? "o/mc";
    return { code: 0, stdout: `https://github.com/${repo}/issues/${nextIssue++}\n`, stderr: "" };
  }
  if (args[0] === "issue" && args[1] === "transfer") {
    // gh prints the new issue's bare URL
    const from = args.find((a) => a.startsWith("--repo="))?.slice("--repo=".length) ?? "";
    const url = `https://github.com/${args[3] ?? ""}/issues/${nextIssue++}`;
    transferred.set(`${from}/issues/${args[2] ?? ""}`, url);
    return { code: 0, stdout: `${url}\n`, stderr: "" };
  }
  // the REST API follows a transferred issue to where it lives now
  if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) {
    const path = (args[1] ?? "").slice("repos/".length);
    const url = transferred.get(path) ?? `https://github.com/${path}`;
    return { code: 0, stdout: JSON.stringify({ html_url: url }), stderr: "" };
  }
  if (args[0] === "project" && args[1] === "item-add" && args.includes("--format=json")) {
    const issue = /(\d+)$/.exec(args.find((a) => a.startsWith("--url=")) ?? "")?.[1];
    return { code: 0, stdout: JSON.stringify({ id: `PVTI_${issue}` }), stderr: "" };
  }
  return { code: 0, stdout: "", stderr: "" };
};

const merge = (): CcConfig => {
  const c = auditConfig();
  return { ...c, repos: c.repos.map((r) => ({ ...r, autonomy: "merge" as const })) };
};

const deps = (config: CcConfig = merge(), canWrite = true): AuditRepeatDeps => ({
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
  d: AuditRepeatDeps = deps(),
  repoId = "mc",
): Promise<AuditReport> => {
  n += 1;
  store.recordAuditReport({
    repoId,
    runId: `audit-1:${n}-${Math.random()}`,
    at: NOW + n * 4 * HOUR,
    verdict: "v",
    findings,
  });
  const saved = store.latestAuditReport(repoId) as AuditReport;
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
  it("opens one P1 ticket in Backlog, with both reports' evidence, when a finding repeats", async () => {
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
    expect(moves).toMatchObject([{ repoId: "mc", issue: 100, column: "Backlog" }]);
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

  it("files a repeat whose evidence quotes issue numbers and a mention, as plain text", async () => {
    // report 62's evidence, through the hub's real GitHub text check
    const d = {
      ...deps(),
      textAllowed: async (text: string, repo: string, issue: number | null) =>
        prTextProblem(text, { repo, issue, known: [], label: "Audit ticket" })?.problem ?? null,
    };
    const evidence =
      "3 of 9 runs passed CI first time; #1406 and #1768 failed lint, see o/ae#1406, GH-12 and https://github.com/o/ae/pull/1768; @octocat asked";
    const cause = "ticket #2509 left the board empty";
    await report([keyed({ evidence, cause })], d);
    await report([keyed({ evidence, cause })], d);
    expect(logs.join("\n")).not.toContain("not written to GitHub");
    expect(created()).toHaveLength(1);
    const body = (created()[0] ?? []).find((a) => a.startsWith("--body=")) ?? "";
    expect(body).toContain("issue 1406 and issue 1768 failed lint");
    expect(body).toContain("o/ae issue 1406");
    expect(body).toContain("o/ae PR 1768");
    expect(body).toContain("ticket issue 2509");
    expect(body).toContain("octocat asked");
    expect(body).not.toMatch(/#\d|@octocat|GH-12/);
    await report([keyed({ evidence })], d);
    expect(comments()).toHaveLength(1);
    expect((comments()[0] ?? []).join(" ")).toContain("issue 1406");
  });

  it("tells FLIGHT when a repeat still cannot be written, and files it once it can", async () => {
    const told: string[] = [];
    let refuse = true;
    const d = {
      ...deps(),
      textAllowed: async () => (refuse ? "secret" : null),
      tellFlight: async (text: string) => {
        told.push(text);
      },
    };
    await report([keyed()], d);
    await report([keyed()], d);
    expect(created()).toHaveLength(0);
    expect(store.auditTickets("mc")).toHaveLength(0);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(KEY);
    expect(told[0]).toContain("secret");
    refuse = false;
    await report([keyed()], d);
    expect(created()).toHaveLength(1);
  });

  it("tells FLIGHT when a comment on the ticket cannot be written", async () => {
    const told: string[] = [];
    const d = {
      ...deps(),
      textAllowed: async (text: string) => (text.includes("SECRET") ? "secret" : null),
      tellFlight: async (text: string) => {
        told.push(text);
      },
    };
    await report([keyed()], d);
    await report([keyed()], d);
    await report([keyed({ evidence: "SECRET" })], d);
    expect(comments()).toHaveLength(0);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("100");
  });

  it("reopens a ticket that was closed while Audit still names it, and puts it back in Backlog", async () => {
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

  describe("a key an open ticket FLIGHT wrote already owns", () => {
    it("gets the evidence on that ticket, not a new one, at each report", async () => {
      openIssues = [
        { number: 300, title: "Fix repeated decisions", body: `Owns \`${KEY}\` for good.` },
      ];
      await report([keyed()]);
      await report([keyed({ evidence: "50% over 7 days" })]);
      expect(created()).toHaveLength(0);
      const onOwner = comments().filter((c) => c[2] === "300");
      expect(onOwner).toHaveLength(1);
      expect(onOwner[0]?.join(" ")).toContain("50% over 7 days");
      expect(moves).toHaveLength(0);
      await report([keyed()]);
      expect(created()).toHaveLength(0);
      expect(comments().filter((c) => c[2] === "300")).toHaveLength(2);
    });

    it("never reopens or moves that ticket once it is closed: a normal repeat is filed", async () => {
      openIssues = [{ number: 300, title: "Audit churn", body: `e.g. \`${KEY}\` was refiled` }];
      await report([keyed()]);
      await report([keyed()]);
      openIssues = [];
      closed = true;
      closeReason = "COMPLETED";
      await report([keyed()]);
      expect(calls.filter((c) => c[0] === "issue" && c[1] === "reopen")).toHaveLength(0);
      expect(created()).toHaveLength(1);
      expect(moves.map((m) => m.issue)).toEqual([100]);
      expect(store.auditTickets("mc")).toMatchObject([{ key: KEY, issue: 100, state: "open" }]);
    });

    it("does not take a ticket that only names a longer key", async () => {
      openIssues = [{ number: 300, title: "x", body: `About \`${KEY}-other\`` }];
      await report([keyed()]);
      await report([keyed()]);
      expect(created()).toHaveLength(1);
    });
  });

  describe("a ticket closed as a duplicate", () => {
    const closeAsDuplicate = () => {
      closed = true;
      closeReason = "DUPLICATE";
      closeComments = ["Superseded by #200. (FLIGHT, Mission Control; reopen if wrong)"];
    };
    const reopens = () => calls.filter((c) => c[0] === "issue" && c[1] === "reopen");

    it("is not reopened when the ticket it points to is open: the evidence goes there", async () => {
      await report([keyed()]);
      await report([keyed()]);
      closeAsDuplicate();
      await report([keyed({ evidence: "50% over 7 days" })]);
      expect(reopens()).toHaveLength(0);
      expect(created()).toHaveLength(1);
      const onOwner = comments().filter((c) => c[2] === "200");
      expect(onOwner).toHaveLength(1);
      expect(onOwner[0]?.join(" ")).toContain("50% over 7 days");
      expect(store.auditTickets("mc")[0]?.state).toBe("open");
    });

    it("is reopened when the ticket it points to is closed", async () => {
      await report([keyed()]);
      await report([keyed()]);
      closeAsDuplicate();
      replacementOpen = false;
      await report([keyed({ evidence: "50% over 7 days" })]);
      expect(reopens().map((c) => c[2])).toEqual(["100"]);
    });

    it("is reopened when no ticket can be read from its close", async () => {
      await report([keyed()]);
      await report([keyed()]);
      closeAsDuplicate();
      closeComments = ["closing"];
      await report([keyed()]);
      expect(reopens().map((c) => c[2])).toEqual(["100"]);
    });
  });

  it("reopens a ticket closed for any other reason, even one that names an open ticket", async () => {
    await report([keyed()]);
    await report([keyed()]);
    closed = true;
    closeReason = "NOT_PLANNED";
    closeComments = ["Superseded by #200. (FLIGHT, Mission Control; reopen if wrong)"];
    await report([keyed()]);
    expect(calls.filter((c) => c[0] === "issue" && c[1] === "reopen")).toHaveLength(1);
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

  it("with no hub repo known, files a finding about another repo on that repo's board, one ticket per key", async () => {
    const c = merge();
    const ae = { id: "ae", github: "o/ae", project: 7, statusMap: {}, autonomy: "merge" as const };
    const d = deps({ ...c, repos: [...c.repos, ae] });
    const AE_KEY = "ci-first-pass:ae";
    await report([keyed({ key: AE_KEY })], d, "mc");
    await report([keyed({ key: AE_KEY })], d, "mc");
    expect(created()).toHaveLength(1);
    expect(created()[0]).toContain("--repo=o/ae");
    expect(calls.find((x) => x[0] === "project")?.slice(0, 4)).toEqual([
      "project",
      "item-add",
      "7",
      "--owner=o",
    ]);
    expect(moves).toMatchObject([{ repoId: "ae", issue: 100, column: "Backlog" }]);
    expect(store.auditTickets("mc")).toHaveLength(0);
    expect(store.auditTickets("ae")).toMatchObject([{ key: AE_KEY, issue: 100, state: "open" }]);
    // the named repo's own reports repeat the key: they update that ticket, never open a second
    await report([keyed({ key: AE_KEY })], d, "ae");
    await report([keyed({ key: AE_KEY })], d, "ae");
    // and the reporting repo naming it again comments on the same ticket
    await report([keyed({ key: AE_KEY })], d, "mc");
    expect(created()).toHaveLength(1);
    expect(comments()).toHaveLength(3);
    expect(comments().every((x) => x[2] === "100" && x.includes("--repo=o/ae"))).toBe(true);
  });

  it("matches the repo a key names whatever its case", async () => {
    const c = merge();
    const eb = {
      id: "eBull",
      github: "o/eBull",
      project: 9,
      statusMap: {},
      autonomy: "merge" as const,
    };
    const d = deps({ ...c, repos: [...c.repos, eb] });
    const EB_KEY = "ci-first-pass:ebull";
    await report([keyed({ key: EB_KEY })], d, "mc");
    await report([keyed({ key: EB_KEY })], d, "mc");
    expect(created()).toHaveLength(1);
    expect(created()[0]).toContain("--repo=o/eBull");
    expect(store.auditTickets("mc")).toHaveLength(0);
    expect(store.auditTickets("eBull")).toMatchObject([{ key: EB_KEY, issue: 100, state: "open" }]);
  });

  it("gives each repo's report the open tickets held on every repo's board", async () => {
    const c = merge();
    const ae = { id: "ae", github: "o/ae", project: 7, statusMap: {}, autonomy: "merge" as const };
    const config = { ...c, repos: [...c.repos, ae] };
    const d = deps(config);
    const both = [keyed({ key: "ci-first-pass:ae" }), keyed({ rank: 2 })];
    await report([keyed({ key: "ci-first-pass:ae" })], d, "mc");
    await report(both, d, "mc");
    await report(both, d, "mc");
    expect(created()).toHaveLength(2);
    const pack = JSON.parse(
      buildAuditPack({ config, store, busy: [], now: NOW + 48 * HOUR, seatId: "audit-1" }),
    ) as { tickets: { repo: string; key: string; issue: number }[] };
    expect(pack.tickets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: "ae", key: "ci-first-pass:ae", issue: 100 }),
        expect.objectContaining({ repo: "mc", key: KEY, issue: 101 }),
      ]),
    );
    expect(pack.tickets).toHaveLength(2);
  });

  it("leaves a ticket filed on another repo open until the repo that names it stops", async () => {
    const c = merge();
    const ae = { id: "ae", github: "o/ae", project: 7, statusMap: {}, autonomy: "merge" as const };
    const d = deps({ ...c, repos: [...c.repos, ae] });
    const AE_KEY = "ci-first-pass:ae";
    await report([keyed({ key: AE_KEY })], d, "mc");
    await report([keyed({ key: AE_KEY })], d, "mc");
    // ae's own Audit never named the key: its report does not resolve mc's ticket
    await report([keyed({ key: "other:ae" })], d, "ae");
    expect(store.auditTickets("ae").find((t) => t.key === AE_KEY)?.state).toBe("open");
    expect(comments().some((x) => x.join(" ").includes("Resolved"))).toBe(false);
    await report([keyed({ key: AE_KEY })], d, "mc");
    expect(created()).toHaveLength(1);
    // mc stops naming it: resolved, on ae's issue
    await report([], d, "mc");
    expect(store.auditTickets("ae").find((t) => t.key === AE_KEY)?.state).toBe("resolved");
    const resolved = comments().filter((x) => x.join(" ").includes("Resolved"));
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toContain("--repo=o/ae");
    expect(resolved[0]?.[2]).toBe("100");
  });
});

describe("Audit repeat tickets go on the hub repo's board", () => {
  const EB_KEY = "ci-first-pass:ebull";
  const hubConfig = (): CcConfig => {
    const c = merge();
    const eb = {
      id: "eBull",
      github: "o/eBull",
      project: 9,
      statusMap: {},
      autonomy: "merge" as const,
    };
    return { ...c, hubRepo: "mc", repos: [...c.repos, eb] };
  };

  it("files a finding keyed to eBull on the hub repo, naming eBull", async () => {
    const d = deps(hubConfig());
    await report([keyed({ key: EB_KEY })], d, "eBull");
    await report([keyed({ key: EB_KEY })], d, "eBull");
    expect(created()).toHaveLength(1);
    expect(created()[0]).toContain("--repo=o/mc");
    const title = (created()[0] ?? []).find((a) => a.startsWith("--title=")) ?? "";
    expect(title).toContain("eBull");
    expect(calls.find((x) => x[0] === "project")?.slice(0, 4)).toEqual([
      "project",
      "item-add",
      "1",
      "--owner=o",
    ]);
    expect(moves).toMatchObject([{ repoId: "mc", issue: 100, column: "Backlog" }]);
    expect(store.auditTickets("eBull")).toMatchObject([
      { key: EB_KEY, issue: 100, filedRepo: "mc", state: "open" },
    ]);
    // later reports comment on the hub's issue, and resolve it there
    await report([keyed({ key: EB_KEY })], d, "eBull");
    await report([], d, "eBull");
    expect(comments()).toHaveLength(2);
    expect(comments().every((x) => x[2] === "100" && x.includes("--repo=o/mc"))).toBe(true);
  });

  it("moves a ticket still open on eBull to the hub repo at the next report", async () => {
    const d = deps(hubConfig());
    store.openAuditTicket({ repoId: "eBull", key: EB_KEY, issue: 4080, reportId: 0, at: NOW });
    await report([finding(1, { key: "other:mc" })], d, "mc");
    const deleted = calls.find((c) => c[0] === "project" && c[1] === "item-delete") ?? [];
    expect(deleted.slice(0, 4)).toEqual(["project", "item-delete", "9", "--owner=o"]);
    expect(deleted).toContain("--id=PVTI_4080");
    const transfer = calls.find((c) => c[0] === "issue" && c[1] === "transfer") ?? [];
    expect(transfer).toEqual(["issue", "transfer", "4080", "o/mc", "--repo=o/eBull"]);
    expect(store.auditTickets("eBull")).toMatchObject([
      { key: EB_KEY, issue: 100, filedRepo: "mc", state: "open" },
    ]);
    expect(moves).toMatchObject([{ repoId: "mc", issue: 100, column: "Backlog" }]);
    // moved once: the next report leaves it where it is
    await report([finding(1, { key: "other:mc" })], d, "mc");
    expect(calls.filter((c) => c[0] === "issue" && c[1] === "transfer")).toHaveLength(1);
  });

  it("reads the new number back when a transfer succeeds without an issue URL", async () => {
    const d: AuditRepeatDeps = {
      ...deps(hubConfig()),
      gh: async (args, o) => {
        if (args[0] !== "issue" || args[1] !== "transfer") return gh(args, o);
        await gh(args, o);
        return { code: 0, stdout: "Transferred issue\n", stderr: "" };
      },
    };
    store.openAuditTicket({ repoId: "eBull", key: EB_KEY, issue: 4080, reportId: 0, at: NOW });
    await report([], d, "mc");
    expect(store.auditTickets("eBull")).toMatchObject([
      { key: EB_KEY, issue: 100, filedRepo: "mc", state: "open" },
    ]);
    expect(moves).toMatchObject([{ repoId: "mc", issue: 100, column: "Backlog" }]);
  });

  it("records a transfer whose new number was unread at the next report", async () => {
    // the transfer prints no URL and the read-back right after it fails
    let failRead = false;
    const d: AuditRepeatDeps = {
      ...deps(hubConfig()),
      gh: async (args, o) => {
        if (args[0] === "issue" && args[1] === "transfer") {
          await gh(args, o);
          failRead = true;
          return { code: 0, stdout: "Transferred issue\n", stderr: "" };
        }
        if (args[0] === "api" && failRead) {
          failRead = false;
          calls.push(args);
          return { code: 1, stdout: "", stderr: "502" };
        }
        return gh(args, o);
      },
    };
    store.openAuditTicket({ repoId: "eBull", key: EB_KEY, issue: 4080, reportId: 0, at: NOW });
    await report([], d, "mc");
    expect(store.auditTickets("eBull")).toMatchObject([{ issue: 4080, filedRepo: "eBull" }]);
    expect(logs.some((l) => l.includes("the next report records it"))).toBe(true);
    await report([], d, "mc");
    expect(store.auditTickets("eBull")).toMatchObject([
      { key: EB_KEY, issue: 100, filedRepo: "mc", state: "open" },
    ]);
    expect(moves).toMatchObject([{ repoId: "mc", issue: 100, column: "Backlog" }]);
    // one transfer and one card deletion, and the old card is not read again
    expect(calls.filter((c) => c[1] === "transfer")).toHaveLength(1);
    expect(calls.filter((c) => c[1] === "item-delete")).toHaveLength(1);
    expect(calls.filter((c) => c[1] === "item-add" && c[2] === "9")).toHaveLength(1);
  });

  it("leaves the ticket on eBull when its card cannot be taken off eBull's board", async () => {
    const d = { ...deps(hubConfig()), gh: failing("item-delete") };
    store.openAuditTicket({ repoId: "eBull", key: EB_KEY, issue: 4080, reportId: 0, at: NOW });
    await report([], d, "mc");
    expect(calls.some((c) => c[0] === "issue" && c[1] === "transfer")).toBe(false);
    expect(store.auditTickets("eBull")).toMatchObject([
      { key: EB_KEY, issue: 4080, filedRepo: "eBull" },
    ]);
  });
});

describe("Audit repeat tickets whose card fails to reach the hub board", () => {
  const EB_KEY = "ci-first-pass:ebull";
  const hubConfig = (): CcConfig => {
    const c = merge();
    const eb = {
      id: "eBull",
      github: "o/eBull",
      project: 9,
      statusMap: {},
      autonomy: "merge" as const,
    };
    return { ...c, hubRepo: "mc", repos: [...c.repos, eb] };
  };
  /** item-add on the hub's project (1) fails the first time only. */
  const hubAddFailsOnce = (): GhRunner => {
    let failed = false;
    return async (args, o) => {
      if (!failed && args[0] === "project" && args[1] === "item-add" && args[2] === "1") {
        failed = true;
        calls.push(args);
        return { code: 1, stdout: "", stderr: "502" };
      }
      return gh(args, o);
    };
  };
  /** The board's Backlog move fails the first time only. */
  const moveFailsOnce = (d: AuditRepeatDeps): AuditRepeatDeps => {
    let failed = false;
    return {
      ...d,
      board: {
        ...d.board,
        move: async (m: Move) => {
          moves.push(m);
          if (failed) return { ok: true as const, changed: true };
          failed = true;
          return { ok: false as const, reason: "502" };
        },
      },
    };
  };
  const hubAdds = () =>
    calls.filter((c) => c[0] === "project" && c[1] === "item-add" && c[2] === "1");
  const pending = () => store.auditTickets("eBull")[0]?.boardPending;

  it("adds a transferred ticket to the hub board at the next report when the add failed", async () => {
    const d = { ...deps(hubConfig()), gh: hubAddFailsOnce() };
    store.openAuditTicket({ repoId: "eBull", key: EB_KEY, issue: 4080, reportId: 0, at: NOW });
    store.placedAuditTicket("eBull", EB_KEY, true);
    await report([], d, "mc");
    expect(store.auditTickets("eBull")).toMatchObject([{ issue: 100, filedRepo: "mc" }]);
    expect(pending()).toBe(true);
    expect(moves).toHaveLength(0);
    await report([], d, "mc");
    expect(hubAdds()).toHaveLength(2);
    expect(moves).toMatchObject([{ repoId: "mc", issue: 100, column: "Backlog" }]);
    expect(pending()).toBe(false);
    // placed: a later report leaves it alone
    await report([], d, "mc");
    expect(hubAdds()).toHaveLength(2);
    expect(calls.filter((c) => c[1] === "transfer")).toHaveLength(1);
  });

  it("moves a transferred ticket to Backlog at the next report when the move failed", async () => {
    const d = moveFailsOnce(deps(hubConfig()));
    store.openAuditTicket({ repoId: "eBull", key: EB_KEY, issue: 4080, reportId: 0, at: NOW });
    store.placedAuditTicket("eBull", EB_KEY, true);
    await report([], d, "mc");
    expect(pending()).toBe(true);
    await report([], d, "mc");
    expect(moves).toHaveLength(2);
    expect(moves[1]).toMatchObject({ repoId: "mc", issue: 100, column: "Backlog" });
    expect(edits).toHaveLength(2);
    expect(pending()).toBe(false);
    await report([], d, "mc");
    expect(moves).toHaveLength(2);
  });

  it("places a new hub ticket at the next report when its add or move failed", async () => {
    const d = moveFailsOnce({ ...deps(hubConfig()), gh: hubAddFailsOnce() });
    await report([keyed({ key: EB_KEY })], d, "eBull");
    await report([keyed({ key: EB_KEY })], d, "eBull");
    expect(created()).toHaveLength(1);
    expect(pending()).toBe(true);
    expect(moves).toHaveLength(0);
    // the add now works, the move fails once
    await report([keyed({ key: EB_KEY })], d, "eBull");
    expect(moves).toHaveLength(1);
    expect(pending()).toBe(true);
    await report([keyed({ key: EB_KEY })], d, "eBull");
    expect(moves).toHaveLength(2);
    expect(pending()).toBe(false);
    await report([keyed({ key: EB_KEY })], d, "eBull");
    expect(moves).toHaveLength(2);
    expect(created()).toHaveLength(1);
  });

  it("sets P1 on a transferred ticket at the next report when setting Priority failed", async () => {
    const base = deps(hubConfig());
    let failed = false;
    const d: AuditRepeatDeps = {
      ...base,
      board: {
        ...base.board,
        edit: async (_r: string, issue: number, fields: { priority?: string }) => {
          edits.push({ issue, fields });
          if (failed) return { ok: true as const, changed: true };
          failed = true;
          return { ok: false as const, reason: "502" };
        },
      },
    };
    store.openAuditTicket({ repoId: "eBull", key: EB_KEY, issue: 4080, reportId: 0, at: NOW });
    store.placedAuditTicket("eBull", EB_KEY, true);
    await report([], d, "mc");
    expect(edits).toHaveLength(1);
    expect(pending()).toBe(true);
    await report([], d, "mc");
    expect(edits).toHaveLength(2);
    expect(edits[1]).toMatchObject({ issue: 100, fields: { priority: AUDIT_REPEAT_PRIORITY } });
    expect(pending()).toBe(false);
    // placed: a later report makes no more board writes
    const writes = { edits: edits.length, moves: moves.length, adds: hubAdds().length };
    await report([], d, "mc");
    expect({ edits: edits.length, moves: moves.length, adds: hubAdds().length }).toEqual(writes);
  });
});

/** The test gh, with the one subcommand `sub` failing. */
const failing =
  (sub: string): GhRunner =>
  async (args, o) => {
    if (args[1] !== sub) return gh(args, o);
    calls.push(args);
    return { code: 1, stdout: "", stderr: "no" };
  };
