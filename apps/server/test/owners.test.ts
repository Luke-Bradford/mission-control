import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BoardItem,
  CONTROLLER_WAIT_MS,
  clockHm,
  type Escalation,
  hardRulesBySettingKey,
  NEW_LOOP,
  noReportNoteKey,
  type PullRequestView,
  type Run,
  readyHardRuleNoteKey,
  readyHardRuleText,
  readyNoteKey,
  readyRuledText,
  readyWaivedText,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CcConfig } from "../src/config.ts";
import { attentionItems, NO_LOCK } from "../src/hud/hud.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-10-22T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const HUB = "hub-login";

let dir: string;
let store: Store;

const base: CcConfig = {
  operator: { id: "operator", timezone: "Europe/London" },
  accounts: [{ id: "claude-main", vendor: "claude", alertAt: 85, stopAt: 95 }],
  repos: [{ id: "shop-app", github: "o/shop-app", project: 2, statusMap: {}, autonomy: "merge" }],
  loops: [],
  poll: { usageMinutes: 30, githubSeconds: 60 },
};

const crewWith = (seats: string[]): CcConfig => ({
  ...base,
  crew: {
    worktrees: "/tmp/mc-owners-wt",
    maxSeats: 4,
    sessions: [
      {
        id: "shop-app-1",
        repoId: "shop-app",
        checkout: "/tmp/mc-owners-co",
        seats: seats.map((id) => ({
          id,
          role: id.split("-")[0] ?? "GUIDO",
          accountId: "claude-main",
          model: "sonnet",
          area: id.startsWith("FLIGHT") ? [] : ["apps/**"],
        })),
      },
    ],
  },
});

const run = (over: Partial<Run>): Run => ({
  id: "r1",
  agentId: "GUIDO-1",
  repoId: "shop-app",
  seq: 1,
  startedAt: NOW - 60 * MIN,
  endedAt: null,
  status: "running",
  sessionId: null,
  model: null,
  branch: null,
  ticket: null,
  costUsd: null,
  tokens: null,
  transcriptPath: "",
  prs: [],
  summary: null,
  ...over,
});

