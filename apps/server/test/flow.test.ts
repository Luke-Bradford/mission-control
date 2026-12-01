import {
  type BoardItem,
  FLOW_BATCH,
  FLOW_DAYS,
  FLOW_TIMELINE_MAX_PAGES,
  flowCollector,
  type PullRequestView,
} from "@mc/core";
import { beforeEach, describe, expect, it } from "vitest";
import { collectFlow } from "../src/collectors/flow.ts";
import { type Gql, GqlError, GqlTransportError, makeGql } from "../src/collectors/github.ts";
import type { CcConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { telemetry } from "../src/telemetry/telemetry.ts";

const NOW = Date.parse("2026-10-18T12:00:00Z");
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
const repo: CcConfig["repos"][number] = {
  id: "shop-app",
  github: "octo-org/shop-app",
  project: 2,
  statusMap: {
    Todo: "planned",
    Backlog: "planned",
    "In Progress": "in progress",
    "In Review": "review",
    Done: "done",
  },
  autonomy: "draft",
};

const board = (n: number, over: Partial<BoardItem> = {}): BoardItem => ({
  repoId: "shop-app",
  issueNumber: n,
  title: `t${n}`,
  status: "Done",
  state: "done",
  labels: [],
  priority: null,
  updatedAt: NOW - DAY,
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
  createdAt: 1,
  itemId: null,
  projectId: null,
  ...over,
});

const pr = (n: number, over: Partial<PullRequestView> = {}): PullRequestView => ({
  repoId: "shop-app",
  number: n,
  title: "t",
  url: "u",
  branch: "b",
  ticket: null,
  state: "merged",
  isDraft: false,
  review: null,
  ci: null,
  createdAt: 1,
  updatedAt: 2,
  mergedAt: NOW - DAY,
  headSha: null,
  mergeable: null,
  ...over,
});

const ev = (status: string, daysAgo: number, project = 2) => ({
  createdAt: at(daysAgo),
  status,
  project: { number: project },
});
const timeline = (...nodes: unknown[]) => ({ timelineItems: { nodes } });
const commits = (...states: (string | null)[]) => ({
  commits: {
    nodes: states.map((s) => ({
      commit: {
        statusCheckRollup:
          s === null
            ? null
            : {
                state: s,
                contexts: {
                  nodes: [
                    {
                      __typename: "CheckRun",
                      name: "check",
                      status: s === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
                      conclusion: s === "PENDING" ? null : s,
                    },
                  ],
                },
              },
      },
    })),
  },
});

/** Answers aliased issue/PR queries from number -> payload maps and records every call. */
function stub(
  issues: Record<number, unknown>,
  prs: Record<number, unknown> = {},
  fail?: (q: string) => boolean,
) {
  const calls: { q: string; v: Record<string, unknown> }[] = [];
  const gql: Gql = async (q, v) => {
    calls.push({ q, v });
    if (fail?.(q)) throw new Error("github: HTTP 502");
    const isIssue = q.includes("timelineItems");
    const table = isIssue ? issues : prs;
    const field = isIssue ? "issue" : "pullRequest";
    const repository: Record<string, unknown> = {};
    for (const m of q.matchAll(new RegExp(`(\\w+): ${field}\\(number: (\\d+)\\)`, "g"))) {
      repository[m[1] as string] = table[Number(m[2])] ?? null;
    }
    return { repository };
  };
  return { gql, calls };
}

let store: Store;
beforeEach(() => {
  store = new Store(":memory:");
});
const status = () => store.status().find((s) => s.collector === flowCollector("shop-app"));
const since = NOW - FLOW_DAYS * DAY;
const run = (gql: Gql) => collectFlow(repo, store, gql, NOW);

describe("collectFlow issues", () => {
  it("retains Ready evidence for the oldest repository telemetry week across a later refresh", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    store.replacePullRequests(
      "shop-app",
      [pr(1, { ticket: "shop-app#1", mergedAt: NOW - DAY + 4 * 60 * 60 * 1000 })],
      0,
    );
    const history = timeline(ev("Ready", 1), ev("Done", 1 - 4 / 24));
    await run(stub({ 1: history }).gql);

    await collectFlow(repo, store, stub({ 1: history }).gql, NOW + 14 * DAY);

    const t = telemetry(
      {
        operator: { id: "operator", timezone: "UTC" },
        accounts: [],
        repos: [repo],
        loops: [],
        poll: { usageMinutes: 30, githubSeconds: 60 },
      },
      store,
      "7d",
      NOW + 14 * DAY,
      { agent: null, account: null },
    );
    expect(t.repoWeeks?.[0]?.weeks).toContainEqual(
      expect.objectContaining({
        week: "2026-10-15",
        medianReadyToMergeHours: 4,
        noSeatWorkingHours: 4,
      }),
    );
  });

  it("retains Ready evidence for a fixed Thursday telemetry week on late Wednesday", async () => {
    const lateWednesday = Date.parse("2026-11-25T12:00:00Z");
    const readyAt = lateWednesday - 34 * DAY;
    const mergedAt = readyAt + 4 * 60 * 60 * 1000;
    store.replaceBoard("shop-app", [board(1, { updatedAt: mergedAt })]);
    store.replacePullRequests("shop-app", [pr(1, { ticket: "shop-app#1", mergedAt })], 0);
    const history = timeline(
      { createdAt: new Date(readyAt).toISOString(), status: "Ready", project: { number: 2 } },
      { createdAt: new Date(mergedAt).toISOString(), status: "Done", project: { number: 2 } },
    );

    await collectFlow(repo, store, stub({ 1: history }).gql, lateWednesday);

    const t = telemetry(
      {
        operator: { id: "operator", timezone: "UTC" },
        accounts: [],
        repos: [repo],
        loops: [],
        poll: { usageMinutes: 30, githubSeconds: 60 },
      },
      store,
      "7d",
      lateWednesday,
      { agent: null, account: null },
    );
    expect(t.repoWeeks?.[0]?.weeks).toContainEqual(
      expect.objectContaining({
        week: "2026-10-22",
        medianReadyToMergeHours: 4,
        noSeatWorkingHours: 4,
      }),
    );
  });

  it("retains open Ready work with its state-entry time", async () => {
    store.replaceBoard("shop-app", [
      board(1, { status: "In Progress", state: "in progress", closed: false }),
    ]);
    const { gql } = stub({ 1: timeline(ev("Ready", 3), ev("In Progress", 2)) });

    await run(gql);

    expect(store.flowIssues(since)).toEqual([
      {
        repoId: "shop-app",
        number: 1,
        size: null,
        title: "t1",
        startAt: Date.parse(at(3)),
        doneAt: null,
      },
    ]);
    expect(store.flowColumnMoves()).toEqual([
      { repoId: "shop-app", number: 1, at: Date.parse(at(3)), column: "Ready" },
      { repoId: "shop-app", number: 1, at: Date.parse(at(2)), column: "In progress" },
    ]);
  });

  it("retains open work when its board card becomes Blocked", async () => {
    store.replaceBoard("shop-app", [
      board(1, { status: "Blocked", state: "blocked", closed: false }),
    ]);
    const { gql } = stub({ 1: timeline(ev("Ready", 3), ev("In Progress", 2), ev("Blocked", 1)) });

    await run(gql);

    expect(store.flowIssues(since)).toContainEqual({
      repoId: "shop-app",
      number: 1,
      size: null,
      title: "t1",
      startAt: Date.parse(at(3)),
      doneAt: null,
    });
  });

  it("keeps a recent In progress -> Backlog transition for telemetry across collections", async () => {
    store.replaceBoard("shop-app", [
      board(1, { status: "In Progress", state: "in progress", closed: false }),
    ]);
    await run(stub({ 1: timeline(ev("In Progress", 2)) }).gql);

    store.replaceBoard("shop-app", [
      board(1, { status: "Backlog", state: "planned", closed: false }),
    ]);
    await run(stub({ 1: timeline(ev("In Progress", 2), ev("Backlog", 1)) }).gql);

    expect(store.flowColumnMoves()).toEqual([
      { repoId: "shop-app", number: 1, at: Date.parse(at(2)), column: "In progress" },
      { repoId: "shop-app", number: 1, at: Date.parse(at(1)), column: "Backlog" },
    ]);
    const series = telemetry(
      {
        operator: { id: "operator", timezone: "UTC" },
        accounts: [],
        repos: [repo],
        loops: [],
        poll: { usageMinutes: 30, githubSeconds: 60 },
      },
      store,
      "6h",
      NOW,
      { agent: null, account: null },
    ).series?.ticketsInProgress;
    expect(series?.find((point) => point.day === "2026-10-16")?.tickets).toBe(1);
    expect(series?.find((point) => point.day === "2026-10-17")?.tickets).toBe(0);
  });

  it("keeps an In progress entry before the window as telemetry's opening state", async () => {
    store.replaceBoard("shop-app", [
      board(1, { status: "In Progress", state: "in progress", closed: false }),
    ]);
    await run(stub({ 1: timeline(ev("In Progress", FLOW_DAYS + 1)) }).gql);

    expect(store.flowColumnMoves()).toEqual([
      {
        repoId: "shop-app",
        number: 1,
        at: Date.parse(at(FLOW_DAYS + 1)),
        column: "In progress",
      },
    ]);
    const series = telemetry(
      {
        operator: { id: "operator", timezone: "UTC" },
        accounts: [],
        repos: [repo],
        loops: [],
        poll: { usageMinutes: 30, githubSeconds: 60 },
      },
      store,
      "6h",
      NOW,
      { agent: null, account: null },
    ).series?.ticketsInProgress;
    expect(series?.every((point) => point.tickets === 1)).toBe(true);
  });

  it("fills recent history for a ticket already returned to Backlog on the first collection", async () => {
    store.replaceBoard("shop-app", [
      board(1, { status: "In Progress", state: "in progress", closed: false }),
      board(2, { status: "Backlog", state: "planned", closed: false }),
    ]);
    await run(
      stub({
        1: timeline(ev("In Progress", 5)),
        2: timeline(ev("In Progress", 4), ev("Backlog", 1)),
      }).gql,
    );

    const series = telemetry(
      {
        operator: { id: "operator", timezone: "UTC" },
        accounts: [],
        repos: [repo],
        loops: [],
        poll: { usageMinutes: 30, githubSeconds: 60 },
      },
      store,
      "6h",
      NOW,
      { agent: null, account: null },
    ).series?.ticketsInProgress;
    expect(series?.find((point) => point.day === "2026-10-15")?.tickets).toBe(2);
  });

  it("clears an earlier Done timestamp when a ticket is active again", async () => {
    store.replaceBoard("shop-app", [
      board(1, { status: "In Progress", state: "in progress", closed: false }),
    ]);
    const { gql } = stub({ 1: timeline(ev("Ready", 3), ev("Done", 2), ev("In Progress", 1)) });

    await run(gql);

    expect(store.flowIssues(since)).toContainEqual({
      repoId: "shop-app",
      number: 1,
      size: null,
      title: "t1",
      startAt: Date.parse(at(3)),
      doneAt: null,
    });
  });

  it("starts at Ready before In Progress, In Review and Done", async () => {
    store.replaceBoard("shop-app", [board(1, { size: "M" })]);
    const { gql } = stub({
      1: timeline(
        ev("", 7),
        ev("Ready", 5),
        ev("In Progress", 4),
        ev("In Review", 3),
        ev("Done", 1),
      ),
    });
    await run(gql);
    expect(store.flowIssues(since)).toEqual([
      {
        repoId: "shop-app",
        number: 1,
        size: "M",
        title: "t1",
        startAt: Date.parse(at(5)),
        doneAt: Date.parse(at(1)),
      },
    ]);
    expect(status()).toMatchObject({ ok: true, error: null });
  });

  it("does not start at Todo (planned), and keeps the first Ready across a bounce", async () => {
    store.replaceBoard("shop-app", [board(1), board(2)]);
    const { gql } = stub({
      1: timeline(ev("", 9), ev("Todo", 8), ev("Ready", 6), ev("In Progress", 5), ev("Done", 1)),
      2: timeline(ev("Ready", 7), ev("Todo", 8), ev("Ready", 9), ev("In Review", 5), ev("Done", 2)),
    });
    await run(gql);
    const by = new Map(store.flowIssues(since).map((i) => [i.number, i]));
    expect(by.get(1)?.startAt).toBe(Date.parse(at(6)));
    expect(by.get(2)?.startAt).toBe(Date.parse(at(9)));
  });

  it("starts at a status literally named Ready, any case", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const { gql } = stub({ 1: timeline(ev("Todo", 5), ev("ready", 4), ev("Done", 1)) });
    await run(gql);
    expect(store.flowIssues(since)[0]?.startAt).toBe(Date.parse(at(4)));
  });

  it("stores Backlog -> Done with startAt null and counts it in the status note", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const { gql } = stub({ 1: timeline(ev("Backlog", 5), ev("Done", 1)) });
    await run(gql);
    expect(store.flowIssues(since)).toEqual([
      {
        repoId: "shop-app",
        number: 1,
        size: null,
        title: "t1",
        startAt: null,
        doneAt: Date.parse(at(1)),
      },
    ]);
    expect(status()).toMatchObject({ ok: true });
    expect(status()?.error).toContain("1 done issue(s) without a start");
  });

  it("keeps a done ticket's row, with its title, after its card leaves the board", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const { gql } = stub({ 1: timeline(ev("Ready", 5), ev("Done", 1)) });
    await run(gql);

    store.replaceBoard("shop-app", []);
    await run(gql);

    expect(store.flowIssues(since)).toEqual([
      {
        repoId: "shop-app",
        number: 1,
        size: null,
        title: "t1",
        startAt: Date.parse(at(5)),
        doneAt: Date.parse(at(1)),
      },
    ]);
  });

  it("fills a stored done row's missing title from GitHub once its card is gone", async () => {
    store.replaceFlow(
      "shop-app",
      [{ repoId: "shop-app", number: 7, size: "S", startAt: NOW - 5 * DAY, doneAt: NOW - DAY }],
      [],
    );
    const { gql } = stub({ 7: { title: "Fetched title", ...timeline() } });

    await run(gql);

    expect(store.flowIssues(since)).toEqual([
      {
        repoId: "shop-app",
        number: 7,
        size: "S",
        title: "Fetched title",
        startAt: NOW - 5 * DAY,
        doneAt: NOW - DAY,
      },
    ]);
  });

  it("uses the last move into Done and ignores events on another project", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const { gql } = stub({
      1: timeline(
        ev("Ready", 9, 7),
        ev("Done", 8, 7),
        ev("Ready", 6),
        ev("Done", 4),
        ev("In Review", 3),
        ev("Done", 2),
      ),
    });
    await run(gql);
    const [i] = store.flowIssues(since);
    expect(i?.startAt).toBe(Date.parse(at(6)));
    expect(i?.doneAt).toBe(Date.parse(at(2)));
  });

  it.each(["In progress", "In review", "Ready for QA", "Active", "Checking", "Queued", "Unknown"])(
    "excludes %s without an observed Ready, including custom mappings",
    async (later) => {
      store.replaceBoard("shop-app", [board(1)]);
      const custom: typeof repo = {
        ...repo,
        statusMap: {
          ...repo.statusMap,
          Active: "in progress",
          Checking: "review",
          Queued: "planned",
          Shipped: "done",
        },
      };
      await collectFlow(
        custom,
        store,
        stub({ 1: timeline(ev(later, 5), ev("Shipped", 1)) }).gql,
        NOW,
      );
      expect(store.flowIssues(since)).toEqual([
        {
          repoId: "shop-app",
          number: 1,
          size: null,
          title: "t1",
          startAt: null,
          doneAt: Date.parse(at(1)),
        },
      ]);
      expect(status()?.error).toContain("1 done issue(s) without a start");
    },
  );

  it("does not infer Ready from creation, missing history or another project's Ready", async () => {
    store.replaceBoard("shop-app", [board(1), board(2), board(3)]);
    await run(
      stub({
        1: timeline(ev("Ready", 8, 7), ev("In Progress", 5), ev("Done", 1)),
        2: timeline(ev("Done", 1)),
        3: {},
      }).gql,
    );
    expect(store.flowIssues(since).map((i) => [i.number, i.startAt])).toEqual([
      [1, null],
      [2, null],
    ]);
    expect(status()?.error).toContain("2 done issue(s) without a start");
  });

  it("replaces cached fallback starts when recollected", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    store.replaceFlow(
      "shop-app",
      [{ repoId: "shop-app", number: 1, size: null, startAt: NOW - 5 * DAY, doneAt: NOW - DAY }],
      [],
    );
    await run(stub({ 1: timeline(ev("In Progress", 5), ev("Done", 1)) }).gql);
    expect(store.flowIssues(since)[0]?.startAt).toBeNull();
  });

  it("does not store an issue with no move into Done", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const { gql } = stub({ 1: timeline(ev("In Progress", 5)) });
    await run(gql);
    expect(store.flowIssues(0)).toEqual([]);
  });

  it("reads recent Done and active flow items, batched 20 aliases per query", async () => {
    const items = Array.from({ length: 45 }, (_, k) => board(k + 1));
    store.replaceBoard("shop-app", [
      ...items,
      board(100, { updatedAt: NOW - (FLOW_DAYS + 1) * DAY }),
      board(101, { status: "In Progress", state: "in progress" }),
    ]);
    const { gql, calls } = stub({});
    await run(gql);
    const issueCalls = calls.filter((c) => c.q.includes("timelineItems"));
    const counts = issueCalls.map((c) => [...c.q.matchAll(/: issue\(number:/g)].length);
    expect(FLOW_BATCH).toBe(20);
    expect(counts).toEqual([20, 20, 7]);
    expect(issueCalls.every((c) => c.q.includes("PROJECT_V2_ITEM_STATUS_CHANGED_EVENT"))).toBe(
      true,
    );
    expect(calls.some((c) => c.q.includes("(number: 100)"))).toBe(true);
    expect(calls.some((c) => c.q.includes("(number: 101)"))).toBe(true);
    expect(issueCalls[0]?.v).toEqual({ owner: "octo-org", name: "shop-app" });
  });
});

