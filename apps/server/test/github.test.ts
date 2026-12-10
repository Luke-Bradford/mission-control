import {
  type BoardItem,
  columnOf,
  FLIGHT_MAIN_SETTING,
  fixText,
  hudColumnOf,
  PR_MAX_PAGES,
  PR_PAGE_SIZE,
  type PrCheck,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  call,
  ciDecidedByText,
  ciDeciders,
  collectGithub,
  collectWaitedPrs,
  describeGqlErrors,
  EMPTY_BOARD_GRACE_MS,
  fetchCardNow,
  fetchLastComment,
  fetchQueueCard,
  fetchTicket,
  GqlError,
  GqlTransportError,
  isTransient,
  makeGql,
  missingScopeLine,
  parseChecks,
  prCiVerdict,
  projectUrlOf,
  sweepPullRequests,
} from "../src/collectors/github.ts";
import { queryName } from "../src/collectors/rate-limit.ts";
import type { CcConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-10-17T12:00:00Z");
const DAY = 86_400_000;
const repo: CcConfig["repos"][number] = {
  id: "shop-app",
  github: "octo-org/shop-app",
  project: 2,
  statusMap: { Todo: "planned", "In Progress": "in progress", Done: "done" },
  autonomy: "draft",
};

const Q = {
  question: "Ship it?",
  recommendation: "yes",
  reasoning_quote: "because",
  effort_sunk: "2 sessions",
  default_if_ignored: "hold",
  answers: ["yes", "no"],
};
const GITHUB_NODE_LIMIT = 500_000;

function item(
  n: number,
  status: string | null,
  o: {
    priority?: string;
    updatedAt?: string;
    labels?: string[];
    content?: boolean;
    stage?: string;
    owner?: string;
    issueState?: string;
    extra?: Record<string, unknown>;
  } = {},
) {
  return {
    id: `PVTI_${n}`,
    updatedAt: o.updatedAt ?? "2026-10-16T00:00:00Z",
    status: status === null ? null : { name: status },
    priority: o.priority === undefined ? null : { name: o.priority },
    stage: o.stage === undefined ? null : { name: o.stage },
    owner: o.owner === undefined ? null : { name: o.owner },
    content:
      o.content === false
        ? {}
        : {
            number: n,
            title: `issue ${n}`,
            url: `https://github.com/octo-org/shop-app/issues/${n}`,
            state: o.issueState ?? "OPEN",
            updatedAt: o.updatedAt ?? "2026-10-16T00:00:00Z",
            createdAt: "2026-10-01T00:00:00Z",
            labels: { nodes: (o.labels ?? []).map((name) => ({ name })) },
            repository: { name: "shop-app", owner: { login: "octo-org" } },
            ...o.extra,
          },
  };
}

describe("fetchCardNow", () => {
  const answer =
    (issue: unknown): Gql =>
    async () => ({ repository: { issue } });
  const onProject = (status: string | null, number = repo.project) => ({
    state: "OPEN",
    assignees: { nodes: [{ login: "luke" }] },
    projectItems: {
      nodes: [{ project: { number }, status: status === null ? null : { name: status } }],
    },
  });

  it("reads the Status, the issue state and the assignees of the card on the repo's project", async () => {
    expect(await fetchCardNow(repo, 7, answer(onProject("Todo")))).toEqual({
      status: "Todo",
      state: "planned",
      closed: false,
      assignees: ["luke"],
      labels: [],
    });
  });

  it("is null for a missing issue, a card on another project, or an unmapped Status", async () => {
    expect(await fetchCardNow(repo, 7, answer(null))).toBeNull();
    expect(await fetchCardNow(repo, 7, answer(onProject("Todo", 99)))).toBeNull();
    expect(await fetchCardNow(repo, 7, answer(onProject("Parked")))).toBeNull();
  });
});

it("reads queue snapshots from the issue project item with fresh field priorities", async () => {
  const raw = item(7, "Todo", { priority: "P0", labels: ["catalog"] });
  const gql = vi.fn(async () => ({
    repositoryOwner: { projectV2: { id: "project-demo" } },
    repository: {
      issue: {
        ...raw.content,
        projectItems: {
          nodes: [{ ...raw, project: { id: "project-demo", number: repo.project } }],
        },
      },
    },
  }));
  const card = await fetchQueueCard(repo, 7, gql, NOW);
  expect(card).toMatchObject({
    issueNumber: 7,
    itemId: "PVTI_7",
    projectId: "project-demo",
    priority: "P0",
    prioritySource: "field",
    labels: ["catalog"],
  });
  expect(gql.mock.calls).toHaveLength(1);
});

it("reads queue priorities only from the configured owner's project with the same number", async () => {
  const raw = item(7, "Todo", { priority: "P0" });
  const gql = vi.fn(async (_query: string, _vars: Record<string, unknown>) => ({
    repositoryOwner: { projectV2: { id: "project-configured" } },
    repository: {
      issue: {
        ...raw.content,
        projectItems: {
          nodes: [
            { ...raw, id: "item-other", project: { id: "project-other", number: 2 } },
            {
              ...raw,
              id: "item-configured",
              priority: { name: "P2" },
              project: { id: "project-configured", number: 2 },
            },
          ],
        },
      },
    },
  }));
  expect(await fetchQueueCard(repo, 7, gql, NOW)).toMatchObject({
    itemId: "item-configured",
    projectId: "project-configured",
    priority: "P2",
  });
  expect(gql).toHaveBeenCalledWith(expect.stringMatching(/repositoryOwner\(login: \$owner\)/), {
    owner: "octo-org",
    name: "shop-app",
    number: 7,
    projectNumber: 2,
  });
});

describe("fetchTicket repos", () => {
  const other: CcConfig["repos"][number] = {
    id: "site-builder",
    github: "octo-org/Site-Builder",
    project: 3,
    statusMap: {},
    autonomy: "draft",
  };
  const at = (owner: string, name: string) => ({ name, owner: { login: owner } });
  const gqlWith =
    (issueNode: unknown): Gql =>
    async () => ({ repository: { issue: issueNode } });

  it("maps a cross-repo sub-issue and PR to their configured repo, else null", async () => {
    const gql = gqlWith({
      number: 5,
      title: "t",
      url: "u",
      state: "OPEN",
      body: "Prototype: [working copy](https://private.example/prototype)",
      subIssues: {
        nodes: [
          { number: 6, title: "same", state: "OPEN", repository: at("octo-org", "shop-app") },
          // case differs from the config, as GitHub's login casing may
          {
            number: 2,
            title: "cross",
            state: "OPEN",
            repository: at("Octo-Org", "site-builder"),
          },
          { number: 9, title: "unconfigured", state: "OPEN", repository: at("someone", "else") },
          { number: 10, title: "unknown", state: "OPEN" },
        ],
      },
      closedByPullRequestsReferences: {
        nodes: [
          {
            number: 30,
            title: "p",
            url: "u",
            state: "OPEN",
            repository: at("octo-org", "Site-Builder"),
          },
          { number: 31, title: "q", url: "u", state: "OPEN", repository: at("someone", "else") },
        ],
      },
    });
    const t = await fetchTicket(repo, 5, gql, [repo, other]);
    expect(t?.subIssues.map((s) => [s.number, s.repoId])).toEqual([
      [6, "shop-app"],
      [2, "site-builder"],
      [9, null],
      [10, null],
    ]);
    expect(t?.pullRequests.map((p) => [p.number, p.repoId])).toEqual([
      [30, "site-builder"],
      [31, null],
    ]);
    expect(t?.prototypeProblem).toBe("links a prototype outside docs/prototype/.");
  });

  it("asks GitHub for each item's repository", async () => {
    let query = "";
    await fetchTicket(repo, 5, async (q) => {
      query = q;
      return { repository: { issue: null } };
    });
    expect(query).toMatch(
      /subIssues\([^)]*\) \{ nodes \{[^}]*repository \{ name owner \{ login \} \}/,
    );
    expect(query).toMatch(
      /closedByPullRequestsReferences\([^)]*\) \{ nodes \{[^}]*repository \{ name owner \{ login \} \}/,
    );
  });
});

describe("fetchLastComment", () => {
  const page = (nodes: { author?: string; body: string }[], prev: string | null) => ({
    repository: {
      issue: {
        comments: {
          pageInfo: { hasPreviousPage: prev !== null, startCursor: prev },
          nodes: nodes.map((n) => ({
            author: n.author === undefined ? null : { login: n.author },
            body: n.body,
          })),
        },
      },
    },
  });

  it("returns the newest comment with its author", async () => {
    const seen: Record<string, unknown>[] = [];
    const c = await fetchLastComment(
      repo,
      7,
      async (_q, vars) => {
        seen.push(vars);
        return page(
          [
            { author: "a", body: "old" },
            { author: "b", body: "new" },
          ],
          null,
        );
      },
      () => false,
    );
    expect(c).toEqual({ author: "b", body: "new" });
    expect(seen).toEqual([{ owner: "octo-org", name: "shop-app", number: 7, before: null }]);
  });

  it("reads back through earlier pages past skipped comments", async () => {
    const befores: unknown[] = [];
    const c = await fetchLastComment(
      repo,
      7,
      async (_q, vars) => {
        befores.push(vars.before);
        if (vars.before === null) return page([{ author: "hub", body: "audit 2" }], "c1");
        if (vars.before === "c1") return page([{ author: "hub", body: "audit 1" }], "c2");
        return page([{ author: "me", body: "Blocked: needs a key" }], null);
      },
      (x) => x.author === "hub",
    );
    expect(c).toEqual({ author: "me", body: "Blocked: needs a key" });
    expect(befores).toEqual([null, "c1", "c2"]);
  });

  it("returns null when every comment is skipped", async () => {
    const c = await fetchLastComment(
      repo,
      7,
      async () => page([{ author: "hub", body: "x" }], null),
      () => true,
    );
    expect(c).toBeNull();
  });

  it("returns null for an issue with no comments", async () => {
    const gql: Gql = async () => page([], null);
    expect(await fetchLastComment(repo, 7, gql, () => false)).toBeNull();
  });

  it("returns null for an issue GitHub cannot find", async () => {
    const gql: Gql = async () => {
      throw new Error("Could not resolve to an Issue with the number of 7.");
    };
    expect(await fetchLastComment(repo, 7, gql, () => false)).toBeNull();
  });
});

function issue(n: number, title: string, labels: string[], comments: unknown[] = []) {
  return {
    number: n,
    title,
    url: `https://github.com/octo-org/shop-app/issues/${n}`,
    createdAt: "2026-10-05T10:00:00Z",
    labels: { nodes: labels.map((name) => ({ name })) },
    comments: { nodes: comments },
  };
}

function checkRun(name: string, conclusion: string | null, attempt = 1) {
  return {
    __typename: "CheckRun",
    name,
    status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
    conclusion,
    detailsUrl: `https://github.com/octo-org/shop-app/actions/runs/1/job/${attempt}`,
    checkSuite: { workflowRun: { runAttempt: attempt } },
  };
}

function statusContext(context: string, state: string) {
  return {
    __typename: "StatusContext",
    context,
    state,
    targetUrl: `https://ci.example/${context}`,
  };
}

/** One commit whose rollup holds these contexts. */
function heads(state: string, ...contexts: unknown[]) {
  return { nodes: [{ commit: { statusCheckRollup: { state, contexts: { nodes: contexts } } } }] };
}

function pull(n: number, o: Record<string, unknown> = {}) {
  return {
    number: n,
    title: `pr ${n}`,
    url: `https://github.com/octo-org/shop-app/pull/${n}`,
    state: "OPEN",
    isDraft: false,
    reviewDecision: null,
    createdAt: "2026-10-16T00:00:00Z",
    updatedAt: "2026-10-16T01:00:00Z",
    mergedAt: null,
    headRefName: `fix/${n}-thing`,
    closingIssuesReferences: { nodes: [] },
    mergeable: "MERGEABLE",
    commits: {
      nodes: [
        {
          commit: {
            oid: `${n}`.repeat(40),
            statusCheckRollup: {
              state: "SUCCESS",
              contexts: { nodes: [checkRun("check", "SUCCESS")] },
            },
          },
        },
      ],
    },
    ...o,
  };
}

const prPage = (nodes: unknown[], next: string | null = null) => ({
  repository: {
    pullRequests: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes },
  },
});

/** Counts GraphQL connection nodes at their largest permitted pagination size. */
function possibleNodes(query: string, multiplier = 1): number {
  const connection = /(?:\b\w+\s*:\s*)?\b\w+\s*\(([^)]*)\)\s*\{/g;
  let total = 0;
  while (true) {
    const match = connection.exec(query);
    if (match === null) break;
    const open = connection.lastIndex - 1;
    let depth = 1;
    let close = open;
    while (depth > 0 && ++close < query.length) {
      if (query[close] === "{") depth++;
      if (query[close] === "}") depth--;
    }
    const pageSize = /\b(?:first|last):\s*(\d+)/.exec(match[1] ?? "");
    const childMultiplier = pageSize === null ? multiplier : multiplier * Number(pageSize[1]);
    if (pageSize !== null) total += childMultiplier;
    total += possibleNodes(query.slice(open + 1, close), childMultiplier);
    connection.lastIndex = close + 1;
  }
  return total;
}

const page = (nodes: unknown[], next: string | null = null, typename = "User") => ({
  repositoryOwner: {
    __typename: typename,
    projectV2: {
      id: "PVT_1",
      url: "https://github.com/users/octo/projects/2",
      items: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes },
    },
  },
});

type Gql = (q: string, v: Record<string, unknown>) => Promise<unknown>;
interface Call {
  q: string;
  v: Record<string, unknown>;
}