const boardItem = (over: Partial<BoardItem>): BoardItem => ({
  repoId: "shop-app",
  issueNumber: 42,
  title: "Fix the fence",
  status: "In progress",
  state: "in progress",
  labels: [],
  priority: null,
  updatedAt: NOW,
  url: "https://github.com/o/shop-app/issues/42",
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

const escalation = (over: Partial<Escalation>): Escalation => ({
  id: "shop-app#9",
  repoId: "shop-app",
  issueNumber: 9,
  title: "[operator-decision] pick one",
  kind: "operator-decision",
  source: "title",
  openedAt: NOW - DAY,
  url: "https://github.com/o/shop-app/issues/9",
  question: null,
  ...over,
});

const pr = (over: Partial<PullRequestView>): PullRequestView => ({
  repoId: "shop-app",
  number: 7,
  title: "spec",
  url: "https://github.com/o/shop-app/pull/7",
  branch: "docs/42-spec",
  ticket: "shop-app#42",
  state: "open",
  isDraft: true,
  review: null,
  ci: null,
  createdAt: NOW - 9 * DAY,
  updatedAt: NOW - 9 * DAY,
  mergedAt: null,
  headSha: null,
  mergeable: null,
  ...over,
});

const owners = (c: CcConfig = base, login: string | null = HUB): Record<string, unknown> =>
  Object.fromEntries(
    attentionItems(c, store, NOW, NO_LOCK, undefined, login).map((i) => [i.key, i.owner]),
  );

const note = (key: string, kind: "blocked" | "flag" | "review") =>
  store.raiseNote({
    key,
    kind,
    runId: null,
    seatId: null,
    repoId: "shop-app",
    text: key,
    at: NOW - MIN,
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-owners-"));
  store = new Store(join(dir, "mc.sqlite"));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Needs-you owners", () => {
  it("a seat's question is FLIGHT's wherever a FLIGHT seat exists, and the operator's only once briefed (#758)", () => {
    const c = crewWith(["GUIDO-1", "FLIGHT-1"]);
    const id = store.addQuestion({ agentId: "GUIDO-1", runId: "c1", text: "Q?", at: NOW - MIN });
    const key = `ask:${id}`;
    // no FLIGHT seat: nobody else can answer it
    expect(owners(crewWith(["GUIDO-1"]))[key]).toBe("operator");
    // a FLIGHT seat that is not running: still FLIGHT's, counted by the not-triaging item
    expect(owners(c)[key]).toBe("flight");
    store.upsertRun(run({ id: "f1", agentId: "FLIGHT-1" }));
    store.setSeatSession({
      seatId: "FLIGHT-1",
      runId: "f1",
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    expect(owners(c)[key]).toBe("flight");
    // a bare pass (before #758) does not hand it over; FLIGHT's brief does
    store.passQuestion(id, NOW);
    expect(owners(c)[key]).toBe("flight");
    // the entry check (#1543): the question's run names the ticket, and the brief is complete
    store.upsertRun(run({ id: "c1", ticket: "shop-app#1" }));
    store.addBrief({
      key,
      context: "The crew asked a question and waits for an answer.",
      ask: "Q?",
      recommendation: "r",
      options: [
        { label: "Yes", answer: "yes" },
        { label: "No", answer: "no" },
      ],
      basis: "b",
      at: NOW,
      for: "operator",
    });
    expect(owners(c)[key]).toBe("operator");
  });

  it.each(["r1", "guido-1:20261021T165337Z"])(
    "keeps hard-rule information out of attention for run %s without deleting its marker",
    (runId) => {
      const key = `flag:${runId}:hard-rules:00c296383f2b261b436d5a1d7951db07f82174af`;
      note(key, "flag");
      expect(owners()[`note:${key}`]).toBeUndefined();
      store.setSetting(hardRulesBySettingKey("shop-app"), "controller");
      expect(owners()[`note:${key}`]).toBeUndefined();
      expect(store.notes().some((n) => n.key === key)).toBe(true);
    },
  );

  describe("a standard repo's hard-rule-ready PR (#2433)", () => {
    const key = readyHardRuleNoteKey("r1", "abc1234");
    const ready = (
      at: number,
      k = key,
      text = readyHardRuleText("shop-app#42", 7, ["CLAUDE.md"]),
    ) => {
      store.upsertRun(
        run({
          ticket: "shop-app#42",
          loop: { ...NEW_LOOP, phase: "review", touches: { sha: "abc1234", paths: ["CLAUDE.md"] } },
        }),
      );
      store.raiseNote({
        key: k,
        kind: "ready",
        runId: "r1",
        seatId: "GUIDO-1",
        repoId: "shop-app",
        text,
        at,
      });
    };
    const itemOf = (k = key) =>
      attentionItems(base, store, NOW, NO_LOCK, undefined, HUB).find((i) => i.key === `note:${k}`);

    it.each([
      ["a CI ruling", readyRuledText("shop-app#42", 7, "RETRO", "abc1234")],
      ["a review waiver", readyWaivedText("shop-app#42", 7, "abc1234")],
    ])("keeps %s's ready note the operator's, even with hard-rule paths recorded", (_, text) => {
      store.setSetting(hardRulesBySettingKey("shop-app"), "controller");
      const plain = readyNoteKey("r1", "abc1234");
      ready(NOW - 30 * MIN, plain, text);
      expect(itemOf(plain)?.owner).toBe("operator");
      expect(itemOf(plain)?.text).toBe(text);
    });

    it.each(["operator", "controller"])(
      "is the controller's, not the operator's, while the controller has time (hard_rules_by %s)",
      (by) => {
        store.setSetting(hardRulesBySettingKey("shop-app"), by);
        ready(NOW - 30 * MIN);
        const item = itemOf();
        expect(item?.owner).toBe("controller");
        expect(item?.text).toBe(readyHardRuleText("shop-app#42", 7, ["CLAUDE.md"]));
      },
    );

    it("reaches the operator once it has waited for the controller past the set time", () => {
      store.setSetting(hardRulesBySettingKey("shop-app"), "operator");
      const at = NOW - CONTROLLER_WAIT_MS - MIN;
      ready(at);
      const item = itemOf();
      expect(item?.owner).toBe("operator");
      expect(item?.text).toBe(
        `${readyHardRuleText("shop-app#42", 7, ["CLAUDE.md"])}; it has waited for the controller since ${clockHm(at, "Europe/London")}`,
      );
    });
  });

  it("a cleanup note is FLIGHT's (the operator's with no FLIGHT seat), and a review note the operator's", () => {
    note("review:r1:abc", "review");
    note("cleanup-branch:r1", "blocked");
    note("cleanup:r2", "blocked");
    const o = owners();
    expect(o["note:review:r1:abc"]).toBe("operator");
    expect(o["note:cleanup-branch:r1"]).toBe("operator");
    expect(o["note:cleanup:r2"]).toBe("operator");
  });

  it("a missing-report note is FLIGHT's, or the operator's with no FLIGHT seat", () => {
    note(noReportNoteKey("r1"), "flag");
    expect(owners()[`note:${noReportNoteKey("r1")}`]).toBe("operator");
  });

  it("keeps a flake as information rather than an attention item", () => {
    note("flake:r1:abc", "flag");
    expect(owners()["note:flake:r1:abc"]).toBeUndefined();
    expect(store.notes().some((n) => n.key === "flake:r1:abc")).toBe(true);
  });

  it("a draft PR from another login's run is that lane's; the hub's own is FLIGHT's, or the operator's with no FLIGHT seat", () => {
    store.replaceBoard("shop-app", [boardItem({})]);
    const key = `pr:shop-app#7:${NOW - 9 * DAY}`;
    store.replacePullRequests("shop-app", [pr({ author: "someone" })], 0);
    expect(owners()[key]).toBe("lane:someone");
    store.replacePullRequests("shop-app", [pr({ author: HUB, assignees: ["other"] })], 0);
    expect(owners()[key]).toBe("lane:other");
    store.replacePullRequests("shop-app", [pr({ author: HUB, assignees: [HUB] })], 0);
    expect(owners()[key]).toBe("operator");
    // the hub's login unknown: nothing can be said to be another's
    store.replacePullRequests("shop-app", [pr({ author: "someone" })], 0);
    expect(owners(base, null)[key]).toBe("operator");
  });

  it("an escalation is the loop's, unless it names the operator", () => {
    store.replaceEscalations("shop-app", [
      escalation({}),
      escalation({
        id: "shop-app#10",
        issueNumber: 10,
        kind: "loop-blocked",
        title: "[loop-blocked] x",
      }),
      escalation({
        id: "shop-app#11",
        issueNumber: 11,
        kind: "autonomy-question",
        source: "label",
        title: "x",
      }),
    ]);
    const o = owners();
    expect(o["esc:shop-app#9"]).toBe("operator");
    expect(o["esc:shop-app#10"]).toBe("loop");
    expect(o["esc:shop-app#11"]).toBe("operator");
  });
});

describe("Needs-you items clear themselves", () => {
  it("an escalation goes once its issue is closed", () => {
    store.replaceEscalations("shop-app", [
      escalation({
        id: "shop-app#10",
        issueNumber: 10,
        kind: "loop-blocked",
        title: "[loop-blocked] x",
      }),
    ]);
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 10 })]);
    expect(owners()["esc:shop-app#10"]).toBe("loop");
    store.replaceBoard("shop-app", [boardItem({ issueNumber: 10, closed: true })]);
    expect(owners()["esc:shop-app#10"]).toBeUndefined();
  });

  it("a PR item goes once the PR is merged or closed, or leaves draft", () => {
    store.replaceBoard("shop-app", [boardItem({})]);
    const texts = () =>
      attentionItems(base, store, NOW, NO_LOCK, undefined, HUB)
        .filter((i) => i.kind === "pr")
        .map((i) => i.text);
    store.replacePullRequests("shop-app", [pr({ author: "someone" })], 0);
    expect(texts()).toEqual(["PR #7 · You: decide on the draft"]);
    store.replacePullRequests("shop-app", [pr({ author: "someone", isDraft: false })], 0);
    expect(texts()).not.toContain("PR #7 · You: decide on the draft");
    store.replacePullRequests("shop-app", [pr({ state: "merged" })], 0);
    expect(texts()).toEqual([]);
    store.replacePullRequests("shop-app", [pr({ state: "closed" })], 0);
    expect(texts()).toEqual([]);
  });

  it("a chatter note is FLIGHT's, never the operator's (#1510); with no FLIGHT seat it stays theirs", () => {
    store.raiseNote({
      key: "chatter:shop-app#42:GUIDO-1:RETRO-1",
      kind: "blocked",
      runId: null,
      seatId: null,
      repoId: "shop-app",
      text: "GUIDO-1 and RETRO-1 exceeded 6 rounds on shop-app#42.",
      at: NOW - MIN,
    });
    const key = "note:chatter:shop-app#42:GUIDO-1:RETRO-1";
    expect(owners(crewWith(["GUIDO-1", "FLIGHT-1"]))[key]).toBe("flight");
    expect(owners()[key]).toBe("operator");
  });
});