describe("collectFlow pull requests", () => {
  it("takes the rollup of the earliest commit that has one", async () => {
    store.upsertPullRequests("shop-app", [pr(10), pr(11), pr(12), pr(13)], 0);
    const { gql } = stub(
      {},
      {
        10: commits(null, "FAILURE", "SUCCESS"),
        11: commits("SUCCESS"),
        12: commits(null, null),
        13: commits("PENDING"),
      },
    );
    await run(gql);
    const by = new Map(store.flowPrs(since).map((p) => [p.number, p.firstPushCi]));
    expect(by.get(10)).toBe("failing");
    expect(by.get(11)).toBe("passing");
    expect(by.get(12)).toBeNull();
    expect(by.get(13)).toBe("pending");
    expect(store.flowPrs(since)[0]).toMatchObject({ repoId: "shop-app", mergedAt: NOW - DAY });
  });

  it("a failing mc/review on the first push does not fail its CI", async () => {
    store.upsertPullRequests("shop-app", [pr(10)], 0);
    const { gql } = stub(
      {},
      {
        10: {
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: "FAILURE",
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "check",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                        },
                        { __typename: "StatusContext", context: "mc/review", state: "FAILURE" },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    );
    await run(gql);
    expect(store.flowPrs(since)[0]?.firstPushCi).toBe("passing");
  });

  it("reads PRs merged within repository telemetry history, 20 aliases per query", async () => {
    store.upsertPullRequests(
      "shop-app",
      [
        ...Array.from({ length: 25 }, (_, k) => pr(k + 1)),
        pr(100, { mergedAt: NOW - (FLOW_DAYS + 1) * DAY }),
        pr(101, { state: "open", mergedAt: null }),
      ],
      0,
    );
    const { gql, calls } = stub(
      {},
      Object.fromEntries(Array.from({ length: 25 }, (_, k) => [k + 1, commits("SUCCESS")])),
    );
    await run(gql);
    const prCalls = calls.filter((c) => c.q.includes("statusCheckRollup"));
    expect(prCalls.map((c) => [...c.q.matchAll(/: pullRequest\(number:/g)].length)).toEqual([
      20, 6,
    ]);
    expect(prCalls.some((c) => c.q.includes("first: 20"))).toBe(true);
    expect(store.flowPrs(0)).toHaveLength(25);
  });
});

describe("collectFlow failure", () => {
  it("keeps healthy flow figures current when base batches exceed the split retry cap", async () => {
    const items = Array.from({ length: 150 }, (_, k) => board(k + 1));
    store.replaceBoard("shop-app", items);
    store.upsertPullRequests(
      "shop-app",
      Array.from({ length: 100 }, (_, k) => pr(k + 1)),
      0,
    );

    await run(
      stub(
        Object.fromEntries(
          items.map((item) => [item.issueNumber, timeline(ev("Ready", 3), ev("Done", 1))]),
        ),
        Object.fromEntries(Array.from({ length: 100 }, (_, k) => [k + 1, commits("SUCCESS")])),
      ).gql,
    );

    expect(status()).toMatchObject({ ok: true, error: null });
  });

  it("keeps the old rows and records not-ok when a batch fails", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    await run(stub({ 1: timeline(ev("Ready", 3), ev("Done", 1)) }).gql);
    expect(store.flowIssues(since)).toHaveLength(1);

    store.upsertPullRequests("shop-app", [pr(10)], 0);
    await run(stub({}, {}, (q) => q.includes("statusCheckRollup")).gql);
    expect(store.flowIssues(since)).toHaveLength(1);
    expect(status()).toMatchObject({ ok: false });
    expect(status()?.error).toContain("github: HTTP 502");

    await run(stub({}, {}, () => true).gql);
    expect(store.flowIssues(since)).toHaveLength(1);
    expect(status()?.ok).toBe(false);
  });

  it("splits a batch GitHub answers with 502 until the pieces succeed", async () => {
    const items = Array.from({ length: 25 }, (_, k) => board(k + 1));
    store.replaceBoard("shop-app", items);
    store.upsertPullRequests("shop-app", [pr(10), pr(11), pr(12)], 0);
    const issues = Object.fromEntries(
      items.map((i) => [i.issueNumber, timeline(ev("Ready", 3), ev("Done", 1))]),
    );
    const prs = { 10: commits("SUCCESS"), 11: commits("SUCCESS"), 12: commits("SUCCESS") };
    const ok = stub(issues, prs).gql;
    const calls: number[] = [];
    // GitHub times out a query with more than 6 aliased lookups.
    const gql: Gql = async (q, v) => {
      const size = [...q.matchAll(/a\d+: (issue|pullRequest)\(number:/g)].length;
      calls.push(size);
      if (size > 6) throw new GqlTransportError("github: HTTP 502", 502);
      return ok(q, v);
    };
    await run(gql);
    expect(status()).toMatchObject({ ok: true, error: null });
    expect(store.flowIssues(since)).toHaveLength(25);
    expect(store.flowPrs(since)).toHaveLength(3);
    expect(calls.every((size) => size <= FLOW_BATCH)).toBe(true);
  });

  it("fails when even one lookup gets a 5xx, without trying the rest", async () => {
    const items = Array.from({ length: 40 }, (_, k) => board(k + 1));
    store.replaceBoard("shop-app", items);
    const calls: number[] = [];
    const gql: Gql = async (q) => {
      calls.push([...q.matchAll(/a\d+: issue\(number:/g)].length);
      throw new GqlTransportError("github: HTTP 502", 502);
    };
    await run(gql);
    expect(status()).toMatchObject({ ok: false });
    expect(status()?.error).toContain("github: HTTP 502");
    expect(calls).toEqual([20, 10, 5, 2, 1]);
  });

  it("stops retrying split batches at the flow query cap", async () => {
    const items = Array.from({ length: 25 }, (_, k) => board(k + 1));
    store.replaceBoard("shop-app", items);
    store.upsertPullRequests(
      "shop-app",
      Array.from({ length: 25 }, (_, k) => pr(k + 1)),
      0,
    );
    const calls: number[] = [];
    const gql: Gql = async (q) => {
      calls.push([...q.matchAll(/a\d+: issue\(number:/g)].length);
      const size = [...q.matchAll(/a\d+: (issue|pullRequest)\(number:/g)].length;
      if (size > 6) throw new GqlTransportError("github: HTTP 502", 502);
      return stub(
        Object.fromEntries(
          items.map((item) => [item.issueNumber, timeline(ev("Ready", 3), ev("Done", 1))]),
        ),
        Object.fromEntries(Array.from({ length: 25 }, (_, k) => [k + 1, commits("SUCCESS")])),
      ).gql(q, {});
    };

    await run(gql);

    expect(status()).toMatchObject({ ok: false });
    expect(calls).toHaveLength(13);
  });

  it("does not split a batch on a rate-limited answer", async () => {
    store.replaceBoard("shop-app", [board(1), board(2)]);
    const calls: number[] = [];
    const gql: Gql = async () => {
      calls.push(1);
      throw new GqlTransportError("github: HTTP 403", 403, null, true);
    };
    await run(gql);
    expect(status()).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);
  });

  it("records a failure from the next successful run as ok again", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    await run(stub({}, {}, () => true).gql);
    expect(status()?.ok).toBe(false);
    await run(stub({ 1: timeline(ev("Ready", 3), ev("Done", 1)) }).gql);
    expect(status()).toMatchObject({ ok: true, error: null });
  });
});

describe("collectFlow with a missing item", () => {
  /** The real makeGql over a fake fetch: `inner` answers the data, `errorsFor` adds GraphQL errors. */
  const viaHttp = (inner: Gql, errorsFor: (q: string) => unknown[]): Gql =>
    makeGql("tok", (async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const data = await inner(query, variables);
      const errors = errorsFor(query);
      return new Response(JSON.stringify(errors.length > 0 ? { data, errors } : { data }), {
        status: 200,
      });
    }) as unknown as typeof fetch);
  /** GitHub's answer for an alias whose issue/PR is gone: NOT_FOUND at that alias. */
  const notFound = (q: string, n: number, path?: unknown[]) => {
    const m = new RegExp(`(\\w+): (?:issue|pullRequest)\\(number: ${n}\\)`).exec(q);
    return m
      ? [
          {
            type: "NOT_FOUND",
            path: path ?? ["repository", m[1]],
            message: `Could not resolve to an Issue with the number of ${n}.`,
          },
        ]
      : [];
  };
  const done = timeline(ev("Ready", 3), ev("Done", 1));

  it("skips a deleted or transferred issue and keeps the rest of its batch", async () => {
    store.replaceBoard("shop-app", [board(1), board(2), board(3)]);
    const { gql } = stub({ 1: done, 3: done });
    await run(viaHttp(gql, (q) => notFound(q, 2)));
    expect(store.flowIssues(since).map((i) => i.number)).toEqual([1, 3]);
    expect(status()).toMatchObject({ ok: true, error: null });
  });

  it("skips a missing PR and keeps the rest of its batch", async () => {
    store.upsertPullRequests("shop-app", [pr(10), pr(11), pr(12)], 0);
    const { gql } = stub({}, { 10: commits("SUCCESS"), 12: commits("FAILURE") });
    await run(viaHttp(gql, (q) => notFound(q, 11)));
    expect(store.flowPrs(since).map((p) => p.number)).toEqual([10, 12]);
    expect(status()?.ok).toBe(true);
  });

  it("still fails the batch on an error whose path is not exactly one alias of it", async () => {
    store.replaceBoard("shop-app", [board(1), board(2), board(3)]);
    const { gql } = stub({ 1: done, 3: done });
    const cases: ((q: string) => unknown[])[] = [
      // deeper than the alias
      (q) => notFound(q, 2, ["repository", "a1", "timelineItems"]),
      // an alias this batch does not have
      (q) => notFound(q, 2, ["repository", "a7"]),
      // no path at all, beside a tolerable one
      (q) => [...notFound(q, 2), { type: "RATE_LIMITED", message: "API rate limit exceeded" }],
      (q) => notFound(q, 2, ["repository"]),
      // the right path, but not NOT_FOUND
      (q) =>
        notFound(q, 2).map((e) => ({
          ...e,
          type: "FORBIDDEN",
          message: "Resource not accessible",
        })),
      (q) => notFound(q, 2).map(({ type: _type, ...e }) => e),
    ];
    for (const errorsFor of cases) {
      await run(viaHttp(gql, errorsFor));
      expect(status()?.ok).toBe(false);
      expect(store.flowIssues(since)).toEqual([]);
    }
  });
});

describe("collectFlow timeline paging", () => {
  const filler = (n: number) => Array.from({ length: n }, () => ev("", 9));
  const page = (nodes: unknown[], next: string | null) => ({
    timelineItems: { nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } },
  });
  /** Issue 1's timeline in pages keyed by the `after` cursor in the query ("first": none). */
  const paged = (pages: Record<string, unknown>) => {
    const calls = Object.assign([] as string[], { vars: [] as Record<string, unknown>[] });
    const gql: Gql = async (q, v) => {
      calls.push(q);
      calls.vars.push(v);
      const answer = pages[typeof v.after === "string" ? v.after : "first"];
      if (answer instanceof Error) throw answer;
      return { repository: { a0: answer } };
    };
    return { gql, calls };
  };

  it("pages past the first 100 events and reads a Done on a later page", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const { gql, calls } = paged({
      first: page([...filler(99), ev("Ready", 5)], "C1"),
      C1: page(filler(100), "C2"),
      C2: page([ev("Done", 1)], null),
    });
    await run(gql);
    expect(calls).toHaveLength(3);
    // The cursor travels as the $after variable, never spliced into the query text.
    expect(calls.vars.slice(1).map((v) => [v.number, v.after])).toEqual([
      [1, "C1"],
      [1, "C2"],
    ]);
    for (const q of calls.slice(1)) {
      expect(q).toContain("$after: String");
      expect(q).not.toMatch(/C[12]/);
    }
    expect(store.flowIssues(since)).toEqual([
      expect.objectContaining({ startAt: Date.parse(at(5)), doneAt: Date.parse(at(1)) }),
    ]);
    expect(status()).toMatchObject({ ok: true, error: null });
  });

  it("stops at the page bound and flags the truncated timeline", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const pages: Record<string, unknown> = {
      first: page([...filler(98), ev("In Progress", 5), ev("Done", 1)], "C1"),
    };
    for (let i = 1; i <= 9; i++) pages[`C${i}`] = page(filler(100), `C${i + 1}`);
    const { gql, calls } = paged(pages);
    await run(gql);
    expect(calls).toHaveLength(FLOW_TIMELINE_MAX_PAGES);
    expect(status()).toMatchObject({ ok: true });
    expect(status()?.error).toContain("timeline truncated");
    expect(store.flowIssues(since)[0]?.startAt).toBeNull();
  });

  it("a malformed later page fails the collection and keeps the old rows", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    store.replaceFlow(
      "shop-app",
      [{ repoId: "shop-app", number: 9, size: null, startAt: 1, doneAt: 2 }],
      [],
    );
    const { gql } = paged({
      first: page(filler(100), "C1"),
      C1: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null } } },
    });
    await run(gql);
    expect(status()).toMatchObject({ ok: false });
    expect(store.flowIssues(0).map((i) => i.number)).toEqual([9]);
  });

  it("an issue gone by its later page is skipped, as on the first page", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const gone = new GqlError("not found", [{ type: "NOT_FOUND", path: ["repository", "a0"] }], {
      repository: { a0: null },
    });
    // Its first page alone would store it (a Done event); it is dropped because it is gone.
    const { gql } = paged({
      first: page([...filler(98), ev("In Progress", 5), ev("Done", 1)], "C1"),
      C1: gone,
    });
    await run(gql);
    expect(status()).toMatchObject({ ok: true, error: null });
    expect(store.flowIssues(0)).toEqual([]);
  });

  it("any other error on a later page fails the collection", async () => {
    store.replaceBoard("shop-app", [board(1)]);
    const denied = new GqlError("denied", [{ type: "FORBIDDEN", path: ["repository", "a0"] }], {});
    const { gql } = paged({ first: page(filler(100), "C1"), C1: denied });
    await run(gql);
    expect(status()).toMatchObject({ ok: false });
  });
});