/** Routes by whether the document is the board or the search query. */
function stub(opts: {
  pages?: unknown[];
  /** The repo's open issues, each with its own project cards. */
  issues?: unknown[];
  /** The open issues page by page; overrides `issues`. */
  issuePages?: unknown[][];
  search?: (v: Record<string, unknown>) => unknown[];
  boardError?: Error;
  searchError?: Error;
  prPages?: unknown[];
  prError?: Error;
  /** The repo's milestones, as the Milestones query answers them. */
  milestones?: unknown[];
  milestoneError?: Error;
  /** The default branch's protection as the RequiredChecks query answers it, or its failure. */
  protection?: unknown;
}) {
  const calls: Call[] = [];
  let p = 0;
  let pr = 0;
  let ip = 0;
  const gql: Gql = async (q, v) => {
    calls.push({ q, v });
    if (q.includes("Milestones")) {
      if (opts.milestoneError) throw opts.milestoneError;
      return { repository: { milestones: { nodes: opts.milestones ?? [] } } };
    }
    if (q.includes("RequiredChecks")) {
      if (opts.protection instanceof Error) throw opts.protection;
      return { repository: { defaultBranchRef: opts.protection ?? null } };
    }
    if (q.includes("pullRequests")) {
      if (opts.prError) throw opts.prError;
      return opts.prPages?.[pr++] ?? prPage([]);
    }
    if (q.includes("projectV2")) {
      if (opts.boardError) throw opts.boardError;
      return opts.pages?.[p++] ?? page([]);
    }
    if (q.includes("OpenIssues")) {
      const nodes = opts.issuePages?.[ip] ?? opts.issues ?? [];
      const more = opts.issuePages !== undefined && ip < opts.issuePages.length - 1;
      ip++;
      return {
        repository: {
          issues: { pageInfo: { hasNextPage: more, endCursor: more ? `ic${ip}` : null }, nodes },
        },
      };
    }
    if (opts.searchError) throw opts.searchError;
    return { search: { nodes: opts.search?.(v) ?? [] } };
  };
  return { gql, calls };
}

let store: Store;
beforeEach(() => {
  store = new Store(":memory:");
});
afterEach(() => store.close());

const statusOf = () => store.status().find((s) => s.collector === "github:shop-app");

it("stores when GitHub closed an issue, whatever column its card is in", async () => {
  const closed = item(1, "Todo", {
    issueState: "CLOSED",
    extra: { closedAt: "2026-10-16T09:00:00Z" },
  });
  const { gql, calls } = stub({ pages: [page([closed, item(2, "Todo")])] });
  await collectGithub(repo, store, gql, NOW);
  expect(store.board("shop-app").map((i) => i.closedAt)).toEqual([
    Date.parse("2026-10-16T09:00:00Z"),
    undefined,
  ]);
  expect(calls.find((c) => c.q.includes("projectV2"))?.q).toContain("closedAt");
});

describe("collectGithub board, an empty answer", () => {
  const full = () => stub({ pages: [page([item(1, "Todo"), item(2, "Todo")])] }).gql;
  const empty = () => stub({ pages: [page([])] }).gql;
  const MIN = 60_000;

  it("keeps the last board for an empty poll and marks the row not ok", async () => {
    await collectGithub(repo, store, full(), NOW);
    await collectGithub(repo, store, empty(), NOW + MIN);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1, 2]);
    expect(statusOf()?.ok).toBe(false);
    expect(statusOf()?.error).toContain("board poll returned no items; kept the last board (2)");
  });

  it("keeps it through empty answers that flap, for up to the grace period", async () => {
    await collectGithub(repo, store, full(), NOW);
    await collectGithub(repo, store, empty(), NOW + MIN);
    await collectGithub(repo, store, empty(), NOW + 2 * MIN);
    await collectGithub(repo, store, stub({ boardError: new Error("boom") }).gql, NOW + 3 * MIN);
    await collectGithub(repo, store, empty(), NOW + MIN + EMPTY_BOARD_GRACE_MS - 1);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1, 2]);
  });

  it("believes empty answers once they have lasted the grace period", async () => {
    await collectGithub(repo, store, full(), NOW);
    await collectGithub(repo, store, empty(), NOW + MIN);
    await collectGithub(repo, store, empty(), NOW + MIN + EMPTY_BOARD_GRACE_MS);
    expect(store.board("shop-app")).toEqual([]);
    expect(statusOf()).toMatchObject({ ok: true, error: null });
  });

  it("stores at once a poll whose items are all filtered out (GitHub did answer)", async () => {
    await collectGithub(repo, store, full(), NOW);
    await collectGithub(repo, store, stub({ pages: [page([item(4, "Weird")])] }).gql, NOW + MIN);
    expect(store.board("shop-app")).toEqual([]);
  });

  it("stores a full poll after empty ones, and starts the grace period afresh", async () => {
    await collectGithub(repo, store, full(), NOW);
    await collectGithub(repo, store, empty(), NOW + MIN);
    await collectGithub(repo, store, stub({ pages: [page([item(3, "Todo")])] }).gql, NOW + 2 * MIN);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([3]);
    expect(statusOf()).toMatchObject({ ok: true, error: null });
    await collectGithub(repo, store, empty(), NOW + 2 * MIN + EMPTY_BOARD_GRACE_MS - 1);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([3]);
  });
});

describe("collectGithub board, a stale project item list", () => {
  /** An open issue as the issues query returns it, with cards on the given projects. */
  const issue = (n: number, cards: { project: number; status: string | null }[]) => ({
    ...item(n, null).content,
    projectItems: {
      nodes: cards.map((c) => ({
        ...item(n, c.status, { priority: "P1" }),
        content: undefined,
        project: { id: `PVT_${c.project}`, number: c.project },
      })),
    },
  });
  const MISSED = "project list missed 1 items; read them from the issues";

  it("puts an issue the item list left out on the board with its Status", async () => {
    const { gql } = stub({
      pages: [page([item(1, "Todo")])],
      issues: [
        issue(1, [{ project: 2, status: "Todo" }]),
        issue(5, [{ project: 2, status: "In Progress" }]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const added = store.board("shop-app").find((i) => i.issueNumber === 5);
    expect(added).toMatchObject({ status: "In Progress", state: "in progress", priority: "P1" });
    expect(added?.itemId).toBe("PVTI_5");
    expect(statusOf()).toMatchObject({ ok: true, error: MISSED });
  });

  it("leaves out an issue whose cards are all on another project", async () => {
    const { gql } = stub({
      pages: [page([item(1, "Todo")])],
      issues: [issue(6, [{ project: 9, status: "Todo" }]), issue(7, [])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1]);
  });

  it("adds nothing twice when both sources return an issue, and says nothing", async () => {
    const { gql } = stub({
      pages: [page([item(1, "Todo"), item(2, "Todo")])],
      issues: [
        issue(1, [{ project: 2, status: "Todo" }]),
        issue(2, [{ project: 2, status: "Todo" }]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1, 2]);
    expect(statusOf()).toMatchObject({ ok: true, error: null });
  });

  it("replaces a stale closed project item when the issue has reopened", async () => {
    const { gql } = stub({
      pages: [page([item(1, "Done", { issueState: "CLOSED" })])],
      issues: [issue(1, [{ project: 2, status: "Todo" }])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").find((card) => card.issueNumber === 1)).toMatchObject({
      closed: false,
      status: "Todo",
      state: "planned",
    });
  });

  it("replaces a stale Done project status when the issue card is open", async () => {
    const { gql } = stub({
      pages: [page([item(1, "Done")])],
      issues: [issue(1, [{ project: 2, status: "Todo" }])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").find((card) => card.issueNumber === 1)).toMatchObject({
      closed: false,
      status: "Todo",
      state: "planned",
    });
  });

  it("recovers an issue whose number another repo's card on the list shares", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo"),
          item(5, "Todo", {
            extra: { repository: { name: "other", owner: { login: "octo-org" } } },
          }),
        ]),
      ],
      issues: [issue(5, [{ project: 2, status: "Todo" }])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1, 5]);
  });

  it("pages the open issues by cursor", async () => {
    const { gql, calls } = stub({
      pages: [page([item(1, "Todo")])],
      issuePages: [
        [issue(5, [{ project: 2, status: "Todo" }])],
        [issue(6, [{ project: 2, status: "Todo" }])],
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1, 5, 6]);
    expect(calls.filter((c) => c.q.includes("OpenIssues")).map((c) => c.v.after)).toEqual([
      null,
      "ic1",
    ]);
  });

  it("counts an unmapped item once when both sources return it", async () => {
    const { gql } = stub({
      pages: [page([item(1, "Weird")])],
      issues: [issue(1, [{ project: 2, status: "Weird" }])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(statusOf()?.error).toBe("skipped 1 board item(s) with unmapped status");
  });

  it("counts recovered items towards the empty-board guard", async () => {
    await collectGithub(repo, store, stub({ pages: [page([item(1, "Todo")])] }).gql, NOW);
    const { gql } = stub({
      pages: [page([])],
      issues: [issue(5, [{ project: 2, status: "Todo" }])],
    });
    await collectGithub(repo, store, gql, NOW + 60_000);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([5]);
  });
});

describe("collectGithub board", () => {
  it("maps status via statusMap, priority from the Priority field, and keeps labels", async () => {
    const { gql } = stub({
      pages: [page([item(1, "In Progress", { priority: "P1", labels: ["bug"] }), item(2, "Todo")])],
    });
    await collectGithub(repo, store, gql, NOW);
    const b = store.board("shop-app");
    expect(b.map((i) => i.issueNumber).sort()).toEqual([1, 2]);
    const one = b.find((i) => i.issueNumber === 1);
    expect(one).toMatchObject({
      repoId: "shop-app",
      title: "issue 1",
      status: "In Progress",
      state: "in progress",
      labels: ["bug"],
      priority: "P1",
      updatedAt: Date.parse("2026-10-16T00:00:00Z"),
    });
    expect(b.find((i) => i.issueNumber === 2)?.priority).toBeNull();
    expect(statusOf()).toMatchObject({ ok: true, error: null });
  });

  it("skips unmapped status and non-issue content, counts only unmapped, keeps no-Status issues", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo"),
          item(2, "Weird"),
          item(3, null),
          item(4, "Todo", { content: false }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const b = store.board("shop-app");
    expect(b.map((i) => i.issueNumber)).toEqual([1, 3]);
    expect(b.find((i) => i.issueNumber === 3)).toMatchObject({
      status: "",
      state: "planned",
      closed: false,
    });
    expect(hudColumnOf(b.find((i) => i.issueNumber === 3) as BoardItem)).toBe("Backlog");
    const s = statusOf();
    expect(s?.ok).toBe(true);
    expect(s?.error).toContain("skipped 1");
    expect(s?.error).toContain("unmapped");
  });

  it("keeps a closed issue only while it is recent, and marks it closed", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "In Progress", {
            issueState: "CLOSED",
            updatedAt: new Date(NOW - 2 * DAY).toISOString(),
          }),
          item(2, "In Progress", {
            issueState: "CLOSED",
            updatedAt: new Date(NOW - 40 * DAY).toISOString(),
          }),
          item(3, "In Progress"),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const b = store.board("shop-app");
    expect(b.map((i) => [i.issueNumber, i.closed])).toEqual([
      [1, true],
      [3, false],
    ]);
    expect(hudColumnOf(b[0] as BoardItem)).toBe("Done");
  });

  it("priority: the field wins over a label; a label fills in when the field is unset", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo", { priority: "P1", labels: ["p3"] }),
          item(2, "Todo", { labels: ["bug", "p2"] }),
          item(3, "Todo", { labels: ["p7"] }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const by = (n: number) => store.board("shop-app").find((i) => i.issueNumber === n);
    expect(by(1)).toMatchObject({ priority: "P1", prioritySource: "field" });
    expect(by(2)).toMatchObject({ priority: "P2", prioritySource: "label" });
    expect(by(3)).toMatchObject({ priority: null, prioritySource: null });
  });

  it("keeps done items updated within 30 days, drops older done, keeps open old items", async () => {
    const recent = new Date(NOW - 29 * DAY).toISOString();
    const old = new Date(NOW - 31 * DAY).toISOString();
    const { gql } = stub({
      pages: [
        page([
          item(1, "Done", { updatedAt: recent }),
          item(2, "Done", { updatedAt: old }),
          item(3, "Todo", { updatedAt: old }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(
      store
        .board("shop-app")
        .map((i) => i.issueNumber)
        .sort(),
    ).toEqual([1, 3]);
  });

  it("paginates with first 100 and after cursor until done", async () => {
    const { gql, calls } = stub({
      pages: [
        page([item(1, "Todo")], "CUR1"),
        page([item(2, "Todo")], "CUR2"),
        page([item(3, "Todo")]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const boardCalls = calls.filter((c) => c.q.includes("projectV2"));
    expect(boardCalls.map((c) => c.v.after ?? null)).toEqual([null, "CUR1", "CUR2"]);
    expect(boardCalls[0]?.v).toMatchObject({ owner: "octo-org", number: 2 });
    expect(boardCalls[0]?.q).toContain("first: 100");
    expect(store.board("shop-app")).toHaveLength(3);
  });
});

describe("collectGithub board ids", () => {
  it("stores each item's created time, project item id and the project id", async () => {
    const { gql } = stub({ pages: [page([item(1, "Todo"), item(2, null)])] });
    await collectGithub(repo, store, gql, NOW);
    const by = new Map(store.board("shop-app").map((i) => [i.issueNumber, i]));
    expect(by.get(1)).toMatchObject({
      createdAt: Date.parse("2026-10-01T00:00:00Z"),
      itemId: "PVTI_1",
      projectId: "PVT_1",
    });
    expect(by.get(2)).toMatchObject({ itemId: "PVTI_2", projectId: "PVT_1" });
  });

  it("takes the project id from any page and applies it to every item", async () => {
    const first = page([item(1, "Todo")], "c1");
    // the first page carries no project id; the second does
    const noId = {
      repositoryOwner: { projectV2: { items: first.repositoryOwner.projectV2.items } },
    };
    const { gql } = stub({ pages: [noId, page([item(2, "Todo")])] });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => [i.issueNumber, i.projectId])).toEqual([
      [1, "PVT_1"],
      [2, "PVT_1"],
    ]);
  });

  it("asks GitHub for the project id and each item's id", async () => {
    const { gql, calls } = stub({ pages: [page([])] });
    await collectGithub(repo, store, gql, NOW);
    const q = calls.find((c) => c.q.includes("projectV2"))?.q ?? "";
    expect(q).toMatch(/projectV2\(number: \$number\) \{\s*id\b/);
    expect(q).toMatch(/nodes \{\s*id\b/);
  });

  it("reads an organisation's project", async () => {
    const { gql } = stub({ pages: [page([item(1, "Todo")], null, "Organization")] });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1]);
    expect(statusOf()).toMatchObject({ ok: true, error: null });
  });

  it("reads a user's project", async () => {
    const { gql } = stub({ pages: [page([item(1, "Todo")], null, "User")] });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1]);
    expect(statusOf()).toMatchObject({ ok: true, error: null });
  });

  it("asks repositoryOwner for the project and its url", async () => {
    const { gql, calls } = stub({ pages: [page([])] });
    await collectGithub(repo, store, gql, NOW);
    const q = calls.find((c) => c.q.includes("projectV2"))?.q ?? "";
    expect(q).toContain("repositoryOwner(login:");
    expect(q).toContain("... on ProjectV2Owner");
    expect(q).toMatch(/projectV2\(number: \$number\) \{\s*id\s+url\b/);
    expect(q).not.toContain("user(login");
  });
});

describe("projectUrlOf", () => {
  it("is null before a read, the last read's url after, and kept when a poll fails", async () => {
    expect(projectUrlOf(store, "shop-app")).toBeNull();
    await collectGithub(repo, store, stub({ pages: [page([item(1, "Todo")])] }).gql, NOW);
    expect(projectUrlOf(store, "shop-app")).toBe("https://github.com/users/octo/projects/2");
    await collectGithub(repo, store, stub({ boardError: new Error("x") }).gql, NOW + 1);
    expect(projectUrlOf(store, "shop-app")).toBe("https://github.com/users/octo/projects/2");
  });
});

describe("collectGithub board, SAML single sign-on", () => {
  const SSO = "required; url=https://github.com/orgs/octo-org/sso?authorization_request=x";
  const fetchWith = (status: number, headers: Record<string, string>, body: unknown = {}) =>
    (async () =>
      new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;
  const run = async (f: typeof fetch) => {
    await collectGithub(repo, store, makeGql("t", f), NOW);
    return statusOf()?.error ?? "";
  };

  it("names a 403 with X-GitHub-SSO and its url", async () => {
    const e = await run(fetchWith(403, { "X-GitHub-SSO": SSO }));
    expect(e).toContain(
      "board: the gh token is not authorised for octo-org's single sign-on (SAML). Authorise it at https://github.com/orgs/octo-org/sso?authorization_request=x",
    );
    expect(e.split("; escalations:")[0]).not.toContain("HTTP 403");
  });

  it("names a GraphQL SAML enforcement error, without a url", async () => {
    const e = await run(
      fetchWith(
        200,
        {},
        {
          errors: [
            {
              type: "FORBIDDEN",
              message:
                "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.",
            },
          ],
        },
      ),
    );
    expect(e).toContain(
      "board: the gh token is not authorised for octo-org's single sign-on (SAML). Authorise the token for octo-org in GitHub settings (Applications), then run gh auth refresh",
    );
  });

  it("keeps other failures' text", async () => {
    expect(await run(fetchWith(403, {}))).toContain("board: github: HTTP 403");
    await collectGithub(repo, store, stub({ boardError: new Error("board boom") }).gql, NOW);
    expect(statusOf()?.error).toContain("board: board boom");
  });

  it("keeps the header on GqlTransportError", async () => {
    const err = await makeGql("t", fetchWith(403, { "X-GitHub-SSO": SSO }))("q", {}).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GqlTransportError);
    expect((err as GqlTransportError).sso).toBe(SSO);
    const plain = await makeGql("t", fetchWith(401, {}))("q", {}).catch((e: unknown) => e);
    expect((plain as GqlTransportError).sso).toBeNull();
  });
});

describe("collectGithub board fields", () => {
  it("maps Stage, Owner, parent, sub-issues, blockers and milestone", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo", {
            stage: "Needs detail",
            owner: "PM",
            extra: {
              parent: { number: 9, repository: { name: "shop-app" } },
              subIssuesSummary: { total: 4, completed: 1 },
              blockedBy: {
                nodes: [
                  { number: 12, state: "OPEN", repository: { name: "otherRepo" } },
                  { number: 3, state: "CLOSED", repository: { name: "shop-app" } },
                ],
              },
              milestone: { title: "MVP" },
            },
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app")[0]).toMatchObject({
      stage: "Needs detail",
      owner: "PM",
      parent: 9,
      subIssues: { done: 1, total: 4 },
      blockedBy: [
        { ref: "otherRepo#12", closed: false },
        { ref: "shop-app#3", closed: true },
      ],
      milestone: "MVP",
    });
  });

  it("skips items whose issue belongs to another repository (name or owner)", async () => {
    const other = { name: "other", owner: { login: "octo-org" } };
    const fork = { name: "shop-app", owner: { login: "someone-else" } };
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo"),
          item(2, "Todo", { extra: { repository: other } }),
          item(3, "Todo", { extra: { repository: fork } }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1]);
  });

  it("reads what the issue body waits on, and a PR's base branch", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo", {
            extra: { body: "## Outcome\nDepends on #12\nAfter PR 1033\n" },
          }),
          item(2, "Todo"),
        ]),
      ],
      prPages: [prPage([pull(7, { baseRefName: "feature/15-x" })])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.after)).toEqual([
      { issues: [12], prs: [1033] },
      undefined,
    ]);
    expect(store.pullRequests("shop-app")[0]?.base).toBe("feature/15-x");
  });

  it("reads what a bug body names and a PR's diff files, for the QA board", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo", {
            labels: ["bug"],
            extra: { body: "Broke after #7, in `src/a.ts`." },
          }),
          item(2, "Todo", { extra: { body: "Mentions #7 but is no bug." } }),
          // a PR named by its URL counts; another repo's PR URL does not
          item(3, "Todo", {
            labels: ["bug"],
            extra: {
              body: "Since https://github.com/octo-org/shop-app/pull/9, not https://github.com/x/y/pull/8",
            },
          }),
        ]),
      ],
      prPages: [
        prPage([
          pull(7, {
            state: "MERGED",
            mergedAt: "2026-10-15T00:00:00Z",
            files: {
              nodes: [
                { path: "src/a.ts", changeType: "MODIFIED" },
                { path: "src/a.test.ts", changeType: "ADDED" },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.defectRefs)).toEqual([
      { prs: [7], shas: [], paths: ["src/a.ts"] },
      undefined,
      { prs: [9], shas: [], paths: [] },
    ]);
    expect(store.qaFlow(0).testsPerPr).toMatchObject([{ prNumber: 7, added: 1, changed: 0 }]);
  });

  it("reads an After PR the PR pages left out, one by one", async () => {
    const asked: number[] = [];
    const base = stub({
      pages: [page([item(1, "Todo", { extra: { body: "After PR 1033\n" } })])],
      prPages: [prPage([pull(7)])],
    }).gql;
    const gql: Gql = async (query, vars) => {
      if (query.includes("query PullRequest(")) {
        asked.push(vars.number as number);
        return {
          repository: { pullRequest: pull(vars.number as number, { state: "OPEN" }) },
        };
      }
      return base(query, vars);
    };
    await collectGithub(repo, store, gql, NOW);
    expect(asked).toEqual([1033]);
    expect(store.pullRequests("shop-app").map((p) => [p.number, p.state])).toContainEqual([
      1033,
      "open",
    ]);
  });

  it("reads each card's assignee logins", async () => {
    const assignees = { assignees: { nodes: [{ login: "luke" }, { login: "sam" }] } };
    const { gql } = stub({
      pages: [page([item(1, "Todo", { extra: assignees }), item(2, "Todo")])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.assignees)).toEqual([["luke", "sam"], []]);
  });

  it("a project without Stage/Owner fields maps to null and counts as Ready", async () => {
    const { gql } = stub({ pages: [page([item(1, "Todo")])] });
    await collectGithub(repo, store, gql, NOW);
    const one = store.board("shop-app")[0];
    expect(one).toMatchObject({
      stage: null,
      owner: null,
      parent: null,
      subIssues: null,
      blockedBy: [],
      milestone: null,
    });
    expect(columnOf(one as NonNullable<typeof one>)).toBe("ready");
    expect(statusOf()).toMatchObject({ ok: true });
  });

  it("maps an unknown Stage or Owner option to null; zero sub-issues is null", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Todo", {
            stage: "Backlog",
            owner: "Robot",
            extra: { subIssuesSummary: { total: 0, completed: 0 } },
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app")[0]).toMatchObject({ stage: null, owner: null, subIssues: null });
  });

  it("queries the new fields built from the constants", async () => {
    const { gql, calls } = stub({ pages: [page([])] });
    await collectGithub(repo, store, gql, NOW);
    const q = calls.find((c) => c.q.includes("projectV2"))?.q ?? "";
    expect(q).toContain('fieldValueByName(name: "Stage")');
    expect(q).toContain('fieldValueByName(name: "Owner")');
    expect(q).toContain("subIssuesSummary");
    expect(q).toContain("blockedBy(first: 10)");
  });
});

describe("collectGithub queries", () => {
  it("sends one read-only Milestones query", async () => {
    const { gql, calls } = stub({ pages: [page([item(1, "Todo")])] });
    await collectGithub(repo, store, gql, NOW);
    const sent = calls.filter((c) => queryName(c.q) === "Milestones");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.q).not.toContain("mutation");
  });

  it("stores each milestone's due date and progress, and replaces them on the next read", async () => {
    const node = (number: number, o: Record<string, unknown> = {}) => ({
      number,
      title: `M${number}`,
      state: "OPEN",
      dueOn: "2026-11-01T00:00:00Z",
      openIssues: { totalCount: 3 },
      closedIssues: { totalCount: 9 },
      ...o,
    });
    const first = stub({
      pages: [page([item(1, "Todo")])],
      milestones: [node(1), node(2, { dueOn: null, state: "CLOSED" })],
    });
    await collectGithub(repo, store, first.gql, NOW);
    expect(store.milestones("shop-app")).toEqual([
      {
        repoId: "shop-app",
        number: 1,
        title: "M1",
        state: "open",
        dueOn: Date.parse("2026-11-01T00:00:00Z"),
        open: 3,
        closed: 9,
      },
      expect.objectContaining({ number: 2, state: "closed", dueOn: null }),
    ]);
    await collectGithub(
      repo,
      store,
      stub({ pages: [page([item(1, "Todo")])], milestones: [node(3)] }).gql,
      NOW,
    );
    expect(store.milestones("shop-app").map((m) => m.number)).toEqual([3]);
  });

  it("keeps the last milestones and reports the failure when the read fails", async () => {
    await collectGithub(
      repo,
      store,
      stub({
        pages: [page([item(1, "Todo")])],
        milestones: [
          {
            number: 1,
            title: "M1",
            state: "OPEN",
            dueOn: null,
            openIssues: { totalCount: 1 },
            closedIssues: { totalCount: 0 },
          },
        ],
      }).gql,
      NOW,
    );
    await collectGithub(
      repo,
      store,
      stub({ pages: [page([item(1, "Todo")])], milestoneError: new Error("boom") }).gql,
      NOW + 60_000,
    );
    expect(store.milestones("shop-app")).toHaveLength(1);
    expect(statusOf()?.ok).toBe(false);
    expect(statusOf()?.error).toContain("milestones: boom");
  });
});

describe("collectGithub escalations", () => {
  const all = [
    issue(10, "[operator-decision] pick a vendor", []),
    issue(11, "[loop-blocked] CI red", []),
    issue(12, "[mvp-ready] ship", []),
    issue(13, "[loop-paused] taking a break", []),
    issue(14, "unrelated", []),
    issue(15, "needs a design", ["needs-design"]),
    issue(
      16,
      "triaged design",
      ["needs-design"],
      [
        {
          body: `\`\`\`autonomy-question\n${JSON.stringify(Q)}\n\`\`\``,
          createdAt: "2026-10-06T00:00:00Z",
        },
      ],
    ),
    issue(
      17,
      "[operator-decision] with question",
      [],
      [
        {
          body: `\`\`\`autonomy-question\n${JSON.stringify(Q)}\n\`\`\``,
          createdAt: "2026-10-06T00:00:00Z",
        },
      ],
    ),
  ];

  it("classifies by marker and needs-you label; excludes loop-paused and unrelated", async () => {
    const { gql } = stub({ search: () => all });
    await collectGithub(repo, store, gql, NOW);
    const e = Object.fromEntries(store.escalations().map((x) => [x.issueNumber, x]));
    expect(Object.keys(e).sort()).toEqual(["10", "11", "12", "15", "16", "17"]);
    expect(e[10]).toMatchObject({
      id: "shop-app#10",
      repoId: "shop-app",
      kind: "operator-decision",
      title: "[operator-decision] pick a vendor",
      openedAt: Date.parse("2026-10-05T10:00:00Z"),
      url: "https://github.com/octo-org/shop-app/issues/10",
      question: null,
    });
    expect(e[11]?.kind).toBe("loop-blocked");
    expect(e[12]?.kind).toBe("mvp-ready");
    expect(e[15]?.kind).toBe("operator-decision");
    expect(e[15]?.question).toBeNull();
    expect(e[16]?.kind).toBe("autonomy-question");
    expect(e[16]?.question).toEqual(Q);
    expect(e[17]?.kind).toBe("operator-decision");
    expect(e[17]?.question).toEqual(Q);
  });

  it("records whether a title marker or only a label made the issue an escalation", async () => {
    const { gql } = stub({ search: () => all });
    await collectGithub(repo, store, gql, NOW);
    const src = Object.fromEntries(store.escalations().map((x) => [x.issueNumber, x.source]));
    expect(src).toEqual({
      10: "title",
      11: "title",
      12: "title",
      15: "label",
      16: "label",
      17: "title",
    });
  });

  it("dedupes candidates returned by several searches", async () => {
    const { gql } = stub({ search: () => [issue(10, "[loop-blocked] x", ["needs-design"])] });
    await collectGithub(repo, store, gql, NOW);
    expect(store.escalations()).toHaveLength(1);
    expect(store.escalations()[0]?.kind).toBe("loop-blocked");
    expect(store.escalations()[0]?.source).toBe("title"); // the marker wins over the label
  });

  it("honours needsYouLabels and passes search as a variable", async () => {
    const { gql, calls } = stub({
      search: () => [issue(20, "hm", ["needs-human"]), issue(21, "no", ["needs-design"])],
    });
    await collectGithub({ ...repo, needsYouLabels: ["needs-human"] }, store, gql, NOW);
    expect(store.escalations().map((x) => x.issueNumber)).toEqual([20]);
    for (const c of calls.filter((c) => c.v.q !== undefined)) {
      expect(c.q).not.toContain("octo-org");
      expect(String(c.v.q)).toContain("repo:octo-org/shop-app is:issue is:open");
    }
  });
});

describe("collectGithub failure", () => {
  const seed = () => {
    store.replaceBoard("shop-app", [
      {
        repoId: "shop-app",
        issueNumber: 99,
        title: "old",
        status: "Todo",
        state: "planned",
        labels: [],
        priority: null,
        updatedAt: 1,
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
      },
    ]);
    store.replaceEscalations("shop-app", [
      {
        id: "shop-app#98",
        repoId: "shop-app",
        issueNumber: 98,
        title: "[loop-blocked] old",
        kind: "loop-blocked",
        source: "title",
        openedAt: 1,
        url: "u",
        question: null,
      },
    ]);
  };

  it("keeps existing rows, records ok=false with message and time, never throws when gql rejects", async () => {
    seed();
    const gql: Gql = async () => {
      throw new Error("network down");
    };
    await expect(collectGithub(repo, store, gql, NOW)).resolves.toEqual({
      boards: false,
      escalations: false,
    });
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([99]);
    expect(store.escalations().map((i) => i.issueNumber)).toEqual([98]);
    const s = statusOf();
    expect(s?.ok).toBe(false);
    expect(s?.error).toContain("network down");
    expect(s?.error).toContain(` at ${new Date(NOW).toISOString()}`);
  });

  it("treats a response with errors as failure", async () => {
    seed();
    const gql: Gql = async () => ({ errors: [{ message: "Could not resolve to a User" }] });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([99]);
    expect(statusOf()?.error).toContain("Could not resolve");
  });

  it("board and escalations fail independently", async () => {
    seed();
    const { gql } = stub({
      pages: [page([item(1, "Todo")])],
      searchError: new Error("search boom"),
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1]);
    expect(store.escalations().map((i) => i.issueNumber)).toEqual([98]);
    expect(statusOf()).toMatchObject({ ok: false });
    expect(statusOf()?.error).toContain("search boom");

    seed();
    const b = stub({
      boardError: new Error("board boom"),
      search: () => [issue(10, "[mvp-ready] a", [])],
    });
    await collectGithub(repo, store, b.gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([99]);
    expect(store.escalations().map((i) => i.issueNumber)).toEqual([10]);
    expect(statusOf()?.error).toContain("board boom");
  });
});

describe("describeGqlErrors", () => {
  const scopeErr = (field: string) => ({
    type: "INSUFFICIENT_SCOPES",
    path: ["repositoryOwner", "projectV2", field],
    message:
      "Your token has not been granted the required scopes to execute this query. The 'projectV2' field requires one of the following scopes: ['read:project'], but your token has only been granted the: ['repo'] scopes.",
  });

  it("collapses several INSUFFICIENT_SCOPES errors into one line with the fix", () => {
    expect(describeGqlErrors(["id", "updatedAt", "name"].map(scopeErr))).toBe(
      "gh token lacks the read:project scope: run gh auth refresh -s project",
    );
  });

  it("names the scope a card move needs", () => {
    const e = {
      type: "INSUFFICIENT_SCOPES",
      message: "requires one of the following scopes: ['project'], but",
    };
    expect(describeGqlErrors([e, e])).toBe(
      "gh token lacks the project scope: run gh auth refresh -s project",
    );
  });

  it("collapses identical non-scope messages into one", () => {
    expect(
      describeGqlErrors([{ message: "Could not resolve" }, { message: "Could not resolve" }]),
    ).toBe("Could not resolve");
    expect(describeGqlErrors([{ message: "a" }, { message: "b" }, { message: "a" }])).toBe("a; b");
  });

  it("keeps the text when the errors are mixed", () => {
    expect(describeGqlErrors([scopeErr("id"), { message: "other" }])).toContain("other");
  });

  it("reaches the GqlError message through makeGql", async () => {
    const f = (async () =>
      new Response(JSON.stringify({ errors: [scopeErr("id"), scopeErr("name")] }), {
        status: 200,
      })) as unknown as typeof fetch;
    await expect(makeGql("t", f)("q", {})).rejects.toMatchObject({
      message: "gh token lacks the read:project scope: run gh auth refresh -s project",
    });
  });

  it("falls back to read:project when the message names no scope", () => {
    expect(describeGqlErrors([{ type: "INSUFFICIENT_SCOPES", message: "nope" }])).toBe(
      "gh token lacks the read:project scope: run gh auth refresh -s project",
    );
  });

  it("call() describes a response's errors the same way", async () => {
    const gql = async () => ({
      errors: [scopeErr("id"), scopeErr("name")],
    });
    await expect(call(gql, "q", {})).rejects.toMatchObject({
      message: "gh token lacks the read:project scope: run gh auth refresh -s project",
    });
    const plain = async () => ({ errors: [{ message: "a" }, { message: "a" }, { message: "b" }] });
    await expect(call(plain, "q", {})).rejects.toMatchObject({ message: "a; b" });
  });

  it("missingScopeLine picks the scope line out of a health-row status", () => {
    expect(
      missingScopeLine(
        "board: gh token lacks the project scope: run gh auth refresh -s project; prs: boom at 2026-01-01T00:00:00.000Z",
      ),
    ).toBe("gh token lacks the project scope: run gh auth refresh -s project");
    expect(missingScopeLine("board: boom at x")).toBeNull();
  });
});

describe("makeGql", () => {
  it.each([
    [new DOMException("deadline", "TimeoutError"), "github: response timed out after 20 s"],
    [new TypeError("network failed"), "github: request failed"],
    [new DOMException("cancelled", "AbortError"), "github: request failed"],
  ])("describes a failure before headers: %s", async (error, message) => {
    const f = vi.fn().mockRejectedValue(error);
    await expect(makeGql("t", f)("q", {})).rejects.toMatchObject({
      name: "GqlTransportError",
      message,
      status: null,
    });
  });

  it.each([
    [new DOMException("deadline", "TimeoutError"), "github: response timed out after 20 s"],
    [new DOMException("cancelled", "AbortError"), "github: response cut off"],
    [new TypeError("terminated"), "github: response cut off"],
  ])("describes a failed body read: %s", async (error, message) => {
    const f = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(error);
            },
          }),
        ),
    );
    await expect(makeGql("t", f)("q", {})).rejects.toMatchObject({
      name: "GqlTransportError",
      message,
      status: null,
    });
  });

  it("reports only content-type for a whole non-JSON body", async () => {
    const f = vi.fn(
      async () =>
        new Response("private body", {
          headers: { "content-type": "text/html", "x-private": "private header" },
        }),
    );
    await expect(makeGql("t", f)("q", {})).rejects.toThrow(
      /^github: response was not JSON \(text\/html\)$/,
    );
  });

  it("posts the query and variables with a bearer token and returns data", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ data: { ok: 1 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const gql = makeGql("sekret", f);
    expect(await gql("query { x }", { a: 1 })).toEqual({ ok: 1 });
    expect(seen?.url).toBe("https://api.github.com/graphql");
    expect((seen?.init.headers as Record<string, string> | undefined)?.Authorization).toBe(
      "bearer sekret",
    );
    expect(JSON.parse(String(seen?.init.body))).toEqual({
      query: "query { x }",
      variables: { a: 1 },
    });
  });

  it("throws without leaking the token on HTTP or GraphQL errors", async () => {
    const http = makeGql(
      "sekret",
      (async () => new Response("bad sekret", { status: 401 })) as unknown as typeof fetch,
    );
    await expect(http("q", {})).rejects.toThrow(/401/);
    const httpErr = await http("q", {}).catch((e: unknown) => e);
    expect(httpErr).toBeInstanceOf(Error);
    expect((httpErr as Error).message).not.toContain("sekret");
    const gerr = makeGql(
      "sekret",
      (async () =>
        new Response(JSON.stringify({ errors: [{ message: "nope" }] }), {
          status: 200,
        })) as unknown as typeof fetch,
    );
    await expect(gerr("q", {})).rejects.toThrow(/nope/);
    const gerrErr = await gerr("q", {}).catch((e: unknown) => e);
    expect(gerrErr).toBeInstanceOf(Error);
    expect((gerrErr as Error).message).not.toContain("sekret");
    const partial = makeGql(
      "sekret",
      (async () =>
        new Response(
          JSON.stringify({
            data: { repository: { a0: null } },
            errors: [{ type: "NOT_FOUND", path: ["repository", "a0"], message: "gone" }],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    const err = await partial("q", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GqlError);
    expect((err as GqlError).message).toBe("github: gone");
    expect((err as Error).message).not.toContain("sekret");
    expect((err as GqlError).data).toEqual({ repository: { a0: null } });
    expect((err as GqlError).errors).toEqual([
      { type: "NOT_FOUND", path: ["repository", "a0"], message: "gone" },
    ]);
    const boom = makeGql("sekret", (async () => {
      throw new Error("connect sekret");
    }) as unknown as typeof fetch);
    const boomErr = await boom("q", {}).catch((e: unknown) => e);
    expect(boomErr).toBeInstanceOf(Error);
    expect((boomErr as Error).message).not.toContain("sekret");
  });
});

describe("isTransient", () => {
  const statusGql = (status: number) =>
    makeGql("t", (async () => new Response("x", { status })) as unknown as typeof fetch);

  it("is true for a lost request and a 5xx, false for a 4xx and a GraphQL error", async () => {
    const lost = makeGql("t", (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch);
    expect(isTransient(await lost("q", {}).catch((e: unknown) => e))).toBe(true);
    for (const status of [500, 502, 503]) {
      expect(isTransient(await statusGql(status)("q", {}).catch((e: unknown) => e))).toBe(true);
    }
    for (const status of [401, 403, 404, 429]) {
      const e = await statusGql(status)("q", {}).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(GqlTransportError);
      expect(isTransient(e)).toBe(false);
    }
    expect(isTransient(new GqlError("github: nope", [], null))).toBe(false);
    expect(isTransient(new Error("github: HTTP 502"))).toBe(false);
  });
});

describe("collectGithub size", () => {
  it("maps the Size field and is null when the project has none", async () => {
    const withSize = { ...item(1, "Todo"), size: { name: "M" } };
    const { gql, calls } = stub({ pages: [page([withSize, item(2, "Todo")])] });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => [i.issueNumber, i.size])).toEqual([
      [1, "M"],
      [2, null],
    ]);
    expect(calls.find((c) => c.q.includes("projectV2"))?.q).toContain(
      'fieldValueByName(name: "Size")',
    );
  });

  it("keeps a done item 20 days old, drops one 31 days old", async () => {
    const { gql } = stub({
      pages: [
        page([
          item(1, "Done", { updatedAt: new Date(NOW - 20 * DAY).toISOString() }),
          item(2, "Done", { updatedAt: new Date(NOW - 31 * DAY).toISOString() }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(store.board("shop-app").map((i) => i.issueNumber)).toEqual([1]);
  });
});

describe("parseChecks", () => {
  it("carries a check run's output title, and none for a run without one or a status", () => {
    const rollup = {
      contexts: {
        nodes: [
          { ...checkRun("review", "NEUTRAL"), title: "Changes requested" },
          checkRun("test", "SUCCESS"),
          statusContext("ci/x", "SUCCESS"),
        ],
      },
    };
    expect(parseChecks(rollup).map((c) => c.title)).toEqual([
      "Changes requested",
      undefined,
      undefined,
    ]);
  });

  it("carries a check run's node id, and none for a status", () => {
    const rollup = {
      contexts: {
        nodes: [{ ...checkRun("test", "SUCCESS"), id: "CR_1" }, statusContext("ci/x", "SUCCESS")],
      },
    };
    expect(parseChecks(rollup).map((c) => c.id)).toEqual(["CR_1", undefined]);
  });

  it("carries a check run's start and finish, and none for a queued run or a status", () => {
    const rollup = {
      contexts: {
        nodes: [
          {
            ...checkRun("test", "SUCCESS"),
            startedAt: "2026-11-14T10:00:00Z",
            completedAt: "2026-11-14T10:25:00Z",
          },
          checkRun("queued", "SUCCESS"),
          statusContext("ci/x", "SUCCESS"),
        ],
      },
    };
    const [done, queued, status] = parseChecks(rollup);
    expect(done).toMatchObject({
      startedAt: Date.parse("2026-11-14T10:00:00Z"),
      completedAt: Date.parse("2026-11-14T10:25:00Z"),
    });
    expect(queued).not.toHaveProperty("startedAt");
    expect(status).not.toHaveProperty("completedAt");
  });

  it("gives a run still waiting in GitHub's queue no start, though GitHub dates it from creation", () => {
    const at = "2026-11-18T16:15:20Z";
    const rollup = {
      contexts: {
        nodes: [
          { ...checkRun("q", null), status: "QUEUED", startedAt: at },
          { ...checkRun("w", null), status: "WAITING", startedAt: at },
          { ...checkRun("r", null), startedAt: at },
        ],
      },
    };
    const [queued, waiting, running] = parseChecks(rollup);
    expect(queued).not.toHaveProperty("startedAt");
    expect(waiting).not.toHaveProperty("startedAt");
    expect(running).toMatchObject({ startedAt: Date.parse(at) });
  });
});

describe("collectGithub pull requests", () => {
  const prs = () => store.pullRequests("shop-app");

  it("keeps the PR list query below GitHub's possible-node limit", async () => {
    const queries: string[] = [];
    const gql: Gql = async (query) => {
      queries.push(query);
      return prPage([pull(1)]);
    };
    await collectGithub(repo, store, gql, NOW);
    const query = queries.find((candidate) => candidate.includes("query PullRequests"));
    expect(query).toBeDefined();
    expect(possibleNodes(query ?? "")).toBeLessThan(GITHUB_NODE_LIMIT);
  });

  it("stores all closing issues in this repo separately from the branch ticket", async () => {
    const { gql, calls } = stub({
      prPages: [
        prPage([
          pull(1, {
            headRefName: "fix/5-plan",
            closingIssuesReferences: {
              nodes: [
                { number: 77, repository: { nameWithOwner: "octo-org/shop-app" } },
                { number: 78, repository: { nameWithOwner: "octo-org/shop-app" } },
                { number: 79, repository: { nameWithOwner: "other/shop-app" } },
              ],
            },
          }),
          pull(2),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(prs().find((p) => p.number === 1)).toMatchObject({
      ticket: "shop-app#5",
      closingIssues: [77, 78],
    });
    expect(prs().find((p) => p.number === 2)?.closingIssues).toEqual([]);
    expect(calls.find((c) => c.q.includes("query PullRequests"))?.q).toContain("nameWithOwner");
  });

  it("matches closing references to the repo regardless of casing", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(1, {
            closingIssuesReferences: {
              nodes: [
                { number: 77, repository: { nameWithOwner: "Octo-Org/Shop-App" } },
                { number: 78, repository: { nameWithOwner: "OTHER/Shop-App" } },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(prs()[0]?.closingIssues).toEqual([77]);
  });

  it("does not use another repo's closing reference as the ticket fallback", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(1, {
            headRefName: "chore/tidy",
            closingIssuesReferences: {
              nodes: [{ number: 77, repository: { nameWithOwner: "other/shop-app" } }],
            },
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(prs()[0]).toMatchObject({ ticket: null, closingIssues: [] });
  });

  it("stores each PR's author and assignees", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(20, {
            author: { login: "octo" },
            assignees: { nodes: [{ login: "a" }, { login: "b" }] },
          }),
          pull(21, { author: null }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const by = new Map(prs().map((p) => [p.number, p]));
    expect(
      [by.get(20), by.get(21)].map((p) => ({ author: p?.author, assignees: p?.assignees })),
    ).toEqual([
      { author: "octo", assignees: ["a", "b"] },
      { author: null, assignees: [] },
    ]);
  });

  it("maps state, review, ci, branch and links the ticket by branch", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            state: "MERGED",
            mergedAt: "2026-10-16T02:00:00Z",
            reviewDecision: "APPROVED",
            headRefName: "fix/3227-quote-cache",
          }),
          pull(11, {
            isDraft: true,
            reviewDecision: "CHANGES_REQUESTED",
            commits: heads("FAILURE", checkRun("check", "FAILURE")),
          }),
          pull(12, {
            state: "CLOSED",
            reviewDecision: "REVIEW_REQUIRED",
            commits: heads("EXPECTED", statusContext("ci/legacy", "EXPECTED")),
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const by = new Map(prs().map((p) => [p.number, p]));
    expect(by.get(10)).toMatchObject({
      repoId: "shop-app",
      state: "merged",
      review: "approved",
      ci: "passing",
      branch: "fix/3227-quote-cache",
      ticket: "shop-app#3227",
      mergedAt: Date.parse("2026-10-16T02:00:00Z"),
      createdAt: Date.parse("2026-10-16T00:00:00Z"),
      updatedAt: Date.parse("2026-10-16T01:00:00Z"),
      url: "https://github.com/octo-org/shop-app/pull/10",
    });
    expect(by.get(11)).toMatchObject({
      isDraft: true,
      review: "changes",
      ci: "failing",
      state: "open",
    });
    expect(by.get(12)).toMatchObject({ state: "closed", review: "requested", ci: "pending" });
  });

  it("keeps only the configured bot's current-head review", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            reviewDecision: "APPROVED",
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: { nodes: [checkRun("Claude Code Review", "SUCCESS")] },
                    },
                  },
                },
              ],
            },
            reviews: {
              nodes: [
                {
                  author: { login: "person" },
                  state: "APPROVED",
                  commit: { oid: head },
                  body: "Looks good",
                  comments: { nodes: [] },
                },
                {
                  author: { login: "claude[bot]" },
                  state: "APPROVED",
                  commit: { oid: "b".repeat(40) },
                  body: "Old",
                  comments: { nodes: [] },
                },
                {
                  author: { login: "claude[bot]" },
                  state: "CHANGES_REQUESTED",
                  commit: { oid: head },
                  body: "Fix this",
                  comments: {
                    nodes: [
                      { path: "apps/server/src/example.ts", line: 4, body: "Reject empty input." },
                    ],
                  },
                },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview).toEqual({
      actor: "claude[bot]",
      sha: head,
      verdict: "changes",
      findings: [
        {
          file: "apps/server/src/example.ts",
          line: 4,
          summary: "Reject empty input.",
          scenario: "Reject empty input.",
          fix: "Reject empty input.",
        },
      ],
    });
  });

  it("accepts only a configured bot comment that names the current head", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: { nodes: [checkRun("Claude Code Review", "SUCCESS")] },
                    },
                  },
                },
              ],
            },
            comments: {
              nodes: [
                { author: { login: "person" }, body: `${head}\nLooks good` },
                { author: { login: "claude[bot]" }, body: `${"b".repeat(40)}\nApproved` },
                {
                  author: { login: "claude[bot]" },
                  body: `${head}\nNot approved: approved earlier, but changes requested: validate input`,
                },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview).toMatchObject({
      actor: "claude[bot]",
      sha: head,
      verdict: "changes",
      findings: [
        {
          scenario: `${head}\nNot approved: approved earlier, but changes requested: validate input`,
        },
      ],
    });
  });

  it("reads a bot comment's explicit Verdict value before the words around it", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const verdictOf = async (body: string) => {
      const { gql } = stub({
        prPages: [
          prPage([
            pull(10, {
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: { nodes: [checkRun("Claude Code Review", "SUCCESS")] },
                      },
                    },
                  },
                ],
              },
              comments: {
                nodes: [{ author: { login: "claude[bot]" }, body: `${head}\n${body}` }],
              },
            }),
          ]),
        ],
      });
      await collectGithub(botRepo, store, gql, NOW);
      return prs()[0]?.repoBotReview?.verdict;
    };
    expect(await verdictOf("### Verdict\n**APPROVED** — No changes requested.")).toBe("approved");
    expect(await verdictOf("### Verdict\n**REQUEST CHANGES** — the loop never ends.")).toBe(
      "changes",
    );
    expect(await verdictOf("Verdict: APPROVE\n- [BLOCKING] The loop never ends.")).toBe("changes");
  });

  it("accepts a newest bot comment without the head SHA when it was posted after the head commit", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    committedDate: "2026-01-01T10:00:00Z",
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: { nodes: [checkRun("Claude Code Review", "SUCCESS")] },
                    },
                  },
                },
              ],
            },
            comments: {
              nodes: [
                {
                  author: { login: "claude[bot]" },
                  createdAt: "2026-01-01T09:00:00Z",
                  body: "Approved (before the push)",
                },
                {
                  author: { login: "claude[bot]" },
                  createdAt: "2026-01-01T10:05:00Z",
                  body: "Not approved\nWARNING: validate input\nNITPICK: rename x",
                },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    const review = prs()[0]?.repoBotReview;
    expect(review).toMatchObject({ actor: "claude[bot]", sha: head, verdict: "changes" });
    expect(review?.findings[0]?.scenario).toContain("WARNING: validate input");
    expect(review?.findings[0]?.scenario).toContain("NITPICK: rename x");
  });

  it("ignores a SHA-less bot comment posted before the head commit", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    committedDate: "2026-01-01T10:00:00Z",
                    statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } },
                  },
                },
              ],
            },
            comments: {
              nodes: [
                {
                  author: { login: "claude[bot]" },
                  createdAt: "2026-01-01T09:00:00Z",
                  body: "Approved",
                },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview ?? null).toBeNull();
  });

  it("ignores a late bot comment that names another commit", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    committedDate: "2026-01-01T10:00:00Z",
                    statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } },
                  },
                },
              ],
            },
            comments: {
              nodes: [
                {
                  author: { login: "claude[bot]" },
                  createdAt: "2026-01-01T10:05:00Z",
                  body: `Approved for ${"b".repeat(40)}`,
                },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview ?? null).toBeNull();
  });

  it("ignores a late bot comment that names another commit by its short SHA", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    committedDate: "2026-01-01T10:00:00Z",
                    statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } },
                  },
                },
              ],
            },
            comments: {
              nodes: [
                {
                  author: { login: "claude[bot]" },
                  createdAt: "2026-01-01T10:05:00Z",
                  body: "Approved for bbbbbbb",
                },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview ?? null).toBeNull();
  });

  it("accepts a clean configured bot approval comment on the current head", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: { nodes: [checkRun("Claude Code Review", "SUCCESS")] },
                    },
                  },
                },
              ],
            },
            comments: { nodes: [{ author: { login: "claude[bot]" }, body: `${head}\nApproved` }] },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview).toMatchObject({
      actor: "claude[bot]",
      sha: head,
      verdict: "approved",
    });
  });

  it("carries the bot's PR comment for a check-verdict repo, so the author can read what to change", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: { kind: "repo-bot" as const, check: "Claude Code Review", verdict: "check" as const },
    };
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      state: "FAILURE",
                      contexts: { nodes: [checkRun("Claude Code Review", "FAILURE")] },
                    },
                  },
                },
              ],
            },
            comments: {
              nodes: [
                { author: { login: "person" }, body: `${head} please look` },
                {
                  author: { login: "github-actions" },
                  body: `Review of ${head}\n1. Guard the empty list in app/a.py`,
                },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview).toMatchObject({
      sha: head,
      verdict: "changes",
      findings: [
        {
          summary: "The repository bot requested changes.",
          scenario: `Review of ${head}\n1. Guard the empty list in app/a.py`,
          fix: `Review of ${head}\n1. Guard the empty list in app/a.py`,
        },
      ],
    });
  });

  it("reads the newest 100 PR comments, so a bot verdict past the first 100 is not missed", async () => {
    const { gql, calls } = stub({ prPages: [prPage([pull(10)])] });
    await collectGithub(repo, store, gql, NOW);
    const q = calls.find((c) => c.q.includes("pullRequests"))?.q ?? "";
    expect(q).toContain("comments(last: 100)");
    expect(q).not.toContain("comments(first: 100)");
  });

  it("does not repeat a long bot comment's opening in every part's scenario", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: { kind: "repo-bot" as const, check: "Claude Code Review", verdict: "check" as const },
    };
    const body = `Review of ${head}\n${"1. Guard the empty list in app/a.py\n".repeat(120)}`;
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      state: "FAILURE",
                      contexts: { nodes: [checkRun("Claude Code Review", "FAILURE")] },
                    },
                  },
                },
              ],
            },
            comments: { nodes: [{ author: { login: "github-actions" }, body }] },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    const found = prs()[0]?.repoBotReview?.findings ?? [];
    expect(found.length).toBeGreaterThan(1);
    for (const f of found) expect(f.scenario.length).toBeLessThan(200);
    expect(found.map((f) => f.fix).join("\n").length).toBeGreaterThan(3000);
  });

  it("sends the check bot's findings, not a newer comment from another bot", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: { kind: "repo-bot" as const, check: "Claude Code Review", verdict: "check" as const },
    };
    const findings = `Review of ${head}\n1. Guard the empty list in app/a.py`;
    const { gql } = stub({
      prPages: [
        prPage([
          pull(10, {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      state: "FAILURE",
                      contexts: { nodes: [checkRun("Claude Code Review", "FAILURE")] },
                    },
                  },
                },
              ],
            },
            comments: {
              nodes: [
                { author: { login: "github-actions" }, body: findings },
                { author: { login: "dependabot[bot]" }, body: `Bumped a dependency (${head})` },
              ],
            },
          }),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    expect(prs()[0]?.repoBotReview).toMatchObject({
      actor: "github-actions",
      findings: [{ scenario: findings, fix: findings }],
    });
  });

  describe("a check-verdict bot's PR comment", () => {
    const head = "a".repeat(40);
    const collectWith = async (
      review: { actor?: string },
      comments: { login: string; body: string }[],
    ) => {
      const botRepo = {
        ...repo,
        review: {
          kind: "repo-bot" as const,
          check: "Claude Code Review",
          verdict: "check" as const,
          ...review,
        },
      };
      const { gql } = stub({
        prPages: [
          prPage([
            pull(10, {
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup: {
                        state: "FAILURE",
                        contexts: { nodes: [checkRun("Claude Code Review", "FAILURE")] },
                      },
                    },
                  },
                ],
              },
              comments: {
                nodes: comments.map((c) => ({ author: { login: c.login }, body: c.body })),
              },
            }),
          ]),
        ],
      });
      await collectGithub(botRepo, store, gql, NOW);
      return prs()[0]?.repoBotReview;
    };

    it("reads Actions' comment under either spelling of its login", async () => {
      for (const login of ["github-actions", "github-actions[bot]"]) {
        const found = await collectWith({}, [{ login, body: `${head}\n1. Fix a.py` }]);
        expect(found?.findings[0]?.fix).toBe(`${head}\n1. Fix a.py`);
      }
    });

    it("reads a configured custom actor such as claude[bot], and ignores Actions then", async () => {
      const found = await collectWith({ actor: "claude[bot]" }, [
        { login: "claude[bot]", body: `${head}\n1. Fix a.py` },
        { login: "github-actions[bot]", body: `${head} newer` },
      ]);
      expect(found).toMatchObject({
        actor: "claude[bot]",
        findings: [{ fix: `${head}\n1. Fix a.py` }],
      });
    });

    it("marks a comment that asks for changes in its own words, and only such a comment", async () => {
      const blocks = async (body: string) =>
        (await collectWith({}, [{ login: "github-actions", body: `${head}\n${body}` }]))?.blocks ===
        true;
      expect(await blocks("Verdict: NEEDS DISCUSSION\n1. Who owns the retry?")).toBe(true);
      expect(await blocks("**Verdict:** REQUEST CHANGES")).toBe(true);
      expect(await blocks("Verdict: APPROVE\n\n- [BLOCKING] The retry loop never ends.")).toBe(
        true,
      );
      expect(await blocks("**[BLOCKING]** app/a.py: the loop never ends")).toBe(true);
      // any Markdown line start: a heading, a + item, a 1) item
      expect(await blocks("Verdict: APPROVE\n### [BLOCKING] The retry loop never ends.")).toBe(
        true,
      );
      expect(await blocks("Verdict: APPROVE\n+ [BLOCKING] The retry loop never ends.")).toBe(true);
      expect(await blocks("Verdict: APPROVE\n1) [BLOCKING] The retry loop never ends.")).toBe(true);
      expect(await blocks("Verdict: APPROVE\n### [BLOCKING]: none")).toBe(false);
      expect(await blocks("Verdict: APPROVE\n[BLOCKING]: none")).toBe(false);
      expect(await blocks("Verdict: APPROVE\nNo [BLOCKING] items.")).toBe(false);
      expect(await blocks("1. Guard the empty list in app/a.py")).toBe(false);
      // eBull's form: a Verdict heading, the verdict on the next non-empty line
      expect(
        await blocks(
          "### Verdict\n**NEEDS DISCUSSION** — the retry policy needs an owner before merge.",
        ),
      ).toBe(true);
      expect(
        await blocks("### Verdict\n\n**REQUEST CHANGES** — the loop in app/a.py never ends."),
      ).toBe(true);
      expect(await blocks("### Verdict\n**APPROVE** — I found no problems")).toBe(false);
      // an approving verdict that mentions the blocking words is still an approval
      expect(await blocks("### Verdict\n**APPROVED** — No changes requested.")).toBe(false);
      expect(await blocks("**Verdict:** APPROVE — no changes requested")).toBe(false);
      expect(await blocks("Verdict: APPROVED, nothing needs discussion")).toBe(false);
      expect(await blocks("Verdict: **CHANGES REQUESTED** — see below")).toBe(true);
      expect(await blocks("## Verdict: REQUESTED CHANGES")).toBe(true);
      // only the next non-empty line counts as the verdict
      expect(
        await blocks("### Verdict\n**APPROVE** — I found no problems\nNo changes requested here."),
      ).toBe(false);
    });

    it("keeps a blocking review when a newer comment from the same bot decides nothing", async () => {
      const review = `${head}\nVerdict: NEEDS DISCUSSION\n1. Who owns the retry?`;
      const found = await collectWith({}, [
        { login: "github-actions", body: review },
        { login: "github-actions", body: `${head}\nCoverage report: 91%` },
      ]);
      expect(found?.blocks).toBe(true);
      expect(found?.findings[0]?.fix).toBe(review);
    });

    it("clears a blocking review only with a newer explicit approval", async () => {
      const found = await collectWith({}, [
        { login: "github-actions", body: `${head}\nVerdict: REQUEST CHANGES\n1. Guard the list.` },
        { login: "github-actions", body: `${head}\n### Verdict\n**APPROVE** — fixed.` },
        { login: "github-actions", body: `${head}\nCoverage report: 91%` },
      ]);
      expect(found?.blocks).toBeUndefined();
      // a newer blocking review blocks again
      const again = await collectWith({}, [
        { login: "github-actions", body: `${head}\nVerdict: APPROVE` },
        { login: "github-actions", body: `${head}\n- [BLOCKING] The loop never ends.` },
      ]);
      expect(again?.blocks).toBe(true);
    });

    it("keeps a finding that starts past the first 2000 characters", async () => {
      const body = `${head}\n1. ${"x".repeat(2500)}\n2. LATE-FINDING in b.py`;
      const found = await collectWith({}, [{ login: "github-actions", body }]);
      const text = fixText({
        retro: "RETRO-1",
        sha: head,
        findings: (found?.findings ?? []).map((f) => ({
          ...f,
          severity: "Important" as const,
          category: "spec" as const,
        })),
      });
      expect(text).toContain("LATE-FINDING in b.py");
    });
  });

  it("classifies current-head bot comment verdict markers", async () => {
    const head = "a".repeat(40);
    const botRepo = {
      ...repo,
      review: {
        kind: "repo-bot" as const,
        check: "Claude Code Review",
        verdict: "comment" as const,
        actor: "claude[bot]",
      },
    };
    const botComment = (number: number, body: string) =>
      pull(number, {
        commits: {
          nodes: [
            {
              commit: {
                oid: head,
                statusCheckRollup: {
                  state: "SUCCESS",
                  contexts: { nodes: [checkRun("Claude Code Review", "SUCCESS")] },
                },
              },
            },
          ],
        },
        comments: { nodes: [{ author: { login: "claude[bot]" }, body: `${head}\n${body}` }] },
      });
    const { gql } = stub({
      prPages: [
        prPage([
          botComment(10, "No issues found"),
          botComment(11, "Approved"),
          botComment(12, "Issues found"),
          botComment(13, "Approved earlier, but changes requested"),
          botComment(14, "Verdict: NEEDS DISCUSSION\nThe rest looks good."),
          botComment(15, "Looks good apart from one thing.\n- [BLOCKING] The loop never ends."),
          botComment(16, "Approved\n### [BLOCKING] The retry loop never ends."),
        ]),
      ],
    });
    await collectGithub(botRepo, store, gql, NOW);
    const verdicts = new Map(prs().map((pr) => [pr.number, pr.repoBotReview?.verdict]));
    expect(verdicts).toEqual(
      new Map([
        [10, "approved"],
        [11, "approved"],
        [12, "changes"],
        [13, "changes"],
        [14, "changes"],
        [15, "changes"],
        [16, "changes"],
      ]),
    );
  });

  it("reads whether each PR comes from a fork and stores it", async () => {
    const { gql, calls } = stub({
      prPages: [
        prPage([
          pull(1, { isCrossRepository: false }),
          pull(2, { isCrossRepository: true }),
          pull(3, { isCrossRepository: "yes" }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(calls.find((c) => c.q.includes("query PullRequests"))?.q).toContain("isCrossRepository");
    const by = new Map(prs().map((p) => [p.number, p]));
    expect(by.get(1)?.isCrossRepository).toBe(false);
    expect(by.get(2)?.isCrossRepository).toBe(true);
    expect(by.get(3)?.isCrossRepository).toBeUndefined();
  });

  it("stores the head commit's sha and the mergeable state, null when GitHub gives neither", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(1),
          pull(2, { mergeable: "CONFLICTING" }),
          pull(3, { mergeable: "UNKNOWN", commits: { nodes: [] } }),
          pull(4, { mergeable: "SOMETHING_NEW", commits: { nodes: [{ commit: {} }] } }),
          pull(5, { mergeable: null, commits: { nodes: [{ commit: { oid: 42 } }] } }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const by = new Map(prs().map((p) => [p.number, p]));
    expect(by.get(1)).toMatchObject({ headSha: "1".repeat(40), mergeable: "MERGEABLE" });
    expect(by.get(2)).toMatchObject({ headSha: "2".repeat(40), mergeable: "CONFLICTING" });
    expect(by.get(3)).toMatchObject({ headSha: null, mergeable: "UNKNOWN" });
    expect(by.get(4)).toMatchObject({ headSha: null, mergeable: null });
    expect(by.get(5)).toMatchObject({ headSha: null, mergeable: null });
  });

  it("asks GitHub for the head oid and mergeable", async () => {
    const { gql, calls } = stub({ prPages: [prPage([])] });
    await collectGithub(repo, store, gql, NOW);
    const q = calls.find((c) => c.q.includes("pullRequests("))?.q ?? "";
    expect(q).toMatch(/\bmergeable\b/);
    expect(q).toMatch(/commit \{ oid committedDate statusCheckRollup/);
  });

  it("CI is the failing check, not mc/review, and the check is stored whole", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(1, {
            commits: heads(
              "FAILURE",
              checkRun("check", "FAILURE", 2),
              statusContext("mc/review", "SUCCESS"),
            ),
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(prs()[0]?.ci).toBe("failing");
    expect(prs()[0]?.checks).toEqual([
      {
        name: "check",
        kind: "check",
        state: "failing",
        conclusion: "FAILURE",
        attempt: 2,
        url: "https://github.com/octo-org/shop-app/actions/runs/1/job/2",
      },
      {
        name: "mc/review",
        kind: "status",
        state: "passing",
        conclusion: "SUCCESS",
        attempt: null,
        url: "https://ci.example/mc/review",
      },
    ]);
  });

  it("a failing or pending mc/review leaves CI passing", async () => {
    for (const state of ["FAILURE", "PENDING"]) {
      const { gql } = stub({
        prPages: [
          prPage([
            pull(1, {
              commits: heads(
                state,
                checkRun("check", "SUCCESS"),
                statusContext("mc/review", state),
              ),
            }),
          ]),
        ],
      });
      await collectGithub(repo, store, gql, NOW);
      expect(prs()[0]?.ci, state).toBe("passing");
    }
  });

  it("reports the hub's refused review on PR 1520 as skipped, not a failed check", async () => {
    const { gql, calls } = stub({
      prPages: [
        prPage([
          pull(1520, {
            commits: heads("FAILURE", checkRun("check", "SUCCESS"), {
              ...statusContext("mc/review", "FAILURE"),
              description: "QA review did not complete",
            }),
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(calls.find(({ q }) => q.includes("pullRequests"))?.q).toMatch(
      /on StatusContext\s*\{[^}]*\bdescription\b/,
    );
    expect(prs()[0]?.checks).toContainEqual(
      expect.objectContaining({ name: "mc/review", skipped: true, conclusion: "FAILURE" }),
    );
  });

  it.each(["QA review found blocking issues", undefined])(
    "keeps a failed review failing without a skipped marker (%s)",
    (description) => {
      const [check] = parseChecks({
        contexts: {
          nodes: [{ ...statusContext("mc/review", "FAILURE"), description }],
        },
      });
      expect(check?.state).toBe("failing");
      expect(check?.skipped).not.toBe(true);
    },
  );

  it("with required_checks, an unreported required check is pending", async () => {
    const { gql } = stub({ prPages: [prPage([pull(1)])] });
    await collectGithub({ ...repo, requiredChecks: ["check", "e2e"] }, store, gql, NOW);
    expect(prs()[0]?.ci).toBe("pending");
  });

  describe("with required_checks unset, the default branch's protection decides", () => {
    // eBull, 28 Nov: supply-chain fails on every PR but only lint, review and verify-issue-link are required
    const red = () =>
      prPage([
        pull(1, {
          commits: heads(
            "FAILURE",
            checkRun("lint", "SUCCESS"),
            checkRun("supply-chain", "FAILURE"),
          ),
        }),
      ]);
    const rule = (...contexts: string[]) => ({
      branchProtectionRule: { requiredStatusChecks: contexts.map((context) => ({ context })) },
      rules: { nodes: [] },
    });

    it("a failing check that branch protection does not require still fails CI", async () => {
      const { gql } = stub({ prPages: [red()], protection: rule("lint", "mc/review") });
      await collectGithub(repo, store, gql, NOW);
      expect(prs()[0]?.ci).toBe("failing");
      expect(ciDeciders(store, repo)).toEqual({ names: ["lint"], source: "protection" });
      expect(ciDecidedByText(ciDeciders(store, repo))).toBe("branch protection requires lint");
    });

    it("reads a ruleset's required checks too, and leaves out the repo's review bot", async () => {
      const botRepo = {
        ...repo,
        review: { kind: "repo-bot" as const, check: "review", verdict: "check" as const },
      };
      const { gql } = stub({
        prPages: [red()],
        protection: {
          branchProtectionRule: null,
          rules: {
            nodes: [
              { type: "PULL_REQUEST", parameters: {} },
              {
                type: "REQUIRED_STATUS_CHECKS",
                parameters: { requiredStatusChecks: [{ context: "lint" }, { context: "review" }] },
              },
            ],
          },
        },
      });
      await collectGithub(botRepo, store, gql, NOW);
      expect(prs()[0]?.ci).toBe("failing");
      expect(ciDeciders(store, botRepo)).toEqual({ names: ["lint"], source: "protection" });
    });

    it("a protection that requires only the review bot leaves no CI check to decide", async () => {
      const botRepo = {
        ...repo,
        review: { kind: "repo-bot" as const, check: "review", verdict: "check" as const },
      };
      const green = prPage([
        pull(1, {
          commits: heads("FAILURE", checkRun("lint", "SUCCESS"), checkRun("review", "FAILURE")),
        }),
      ]);
      const { gql } = stub({ prPages: [green], protection: rule("review") });
      await collectGithub(botRepo, store, gql, NOW);
      expect(prs()[0]?.ci).toBe("passing");
      expect(ciDeciders(store, botRepo)).toEqual({ names: [], source: "protection" });
      expect(ciDecidedByText(ciDeciders(store, botRepo))).toBe(
        "branch protection requires only review checks",
      );
    });

    it("a protection that requires only the review bot still fails CI on another failing check", async () => {
      const botRepo = {
        ...repo,
        review: { kind: "repo-bot" as const, check: "review", verdict: "check" as const },
      };
      const page = prPage([
        pull(1, {
          commits: heads("FAILURE", checkRun("review", "SUCCESS"), checkRun("frontend", "FAILURE")),
        }),
      ]);
      const { gql } = stub({ prPages: [page], protection: rule("review") });
      await collectGithub(botRepo, store, gql, NOW);
      expect(prs()[0]?.ci).toBe("failing");
      const failing: PrCheck = {
        name: "frontend",
        kind: "check",
        state: "failing",
        conclusion: "FAILURE",
        attempt: null,
        url: null,
      };
      expect(prCiVerdict(botRepo, ciDeciders(store, botRepo), [failing])).toMatchObject({
        ci: "failing",
        failing: ["frontend"],
      });
    });

    it("with no protection, every check decides, as before", async () => {
      const { gql } = stub({ prPages: [red()], protection: rule() });
      await collectGithub(repo, store, gql, NOW);
      expect(prs()[0]?.ci).toBe("failing");
      expect(ciDeciders(store, repo)).toEqual({ names: [], source: "every" });
      expect(ciDecidedByText(ciDeciders(store, repo))).toBe("every check decides");
    });

    it("an unreadable protection falls back to every check and says so", async () => {
      await collectGithub(
        repo,
        store,
        stub({ prPages: [red()], protection: rule("lint") }).gql,
        NOW,
      );
      const { gql } = stub({ prPages: [red()], protection: new Error("Resource not accessible") });
      await collectGithub(repo, store, gql, NOW + 60_000);
      expect(prs()[0]?.ci).toBe("failing");
      expect(ciDeciders(store, repo).source).toBe("every");
      expect(statusOf()).toMatchObject({ ok: true });
      expect(statusOf()?.error).toContain("required checks: Resource not accessible");
    });

    it("a configured required_checks wins over the protection", async () => {
      const own = { ...repo, requiredChecks: ["supply-chain"] };
      const { gql } = stub({ prPages: [red()], protection: rule("lint") });
      await collectGithub(own, store, gql, NOW);
      expect(prs()[0]?.ci).toBe("failing");
      expect(ciDeciders(store, own)).toEqual({ names: ["supply-chain"], source: "config" });
      expect(ciDecidedByText(ciDeciders(store, own))).toBe("required_checks names supply-chain");
    });
  });

  it("an in-progress check run is pending with its status as conclusion", async () => {
    const { gql } = stub({
      prPages: [prPage([pull(1, { commits: heads("PENDING", checkRun("check", null)) })])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(prs()[0]?.ci).toBe("pending");
    expect(prs()[0]?.checks?.[0]).toMatchObject({ state: "pending", conclusion: "IN_PROGRESS" });
  });

  it("asks GitHub for up to 50 checks with their run attempt", async () => {
    const { gql, calls } = stub({ prPages: [prPage([])] });
    await collectGithub(repo, store, gql, NOW);
    const q = calls.find((c) => c.q.includes("pullRequests("))?.q ?? "";
    expect(q).toContain("contexts(first: 50)");
    // the old limit of 10 is gone from every contexts read
    expect(q).not.toContain("contexts(first: 10)");
    expect(q).toContain("runAttempt");
  });

  it("a PR with no commits or rollup has ci null, no reviewDecision has review null, no ticket is null", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(1, { commits: { nodes: [] }, headRefName: "chore/tidy" }),
          pull(2, {
            commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
            headRefName: "chore/tidy2",
          }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(prs().map((p) => [p.ci, p.review, p.ticket])).toEqual([
      [null, null, null],
      [null, null, null],
    ]);
  });

  it("falls back to the first closing reference when the branch names no ticket; the branch wins otherwise", async () => {
    const { gql } = stub({
      prPages: [
        prPage([
          pull(1, {
            headRefName: "chore/tidy",
            closingIssuesReferences: {
              nodes: [
                { number: 77, repository: { nameWithOwner: "octo-org/shop-app" } },
                { number: 78, repository: { nameWithOwner: "octo-org/shop-app" } },
              ],
            },
          }),
          pull(2, { headRefName: "fix/5-x", closingIssuesReferences: { nodes: [{ number: 77 }] } }),
        ]),
      ],
    });
    await collectGithub(repo, store, gql, NOW);
    const by = new Map(prs().map((p) => [p.number, p.ticket]));
    expect(by.get(1)).toBe("shop-app#77");
    expect(by.get(2)).toBe("shop-app#5");
  });

  it("stores two PRs for one ticket", async () => {
    const { gql } = stub({
      prPages: [prPage([pull(1, { headRefName: "fix/9-a" }), pull(2, { headRefName: "fix/9-b" })])],
    });
    await collectGithub(repo, store, gql, NOW);
    expect(prs().filter((p) => p.ticket === "shop-app#9")).toHaveLength(2);
  });

  it("a poll reads one page with first 100 and keeps older rows", async () => {
    store.upsertPullRequests(
      "shop-app",
      [
        { ...(await one(pull(1))), number: 1 },
        { ...(await one(pull(2))), number: 2 },
      ],
      0,
    );
    const { gql, calls } = stub({ prPages: [prPage([pull(2, { title: "new" })], "CUR")] });
    await collectGithub(repo, store, gql, NOW);
    const prCalls = calls.filter((c) => c.q.includes("pullRequests"));
    expect(prCalls).toHaveLength(1);
    expect(prCalls[0]?.q).toContain("first: 100");
    expect(prCalls[0]?.v).toMatchObject({ owner: "octo-org", name: "shop-app", after: null });
    expect(prs().map((p) => [p.number, p.title])).toEqual([
      [2, "new"],
      [1, "pr 1"],
    ]);
  });

  it("the PR part failing keeps old rows and reports prs: ...", async () => {
    store.upsertPullRequests("shop-app", [await one(pull(1))], 0);
    const { gql } = stub({ pages: [page([item(1, "Todo")])], prError: new Error("pr boom") });
    await collectGithub(repo, store, gql, NOW);
    expect(prs().map((p) => p.number)).toEqual([1]);
    expect(store.board("shop-app")).toHaveLength(1);
    expect(statusOf()).toMatchObject({ ok: false });
    expect(statusOf()?.error).toContain("prs: pr boom");
    expect([...store.stalePullRequests("shop-app")]).toEqual([1]);
  });
});

/** A stored-shape PR built through the collector's own mapping. */
async function one(node: unknown) {
  const s = new Store(":memory:");
  try {
    await collectGithub(repo, s, stub({ prPages: [prPage([node])] }).gql, NOW);
    const [p] = s.pullRequests("shop-app");
    if (!p) throw new Error("no pr");
    return p;
  } finally {
    s.close();
  }
}

describe("sweepPullRequests", () => {
  it.each([
    ["retry-after", { "retry-after": "60" }],
    ["exhausted budget", { "x-ratelimit-remaining": "0" }],
  ])("does not retry a rate-limited 503: %s", async (_kind, headers) => {
    store.upsertPullRequests(repo.id, [await one(pull(7))], 0);
    const f = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503, headers }));
    vi.useFakeTimers();
    try {
      const pending = sweepPullRequests(repo, store, makeGql("t", f), NOW);
      await vi.advanceTimersByTimeAsync(15_000);
      await pending;
      expect(f).toHaveBeenCalledTimes(1);
      expect(store.pullRequests(repo.id).map((p) => p.number)).toEqual([7]);
      expect(store.status().find((s) => s.collector === "github:shop-app:prs")).toMatchObject({
        ok: false,
        error: `github: HTTP 503 at ${new Date(NOW).toISOString()}`,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["success", "failure", "graphql", "rate-limit"] as const)(
    "retries only transient failures once: %s",
    async (outcome) => {
      store.upsertPullRequests(repo.id, [await one(pull(7))], 0);
      const first =
        outcome === "graphql"
          ? new GqlError("github: query refused", [], null)
          : outcome === "rate-limit"
            ? new GqlTransportError("github: HTTP 429", 429)
            : new GqlTransportError("github: request failed", null);
      const gql = vi.fn().mockRejectedValueOnce(first);
      if (outcome === "failure") {
        gql.mockRejectedValue(new GqlTransportError("github: response cut off (second)", null));
      } else {
        gql.mockResolvedValue(prPage([pull(8)]));
      }
      vi.useFakeTimers();
      try {
        const pending = sweepPullRequests(repo, store, gql, NOW);
        await vi.advanceTimersByTimeAsync(14_999);
        expect(gql).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        const retried = outcome === "success" || outcome === "failure";
        expect(gql).toHaveBeenCalledTimes(retried ? 2 : 1);
        expect(store.pullRequests(repo.id).map((p) => p.number)).toEqual(
          outcome === "success" ? [8] : [7],
        );
        expect(store.status().find((s) => s.collector === "github:shop-app:prs")).toMatchObject({
          ok: outcome === "success",
        });
        if (outcome !== "success") {
          expect(
            store.status().find((s) => s.collector === "github:shop-app:prs")?.error,
          ).toContain(outcome === "failure" ? "cut off (second)" : first.message);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("collects main's SHA and CI verdict in the existing PR request", async () => {
    const response = prPage([pull(7)]);
    const { gql, calls } = stub({
      prPages: [
        {
          repository: {
            ...response.repository,
            defaultBranchRef: {
              name: "trunk",
              target: { oid: "main-sha", statusCheckRollup: { state: "FAILURE" } },
            },
          },
        },
      ],
    });
    await sweepPullRequests(repo, store, gql, NOW, true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.q).toContain("defaultBranchRef");
    expect(calls[0]?.q).toContain("contexts(first: 50)");
    expect(calls[0]?.q).not.toContain("contexts(first: 10)");
    expect(JSON.parse(store.getSetting(`${FLIGHT_MAIN_SETTING}:${repo.id}`) ?? "null")).toEqual({
      sha: "main-sha",
      ci: "failing",
      at: NOW,
      episode: "main-sha",
      checks: [],
    });
    const previous = store.getSetting(`${FLIGHT_MAIN_SETTING}:${repo.id}`);
    await sweepPullRequests(repo, store, gql, NOW - 1, true);
    expect(store.getSetting(`${FLIGHT_MAIN_SETTING}:${repo.id}`)).toBe(previous);
  });

  it("reads default branch evidence only on page zero and tolerates a null rollup", async () => {
    store.upsertPullRequests(
      repo.id,
      [
        await one(
          pull(6, {
            state: "MERGED",
            mergedAt: new Date(NOW).toISOString(),
            mergeCommit: { oid: "trunk-red" },
          }),
        ),
        await one(
          pull(8, {
            state: "MERGED",
            mergedAt: new Date(NOW + 1000).toISOString(),
            mergeCommit: { oid: "other" },
          }),
        ),
      ],
      NOW - 1,
    );
    const first = prPage([pull(7)], "next");
    expect(store.pullRequests(repo.id).find((pr) => pr.number === 6)?.mergeCommitSha).toBe(
      "trunk-red",
    );
    const { gql, calls } = stub({
      prPages: [
        {
          repository: {
            ...first.repository,
            defaultBranchRef: {
              name: "trunk",
              target: {
                oid: "trunk-red",
                committedDate: new Date(NOW).toISOString(),
                statusCheckRollup: {
                  state: "FAILURE",
                  contexts: {
                    nodes: [
                      {
                        name: "unit tests",
                        conclusion: "FAILURE",
                        detailsUrl: "https://github.com/o/r/actions/runs/1/job/2",
                      },
                      { context: "deploy", state: "ERROR", targetUrl: "https://ci.test/deploy" },
                    ],
                  },
                },
              },
            },
          },
        },
        prPage([
          pull(9),
          pull(6, {
            state: "MERGED",
            mergedAt: new Date(NOW).toISOString(),
            mergeCommit: { oid: "trunk-red" },
          }),
        ]),
      ],
    });
    const sweep = vi.spyOn(store, "sweepPullRequests");
    sweep.mockImplementationOnce((...args) => {
      expect(store.getSetting(`flight.signals:${repo.id}`) ?? "").not.toContain(
        "main_red:trunk-red",
      );
      return Store.prototype.sweepPullRequests.apply(store, args);
    });
    await sweepPullRequests(repo, store, gql, NOW, true);
    expect(sweep.mock.results[0]?.type).toBe("return");
    expect(calls[0]?.q).toContain("defaultBranchRef");
    expect(calls[1]?.q).not.toContain("defaultBranchRef");
    const saved = JSON.parse(store.getSetting(`flight.signals:${repo.id}`) ?? "{}");
    const evidence = saved.signals["main_red:trunk-red"].evidence;
    expect(evidence).toContain("unit tests https://github.com/o/r/actions/runs/1/job/2");
    expect(evidence).toContain("deploy https://ci.test/deploy");
    expect(calls[0]?.q).toContain("mergeCommit { oid }");
    expect(evidence).toContain("episode merge: #6");
    expect(evidence).not.toContain("#8");
    const response = prPage([pull(7)]);
    const nullRollup = stub({
      prPages: [
        {
          repository: {
            ...response.repository,
            defaultBranchRef: { target: { oid: "no-rollup", statusCheckRollup: null } },
          },
        },
      ],
    });
    await sweepPullRequests(repo, store, nullRollup.gql, NOW + 1, true);
    expect(JSON.parse(store.getSetting(`${FLIGHT_MAIN_SETTING}:${repo.id}`) ?? "{}")).toMatchObject(
      { sha: "no-rollup", ci: null, episode: "trunk-red" },
    );
  });

  it("records main's CI for an unselected repo but raises no ops signal there", async () => {
    const response = prPage([pull(7)]);
    const red = {
      repository: {
        ...response.repository,
        defaultBranchRef: { target: { oid: "red-sha", statusCheckRollup: { state: "FAILURE" } } },
      },
    };
    const green = {
      repository: {
        ...response.repository,
        defaultBranchRef: { target: { oid: "green-sha", statusCheckRollup: { state: "SUCCESS" } } },
      },
    };
    const { gql, calls } = stub({ prPages: [red, red, green] });
    await sweepPullRequests(repo, store, gql, NOW);
    expect(calls[0]?.q).toContain("defaultBranchRef");
    expect(store.getSetting(`flight.signals:${repo.id}`)).toBeNull();
    expect(JSON.parse(store.getSetting(`${FLIGHT_MAIN_SETTING}:${repo.id}`) ?? "null")).toEqual({
      sha: "red-sha",
      ci: "failing",
      at: NOW,
      episode: "red-sha",
      checks: [],
    });
    // the poll reads main too, and a green reading ends the episode
    await collectGithub(repo, store, gql, NOW + 1);
    expect(
      calls.filter((c) => c.q.includes("query PullRequests") && c.q.includes("statusCheckRollup")),
    ).toHaveLength(2);
    await sweepPullRequests(repo, store, gql, NOW + 2);
    expect(JSON.parse(store.getSetting(`${FLIGHT_MAIN_SETTING}:${repo.id}`) ?? "null")).toEqual({
      sha: "green-sha",
      ci: "passing",
      at: NOW + 2,
      episode: null,
      checks: [],
    });
    expect(store.getSetting(`flight.signals:${repo.id}`)).toBeNull();
  });

  const sweepStatus = () => store.status().find((s) => s.collector === "github:shop-app:prs");
  const recent = (n: number) => pull(n, { updatedAt: new Date(NOW - 2 * DAY).toISOString() });
  const old = (n: number) => pull(n, { updatedAt: new Date(NOW - 31 * DAY).toISOString() });

  it("stops after the page whose nodes pass 30 days and keeps only nodes within 30 days", async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => recent(1000 - i));
    const { gql, calls } = stub({
      prPages: [prPage(hundred, "C1"), prPage([recent(500), old(400)], "C2"), prPage([recent(1)])],
    });
    store.upsertPullRequests("shop-app", [await one(pull(7))], 0);
    await sweepPullRequests(repo, store, gql, NOW);
    const prCalls = calls.filter((c) => c.q.includes("pullRequests"));
    expect(prCalls.map((c) => c.v.after ?? null)).toEqual([null, "C1"]);
    const numbers = store.pullRequests("shop-app").map((p) => p.number);
    expect(numbers).toHaveLength(101);
    expect(numbers).toContain(500);
    expect(numbers).not.toContain(400);
    expect(numbers).not.toContain(7); // replaced, not merged
    expect(sweepStatus()).toMatchObject({ ok: true, error: null });
  });

  it("asks for PR_PAGE_SIZE pull requests a page, not 100 (a 100-PR page got HTTP 502)", async () => {
    const queries: string[] = [];
    const gql: Gql = async (query) => {
      queries.push(query);
      return prPage([recent(1)], null);
    };
    await sweepPullRequests(repo, store, gql, NOW);
    expect(PR_PAGE_SIZE).toBe(50);
    expect(queries[0]).toContain(`pullRequests(first: ${PR_PAGE_SIZE},`);
  });

  it("reads a page GitHub answers with a 5xx again at half the size, and keeps that size", async () => {
    const asked: { size: number; after: unknown }[] = [];
    const gql: Gql = async (query, vars) => {
      const size = Number(/pullRequests\(first: (\d+),/.exec(query)?.[1]);
      asked.push({ size, after: vars.after });
      if (size > 12) throw new GqlTransportError("github: HTTP 504", 504);
      return vars.after === null ? prPage([recent(1)], "C1") : prPage([recent(2)], null);
    };
    await sweepPullRequests(repo, store, gql, NOW);
    expect(asked).toEqual([
      { size: 50, after: null },
      { size: 25, after: null },
      { size: 12, after: null },
      { size: 12, after: "C1" },
    ]);
    expect(store.pullRequests("shop-app").map((p) => p.number)).toEqual([2, 1]);
    expect(sweepStatus()).toMatchObject({ ok: true, error: null });
  });

  it("reads as many pull requests at a shrunk size: more pages, same node budget", async () => {
    let n = 0;
    const gql: Gql = async (query) => {
      if (query.includes(`first: ${PR_PAGE_SIZE},`))
        throw new GqlTransportError("github: HTTP 502", 502);
      return prPage([recent(++n)], `C${n}`);
    };
    await sweepPullRequests(repo, store, gql, NOW);
    expect(n).toBe(PR_MAX_PAGES * 2);
  });

  it("keeps the PR node budget when a later page shrinks", async () => {
    const asked: number[] = [];
    let calls = 0;
    const gql: Gql = async (query) => {
      const size = Number(/pullRequests\(first: (\d+),/.exec(query)?.[1]);
      asked.push(size);
      calls++;
      if (calls === PR_MAX_PAGES) throw new GqlTransportError("github: HTTP 504", 504);
      return prPage([recent(calls)], `C${calls}`);
    };
    await sweepPullRequests(repo, store, gql, NOW);
    expect(asked).toEqual([
      ...Array(PR_MAX_PAGES - 1).fill(PR_PAGE_SIZE),
      PR_PAGE_SIZE,
      PR_PAGE_SIZE / 2,
      PR_PAGE_SIZE / 2,
    ]);
  });

  it("fails the sweep when a one-PR page still gets a 5xx, and keeps the old rows", async () => {
    store.upsertPullRequests(repo.id, [await one(pull(7))], 0);
    const sizes: number[] = [];
    const gql: Gql = async (query) => {
      sizes.push(Number(/pullRequests\(first: (\d+),/.exec(query)?.[1]));
      throw new GqlTransportError("github: HTTP 504", 504);
    };
    vi.useFakeTimers();
    try {
      const pending = sweepPullRequests(repo, store, gql, NOW);
      await vi.advanceTimersByTimeAsync(15_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(sizes).toEqual([50, 25, 12, 6, 3, 1, 50, 25, 12, 6, 3, 1]);
    expect(store.pullRequests(repo.id).map((p) => p.number)).toEqual([7]);
    expect(sweepStatus()).toMatchObject({
      ok: false,
      error: `github: HTTP 504 at ${new Date(NOW).toISOString()}`,
    });
  });

  it("does not shrink the page for a dropped connection (no status)", async () => {
    const sizes: number[] = [];
    const gql: Gql = async (query) => {
      sizes.push(Number(/pullRequests\(first: (\d+),/.exec(query)?.[1]));
      throw new GqlTransportError("github: request failed", null);
    };
    vi.useFakeTimers();
    try {
      const pending = sweepPullRequests(repo, store, gql, NOW);
      await vi.advanceTimersByTimeAsync(15_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(sizes).toEqual([50, 50]);
  });

  it("stops at PR_MAX_PAGES on a source that never ends", async () => {
    let n = 0;
    const calls: number[] = [];
    const gql: Gql = async () => {
      calls.push(n);
      return prPage([recent(++n)], `C${n}`);
    };
    await sweepPullRequests(repo, store, gql, NOW);
    expect(calls).toHaveLength(PR_MAX_PAGES);
    expect(store.pullRequests("shop-app")).toHaveLength(PR_MAX_PAGES);
  });

  // GitHub does not bump a PR's updatedAt when its CI finishes: the sweep read `pending`, the
  // poll then read `passing`, and both carry the same updatedAt.
  const ciRevert = async (pollStartedAt: number, readPrsAt: () => number) => {
    const same = "2026-10-16T01:00:00Z";
    const swept = pull(1, {
      updatedAt: same,
      commits: heads("PENDING", checkRun("check", null)),
    });
    const polled = pull(1, {
      updatedAt: same,
      commits: heads("SUCCESS", checkRun("check", "SUCCESS")),
    });
    const opened = pull(2, { title: "opened" });
    const inner = stub({ prPages: [prPage([swept, recent(3)])] }).gql;
    const gql: Gql = async (q, v) => {
      const data = await inner(q, v);
      // A poll lands while the sweep is still reading.
      const poll = stub({ prPages: [prPage([polled, opened])] }).gql;
      await collectGithub(repo, store, poll, pollStartedAt, readPrsAt);
      return data;
    };
    await sweepPullRequests(repo, store, gql, NOW);
    expect(store.pullRequests("shop-app").map((p) => [p.number, p.title, p.ci])).toEqual([
      [3, "pr 3", "passing"],
      [2, "opened", "passing"],
      [1, "pr 1", "passing"],
    ]);
  };

  it("never reverts a row a poll refreshed after the sweep's read began, even at the same updatedAt", () =>
    ciRevert(NOW + 1000, () => NOW + 1000));

  it("stamps a poll's PR rows when its PR read happens, not when the poll started", () =>
    // The poll started before the sweep (NOW - 1000) but read the PRs after it began.
    ciRevert(NOW - 1000, () => NOW + 1000));

  it("takes the PR read's clock reading after the board reads and before the PR page", async () => {
    const { gql, calls } = stub({ pages: [page([item(1, "Todo")])], prPages: [prPage([pull(1)])] });
    let seen: string[] = [];
    await collectGithub(repo, store, gql, NOW, () => {
      seen = calls.map((c) => c.q);
      return NOW;
    });
    expect(seen.some((q) => q.includes("projectV2"))).toBe(true);
    expect(seen.some((q) => q.includes("pullRequests"))).toBe(false);
  });

  it("prunes stored rows when GitHub returned only nodes older than 30 days", async () => {
    store.upsertPullRequests("shop-app", [await one(pull(7))], 0);
    const { gql } = stub({ prPages: [prPage([old(8)])] });
    await sweepPullRequests(repo, store, gql, NOW);
    expect(store.pullRequests("shop-app")).toEqual([]);
    expect(sweepStatus()).toMatchObject({ ok: true, error: null });
  });

  it("treats an empty read as no data: keeps the rows and reports no change", async () => {
    store.upsertPullRequests("shop-app", [await one(pull(7))], 0);
    const { gql } = stub({ prPages: [prPage([])] });
    await expect(sweepPullRequests(repo, store, gql, NOW)).resolves.toEqual({
      boards: false,
      escalations: false,
    });
    expect(store.pullRequests("shop-app").map((p) => p.number)).toEqual([7]);
    expect(sweepStatus()).toMatchObject({ ok: true, error: null });
  });

  it("keeps the old rows and records the failure when a page fails", async () => {
    store.upsertPullRequests("shop-app", [await one(pull(7))], 0);
    const { gql } = stub({ prError: new Error("sweep boom") });
    await expect(sweepPullRequests(repo, store, gql, NOW)).resolves.toEqual({
      boards: false,
      escalations: false,
    });
    expect(store.pullRequests("shop-app").map((p) => p.number)).toEqual([7]);
    expect(sweepStatus()).toMatchObject({ ok: false });
    expect(sweepStatus()?.error).toContain("sweep boom");
  });
});

// #26 A1: the scheduler emits `boards` / `escalations` only when a poll changed a row.
describe("change reporting", () => {
  /** The same GitHub answers every time, except for what `over` changes. */
  const answers = (over: { status2?: string; search?: readonly unknown[]; draft?: boolean } = {}) =>
    stub({
      pages: [page([item(1, "Todo"), item(2, over.status2 ?? "Done")])],
      search: () => [...(over.search ?? [issue(10, "[mvp-ready] a", [])])],
      prPages: [prPage([pull(1, { isDraft: over.draft ?? false })])],
    }).gql;

  it("a poll with the same answers as the last one changes nothing", async () => {
    expect(await collectGithub(repo, store, answers(), NOW)).toEqual({
      boards: true,
      escalations: true,
    });
    expect(await collectGithub(repo, store, answers(), NOW)).toEqual({
      boards: false,
      escalations: false,
    });
  });

  it("reports boards for a board or PR change, and escalations for an escalation change", async () => {
    await collectGithub(repo, store, answers(), NOW);
    const changes = [
      [{ status2: "In Progress" }, { boards: true, escalations: false }],
      [
        { status2: "In Progress", draft: true },
        { boards: true, escalations: false },
      ],
      [
        { status2: "In Progress", draft: true, search: [] },
        { boards: false, escalations: true },
      ],
    ] as const;
    for (const [over, expected] of changes) {
      expect(await collectGithub(repo, store, answers(over), NOW), JSON.stringify(over)).toEqual(
        expected,
      );
    }
  });

  it("the sweep reports boards only when it changed a PR row", async () => {
    const sweep = () => stub({ prPages: [prPage([pull(1)])] }).gql;
    expect(await sweepPullRequests(repo, store, sweep(), NOW)).toEqual({
      boards: true,
      escalations: false,
    });
    expect(await sweepPullRequests(repo, store, sweep(), NOW)).toEqual({
      boards: false,
      escalations: false,
    });
  });
});

describe("collectWaitedPrs", () => {
  it("reads files after the first hundred, including a web file on page two", async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({
      path: `apps/server/src/file${i}.ts`,
      changeType: "MODIFIED",
    }));
    const sha = "a".repeat(40);
    const gql: Gql = async (q, v) => {
      if (q.includes("query PullRequestFiles(")) {
        expect(v.after).toBe("file100");
        return {
          repository: {
            pullRequest: {
              headRefOid: sha,
              files: {
                nodes: [{ path: "apps/web/src/board/Card.tsx", changeType: "MODIFIED" }],
                pageInfo: { hasNextPage: false, endCursor: "file101" },
              },
            },
          },
        };
      }
      return {
        repository: {
          pullRequest: pull(7, {
            changedFiles: 101,
            commits: { nodes: [{ commit: { oid: sha } }] },
            files: { nodes: first, pageInfo: { hasNextPage: true, endCursor: "file100" } },
          }),
        },
      };
    };
    await collectWaitedPrs(repo, store, gql, [7], () => NOW);
    expect(store.prFilePaths(repo.id, 7)).toHaveLength(101);
    expect(store.prFilePaths(repo.id, 7)).toContain("apps/web/src/board/Card.tsx");
  });

  it("keeps the previous snapshot when the head changes between file pages", async () => {
    await collectWaitedPrs(
      repo,
      store,
      async () => ({ repository: { pullRequest: pull(7) } }),
      [7],
      () => NOW,
    );
    const before = store.pullRequests(repo.id);
    const gql: Gql = async (q) => ({
      repository: {
        pullRequest: q.includes("query PullRequestFiles(")
          ? { headRefOid: "b".repeat(40), files: { nodes: [] } }
          : pull(7, {
              changedFiles: 101,
              files: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "first" } },
            }),
      },
    });
    await collectWaitedPrs(repo, store, gql, [7], () => NOW + 1);
    expect(store.pullRequests(repo.id)).toEqual(before);
    expect(statusOf()?.error).toContain("head changed");
  });

  it("reads only the given numbers and keeps the other rows", async () => {
    const mergedAt = "2026-10-17T11:00:00Z";
    await collectGithub(repo, store, stub({ prPages: [prPage([pull(1)])] }).gql, NOW);
    const calls: Call[] = [];
    const gql: Gql = async (q, v) => {
      calls.push({ q, v });
      return {
        repository: { pullRequest: pull(v.number as number, { state: "MERGED", mergedAt }) },
      };
    };
    const r = await collectWaitedPrs(repo, store, gql, [7, 8], () => NOW);
    expect(r).toEqual({ boards: true, escalations: false });
    expect(calls.map((c) => c.v.number)).toEqual([7, 8]);
    for (const c of calls) expect(c.q).toContain("query PullRequest(");
    const rows = store.pullRequests("shop-app");
    expect(rows.map((p) => p.number).sort((a, b) => a - b)).toEqual([1, 7, 8]);
    expect(rows.find((p) => p.number === 7)?.state).toBe("merged");
  });

  it("a failure keeps the rows and says prs:", async () => {
    await collectGithub(repo, store, stub({ prPages: [prPage([pull(1)])] }).gql, NOW);
    const gql: Gql = async () => {
      throw new Error("boom");
    };
    const r = await collectWaitedPrs(repo, store, gql, [7], () => NOW);
    expect(r).toEqual({ boards: false, escalations: false });
    expect(store.pullRequests("shop-app").map((p) => p.number)).toEqual([1]);
    expect(statusOf()).toMatchObject({ ok: false });
    expect(statusOf()?.error?.startsWith("prs: ")).toBe(true);
  });
});
