import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AWAY_SETTING,
  AWAY_WRITES_REFUSED,
  CI_EXCERPT_LINES,
  CI_EXCERPT_MAX,
  CI_FAILED_TEXT,
  DEFAULT_AWAY,
  DEFAULT_REPO_RULES,
  EVIDENCE_HEADING,
  fillLoopText,
  freezeRules,
  MC_PR_BODY_MAX,
  MC_PR_BODY_REFUSED,
  MC_PR_EDIT_FAILED,
  MC_PR_FAILED,
  MC_PUSH_FAILED,
  MC_PUSH_FIRST,
  MINOR_HEADING,
  MINOR_WITHHELD,
  minorIntro,
  minorMoreLine,
  NEW_LOOP,
  prEditedText,
  type QaReport,
  type Run,
  STDERR_TEXT_MAX,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CcConfig } from "../src/config.ts";
import {
  CI_LOG_UNREADABLE,
  ciLogBody,
  cleanLog,
  createPublisher,
  EARLIER_PR_OPEN,
  EMPTY_LOG,
  MERGE_CONFLICTING,
  MERGE_HEAD_MOVED,
  MERGE_PR_NOT_RUNS,
  NO_FAILED_RUN,
  READY_UNDO_FAILED,
  REVIEW_STATUS_FAILED,
  runningStepsOf,
  runPrBody,
} from "../src/engine/publish.ts";
import { createGh, type GhRunner } from "../src/mcp/gh.ts";
import { editRunPrBody, type McToolsDeps } from "../src/mcp/tools.ts";
import { allowRunDependencies, markDependenciesAdded } from "../src/repo/dependency-allowance.ts";
import { setRunPathGrants } from "../src/repo/path-grants.ts";
import { Store } from "../src/store.ts";

const tools = vi.hoisted(() => ({
  pushRun: vi.fn(),
  openDraftPr: vi.fn(),
}));
vi.mock("../src/mcp/tools.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/mcp/tools.ts")>()),
  pushRun: tools.pushRun,
  openDraftPr: tools.openDraftPr,
}));

const START = Date.parse("2026-10-21T10:00:00Z");
const BRANCH = "feature/7-fix-the-thing";
const SHA = "a".repeat(40);
const BASE = "c".repeat(40);

let dir: string;
let store: Store;
let ghCalls: string[][];
type GhAnswer = { code: number | null; stdout: string; stderr?: string };
let ghAnswers: ((args: string[]) => GhAnswer | Promise<GhAnswer>)[];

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
          checkout: join(dir, "clone"),
          seats: [{ id: "guido-1", role: "GUIDO", accountId: "a", model: "haiku", area: [] }],
        },
      ],
    },
  }) as CcConfig;

const gh: GhRunner = async (args) => {
  ghCalls.push(args);
  const answer = ghAnswers.shift();
  if (answer === undefined) throw new Error(`gh ${args.join(" ")} was not expected`);
  const r = await answer(args);
  return { stderr: "", ...r };
};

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

const deps = (over: Partial<McToolsDeps> = {}): McToolsDeps => ({
  config: config(),
  store,
  bus: { emit: () => {} } as never,
  inClone: (_c, fn) => fn(),
  gh,
  dbPath: join(dir, "mc.sqlite"),
  knownSecrets: async () => [],
  checks: async () => [],
  ...over,
});

const list =
  (
    ...prs: {
      number: number;
      createdAt: string;
      closingIssuesReferences?: { number: number; url?: string }[];
      body?: string;
    }[]
  ) =>
  () => ({
    code: 0,
    stdout: JSON.stringify(prs),
  });
const TICKET = { issue: 7, title: "Fix the thing" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-publish-"));
  store = new Store(join(dir, "mc.sqlite"));
  ghCalls = [];
  ghAnswers = [];
  tools.pushRun.mockReset();
  tools.openDraftPr.mockReset();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("push", () => {
  it("counts already-on-origin and nothing-to-push as success", async () => {
    const p = createPublisher(deps());
    tools.pushRun.mockResolvedValueOnce({ text: "Already on origin." });
    tools.pushRun.mockResolvedValueOnce({ text: "Nothing to push." });
    expect(await p.push(run())).toEqual({ ok: true });
    expect(await p.push(run())).toEqual({ ok: true });
    expect(tools.pushRun).toHaveBeenCalledWith(expect.anything(), "r1");
  });

  it("is transient only for the tool's own failure text", async () => {
    const p = createPublisher(deps());
    tools.pushRun.mockResolvedValueOnce({ text: MC_PUSH_FAILED, isError: true });
    tools.pushRun.mockResolvedValueOnce({ text: "Push refused: the branch moved.", isError: true });
    expect(await p.push(run())).toEqual({ ok: false, text: MC_PUSH_FAILED, transient: true });
    expect(await p.push(run())).toEqual({
      ok: false,
      text: "Push refused: the branch moved.",
      transient: false,
    });
  });
});

describe("openPr", () => {
  const OPENED = "https://github.com/o/mc/pull/31";

  it("opens the PR with the ticket's title and a body with the latest note and the closing line", async () => {
    ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
    tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
    const r = await createPublisher(deps()).openPr(run(), TICKET, "Changed it.");
    expect(r).toEqual({ ok: true, prNumber: 31 });
    expect(tools.openDraftPr).toHaveBeenCalledWith(expect.anything(), "r1", {
      title: "#7 Fix the thing",
      body: "#7 — Fix the thing\n\n## What changed\n\nChanged it.\n\nCloses #7.",
    });
  });

  it("lists each package the run's commits added, with version and licence", async () => {
    allowRunDependencies(
      store,
      "r1",
      ["package.json", "pnpm-lock.yaml"],
      [
        { name: "hyparquet", version: "1.33.2", licence: "MIT" },
        { name: "hyparquet-writer", version: "0.18.1", licence: "MIT" },
        { name: "left-pad", version: "1.3.0", licence: "WTFPL" },
        { name: "@scope/pkg", version: "2.0.0", licence: "Apache-2.0" },
      ],
    );
    markDependenciesAdded(store, "r1", [
      { name: "hyparquet", version: "1.33.2", licence: "MIT" },
      { name: "hyparquet-writer", version: "0.18.1", licence: "MIT" },
      { name: "@scope/pkg", version: "2.0.0", licence: "Apache-2.0" },
    ]);
    ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
    tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
    await createPublisher(deps()).openPr(run(), TICKET, "Changed it.");
    // the scoped name is whole, in a code span, and passes the text check: the title is kept
    expect(tools.openDraftPr).toHaveBeenCalledWith(expect.anything(), "r1", {
      title: "#7 Fix the thing",
      body: "#7 — Fix the thing\n\n## What changed\n\nChanged it.\n\n## Added dependencies\n\n- `hyparquet` 1.33.2, licence MIT\n- `hyparquet-writer` 0.18.1, licence MIT\n- `@scope/pkg` 2.0.0, licence Apache-2.0\n\nCloses #7.",
    });
  });

  it("lists a committed package as committed, whatever a later allowance names", async () => {
    const files = ["package.json", "pnpm-lock.yaml"];
    allowRunDependencies(store, "r1", files, [
      { name: "hyparquet", version: "1.33.2", licence: "MIT" },
    ]);
    markDependenciesAdded(store, "r1", [{ name: "hyparquet", version: "1.33.2", licence: "MIT" }]);
    allowRunDependencies(store, "r1", files, [
      { name: "hyparquet", version: "1.40.0", licence: "GPL-3.0" },
    ]);
    // a second commit of the same name does not rewrite the record either
    markDependenciesAdded(store, "r1", [
      { name: "hyparquet", version: "1.40.0", licence: "GPL-3.0" },
    ]);
    ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
    tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
    await createPublisher(deps()).openPr(run(), TICKET, "Changed it.");
    expect(tools.openDraftPr).toHaveBeenCalledWith(expect.anything(), "r1", {
      title: "#7 Fix the thing",
      body: "#7 — Fix the thing\n\n## What changed\n\nChanged it.\n\n## Added dependencies\n\n- `hyparquet` 1.33.2, licence MIT\n\nCloses #7.",
    });
  });

  it.each(["Part of #7: stage 3.", "This is part of #7.", "PART OF #7"])(
    "ends the body with Refs, and no closing keyword, when the note says %j",
    async (note) => {
      ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
      tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
      await createPublisher(deps()).openPr(run(), TICKET, note);
      const pr = tools.openDraftPr.mock.calls[0]?.[2] as { body: string };
      expect(pr.body.endsWith("\n\nRefs #7.")).toBe(true);
      expect(pr.body).not.toMatch(/closes/i);
    },
  );

  it.each(["Refs #7: slice C2a.", "refs #7"])(
    "ends the body with Refs when the note says %j",
    async (note) => {
      ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
      tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
      await createPublisher(deps()).openPr(run(), TICKET, note);
      const pr = tools.openDraftPr.mock.calls[0]?.[2] as { body: string };
      expect(pr.body.endsWith("\n\nRefs #7.")).toBe(true);
      expect(pr.body).not.toMatch(/closes/i);
    },
  );

  it("ends the body with Refs when the run's report leaves a Done-when line not met", async () => {
    store.upsertRun(run());
    store.addEvidence("r1", "Slice C2a.", START, {
      doneWhen: [
        { line: 1, text: "C2a", status: "met", evidence: "a.test.ts" },
        { line: 2, text: "C2b", status: "not_met", evidence: "the next slice" },
      ],
    });
    ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
    tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
    await createPublisher(deps()).openPr(run(), TICKET, "Slice C2a.");
    const pr = tools.openDraftPr.mock.calls[0]?.[2] as { body: string };
    expect(pr.body.endsWith("\n\nRefs #7.")).toBe(true);
    expect(pr.body).not.toMatch(/closes/i);
  });

  it("closes the ticket when the run's report meets every Done-when line", async () => {
    store.upsertRun(run());
    store.addEvidence("r1", "All done.", START, {
      doneWhen: [{ line: 1, text: "C2a", status: "met", evidence: "a.test.ts" }],
    });
    ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
    tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
    await createPublisher(deps()).openPr(run(), TICKET, "All done.");
    const pr = tools.openDraftPr.mock.calls[0]?.[2] as { body: string };
    expect(pr.body.endsWith("\n\nCloses #7.")).toBe(true);
  });

  it.each(["Part of #8.", "Part of #70", "Did part of the work.", "Fixes #7"])(
    "keeps the closing line when the note says %j",
    async (note) => {
      ghAnswers = [list(), list({ number: 31, createdAt: "2026-10-21T10:30:00Z" })];
      tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
      await createPublisher(deps()).openPr(run(), TICKET, note);
      const pr = tools.openDraftPr.mock.calls[0]?.[2] as { body: string };
      expect(pr.body.endsWith("\n\nCloses #7.")).toBe(true);
    },
  );

  it("cuts a note that would take the body past the limit, and keeps the closing line", async () => {
    ghAnswers = [list()];
    tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
    await createPublisher(deps()).openPr(run(), TICKET, "x".repeat(MC_PR_BODY_MAX + 500));
    const pr = tools.openDraftPr.mock.calls[0]?.[2] as { title: string; body: string };
    expect(pr.body).toHaveLength(MC_PR_BODY_MAX);
    expect(pr.body.endsWith("…\n\nCloses #7.")).toBe(true);
  });

  it("falls back to the bare issue when the title or body would notify someone", async () => {
    ghAnswers = [list()];
    tools.openDraftPr.mockResolvedValueOnce({ text: OPENED });
    const r = await createPublisher(deps()).openPr(
      run(),
      { issue: 7, title: "Thanks @someone-else for the report" },
      "Changed it.",
    );
    expect(r).toEqual({ ok: true, prNumber: 31 });
    expect(tools.openDraftPr).toHaveBeenCalledWith(expect.anything(), "r1", {
      title: "#7",
      body: "#7\n\n## What changed\n\nChanged it.\n\nCloses #7.",
    });
  });

  it("takes a PR already open on the branch only when it began with this run", async () => {
    ghAnswers = [list({ number: 30, createdAt: "2026-10-21T10:01:00Z" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: true,
      prNumber: 30,
    });
    expect(tools.openDraftPr).not.toHaveBeenCalled();

    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: false,
      text: EARLIER_PR_OPEN,
      transient: false,
    });
    expect(EARLIER_PR_OPEN).toBe("an earlier PR is open on this branch");
    expect(tools.openDraftPr).not.toHaveBeenCalled();
  });

  it("adopts a recorded PR from an ended earlier run of the same seat and ticket", async () => {
    store.upsertRun(
      run({
        id: "r0",
        startedAt: START - 1_000,
        endedAt: START - 500,
        status: "ok",
        loop: { ...NEW_LOOP, prNumber: 29 },
      }),
    );
    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: true,
      prNumber: 29,
    });
    expect(tools.openDraftPr).not.toHaveBeenCalled();
  });

  it("adopts a PR recorded by an ended run further back, after more than one handover", async () => {
    const ended = (over: Partial<Run>) =>
      run({ status: "ok", ...over, endedAt: (over.startedAt ?? START) + 400 });
    store.upsertRun(
      ended({
        id: "rA",
        agentId: "guido-1",
        startedAt: START - 3_000,
        loop: { ...NEW_LOOP, prNumber: 29 },
      }),
    );
    store.upsertRun(ended({ id: "rB", agentId: "guido-2", startedAt: START - 1_000 }));
    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];
    expect(await createPublisher(deps()).openPr(run({ agentId: "guido-3" }), TICKET, "n")).toEqual({
      ok: true,
      prNumber: 29,
    });
    expect(tools.openDraftPr).not.toHaveBeenCalled();
  });

  it("does not adopt an earlier PR while another run on the ticket is live", async () => {
    store.upsertRun(
      run({
        id: "r0",
        agentId: "other-seat",
        branch: "feature/other",
        startedAt: START - 1_000,
        endedAt: START - 500,
        status: "ok",
        loop: { ...NEW_LOOP, prNumber: 29 },
      }),
    );
    store.upsertRun(run({ id: "r9", agentId: "third-seat", startedAt: START - 200 }));
    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: false,
      text: EARLIER_PR_OPEN,
      transient: false,
    });
  });

  it("does not adopt an ended ticket PR from another branch", async () => {
    store.upsertRun(
      run({
        id: "r0-other-branch",
        agentId: "other-seat",
        branch: "feature/other",
        startedAt: START - 1_000,
        endedAt: START - 500,
        status: "ok",
        loop: { ...NEW_LOOP, prNumber: 29 },
      }),
    );
    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];

    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: false,
      text: EARLIER_PR_OPEN,
      transient: false,
    });
  });

  it("does not adopt a PR recorded on another ticket", async () => {
    store.upsertRun(
      run({
        id: "r0",
        ticket: "mc#8",
        startedAt: START - 1_000,
        endedAt: START - 500,
        status: "ok",
        loop: { ...NEW_LOOP, prNumber: 29 },
      }),
    );
    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: false,
      text: EARLIER_PR_OPEN,
      transient: false,
    });
  });

  it("adopts the earlier PR of an ended run on the same branch, whatever its seat", async () => {
    store.upsertRun(
      run({
        id: "r0",
        agentId: "other-seat",
        startedAt: START - 1_000,
        endedAt: START - 500,
        status: "ok",
        loop: { ...NEW_LOOP, prNumber: 29 },
      }),
    );
    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: true,
      prNumber: 29,
    });
  });

  it("does not adopt a same-seat PR from a run that ended after this one started", async () => {
    store.upsertRun(
      run({
        id: "r0",
        startedAt: START - 1_000,
        endedAt: START + 500,
        status: "ok",
        loop: { ...NEW_LOOP, prNumber: 29 },
      }),
    );
    ghAnswers = [list({ number: 29, createdAt: "2026-10-20T10:00:00Z" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: false,
      text: EARLIER_PR_OPEN,
      transient: false,
    });
  });

  describe("a PR opened outside any run", () => {
    const OUTSIDE = {
      number: 29,
      createdAt: "2026-10-20T10:00:00Z",
      closingIssuesReferences: [{ number: 7, url: "https://github.com/o/mc/issues/7" }],
    };

    it("adopts the single open PR that closes the run's ticket when no run recorded it", async () => {
      ghAnswers = [list(OUTSIDE)];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
        ok: true,
        prNumber: 29,
      });
      expect(tools.openDraftPr).not.toHaveBeenCalled();
    });

    it("adopts the single open PR whose body says Part of the run's ticket", async () => {
      ghAnswers = [
        list({
          number: 29,
          createdAt: "2026-10-20T10:00:00Z",
          closingIssuesReferences: [],
          body: "Stage 6a.\n\nPart of #7.",
        }),
      ];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
        ok: true,
        prNumber: 29,
      });
      expect(tools.openDraftPr).not.toHaveBeenCalled();
    });

    it("refuses a Part of PR for another ticket, or one that only starts with the number", async () => {
      for (const body of ["Part of #8.", "Part of #70.", "Part of #7x", "Apart of #7"]) {
        ghAnswers = [
          list({
            number: 29,
            createdAt: "2026-10-20T10:00:00Z",
            closingIssuesReferences: [],
            body,
          }),
        ];
        expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toMatchObject({
          ok: false,
          text: EARLIER_PR_OPEN,
        });
      }
    });

    it("refuses a Part of PR that another run on the ticket has recorded", async () => {
      store.upsertRun(
        run({
          id: "r0",
          agentId: "other-seat",
          startedAt: START - 1_000,
          loop: { ...NEW_LOOP, prNumber: 29 },
        }),
      );
      ghAnswers = [
        list({
          number: 29,
          createdAt: "2026-10-20T10:00:00Z",
          closingIssuesReferences: [],
          body: "Part of #7.",
        }),
      ];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toMatchObject({
        ok: false,
        text: EARLIER_PR_OPEN,
      });
    });

    it("refuses a PR on the branch that closes another ticket", async () => {
      ghAnswers = [
        list({
          ...OUTSIDE,
          closingIssuesReferences: [{ number: 8, url: "https://github.com/o/mc/issues/8" }],
        }),
      ];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
        ok: false,
        text: EARLIER_PR_OPEN,
        transient: false,
      });
    });

    it("refuses a PR that closes an issue with the same number in another repository", async () => {
      ghAnswers = [
        list({
          ...OUTSIDE,
          closingIssuesReferences: [{ number: 7, url: "https://github.com/someone/else/issues/7" }],
        }),
      ];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
        ok: false,
        text: EARLIER_PR_OPEN,
        transient: false,
      });
    });

    it("refuses a PR that closes no ticket", async () => {
      ghAnswers = [list({ ...OUTSIDE, closingIssuesReferences: [] })];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toMatchObject({
        ok: false,
        text: EARLIER_PR_OPEN,
      });
    });

    it("refuses a PR that a live run of another seat has recorded", async () => {
      store.upsertRun(
        run({
          id: "r0",
          agentId: "other-seat",
          startedAt: START - 1_000,
          loop: { ...NEW_LOOP, prNumber: 29 },
        }),
      );
      ghAnswers = [list(OUTSIDE)];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
        ok: false,
        text: EARLIER_PR_OPEN,
        transient: false,
      });
    });

    it("refuses when two PRs are open on the branch", async () => {
      ghAnswers = [list(OUTSIDE, { ...OUTSIDE, number: 30 })];
      expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toMatchObject({
        ok: false,
        text: EARLIER_PR_OPEN,
      });
    });
  });

  it("is transient when gh cannot list, or the tool's own failure text comes back", async () => {
    ghAnswers = [() => ({ code: 1, stdout: "" })];
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: false,
      text: MC_PR_FAILED,
      transient: true,
    });
    ghAnswers = [list()];
    tools.openDraftPr.mockResolvedValueOnce({ text: MC_PR_FAILED, isError: true });
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toMatchObject({
      ok: false,
      transient: true,
    });
    ghAnswers = [list()];
    tools.openDraftPr.mockResolvedValueOnce({ text: "The PR body mentions @x.", isError: true });
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: false,
      text: "The PR body mentions @x.",
      transient: false,
    });
  });
});

describe("openPr: the branch has moved on, and a PR that cannot be named", () => {
  it("counts a branch that moved past the push as nothing yet, not as a refusal", async () => {
    ghAnswers = [list()];
    tools.openDraftPr.mockResolvedValueOnce({ text: MC_PUSH_FIRST, isError: true });
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: true,
      prNumber: null,
      tipMoved: true,
    });
  });

  it("names a PR whose URL it was not given from the open PRs opened since the run began", async () => {
    ghAnswers = [
      list(),
      list(
        { number: 5, createdAt: "2026-10-20T09:00:00Z" },
        { number: 31, createdAt: "2026-10-21T10:30:00Z" },
      ),
    ];
    tools.openDraftPr.mockResolvedValueOnce({ text: "A PR is already open: (no URL given)" });
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: true,
      prNumber: 31,
    });
    expect(ghCalls[1]).toEqual([
      "pr",
      "list",
      "--repo=o/mc",
      `--head=${BRANCH}`,
      "--state=open",
      "--json=number,createdAt,closingIssuesReferences,body",
    ]);
  });

  it("does not name an earlier run's PR", async () => {
    ghAnswers = [list(), list({ number: 5, createdAt: "2026-10-20T09:00:00Z" })];
    tools.openDraftPr.mockResolvedValueOnce({ text: "A PR is already open: (no URL given)" });
    expect(await createPublisher(deps()).openPr(run(), TICKET, "n")).toEqual({
      ok: true,
      prNumber: null,
    });
  });
});

describe("cleanLog", () => {
  const esc = String.fromCharCode(27);
  const bel = String.fromCharCode(7);

  const c1 = String.fromCharCode;

  it("strips C1 controls", () => {
    expect(cleanLog(`a${c1(0x80)}b${c1(0x85)}c${c1(0x8a)}d`)).toBe("abcd");
  });

  it("strips CSI sequences whatever their parameter bytes: colon-separated, private, 8-bit", () => {
    expect(cleanLog(`${esc}[38:5:196mred${esc}[0m`)).toBe("red");
    expect(cleanLog(`${esc}[>0cx${esc}[?25lx${esc}[1;2 qx`)).toBe("xxx");
    expect(cleanLog(`${c1(0x9b)}31mred${c1(0x9b)}0m`)).toBe("red");
  });

  it("strips single-character escapes: Fp, Fe and Fs", () => {
    expect(cleanLog(`a${esc}=b${esc}7c${esc}Md${esc}De${esc}cf`)).toBe("abcdef");
  });

  it("strips device-control, start-of-string, privacy and application strings whole", () => {
    expect(cleanLog(`a${esc}P1$r0m${esc}\\b`)).toBe("ab");
    expect(cleanLog(`a${esc}Xsos payload\nmore${esc}\\b`)).toBe("ab");
    expect(cleanLog(`a${esc}^pm payload${esc}\\b`)).toBe("ab");
    expect(cleanLog(`a${esc}_apc payload${esc}\\b`)).toBe("ab");
    expect(cleanLog(`a${c1(0x90)}8-bit dcs${c1(0x9c)}b${c1(0x9d)}0;title${c1(0x9c)}c`)).toBe("abc");
  });

  it("strips operating-system commands whole, ST- and BEL-terminated", () => {
    const link = `${esc}]8;;https://example.com/x${esc}\\text${esc}]8;;${esc}\\`;
    expect(cleanLog(link)).toBe("text");
    expect(cleanLog(`${esc}]0;window title${bel}after`)).toBe("after");
  });

  it("strips charset sequences", () => {
    expect(cleanLog(`${esc}(Bplain${esc})0${esc}#8${esc}%G`)).toBe("plain");
  });

  it("keeps newlines, tabs and ordinary text", () => {
    expect(cleanLog("a\tb\nc é 日本")).toBe("a\tb\nc é 日本");
  });
});

describe("rerunFailed", () => {
  const listed =
    (...r: { databaseId: number; name: string; conclusion: string }[]) =>
    () => ({
      code: 0,
      stdout: JSON.stringify(r.map((x) => ({ status: "completed", ...x }))),
    });

  it("re-runs the failed jobs of each failed run, argv only", async () => {
    ghAnswers = [
      listed(
        { databaseId: 11, name: "test", conclusion: "failure" },
        { databaseId: 12, name: "lint", conclusion: "success" },
      ),
      () => ({ code: 0, stdout: "" }),
    ];
    const out = await createPublisher(deps()).rerunFailed("o/mc", SHA);
    expect(out).toEqual([{ id: 11, name: "test" }]);
    expect(ghCalls[1]).toEqual(["run", "rerun", "--repo=o/mc", "11", "--failed"]);
    expect(ghCalls).toHaveLength(2);
  });

  it("re-runs a run whose jobs were cancelled or timed out, like a failed one", async () => {
    ghAnswers = [
      listed(
        { databaseId: 11, name: "server", conclusion: "cancelled" },
        { databaseId: 12, name: "web", conclusion: "timed_out" },
        { databaseId: 13, name: "lint", conclusion: "success" },
      ),
      () => ({ code: 0, stdout: "" }),
      () => ({ code: 0, stdout: "" }),
    ];
    const out = await createPublisher(deps()).rerunFailed("o/mc", SHA);
    expect(out).toEqual([
      { id: 11, name: "server" },
      { id: 12, name: "web" },
    ]);
  });

  it("re-runs nothing when no run failed, was cancelled or timed out", async () => {
    ghAnswers = [listed({ databaseId: 13, name: "lint", conclusion: "success" })];
    expect(await createPublisher(deps()).rerunFailed("o/mc", SHA)).toEqual([]);
    expect(ghCalls).toHaveLength(1);
  });

  it("answers running, and re-runs nothing, while a listed run has not completed", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "test", conclusion: "failure", status: "completed" },
          { databaseId: 12, name: "lint", conclusion: "", status: "in_progress" },
        ]),
      }),
    ];
    expect(await createPublisher(deps()).rerunFailed("o/mc", SHA)).toBe("running");
    expect(ghCalls).toHaveLength(1);
  });

  it("answers null when gh refuses and nothing was re-run, or the sha is not a commit", async () => {
    ghAnswers = [
      listed({ databaseId: 11, name: "test", conclusion: "failure" }),
      () => ({ code: 1, stdout: "" }),
    ];
    expect(await createPublisher(deps()).rerunFailed("o/mc", SHA)).toBeNull();
    expect(await createPublisher(deps()).rerunFailed("o/mc", "--bad")).toBeNull();
  });
});

describe("ciExcerpt", () => {
  const runs =
    (...r: { databaseId: number; name: string; conclusion: string }[]) =>
    () => ({
      code: 0,
      stdout: JSON.stringify(r),
    });

  it("reads the last lines of each failed run's log, cleaned and prefixed with the run's name", async () => {
    const log = `${Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")}\n`;
    ghAnswers = [
      runs(
        { databaseId: 11, name: "test", conclusion: "failure" },
        { databaseId: 12, name: "lint", conclusion: "success" },
      ),
      () => ({ code: 0, stdout: log }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    const lines = out.split("\n");
    expect(lines[0]).toBe("test:");
    expect(lines).toHaveLength(1 + CI_EXCERPT_LINES);
    expect(lines.at(-1)).toBe("line 199");
    expect(lines[1]).toBe(`line ${200 - CI_EXCERPT_LINES}`);
    expect(ghCalls[0]).toEqual([
      "run",
      "list",
      "--repo=o/mc",
      `--commit=${SHA}`,
      "--json=databaseId,name,conclusion,status,attempt",
    ]);
    expect(ghCalls[1]).toEqual(["run", "view", "--repo=o/mc", "11", "--log-failed"]);
  });

  it("reads the failed earlier attempt while a re-run is going, and names the attempt", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "test", conclusion: "", status: "in_progress", attempt: 2 },
          { databaseId: 12, name: "lint", conclusion: "success", status: "completed", attempt: 1 },
        ]),
      }),
      () => ({ code: 0, stdout: JSON.stringify({ jobs: [] }) }),
      () => ({ code: 0, stdout: JSON.stringify({ conclusion: "failure" }) }),
      () => ({ code: 0, stdout: "boom\n" }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(out).toBe("test (attempt 1, which failed; a re-run is going):\nboom");
    expect(ghCalls[2]).toEqual([
      "run",
      "view",
      "--repo=o/mc",
      "11",
      "--attempt=1",
      "--json=conclusion",
    ]);
    expect(ghCalls[3]).toEqual(["run", "view", "--repo=o/mc", "11", "--attempt=1", "--log-failed"]);
  });

  it("says no failed run when a re-run started from a successful attempt", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "test", conclusion: "", status: "in_progress", attempt: 2 },
        ]),
      }),
      () => ({ code: 0, stdout: JSON.stringify({ jobs: [] }) }),
      () => ({ code: 0, stdout: JSON.stringify({ conclusion: "success" }) }),
    ];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(NO_FAILED_RUN);
    expect(ghCalls.some((c) => c.includes("--log-failed"))).toBe(false);
  });

  it("reads the failed attempt before a cancelled re-run", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          {
            databaseId: 11,
            name: "test",
            conclusion: "cancelled",
            status: "completed",
            attempt: 2,
          },
        ]),
      }),
      () => ({ code: 0, stdout: JSON.stringify({ conclusion: "failure" }) }),
      () => ({ code: 0, stdout: "boom\n" }),
    ];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(
      "test (attempt 1, which failed; its re-run was cancelled):\nboom",
    );
    expect(ghCalls[2]).toEqual(["run", "view", "--repo=o/mc", "11", "--attempt=1", "--log-failed"]);
  });

  it("does not read the jobs of a run that is only queued", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "test", conclusion: "", status: "queued", attempt: 1 },
        ]),
      }),
    ];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(NO_FAILED_RUN);
    expect(ghCalls).toHaveLength(1);
  });

  it("puts a job name's line breaks on one line, and says when a job's log could not be read", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "CI", conclusion: "", status: "in_progress", attempt: 1 },
        ]),
      }),
      () => ({
        code: 0,
        stdout: JSON.stringify({
          jobs: [
            { databaseId: 501, name: "server\n(1)", status: "completed", conclusion: "failure" },
            { databaseId: 502, name: "web", status: "completed", conclusion: "failure" },
          ],
        }),
      }),
      () => ({ code: 0, stdout: " FAIL  s.test.ts > t\nAssertionError: expected 1 to be 2\n" }),
      () => ({ code: 1, stdout: "" }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(out).toContain("[server (1)");
    expect(out).toContain("the log of job web could not be read");
  });

  it("names a running run's only failed job when its log could not be read", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "CI", conclusion: "", status: "in_progress", attempt: 1 },
        ]),
      }),
      () => ({
        code: 0,
        stdout: JSON.stringify({
          jobs: [{ databaseId: 501, name: "web", status: "completed", conclusion: "failure" }],
        }),
      }),
      () => ({ code: 1, stdout: "" }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(out).toContain("the log of job web could not be read");
  });

  it("names the attempt of a completed failed run and reads that attempt", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "test", conclusion: "failure", status: "completed", attempt: 2 },
        ]),
      }),
      () => ({ code: 0, stdout: "boom\n" }),
    ];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe("test (attempt 2):\nboom");
    expect(ghCalls[1]).toEqual(["run", "view", "--repo=o/mc", "11", "--attempt=2", "--log-failed"]);
  });

  it("says no failed run for a first attempt that is still running with no failed job", async () => {
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "test", conclusion: "", status: "in_progress", attempt: 1 },
        ]),
      }),
      () => ({
        code: 0,
        stdout: JSON.stringify({ jobs: [{ databaseId: 5, name: "a", status: "in_progress" }] }),
      }),
    ];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(NO_FAILED_RUN);
  });

  it("reads the failed job of a re-run's current attempt, not the attempt it re-runs", async () => {
    const log = (name: string) =>
      [
        `2026-11-20T01:50:08.0000000Z  FAIL  s.test.ts > ${name}`,
        "2026-11-20T01:50:08.0000001Z AssertionError: expected 1 to be 2",
        "2026-11-20T01:50:08.0000002Z  ❯ test/s.test.ts:12:5",
      ].join("\n");
    ghAnswers = [
      () => ({
        code: 0,
        stdout: JSON.stringify([
          { databaseId: 11, name: "CI", conclusion: "", status: "in_progress", attempt: 2 },
        ]),
      }),
      () => ({
        code: 0,
        stdout: JSON.stringify({
          jobs: [
            { databaseId: 501, name: "server (1)", status: "completed", conclusion: "failure" },
            { databaseId: 502, name: "server (2)", status: "in_progress" },
          ],
        }),
      }),
      () => ({ code: 0, stdout: log("current") }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(out.startsWith("CI (attempt 2, still running):\n")).toBe(true);
    expect(out).toContain("FAIL  s.test.ts > current");
    expect(out).toContain("AssertionError: expected 1 to be 2");
    expect(out).toContain("❯ test/s.test.ts:12:5");
    expect(ghCalls.some((c) => c.includes("--attempt=1"))).toBe(false);
  });

  describe("a saved server-process shard log", () => {
    // gh run view 44654955207 --log-failed, as gh printed it: job, step and timestamp prefixes, colours
    const logFailed = readFileSync(
      join(import.meta.dirname, "fixtures", "ci-shard-1of4.log"),
      "utf8",
    );
    const JOB = "server-process (1)";
    // a job's own log (the jobs API): no job or step columns
    const raw = logFailed
      .split("\n")
      .filter((l) => l.startsWith(`${JOB}\t`))
      .map((l) => l.split("\t").slice(2).join("\t"))
      .join("\n");
    const holdsFailure = (out: string) => {
      expect(out).toMatch(
        /FAIL .*apps\/server\/test\/supervisor-restart\.test\.ts > Codex restart > a second hub restart does not take a Codex run back twice \(#1912\)/,
      );
      expect(out).toContain("AssertionError: expected [] to have a length of 1 but got +0");
      expect(out).toContain("❯ apps/server/test/supervisor-restart.test.ts:2172:74");
      expect(out).not.toContain("\x1b");
    };

    it("names the FAIL test, its assertion and its source line from a completed run", async () => {
      ghAnswers = [
        runs({ databaseId: 11, name: "CI", conclusion: "failure" }),
        () => ({ code: 0, stdout: logFailed }),
      ];
      const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
      holdsFailure(out);
      expect(out).toContain(`[${JOB}]`);
    });

    it("gives the same lines while other jobs of the run are still going", async () => {
      ghAnswers = [
        () => ({
          code: 0,
          stdout: JSON.stringify([
            { databaseId: 11, name: "CI", conclusion: "", status: "in_progress", attempt: 1 },
          ]),
        }),
        () => ({
          code: 0,
          stdout: JSON.stringify({
            jobs: [
              { databaseId: 501, name: JOB, status: "completed", conclusion: "failure" },
              { databaseId: 502, name: "server-process (2)", status: "in_progress" },
              { databaseId: 503, name: "lint", status: "completed", conclusion: "success" },
            ],
          }),
        }),
        () => ({ code: 0, stdout: raw }),
      ];
      const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
      holdsFailure(out);
      expect(out.startsWith("CI (attempt 1, still running):\n")).toBe(true);
      expect(out).toContain(`[${JOB}]`);
      expect(ghCalls[1]).toEqual(["run", "view", "--repo=o/mc", "11", "--json=jobs"]);
      expect(ghCalls[2]).toEqual(["api", "repos/o/mc/actions/jobs/501/logs"]);
      expect(ghCalls).toHaveLength(3);
    });
  });

  it("strips colour codes and control characters, and caps the size", async () => {
    const esc = String.fromCharCode(27);
    const bell = String.fromCharCode(7);
    expect(cleanLog(`${esc}[31mred${esc}[0m${bell}\r\nok\ttab`)).toBe("red\nok\ttab");
    const big = `${"x".repeat(100)}\n`.repeat(200);
    ghAnswers = [
      runs({ databaseId: 11, name: "test", conclusion: "failure" }),
      () => ({ code: 0, stdout: big }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
    expect(out.startsWith("test:\n")).toBe(true);
  });

  it("counts bytes, headers and separators against the cap, and skips a header with no room", async () => {
    const wide = `${"日本語".repeat(40)}\n`.repeat(80);
    ghAnswers = [
      runs(
        { databaseId: 1, name: "test", conclusion: "failure" },
        { databaseId: 2, name: "lint", conclusion: "failure" },
        { databaseId: 3, name: "build", conclusion: "failure" },
      ),
      () => ({ code: 0, stdout: wide }),
      () => ({ code: 0, stdout: wide }),
      () => ({ code: 0, stdout: wide }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
    // the first run takes nearly everything; no later header stands with nothing under it
    for (const section of out.split("\n\n")) {
      expect(section).toMatch(/^[a-z]+:\n\S/);
    }
    // each run left gets an equal part of what is left: a first run with a huge log cannot take
    // the second run's room, and the whole stays inside the cap
    ghCalls = [];
    ghAnswers = [
      runs(
        { databaseId: 1, name: "test", conclusion: "failure" },
        { databaseId: 2, name: "x".repeat(CI_EXCERPT_MAX), conclusion: "failure" },
      ),
      () => ({ code: 0, stdout: "y".repeat(CI_EXCERPT_MAX * 2) }),
      () => ({ code: 0, stdout: "z".repeat(CI_EXCERPT_MAX * 2) }),
    ];
    const full = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(Buffer.byteLength(full)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
    expect(ghCalls.filter((c) => c[1] === "view")).toHaveLength(2);
    const [one, two] = full.split("\n\n");
    expect(Buffer.byteLength(one ?? "")).toBeLessThanOrEqual(CI_EXCERPT_MAX / 2);
    expect(two).toContain("z");
  });

  it("fills the budget exactly across sections when the first does not use it all", async () => {
    // 80 lines of 200 bytes for the second run; the first run's 20 bytes come off the budget
    const long = `${"z".repeat(199)}\n`.repeat(80);
    ghAnswers = [
      runs(
        { databaseId: 1, name: "a", conclusion: "failure" },
        { databaseId: 2, name: "b", conclusion: "failure" },
      ),
      () => ({ code: 0, stdout: "first run log\n" }),
      () => ({ code: 0, stdout: long }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    const [first, second] = out.split("\n\n");
    expect(first).toBe("a:\nfirst run log");
    expect(second?.startsWith("b:\n")).toBe(true);
    expect(Buffer.byteLength(out)).toBe(CI_EXCERPT_MAX);
  });

  it("does not call an empty log a missing run", async () => {
    ghAnswers = [
      runs({ databaseId: 1, name: "a", conclusion: "failure" }),
      () => ({ code: 0, stdout: "\n\n" }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(out).toBe(EMPTY_LOG);
    expect(out).not.toBe(NO_FAILED_RUN);
  });

  it("says so when no Actions run failed, and when gh fails", async () => {
    ghAnswers = [runs({ databaseId: 1, name: "t", conclusion: "success" })];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(NO_FAILED_RUN);
    expect(NO_FAILED_RUN).toBe("(no failed Actions run to read)");
    ghAnswers = [() => ({ code: 1, stdout: "" })];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(CI_LOG_UNREADABLE);
    ghAnswers = [() => ({ code: 0, stdout: "not json" })];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(CI_LOG_UNREADABLE);
    ghAnswers = [
      runs({ databaseId: 1, name: "t", conclusion: "failure" }),
      () => ({ code: 1, stdout: "" }),
    ];
    expect(await createPublisher(deps()).ciExcerpt("o/mc", SHA)).toBe(CI_LOG_UNREADABLE);
    expect(CI_LOG_UNREADABLE).toBe("(the CI log could not be read)");
  });

  /** The log a failed web-core job prints, in vitest's order: stderr, `×` lines, then the failures. */
  const vitestLog = (n: number, job = "web-core") => {
    const line = (text: string) => `${job}\tRun vitest\t2026-11-05T04:59:02.0350000Z ${text}`;
    const names = Array.from(
      { length: n },
      (_, i) => `test/pages/page-${i}.test.ts > page ${i} > ${"shows the thing ".repeat(5)}${i}`,
    );
    return {
      names,
      log: [
        ...Array.from({ length: 6000 }, (_, i) => line(` ✓ test/ok${i}.test.ts (3 tests) 12ms`)),
        line("stderr | test/pages/page-0.test.ts"),
        ...Array.from({ length: 15 }, (_, i) => line(`Error: noise ${i}`)),
        ...Array.from({ length: 20 }, (_, i) => line(` × test/x${i}.test.ts > x ${i}  4ms`)),
        ...names.flatMap((name, i) => [
          line(` FAIL  ${name}`),
          line(`AssertionError: expected ${i} to be ${i + 1}`),
          line(" ❯ test/pages/page.test.ts:12:5"),
          line("     12|   expect(a).toBe(b)"),
        ]),
        line(" Test Files  1 failed (1)"),
        ...Array.from({ length: 3000 }, (_, i) => line(` ✓ later${i}.test.ts 1ms`)),
      ].join("\n"),
    };
  };
  const seatText = (excerpt: string) =>
    fillLoopText(CI_FAILED_TEXT, { sha7: SHA.slice(0, 7) }) + excerpt;

  it("holds every FAIL name and its error line of a web-core-sized log, ahead of noise and passing lines", async () => {
    const { names, log } = vitestLog(25);
    ghAnswers = [
      runs({ databaseId: 1, name: "CI", conclusion: "failure" }),
      () => ({
        code: 0,
        stdout: `${log}\ncheck\tVerify\tZ Error: Process completed with exit code 1.`,
      }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    const seen = seatText(out);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
    names.forEach((name, i) => {
      expect(seen).toContain(`FAIL  ${name}`);
      expect(seen).toContain(`AssertionError: expected ${i} to be ${i + 1}`);
    });
    expect(seen).not.toContain("exit code 1");
    const lastFail = seen.lastIndexOf("FAIL  ");
    expect(lastFail).toBeLessThan(seen.indexOf("Error: noise"));
    expect(lastFail).toBeLessThan(seen.indexOf("✓"));
    expect(seen).not.toContain("× test/x");
  });

  it("keeps the failing lines of every job ahead of any job's passing lines", async () => {
    const job = (name: string, n: number) => [
      `${name}\tRun\t2026-11-05T04:59:02.0Z  FAIL  ${name}.test.ts > case ${n}`,
      `${name}\tRun\t2026-11-05T04:59:02.0Z AssertionError: ${name} expected ${n}`,
      ...Array.from(
        { length: 12 },
        (_, i) => `${name}\tRun\t2026-11-05T04:59:02.0Z  ✓ ${name} ok ${i}`,
      ),
    ];
    const log = [...job("web-core", 1), ...job("server (1)", 2), ...job("server (2)", 3)].join(
      "\n",
    );
    ghAnswers = [
      runs({ databaseId: 1, name: "CI", conclusion: "failure" }),
      () => ({ code: 0, stdout: log }),
    ];
    const seen = seatText(await createPublisher(deps()).ciExcerpt("o/mc", SHA));
    for (const n of [
      "web-core.test.ts > case 1",
      "server (1).test.ts > case 2",
      "server (2).test.ts > case 3",
    ])
      expect(seen).toContain(n);
    expect(seen).toContain("AssertionError: server (2) expected 3");
    expect(seen.lastIndexOf("FAIL")).toBeLessThan(seen.indexOf("✓"));
  });

  it("keeps a typed error line under its FAIL name", async () => {
    const log = [
      "web-core\tRun\t2026-11-05T04:59:02.0Z  FAIL  a.test.ts > x",
      "web-core\tRun\t2026-11-05T04:59:02.0Z TypeError: boom",
      ...Array.from({ length: 20 }, (_, i) => `web-core\tRun\t2026-11-05T04:59:02.0Z  other ${i}`),
    ].join("\n");
    ghAnswers = [
      runs({ databaseId: 1, name: "CI", conclusion: "failure" }),
      () => ({ code: 0, stdout: log }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(out).toContain("FAIL  a.test.ts > x\nTypeError: boom");
  });

  it("puts the real job's lines ahead of the summary job's when several failed", async () => {
    const log = [
      "web-core\tRun\t2026-11-05T04:59:02.0Z  FAIL  a.test.ts > it works",
      "web-core\tRun\t2026-11-05T04:59:02.0Z AssertionError: expected 1 to be 2",
      'check\tVerify\t2026-11-05T04:59:03.0Z test "failure" = success',
      "check\tVerify\t2026-11-05T04:59:03.0Z Error: needs failed",
      "check\tVerify\t2026-11-05T04:59:03.0Z Error: Process completed with exit code 1.",
    ].join("\n");
    ghAnswers = [
      runs({ databaseId: 1, name: "CI", conclusion: "failure" }),
      () => ({ code: 0, stdout: log }),
    ];
    const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
    expect(out).toBe(
      "CI:\n[web-core]\nFAIL  a.test.ts > it works\nAssertionError: expected 1 to be 2",
    );
  });

  describe("ranking a failed log", () => {
    const L = (text: string, job = "web-core") => `${job}\tRun\t2026-11-05T04:59:02.0Z ${text}`;
    const excerpt = async (lines: string[]) => {
      ghAnswers = [
        runs({ databaseId: 1, name: "CI", conclusion: "failure" }),
        () => ({ code: 0, stdout: lines.join("\n") }),
      ];
      return createPublisher(deps()).ciExcerpt("o/mc", SHA);
    };

    describe("a vitest job log", () => {
      const J = "server-process (2)";
      const E = "\x1b[";
      const LJ = (t: string) => `${J}\tRun tests\t2026-11-10T10:00:00.0000000Z ${t}`;
      const passing = (n: number, tag: string) =>
        Array.from({ length: n }, (_, i) =>
          LJ(
            `${E}32m ✓${E}39m |server-process| apps/server/test/${tag}${i}.test.ts > ok ${E}2m12ms${E}22m`,
          ),
        );

      it("shows the failing test's name, assertion and source line from the Failed Tests block", async () => {
        const out = await excerpt([
          ...passing(300, "a"),
          LJ(
            `${E}31m⎯⎯⎯⎯⎯⎯⎯${E}39m${E}1m${E}41m Failed Tests 1 ${E}49m${E}22m${E}31m⎯⎯⎯⎯⎯⎯⎯${E}39m`,
          ),
          LJ(""),
          LJ(
            `${E}41m${E}1m FAIL ${E}22m${E}49m ${E}2m|server-process|${E}22m apps/server/test/supervisor-review.test.ts${E}2m > ${E}22mstartReview${E}2m > ${E}22ma PR that changes package.json`,
          ),
          LJ(
            `${E}31m${E}1mAssertionError${E}22m: expected undefined to be 'mc#42' ${E}90m// Object.is equality${E}39m`,
          ),
          LJ(""),
          LJ("- Expected:"),
          LJ('"mc#42"'),
          LJ("+ Received:"),
          LJ("undefined"),
          LJ(""),
          LJ(` ${E}2m❯${E}22m apps/server/test/supervisor-review.test.ts:1550:30`),
          LJ(` ${E}2m❯${E}22m node_modules/vitest/dist/runner.js:10:5`),
          ...passing(100, "b"),
          LJ(" Test Files  1 failed | 20 passed (21)"),
        ]);
        expect(out).toContain(
          "FAIL  |server-process| apps/server/test/supervisor-review.test.ts > startReview > a PR that changes package.json",
        );
        expect(out).toContain("AssertionError: expected undefined to be 'mc#42'");
        expect(out).toContain("❯ apps/server/test/supervisor-review.test.ts:1550:30");
        expect(out).not.toContain("runner.js");
        expect(out).not.toContain("\x1b");
        expect(out).not.toContain("2026-11-10T");
        expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
      });

      it("keeps a source line that names the test's function", async () => {
        const out = await excerpt([
          ...passing(10, "a"),
          LJ(" FAIL  |server-process| apps/server/test/s.test.ts > t"),
          LJ("AssertionError: expected 1 to be 2"),
          LJ(" ❯ startReview apps/server/test/s.test.ts:20:7"),
          ...passing(100, "b"),
        ]);
        expect(out).toContain(
          "AssertionError: expected 1 to be 2\n❯ startReview apps/server/test/s.test.ts:20:7",
        );
      });

      it("does not give a failure a source line from a later Unhandled Errors block", async () => {
        const out = await excerpt([
          LJ(" FAIL  |server-process| apps/server/test/s.test.ts > t"),
          LJ("AssertionError: expected 1 to be 2"),
          LJ("⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯"),
          LJ("Error: boom"),
          LJ(" ❯ apps/server/src/other.ts:5:1"),
          ...passing(100, "b"),
        ]);
        expect(out).toContain("FAIL  |server-process| apps/server/test/s.test.ts > t");
        expect(out).not.toContain("other.ts");
      });

      it("leaves the runner's exit line out of a log with no failure", async () => {
        const out = await excerpt([
          ...passing(5, "a"),
          LJ("##[error]Process completed with exit code 1."),
        ]);
        expect(out).toContain("a4.test.ts > ok");
        expect(out).not.toContain("Process completed");
      });

      it("is the log's last lines when the log has no failure summary", async () => {
        const out = await excerpt([...passing(300, "a"), LJ(" Test Files  21 passed (21)")]);
        expect(out).toContain("a299.test.ts > ok");
        expect(out).toContain("Test Files  21 passed (21)");
        expect(out).not.toContain("a0.test.ts");
      });
    });

    it("keeps an error line under each FAIL name, even when the words repeat", async () => {
      const out = await excerpt(
        [1, 2, 3].flatMap((i) => [
          L(` FAIL  a.test.ts > t${i}`),
          L("AssertionError: expected true to be false"),
        ]),
      );
      expect(out.match(/AssertionError/g)).toHaveLength(3);
    });

    it("keeps one job's console output from pushing out another job's FAIL names", async () => {
      const out = await excerpt([
        L(" FAIL  a.test.ts > one"),
        L("AssertionError: expected 1 to be 2"),
        L(" FAIL  a.test.ts > two"),
        L("AssertionError: expected 2 to be 3"),
        L("stderr | a.test.ts"),
        ...Array.from({ length: 300 }, (_, i) => L(`Warning: ${"w".repeat(100)} ${i}`)),
        L(" FAIL  s.test.ts > only one", "server (1)"),
        L("AssertionError: expected 3 to be 4", "server (1)"),
      ]);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
      expect(out).toContain("FAIL  s.test.ts > only one");
      expect(out.indexOf("only one")).toBeLessThan(out.indexOf("Warning:"));
    });

    it("says how many failing lines it left out, and keeps each job's first failure", async () => {
      const out = await excerpt([
        ...Array.from({ length: 60 }, (_, i) => [
          L(` FAIL  test/pages/page-${i}.test.ts > ${"shows the thing ".repeat(6)}${i}`),
          L(`AssertionError: expected ${i} to be ${i + 1}`),
        ]).flat(),
        L(" FAIL  s.test.ts > only one", "server (1)"),
        L("AssertionError: expected x to be y", "server (1)"),
      ]);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
      expect(out).toContain("only one");
      expect(out).toMatch(/\[\d+ more failing lines in web-core not shown; inspect the CI log\.\]/);
      expect(out).not.toMatch(/more failing lines in server/);
      // cut at a line end: every FAIL name has its assertion line
      expect(out.match(/FAIL/g)?.length).toBe(out.match(/AssertionError/g)?.length);
    });

    it("keeps the paths and rules of Biome diagnostics with their × lines", async () => {
      const out = await excerpt(
        [
          "apps/server/src/zz.ts:2:34 lint/suspicious/noDoubleEquals  FIXABLE  ━━━━━━━━━━━━━",
          "  × Using == may be unsafe if you are relying on type coercion.",
          "  i Unsafe fix: Use ===.",
          ...Array.from({ length: 30 }, (_, i) => `  line ${i}`),
        ].map((t) => L(t, "validate")),
      );
      expect(out).toContain(
        "apps/server/src/zz.ts:2:34 lint/suspicious/noDoubleEquals  FIXABLE  ━━━━━━━━━━━━━\n× Using == may be unsafe",
      );
    });

    it("drops × lines when the job has a FAIL line, and keeps them when it has none", async () => {
      const withFail = await excerpt([L(" × test/x.test.ts > x 4ms"), L(" FAIL  a.test.ts > t")]);
      expect(withFail).not.toContain("× test/x");
      const without = await excerpt([L(" × test/x.test.ts > x 4ms"), L(" ✓ ok")]);
      expect(without).toContain("× test/x.test.ts > x");
    });

    it("does not rank a console block's Error: line, inside the FAIL window, as a cause", async () => {
      const out = await excerpt([
        L(" FAIL  a.test.ts > t"),
        L("stderr | a.test.ts"),
        L("Error: console noise"),
        L("AssertionError: expected 1 to be 2"),
        L(" FAIL  b.test.ts > u"),
        L("AssertionError: expected 2 to be 3"),
      ]);
      expect(out.indexOf("FAIL  b.test.ts")).toBeLessThan(out.indexOf("Error: console noise"));
    });

    it("puts type errors ahead of passing lines, jobs with more failures first, and caps at 100 lines", async () => {
      const out = await excerpt([
        ...Array.from({ length: 30 }, (_, i) => L(` ok ${i}`, "typecheck")),
        L("src/a.ts(1,2): error TS2345: bad", "typecheck"),
        L(" FAIL  a.test.ts > t", "few"),
        ...Array.from({ length: 150 }, (_, i) => L(`src/b${i}.ts(1,2): error TS2322: bad`, "many")),
      ]);
      expect(out.indexOf("error TS2345")).toBeLessThan(out.indexOf("ok 29"));
      expect(out.indexOf("[many]")).toBeLessThan(out.indexOf("[typecheck]"));
      expect(out.match(/error TS2322/g)).toHaveLength(100);
      expect(out).toContain("[50 more failing lines in many not shown; inspect the CI log.]");
    });
    it("ranks only a line that starts with FAIL, never a passing test or code line that says it", async () => {
      const out = await excerpt([
        ...Array.from({ length: 120 }, (_, i) =>
          L(` ✓ a${i}.test.ts > shows the FAILED badge 1ms`),
        ),
        L(" FAIL  b.test.ts > real"),
        L("AssertionError: real"),
        L('  9| it("shows the FAILED badge", () => {'),
      ]);
      expect(out).toContain("FAIL  b.test.ts > real");
      expect(out).toContain("AssertionError: real");
      expect(out.indexOf("FAIL  b.test.ts")).toBeLessThan(out.indexOf("✓"));
      const marks = await excerpt([L(" ✓ a > FAIL badge 1ms"), L(" × b.test.ts > b 3ms")]);
      expect(marks).toContain("× b.test.ts > b");
    });

    it("never goes past its room, down to a few bytes, with notices to count", () => {
      const lines = [
        ...Array.from({ length: 60 }, (_, i) => [
          L(` FAIL  test/page-${i}.test.ts > ${"shows the thing ".repeat(6)}${i}`),
          L(`AssertionError: expected ${i} to be ${i + 1}`),
        ]).flat(),
        ...[1, 2, 3, 4].flatMap((n) => [
          L(` FAIL  s${n}.test.ts > one`, `server (${n})`),
          L("AssertionError: no", `server (${n})`),
        ]),
      ].join("\n");
      for (const room of [10, 60, 100, 200, 333, 1000, 4000, 8192]) {
        expect(Buffer.byteLength(ciLogBody(lines, room))).toBeLessThanOrEqual(room);
      }
      for (let room = 150; room < 700; room += 7) {
        expect(Buffer.byteLength(ciLogBody(lines, room))).toBeLessThanOrEqual(room);
      }
    });

    it("stays inside the cap across two failed runs, the second with four failing jobs", async () => {
      const first = Array.from({ length: 60 }, (_, i) => [
        L(` FAIL  test/page-${i}.test.ts > ${"shows the thing ".repeat(6)}${i}`),
        L(`AssertionError: expected ${i} to be ${i + 1}`),
      ])
        .flat()
        .join("\n");
      const second = [1, 2, 3, 4]
        .flatMap((n) => [
          L(` FAIL  s${n}.test.ts > one`, `server (${n})`),
          L("AssertionError: no", `server (${n})`),
        ])
        .join("\n");
      ghAnswers = [
        runs(
          { databaseId: 1, name: "a", conclusion: "failure" },
          { databaseId: 2, name: "b", conclusion: "failure" },
        ),
        () => ({ code: 0, stdout: first }),
        () => ({ code: 0, stdout: second }),
      ];
      const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
    });

    it("gives a later run's failures room ahead of an earlier run's console output", async () => {
      const first = [
        L(" FAIL  a.test.ts > first run failure"),
        L("AssertionError: first"),
        L("stderr | a.test.ts"),
        ...Array.from({ length: 300 }, (_, i) => L(`Warning: ${"w".repeat(100)} ${i}`)),
      ].join("\n");
      const second = [
        L(" FAIL  s.test.ts > second run failure", "server (1)"),
        L("AssertionError: second", "server (1)"),
      ].join("\n");
      ghAnswers = [
        runs(
          { databaseId: 1, name: "a", conclusion: "failure" },
          { databaseId: 2, name: "b", conclusion: "failure" },
        ),
        () => ({ code: 0, stdout: first }),
        () => ({ code: 0, stdout: second }),
      ];
      const out = await createPublisher(deps()).ciExcerpt("o/mc", SHA);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(CI_EXCERPT_MAX);
      expect(out).toContain("FAIL  s.test.ts > second run failure");
      expect(out).toContain("AssertionError: second");
    });

    it("reads a huge console log in well under a second per hundred thousand lines", () => {
      const lines = [
        L(" FAIL  a.test.ts > t"),
        L("AssertionError: x"),
        L("stderr | a"),
        ...Array.from({ length: 150_000 }, (_, i) => L(`console line number ${i} of the run`)),
      ].join("\n");
      const at = Date.now();
      const out = ciLogBody(lines, CI_EXCERPT_MAX);
      expect(Date.now() - at).toBeLessThan(5000);
      expect(out).toContain("FAIL  a.test.ts > t");
    });

    it("keeps a source line up to 60 lines under its FAIL line, and not past that", () => {
      const body = (gap: number) =>
        ciLogBody(
          [
            L(" FAIL  a.test.ts > t"),
            ...Array.from({ length: gap }, (_, i) => L(`- diff line ${i}`)),
            L("❯ test/a.test.ts:12:5"),
            // more than the job's last lines, so a line left out of the failure is not shown
            ...Array.from({ length: 20 }, (_, i) => L(`after ${i}`)),
          ].join("\n"),
          CI_EXCERPT_MAX,
        );
      expect(body(59)).toContain("❯ test/a.test.ts:12:5");
      expect(body(61)).not.toContain("❯ test/a.test.ts:12:5");
    });

    it("names the failing test and its error when the log keeps vitest's colour codes", async () => {
      // GitHub's failed-job log writes the escape byte as the two characters `^[`
      const colour = (codes: string) => `^[[${codes}m`;
      const out = await excerpt([
        L(`${colour("31")}×${colour("39")} a > adds ${colour("2")}5ms${colour("22")}`),
        L(`  ${colour("31")}→ expected 2 to be 3${colour("39")}`),
        ...Array.from({ length: 5 }, (_, i) => L(`unrelated output ${i}`)),
        L(
          `${colour("41")}${colour("1")} FAIL ${colour("22")}${colour("49")} test/a.test.ts${colour("2")} > ${colour("22")}a${colour("2")} > ${colour("22")}adds`,
        ),
        L(
          `${colour("31")}${colour("1")}AssertionError${colour("22")}: expected 2 to be 3${colour("39")}`,
        ),
        ...Array.from({ length: 40 }, (_, i) => L(`after ${i}`)),
      ]);
      expect(out).toContain("FAIL  test/a.test.ts > a > adds");
      expect(out).toContain("× a > adds 5ms");
      expect(out).toContain("AssertionError: expected 2 to be 3");
      expect(out).not.toContain("^[");
    });

    it("finds a FAIL line behind real escape bytes, without cleanLog first", () => {
      const esc = String.fromCharCode(27);
      const out = ciLogBody(
        [
          L(`${esc}[41m${esc}[1m FAIL ${esc}[22m${esc}[49m test/a.test.ts > t`),
          L(`${esc}[31mAssertionError: boom${esc}[39m`),
          ...Array.from({ length: 40 }, (_, i) => L(`after ${i}`)),
        ].join("\n"),
        CI_EXCERPT_MAX,
      );
      expect(out).toContain("FAIL  test/a.test.ts > t");
      expect(out).toContain("AssertionError: boom");
    });

    it("prints a FAIL name once and does not attach a later error to it", async () => {
      const out = await excerpt([
        L(" FAIL  a.test.ts > t"),
        L("AssertionError: first"),
        L(" FAIL  a.test.ts > t"),
        L("AssertionError: later"),
      ]);
      expect(out.match(/FAIL/g)).toHaveLength(1);
      expect(out.indexOf("later")).toBeGreaterThan(out.indexOf("[web-core: console]"));
    });

    it("tails the real job's lines, not the summary job's, when no line ranks as failing", async () => {
      const out = await excerpt([
        ...Array.from({ length: 200 }, (_, i) => L(`build step ${i}`, "validate")),
        L('test "failure" = success', "check"),
        ...Array.from({ length: 4 }, (_, i) => L(`check line ${i}`, "check")),
      ]);
      expect(out).toContain("build step 120");
      expect(out).toContain("build step 199");
      expect(out).not.toContain('test "failure"');
    });

    it("prints a repeated type error once", async () => {
      const out = await excerpt([
        L("src/a.ts(1,2): error TS2345: bad", "typecheck"),
        L("src/a.ts(1,2): error TS2345: bad", "typecheck"),
      ]);
      expect(out.match(/error TS2345/g)).toHaveLength(1);
    });

    it("caps × lines at 100, counts the rest, and puts them ahead of console output", async () => {
      const out = await excerpt([
        L("stderr | a"),
        L("console first"),
        ...Array.from({ length: 150 }, (_, i) => L(` × test/x${i}.test.ts > x 4ms`)),
      ]);
      expect(out.match(/× test\/x/g)).toHaveLength(100);
      expect(out).toContain("[50 more failing lines in web-core not shown; inspect the CI log.]");
      expect(out.indexOf("× test/x")).toBeLessThan(out.indexOf("console first"));
    });

    it("lists each failing Playwright test with up to 10 lines of its error", async () => {
      const spec = (n: number, file: string, title: string) => [
        L(`  ${n}) [chromium] › e2e/${file}:12:5 › ${title} ─────────────────`, "studio"),
        L("    Error: expect(locator).toBeVisible() failed", "studio"),
        ...Array.from({ length: 12 }, (_, i) => L(`    error detail ${n}.${i}`, "studio")),
      ];
      const out = await excerpt([
        L("Running 40 tests using 2 workers", "studio"),
        ...spec(1, "board.spec.ts", "shows the board"),
        ...spec(2, "seats.spec.ts", "opens a seat"),
        L("  2 failed", "studio"),
        L("    [chromium] › e2e/board.spec.ts:12:5 › shows the board", "studio"),
        L("  38 passed (1.2m)", "studio"),
      ]);
      expect(out).toContain("1) [chromium] › e2e/board.spec.ts:12:5 › shows the board");
      expect(out).toContain("2) [chromium] › e2e/seats.spec.ts:12:5 › opens a seat");
      expect(out).toContain("Error: expect(locator).toBeVisible() failed");
      // the header and 10 lines of error under it, no more (the rest may show in the job's last lines)
      const failures = out.slice(0, out.indexOf("[studio: last lines]"));
      expect(failures).toContain("error detail 2.8");
      expect(failures).not.toContain("error detail 2.9");
      expect(failures).not.toContain("2 failed");
    });

    it("does not treat Playwright's final summary as a test error", async () => {
      const out = await excerpt([
        L("  1) [chromium] › e2e/board.spec.ts:12:5 › shows the board ─────────────────", "studio"),
        L("    Error: expect(locator).toBeVisible() failed", "studio"),
        L("      at e2e/board.spec.ts:14:27", "studio"),
        L("  1 failed", "studio"),
        L("    [chromium] › e2e/board.spec.ts:12:5 › shows the board", "studio"),
        L("  39 passed (1.2m)", "studio"),
      ]);
      const failures = out.slice(0, out.indexOf("[studio: last lines]"));
      expect(failures).toContain("Error: expect(locator).toBeVisible() failed");
      expect(failures).toContain("at e2e/board.spec.ts:14:27");
      expect(failures).not.toContain("1 failed");
      expect(failures).not.toContain("\n[chromium] › e2e/board.spec.ts:12:5 › shows the board");
      expect(failures).not.toContain("39 passed");
    });

    it("lists each failing vitest × test with the error lines under it", async () => {
      const out = await excerpt([
        L(" ❯ test/a.test.ts (3 tests | 2 failed) 12ms"),
        L("   × a > adds 5ms"),
        L("     → expected 1 to be 2 // Object.is equality"),
        L("   ✓ a > keeps 1ms"),
        L("   × a > subtracts 3ms"),
        L("     → expected 3 to be 4 // Object.is equality"),
        ...Array.from({ length: 20 }, (_, i) => L(`tail line ${i}`)),
      ]);
      expect(out).toContain("× a > adds 5ms\n→ expected 1 to be 2 // Object.is equality");
      expect(out).toContain("× a > subtracts 3ms\n→ expected 3 to be 4 // Object.is equality");
    });

    it("keeps each vitest × test with its FAIL detail when the log prints both", async () => {
      const out = await excerpt([
        L(" ❯ test/a.test.ts (3 tests | 2 failed) 12ms"),
        L("   × a > adds 5ms"),
        L("     → expected 1 to be 2 // Object.is equality"),
        L("   ✓ a > keeps 1ms"),
        L("   × a > subtracts 3ms"),
        L("     → expected 3 to be 4 // Object.is equality"),
        L(" Failed Tests 2"),
        L(" FAIL  test/a.test.ts > a > adds"),
        L("AssertionError: expected 1 to be 2 // Object.is equality"),
        L(" ❯ test/a.test.ts:4:15"),
        L(" FAIL  test/a.test.ts > a > subtracts"),
        L("AssertionError: expected 3 to be 4 // Object.is equality"),
        L(" ❯ test/a.test.ts:8:15"),
        L(" Test Files  1 failed (1)"),
      ]);
      // each test once: its × line and → error, then its FAIL block with the source line
      expect(out).toContain(
        "× a > adds 5ms\n→ expected 1 to be 2 // Object.is equality\nFAIL  test/a.test.ts > a > adds\nAssertionError: expected 1 to be 2 // Object.is equality\n❯ test/a.test.ts:4:15",
      );
      expect(out).toContain(
        "× a > subtracts 3ms\n→ expected 3 to be 4 // Object.is equality\nFAIL  test/a.test.ts > a > subtracts",
      );
      expect(out.match(/× a > adds/g)).toHaveLength(1);
      expect(out.match(/FAIL {2}test\/a\.test\.ts > a > adds/g)).toHaveLength(1);
    });
  });

  it("asks for a 16 MiB log buffer", async () => {
    const seen: (number | undefined)[] = [];
    const spy: GhRunner = async (args, opts) => {
      seen.push(opts.maxBuffer);
      return args[1] === "list"
        ? {
            code: 0,
            stdout: JSON.stringify([{ databaseId: 1, name: "t", conclusion: "failure" }]),
            stderr: "",
          }
        : { code: 0, stdout: "x", stderr: "" };
    };
    await createPublisher(deps({ gh: spy })).ciExcerpt("o/mc", SHA);
    expect(seen).toEqual([undefined, 16 * 1024 * 1024]);
  });
});

describe("rerunRuling and rerunState", () => {
  type R = { databaseId: number; conclusion: string; attempt: number; status?: string };
  const runs =
    (...r: R[]) =>
    () => ({ code: 0, stdout: JSON.stringify(r) });

  it("re-runs only the failed runs, and returns each one's attempt from before", async () => {
    ghAnswers = [
      runs(
        { databaseId: 11, conclusion: "failure", attempt: 1 },
        { databaseId: 12, conclusion: "success", attempt: 1 },
        { databaseId: 13, conclusion: "timed_out", attempt: 2 },
      ),
      () => ({ code: 0, stdout: "" }),
      () => ({ code: 0, stdout: "" }),
    ];
    const r = await createPublisher(deps()).rerunRuling("o/mc", SHA);
    expect(r).toEqual({
      ok: true,
      runs: [
        { id: 11, attempt: 1 },
        { id: 13, attempt: 2 },
      ],
    });
    expect(ghCalls[0]).toEqual([
      "run",
      "list",
      "--repo=o/mc",
      `--commit=${SHA}`,
      "--json=databaseId,conclusion,attempt",
    ]);
    expect(ghCalls.slice(1)).toEqual([
      ["run", "rerun", "--repo=o/mc", "11", "--failed"],
      ["run", "rerun", "--repo=o/mc", "13", "--failed"],
    ]);
  });

  it("re-runs a cancelled run, and reads an un-re-run cancelled run as still failed", async () => {
    ghAnswers = [
      runs({ databaseId: 11, conclusion: "cancelled", attempt: 1 }),
      () => ({ code: 0, stdout: "" }),
    ];
    expect(await createPublisher(deps()).rerunRuling("o/mc", SHA)).toEqual({
      ok: true,
      runs: [{ id: 11, attempt: 1 }],
    });
    expect(ghCalls[1]).toEqual(["run", "rerun", "--repo=o/mc", "11", "--failed"]);
    ghAnswers = [
      runs(
        { databaseId: 11, conclusion: "success", attempt: 2, status: "completed" },
        { databaseId: 13, conclusion: "cancelled", attempt: 1, status: "completed" },
      ),
    ];
    expect(await createPublisher(deps()).rerunState("o/mc", SHA, [{ id: 11, attempt: 1 }])).toEqual(
      { ok: true, outcome: "failed" },
    );
  });

  it("returns the runs already re-run when a later rerun fails, so the caller records them", async () => {
    ghAnswers = [
      runs(
        { databaseId: 11, conclusion: "failure", attempt: 1 },
        { databaseId: 13, conclusion: "failure", attempt: 1 },
      ),
      () => ({ code: 0, stdout: "" }),
      () => ({ code: 1, stdout: "", stderr: "boom" }),
    ];
    expect(await createPublisher(deps()).rerunRuling("o/mc", SHA)).toEqual({
      ok: true,
      runs: [{ id: 11, attempt: 1 }],
    });
    // a first rerun that fails is still a refusal
    ghAnswers = [
      runs({ databaseId: 11, conclusion: "failure", attempt: 1 }),
      () => ({ code: 1, stdout: "", stderr: "boom" }),
    ];
    expect(await createPublisher(deps()).rerunRuling("o/mc", SHA)).toMatchObject({ ok: false });
  });

  it("is failed when a failed run was not re-run, though the re-run runs passed", async () => {
    ghAnswers = [
      runs(
        { databaseId: 11, conclusion: "success", attempt: 2, status: "completed" },
        { databaseId: 13, conclusion: "failure", attempt: 1, status: "completed" },
      ),
    ];
    expect(await createPublisher(deps()).rerunState("o/mc", SHA, [{ id: 11, attempt: 1 }])).toEqual(
      { ok: true, outcome: "failed" },
    );
  });

  it("refuses when no run failed, and when gh cannot list", async () => {
    ghAnswers = [runs({ databaseId: 12, conclusion: "success", attempt: 1 })];
    expect(await createPublisher(deps()).rerunRuling("o/mc", SHA)).toMatchObject({
      ok: false,
      text: NO_FAILED_RUN,
    });
    ghAnswers = [() => ({ code: 1, stdout: "", stderr: "boom" })];
    expect(await createPublisher(deps()).rerunRuling("o/mc", SHA)).toMatchObject({
      ok: false,
      transient: true,
    });
    expect(ghCalls).toHaveLength(2);
  });

  it("keeps a 1000-character CI refusal whole", async () => {
    const stderr = "x".repeat(1000);
    ghAnswers = [() => ({ code: 1, stdout: "", stderr })];
    expect(await createPublisher(deps()).rerunRuling("o/mc", SHA)).toEqual({
      ok: false,
      text: `gh run list failed: ${stderr}`,
      transient: true,
    });
  });

  it("reads a re-run as pending until its attempt is higher and it is completed", async () => {
    const saved = [{ id: 11, attempt: 1 }];
    const state = async (...r: R[]) => {
      ghAnswers = [runs(...r)];
      return createPublisher(deps()).rerunState("o/mc", SHA, saved);
    };
    expect(
      await state({ databaseId: 11, conclusion: "failure", attempt: 1, status: "completed" }),
    ).toEqual({
      ok: true,
      outcome: "pending",
    });
    expect(
      await state({ databaseId: 11, conclusion: "", attempt: 2, status: "in_progress" }),
    ).toEqual({
      ok: true,
      outcome: "pending",
    });
    expect(
      await state({ databaseId: 11, conclusion: "success", attempt: 2, status: "completed" }),
    ).toEqual({
      ok: true,
      outcome: "passed",
    });
    expect(
      await state({ databaseId: 11, conclusion: "failure", attempt: 2, status: "completed" }),
    ).toEqual({
      ok: true,
      outcome: "failed",
    });
    expect(ghCalls[0]).toEqual([
      "run",
      "list",
      "--repo=o/mc",
      `--commit=${SHA}`,
      "--json=databaseId,status,conclusion,attempt",
    ]);
  });

  it("is failed if any run failed, and a run that cannot be found is a transient refusal", async () => {
    const saved = [
      { id: 11, attempt: 1 },
      { id: 13, attempt: 1 },
    ];
    ghAnswers = [
      runs(
        { databaseId: 11, conclusion: "skipped", attempt: 2, status: "completed" },
        { databaseId: 13, conclusion: "cancelled", attempt: 2, status: "completed" },
      ),
    ];
    expect(await createPublisher(deps()).rerunState("o/mc", SHA, saved)).toEqual({
      ok: true,
      outcome: "failed",
    });
    ghAnswers = [runs({ databaseId: 11, conclusion: "success", attempt: 2, status: "completed" })];
    expect(await createPublisher(deps()).rerunState("o/mc", SHA, saved)).toMatchObject({
      ok: false,
      transient: true,
    });
  });
});

describe("gh maxBuffer", () => {
  const emit = ["-e", "process.stdout.write('x'.repeat(2_000_000))"];

  it("keeps the 1 MiB default and takes a larger one", async () => {
    const g = createGh(process.execPath);
    expect((await g(emit, { cwd: dir })).code).toBeNull();
    const big = await g(emit, { cwd: dir, maxBuffer: 4 * 1024 * 1024 });
    expect(big.code).toBe(0);
    expect(big.stdout).toHaveLength(2_000_000);
  });
});

describe("reviewPr", () => {
  it("reads authoritative immutable PR inputs independently of SQLite", async () => {
    ghAnswers.push(() => ({
      code: 0,
      stdout: JSON.stringify({
        state: "MERGED",
        headRefOid: SHA,
        baseRefOid: BASE,
        mergeCommit: { oid: BASE },
      }),
    }));
    expect(await createPublisher(deps()).reviewPr(run(), 12)).toEqual({
      state: "merged",
      headSha: SHA,
      baseSha: BASE,
      mergeCommitSha: BASE,
    });
    expect(ghCalls[0]).toContain("state,headRefOid,baseRefOid,mergeCommit");
  });
});

describe("hardRuleTouches", () => {
  beforeEach(() => {
    mkdirSync(join(dir, "clone", ".git"), { recursive: true });
  });

  it("reads NUL-delimited away diff statuses, keeping deletions from renames", async () => {
    const calls: string[][] = [];
    const git = (async (_cwd: string, args: string[]) => {
      calls.push(args);
      return args[0] === "merge-base"
        ? `${BASE}\n`
        : "D\0src/old.test.ts\0A\0src/new.test.ts\0M\0docs/with space.md\0";
    }) as never;
    expect(await createPublisher(deps({ git })).awayDiff(run(), SHA)).toEqual({
      base: BASE,
      changes: [
        { status: "D", path: "src/old.test.ts" },
        { status: "A", path: "src/new.test.ts" },
        { status: "M", path: "docs/with space.md" },
      ],
    });
    expect(calls[1]).toEqual(["diff", "--name-status", "-z", "--no-renames", BASE, SHA, "--"]);
  });

  it("an unreadable diff never establishes away safety", async () => {
    const git = (async () => {
      throw new Error("unreadable");
    }) as never;
    expect(await createPublisher(deps({ git })).awayDiff(run(), SHA)).toBeNull();
    expect(await createPublisher(deps({ git })).awayDiff(run(), "--bad-sha")).toBeNull();
  });

  it("lists the paths between origin's default branch and the sha that match a hard rule", async () => {
    const calls: string[][] = [];
    const git = (async (_cwd: string, args: string[]) => {
      calls.push(args);
      return args[0] === "merge-base"
        ? `${BASE}\n`
        : ".github/workflows/ci.yml\0apps/web/a.ts\0CLAUDE.md\0loops/x/y.sh\0";
    }) as never;
    const paths = await createPublisher(deps({ git })).hardRuleTouches(run(), SHA, [
      ".github/**",
      "CLAUDE.md",
      "loops/**",
    ]);
    expect(paths).toEqual([".github/workflows/ci.yml", "CLAUDE.md", "loops/x/y.sh"]);
    expect(calls).toEqual([
      ["rev-parse", "-q", "--verify", `${SHA}^{commit}`],
      ["merge-base", "refs/remotes/origin/HEAD", SHA],
      ["diff", "--name-only", "-z", "--no-renames", BASE, SHA, "--"],
    ]);
  });

  it("reconstructs a merged head diff from the immutable merge first parent", async () => {
    const calls: string[][] = [];
    const git = (async (_cwd: string, args: string[]) => {
      calls.push(args);
      return args[0] === "merge-base" ? BASE : "CLAUDE.md\0";
    }) as never;
    const publisher = createPublisher(deps({ git }));
    expect(await publisher.hardRuleTouches(run(), SHA, ["CLAUDE.md"], BASE)).toEqual(["CLAUDE.md"]);
    expect(calls).toEqual([
      ["rev-parse", "-q", "--verify", `${SHA}^{commit}`],
      ["rev-parse", "-q", "--verify", `${BASE}^{commit}`],
      ["merge-base", `${BASE}^1`, SHA],
      ["diff", "--name-only", "-z", "--no-renames", BASE, SHA, "--"],
    ]);
  });

  it("uses a persisted immutable base even when origin already contains the head", async () => {
    const calls: string[][] = [];
    const git = (async (_cwd: string, args: string[]) => {
      calls.push(args);
      return args[0] === "merge-base" ? BASE : "CLAUDE.md\0";
    }) as never;
    expect(
      await createPublisher(deps({ git })).hardRuleTouches(
        run(),
        SHA,
        ["CLAUDE.md"],
        undefined,
        BASE,
      ),
    ).toEqual(["CLAUDE.md"]);
    expect(calls).toEqual([
      ["rev-parse", "-q", "--verify", `${SHA}^{commit}`],
      ["rev-parse", "-q", "--verify", `${BASE}^{commit}`],
      ["merge-base", BASE, SHA],
      ["diff", "--name-only", "-z", "--no-renames", BASE, SHA, "--"],
    ]);
  });

  it.each(["base", "head", "merge"])(
    "fetches a missing immutable %s in the diff clone",
    async (missing) => {
      const available = new Set(
        [SHA, BASE].filter((sha) => sha !== (missing === "head" ? SHA : BASE)),
      );
      const calls: string[][] = [];
      const git = (async (_cwd: string, args: string[]) => {
        calls.push(args);
        if (args[0] === "rev-parse") {
          if (!available.has(args[3].replace("^{commit}", "")))
            throw Object.assign(new Error("missing"), { code: 1 });
          return SHA;
        }
        if (args[0] === "fetch") {
          available.add(args[3]);
          return "";
        }
        if (args[0] === "merge-base") {
          if (!available.has(SHA) || !available.has(BASE)) throw new Error("missing diff input");
          return BASE;
        }
        return "CLAUDE.md\0";
      }) as never;
      expect(
        await createPublisher(deps({ git })).hardRuleTouches(
          run(),
          SHA,
          ["CLAUDE.md"],
          missing === "merge" ? BASE : undefined,
          BASE,
        ),
      ).toEqual(["CLAUDE.md"]);
      expect(calls).toContainEqual([
        "fetch",
        "--no-tags",
        "origin",
        missing === "head" ? SHA : BASE,
      ]);
    },
  );

  it("reads nothing for a sha that is not a sha, or with no rules", async () => {
    const git = (async () => {
      throw new Error("git was not expected");
    }) as never;
    const p = createPublisher(deps({ git }));
    expect(await p.hardRuleTouches(run(), "--upload-pack=x", ["a/**"])).toEqual([]);
    expect(await p.hardRuleTouches(run(), SHA, [])).toEqual([]);
  });
});

describe("a moved file keeps its old path (real git)", () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  let clone: string;
  let sha: string;

  beforeEach(() => {
    const origin = join(dir, "origin.git");
    clone = join(dir, "clone");
    mkdirSync(clone, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    git(clone, "init", "-q", "-b", "main");
    git(clone, "config", "user.name", "t");
    git(clone, "config", "user.email", "t@example.com");
    // a user gitconfig that turns rename detection on
    git(clone, "config", "diff.renames", "true");
    git(clone, "remote", "add", "origin", origin);
    mkdirSync(join(clone, "apps/server/src/engine"), { recursive: true });
    mkdirSync(join(clone, "apps/web"), { recursive: true });
    const body = (n: string) => `${n}\n`.repeat(40);
    writeFileSync(join(clone, "CLAUDE.md"), body("rules"));
    writeFileSync(join(clone, "apps/server/src/engine/x.ts"), body("engine"));
    writeFileSync(join(clone, "apps/web/a.ts"), body("web"));
    git(clone, "add", "-A");
    git(clone, "commit", "-q", "-m", "base");
    git(clone, "push", "-q", "origin", "main");
    git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(clone, "checkout", "-q", "-b", BRANCH);
  });

  const commitHead = (): string => {
    git(clone, "commit", "-q", "-m", "move");
    return git(clone, "rev-parse", "HEAD");
  };

  it("hardRuleTouches reports a hard-rule file moved to a path no rule covers", async () => {
    mkdirSync(join(clone, "docs"));
    git(clone, "mv", "CLAUDE.md", "docs/moved.md");
    git(clone, "mv", "apps/server/src/engine/x.ts", "docs/x.ts");
    sha = commitHead();
    const paths = await createPublisher(deps()).hardRuleTouches(run(), sha, [
      "CLAUDE.md",
      "apps/server/src/engine/**",
    ]);
    expect(paths.sort()).toEqual(["CLAUDE.md", "apps/server/src/engine/x.ts"]);
  });

  it("gateFacts reports the old path of a file moved into the seat's area as a stray", async () => {
    git(clone, "mv", "apps/web/a.ts", "apps/server/a.ts");
    sha = commitHead();
    git(clone, "push", "-q", "origin", BRANCH);
    const c = config();
    const seat = c.crew?.sessions[0]?.seats[0];
    if (seat !== undefined) seat.area = ["apps/server/**"];
    store.upsertRun(run());
    const g = await createPublisher(deps({ config: c })).gateFacts(run(), sha);
    expect(g).toMatchObject({ ok: true });
    expect(g.ok ? g.facts.strays : []).toEqual(["apps/web/a.ts"]);
  });
});

describe("postMinorFindings", () => {
  const VIEW_OK = JSON.stringify({ headRefName: BRANCH, state: "OPEN" });
  const R = run({ loop: { prNumber: 12 } as never });
  let posted: string | null;

  const minor = (summary: string, line = 3) => ({
    severity: "Minor" as const,
    file: "a.ts",
    line,
    summary,
    scenario: "w",
    fix: "f",
  });
  /** Records a review of the run with `findings`; returns what postMinorFindings takes. */
  const review = (findings: ReturnType<typeof minor>[]) => {
    const id = store.requestReview({
      authorRunId: R.id,
      repoId: "mc",
      seatId: "retro",
      prNumber: 12,
      sha: SHA,
      epoch: 0,
      attempt: 1,
      round: 1,
      at: START,
    });
    if (id === null) throw new Error("no review");
    store.setReviewState(id, ["queued"], "running", { at: START, runId: "rr" });
    store.recordFindings(id, "rr", {
      verdict: { spec: "pass", quality: "pass" },
      summary: "ok",
      findings,
      at: START,
    });
    return { id, sha: SHA, retro: "RETRO" };
  };
  const answer = (view = VIEW_OK, editCode = 0) => {
    posted = null;
    ghAnswers = [
      () => ({ code: 0, stdout: view }),
      (args) => {
        const file = args.find((a) => a.startsWith("--body-file="))?.slice("--body-file=".length);
        if (file !== undefined) posted = readFileSync(file, "utf8");
        return { code: editCode, stdout: "" };
      },
    ];
  };
  const bodyFiles = () => {
    const crew = join(dir, "crew");
    return existsSync(crew) ? readdirSync(crew).filter((f) => f.startsWith("pr-")) : [];
  };

  it("publishes negated parent-completion prose without changing the retained native report", async () => {
    store.upsertRun(R);
    const rv = review([]);
    const report: QaReport = {
      schemaVersion: 1,
      id: "c".repeat(64),
      repoId: "mc",
      github: "o/mc",
      prNumber: 12,
      headSha: SHA,
      prTitle: "Sample change",
      prUrl: "https://github.com/o/mc/pull/12",
      branch: BRANCH,
      source: "native",
      reviewer: { id: "retro", label: "RETRO" },
      reviewedAt: START,
      registeredAt: START,
      nativeReviewId: rv.id,
      nativeRunId: "rr",
      verdict: { spec: "pass", quality: "pass" },
      summary: "Checked the bounded continuation.",
      worksWell: ["This does not close #933."],
      coverage: [{ check: "scope", result: "pass", note: "This does not fix #933." }],
      findings: [],
      resolutions: [],
      tests: [],
      limitations: ["This cannot resolve #933."],
      followUps: [{ text: "This never closes #933.", disposition: "pending" }],
      visual: { applicability: "not_applicable", reason: "Backend only.", pairs: [] },
      ci: { observedAt: START, headSha: SHA, source: "github", checks: [] },
      completeness: { state: "complete", missing: [] },
      permalink: `/qa?repo=mc&pr=12&report=${"c".repeat(64)}`,
    };
    expect(store.putQaReport(report)).toBe(true);
    answer();
    expect(await createPublisher(deps()).postMinorFindings(R, rv)).toEqual({ ok: true });
    expect(posted).toContain("does not close issue 933");
    expect(posted).toContain("does not fix issue 933");
    expect(posted).toContain("cannot resolve issue 933");
    expect(posted).toContain("never closes issue 933");
    expect(posted).toContain(`/api/qa-reports/${report.id}/markdown`);
    expect(store.qaReportForReview(rv.id)).toEqual(report);
  });

  beforeEach(() => {
    store.upsertRun(R);
    store.addEvidence(R.id, "Changed it.", START);
  });

  it("rewrites the body with the minors, before the closing line", async () => {
    const rv = review([minor("first"), minor("second", 0)]);
    answer();
    const r = await createPublisher(deps()).postMinorFindings(R, rv);
    expect(r).toEqual({ ok: true });
    expect(ghCalls.map((c) => c.slice(0, 3))).toEqual([
      ["pr", "view", "12"],
      ["pr", "edit", "12"],
    ]);
    const at = (s: string) => (posted ?? "").indexOf(s);
    expect(at(MINOR_HEADING)).toBeGreaterThan(-1);
    expect(at(MINOR_HEADING)).toBeLessThan(at(minorIntro("RETRO", SHA)));
    expect(at(minorIntro("RETRO", SHA))).toBeLessThan(at("- `a.ts:3` — first"));
    expect(at("- `a.ts:3` — first")).toBeLessThan(at("- `a.ts` — second"));
    expect(at("- `a.ts` — second")).toBeLessThan(at("Closes #7."));
    expect(posted?.endsWith("Opened by GUIDO-1 (Mission Control).\n")).toBe(true);
  });

  it("withholds a line that would notify someone", async () => {
    const rv = review([minor("ping @octocat")]);
    answer();
    await createPublisher(deps()).postMinorFindings(R, rv);
    expect(posted).toContain(MINOR_WITHHELD);
    expect(posted).not.toContain("@octocat");
  });

  it("lists 20 and counts the rest", async () => {
    const rv = review(Array.from({ length: 21 }, (_, k) => minor(`m${k}`)));
    answer();
    await createPublisher(deps()).postMinorFindings(R, rv);
    const lines = (posted ?? "").split("\n");
    expect(lines.filter((l) => l.startsWith("- `a.ts:3`"))).toHaveLength(20);
    expect(lines).toContain(minorMoreLine(1));
  });

  it("builds the body from the latest note: a later Part of report ends the body Refs", async () => {
    store.addEvidence(R.id, "Part of #7: stage 2.", START + 1000);
    answer();
    await createPublisher(deps()).postMinorFindings(R, review([minor("first")]));
    expect(posted).toContain("- `a.ts:3` — first");
    expect(posted).not.toContain("Closes #7.");
    expect(posted?.match(/Refs #7\./g)).toHaveLength(1);
    expect(posted?.trimEnd().split("\n").at(-3)).toBe("Refs #7.");
  });

  it("drops the section when there are no minors", async () => {
    const rv = review([]);
    answer();
    await createPublisher(deps()).postMinorFindings(R, rv);
    expect(posted).not.toContain(MINOR_HEADING);
    expect(posted).toContain("Closes #7.");
  });

  it("swaps the minor section of a staged seat body and turns its older Part of line into one Refs line, last", async () => {
    answer(
      JSON.stringify({
        headRefName: BRANCH,
        state: "OPEN",
        body: `Seat rewrite.\n\n${MINOR_HEADING}\n\nold intro\n\n- \`a.ts\` — old\n\nPart of #7.\n\nOpened by GUIDO-1 (Mission Control).\n`,
      }),
    );
    await createPublisher(deps()).postMinorFindings(R, review([minor("first")]));
    expect(posted).toContain("- `a.ts:3` — first");
    expect(posted).not.toContain("old intro");
    expect(posted).not.toContain("Closes #7.");
    expect(posted).not.toContain("Part of #7.");
    expect(posted?.match(/Refs #7\./g)).toHaveLength(1);
    expect(posted?.trimEnd().split("\n").at(-3)).toBe("Refs #7.");
    expect(posted?.match(/Opened by/g)).toHaveLength(1);
  });

  it("keeps a body the seat rewrote with pr_body, and swaps only the hub's section", async () => {
    const seat = JSON.stringify({
      headRefName: BRANCH,
      state: "OPEN",
      body: `Seat rewrite.\n\n${MINOR_HEADING}\n\nold intro\n\n- \`a.ts\` — old\n\nCloses #7.\n\nOpened by GUIDO-1 (Mission Control).\n`,
    });
    answer(seat);
    expect(await createPublisher(deps()).postMinorFindings(R, review([minor("first")]))).toEqual({
      ok: true,
    });
    expect(posted).toContain("Seat rewrite.");
    expect(posted).toContain("- `a.ts:3` — first");
    expect(posted).not.toContain("old intro");
    expect(posted).not.toContain("Changed it.");
    expect(posted?.match(/Closes #7\./g)).toHaveLength(1);
    expect(posted?.match(/Opened by/g)).toHaveLength(1);
    expect(posted?.indexOf("Seat rewrite.")).toBeLessThan(posted?.indexOf(MINOR_HEADING) ?? 0);
  });

  it("replaces a seat body's added dependencies section from the current allowance", async () => {
    allowRunDependencies(
      store,
      R.id,
      ["package.json"],
      [{ name: "hyparquet", version: "1.33.2", licence: "MIT" }],
    );
    markDependenciesAdded(store, R.id, [{ name: "hyparquet", version: "1.33.2", licence: "MIT" }]);
    answer(
      JSON.stringify({
        headRefName: BRANCH,
        state: "OPEN",
        body: "Seat rewrite.\n\n## Added dependencies\n\n- `old-package` 1.0.0, licence ISC\n\nCloses #7.\n",
      }),
    );
    await createPublisher(deps()).postMinorFindings(R, review([minor("first")]));
    expect(posted).toContain("Seat rewrite.");
    expect(posted).toContain("- `hyparquet` 1.33.2, licence MIT");
    expect(posted).not.toContain("old-package");
    expect(posted?.match(/## Added dependencies/g)).toHaveLength(1);
  });

  it("gives a seat's body Refs, not Closes, once a later note says Part of", async () => {
    store.addEvidence(R.id, "Part of #7: stage 2.", START + 1000);
    answer(
      JSON.stringify({
        headRefName: BRANCH,
        state: "OPEN",
        body: `Seat rewrite.\n\nCloses #7.\n\nOpened by GUIDO-1 (Mission Control).\n`,
      }),
    );
    await createPublisher(deps()).postMinorFindings(R, review([minor("first")]));
    expect(posted).toContain("Seat rewrite.");
    expect(posted).not.toContain("Closes #7.");
    expect(posted?.match(/Refs #7\./g)).toHaveLength(1);
  });

  it("drops the hub's section from a seat's body when there are no minors", async () => {
    answer(
      JSON.stringify({
        headRefName: BRANCH,
        state: "OPEN",
        body: `Seat rewrite.\n\n${MINOR_HEADING}\n\n- x\n\nCloses #7.\n`,
      }),
    );
    await createPublisher(deps()).postMinorFindings(R, review([]));
    expect(posted).toContain("Seat rewrite.");
    expect(posted).not.toContain(MINOR_HEADING);
  });

  it("edits nothing that is not the run's open PR", async () => {
    const rv = review([minor("s")]);
    for (const view of [
      JSON.stringify({ headRefName: "other", state: "OPEN" }),
      JSON.stringify({ headRefName: BRANCH, state: "CLOSED" }),
    ]) {
      ghCalls = [];
      answer(view);
      const r = await createPublisher(deps()).postMinorFindings(R, rv);
      expect(r).toMatchObject({ ok: false, transient: false });
      expect(ghCalls.some((c) => c[1] === "edit")).toBe(false);
    }
  });

  it("is transient when gh fails, and leaves no body file", async () => {
    const rv = review([minor("s")]);
    answer(VIEW_OK, 1);
    const r = await createPublisher(deps()).postMinorFindings(R, rv);
    expect(r).toMatchObject({ ok: false, transient: true, text: MC_PR_EDIT_FAILED });
    expect(bodyFiles()).toEqual([]);
  });

  it("refuses a body with a secret, with one guard hit and no gh call", async () => {
    const r = await editRunPrBody(deps(), R.id, 12, `ghp_${"a".repeat(36)}`);
    expect(r).toEqual({ text: MC_PR_BODY_REFUSED, isError: true });
    expect(ghCalls).toEqual([]);
    expect(store.guardHits(0)).toHaveLength(1);
  });

  it("an unended run its seat no longer holds is still edited", async () => {
    answer();
    const r = await editRunPrBody(deps(), R.id, 12, "Hello.");
    expect(r).toEqual({ text: prEditedText(12) });
  });
});

describe("setEvidenceSection", () => {
  const R = run({ loop: { prNumber: 12 } as never });
  const VIEW_OK = JSON.stringify({ headRefName: BRANCH, state: "OPEN" });
  const BODY =
    "#7 — Fix\n\n## What changed\n\nDid it.\n\nCloses #7.\n\nOpened by GUIDO-1 (Mission Control).\n";
  let posted: string | null;

  /** gh answers: one fresh body/open-PR read, then the edit. */
  const answer = (body: string, editCode = 0) => {
    posted = null;
    ghAnswers = [
      () => ({ code: 0, stdout: JSON.stringify({ body, headRefName: BRANCH, state: "OPEN" }) }),
      (args) => {
        const file = args.find((a) => a.startsWith("--body-file="))?.slice("--body-file=".length);
        if (file !== undefined) posted = readFileSync(file, "utf8");
        return { code: editCode, stdout: "" };
      },
    ];
  };

  beforeEach(() => {
    store.upsertRun(R);
  });

  it("puts the section before the Closes line, keeping the rest and one Opened-by line", async () => {
    answer(BODY);
    const r = await createPublisher(deps()).setEvidenceSection(R, `${EVIDENCE_HEADING}\n\nlines`);
    expect(r).toEqual({ ok: true });
    expect(posted).toBe(
      `#7 — Fix\n\n## What changed\n\nDid it.\n\n${EVIDENCE_HEADING}\n\nlines\n\nCloses #7.\n\nOpened by GUIDO-1 (Mission Control).\n`,
    );
  });

  it("replaces an earlier section instead of adding a second", async () => {
    const withOld = BODY.replace("Closes #7.", `${EVIDENCE_HEADING}\n\nold\n\nCloses #7.`);
    answer(withOld);
    await createPublisher(deps()).setEvidenceSection(R, `${EVIDENCE_HEADING}\n\nnew`);
    expect(posted).toContain("new");
    expect(posted).not.toContain("old");
    expect((posted ?? "").split(EVIDENCE_HEADING)).toHaveLength(2);
  });

  it("edits nothing when the body already holds the section", async () => {
    const section = `${EVIDENCE_HEADING}\n\nsame`;
    answer(BODY.replace("Closes #7.", `${section}\n\nCloses #7.`));
    const r = await createPublisher(deps()).setEvidenceSection(R, section);
    expect(r).toEqual({ ok: true });
    expect(ghCalls.some((c) => c[1] === "edit")).toBe(false);
  });

  it("is transient when the PR cannot be read", async () => {
    ghAnswers = [() => ({ code: 1, stdout: "", stderr: "net" })];
    const r = await createPublisher(deps()).setEvidenceSection(R, `${EVIDENCE_HEADING}\n\nx`);
    expect(r).toMatchObject({ ok: false, transient: true });
  });

  it("is kept by the Minor-findings rewrite", async () => {
    const rv = (() => {
      const id = store.requestReview({
        authorRunId: R.id,
        repoId: "mc",
        seatId: "retro",
        prNumber: 12,
        sha: SHA,
        epoch: 0,
        attempt: 1,
        round: 1,
        at: START,
      });
      if (id === null) throw new Error("no review");
      store.setReviewState(id, ["queued"], "running", { at: START, runId: "rr" });
      store.recordFindings(id, "rr", {
        verdict: { spec: "pass", quality: "pass" },
        summary: "ok",
        findings: [
          { severity: "Minor", file: "a.ts", line: 3, summary: "first", scenario: "w", fix: "f" },
        ],
        at: START,
      });
      return { id, sha: SHA, retro: "RETRO" };
    })();
    store.addEvidence(R.id, "Changed it.", START);
    let sent: string | null = null;
    ghAnswers = [
      () => ({ code: 0, stdout: VIEW_OK }),
      (args) => {
        const file = args.find((a) => a.startsWith("--body-file="))?.slice("--body-file=".length);
        if (file !== undefined) sent = readFileSync(file, "utf8");
        return { code: 0, stdout: "" };
      },
    ];
    await createPublisher(
      deps({ prEvidenceSection: () => `${EVIDENCE_HEADING}\n\nkept lines` }),
    ).postMinorFindings(R, rv);
    expect(sent).toContain(MINOR_HEADING);
    expect(sent).toContain(`${EVIDENCE_HEADING}\n\nkept lines`);
    expect((sent as unknown as string).indexOf("kept lines")).toBeLessThan(
      (sent as unknown as string).indexOf("Closes #7."),
    );
  });
});

describe("setReviewStatus", () => {
  it("posts the status through gh api", async () => {
    ghAnswers = [() => ({ code: 0, stdout: "{}" })];
    const r = await createPublisher(deps()).setReviewStatus(
      run(),
      SHA,
      "success",
      "QA review passed",
    );
    expect(r).toEqual({ ok: true });
    expect(ghCalls).toEqual([
      [
        "api",
        `repos/o/mc/statuses/${SHA}`,
        "-f",
        "state=success",
        "-f",
        "context=mc/review",
        "-f",
        "description=QA review passed",
      ],
    ]);
  });

  it("a gh failure is transient", async () => {
    ghAnswers = [() => ({ code: 1, stdout: "" })];
    const r = await createPublisher(deps()).setReviewStatus(run(), SHA, "pending", "x");
    expect(r).toEqual({ ok: false, text: REVIEW_STATUS_FAILED, transient: true });
  });

  it("a gh failure carries gh's stderr, cleaned and cut", async () => {
    ghAnswers = [
      () => ({
        code: 1,
        stdout: "",
        stderr: `\u001b[31mHTTP 403: forbidden\u001b[0m\n${"x".repeat(STDERR_TEXT_MAX)}`,
      }),
    ];
    const r = await createPublisher(deps()).setReviewStatus(run(), SHA, "pending", "x");
    expect(r.ok).toBe(false);
    const text = r.ok ? "" : r.text;
    expect(text.startsWith(`${REVIEW_STATUS_FAILED}: HTTP 403: forbidden\n`)).toBe(true);
    expect(text).not.toContain("\u001b");
    expect(text.length).toBe(REVIEW_STATUS_FAILED.length + 2 + STDERR_TEXT_MAX);
  });

  it("cuts stderr by code points without splitting non-ASCII characters", async () => {
    ghAnswers = [() => ({ code: 1, stdout: "", stderr: "🚀".repeat(STDERR_TEXT_MAX + 1) })];
    const r = await createPublisher(deps()).setReviewStatus(run(), SHA, "pending", "x");
    expect(r).toEqual({
      ok: false,
      text: `${REVIEW_STATUS_FAILED}: ${"🚀".repeat(STDERR_TEXT_MAX)}`,
      transient: true,
    });
  });

  it("no repo or a bad sha: no call", async () => {
    const p = createPublisher(deps());
    const gone = await p.setReviewStatus(run({ repoId: "nope" }), SHA, "pending", "x");
    const bad = await p.setReviewStatus(run(), "--x", "pending", "x");
    const refused = { ok: false, text: REVIEW_STATUS_FAILED, transient: false };
    expect(gone).toEqual(refused);
    expect(bad).toEqual(refused);
    expect(ghCalls).toEqual([]);
  });
});

describe("merge steps", () => {
  const MAIN = "d".repeat(40);
  const OTHER = "e".repeat(40);
  /** The git call that asks whether the clone has main's tip (a gitAnswers key). */
  const HAVE_MAIN = `rev-parse -q --verify ${MAIN}^{commit}`;
  const R = run({ loop: { prNumber: 12 } as never });
  const MERGED_RUN = run({
    loop: { prNumber: 12, merging: { sha: SHA, done: ["merge"] } } as never,
  });
  const FORBIDDEN = ["--admin", "--squash", "--rebase", "--auto", "--delete-branch", "--force"];

  type GitAnswer = string | Error | ((args: string[]) => string);
  let gitCalls: string[][];
  let gitAnswers: Record<string, GitAnswer>;

  const git = (async (_cwd: string, args: string[]) => {
    gitCalls.push(args);
    const answer = gitAnswers[args.join(" ")] ?? gitAnswers[args[0] ?? ""];
    if (answer === undefined) throw new Error(`git ${args.join(" ")} was not expected`);
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(args) : answer;
  }) as never;
  const exit1 = Object.assign(new Error("exit 1"), { code: 1 });
  const lsRemote = (main = MAIN, branch: string | null = null) =>
    `ref: refs/heads/main\tHEAD\n${main}\tHEAD\n${branch === null ? "" : `${branch}\trefs/heads/${BRANCH}\n`}`;
  const publisher = (over: Partial<McToolsDeps> = {}) => createPublisher(deps({ git, ...over }));
  const view =
    (state: string, head = SHA, extra: Record<string, unknown> = {}) =>
    () => ({
      code: 0,
      stdout: JSON.stringify({
        state,
        headRefOid: head,
        baseRefName: "main",
        headRefName: BRANCH,
        isCrossRepository: false,
        ...extra,
      }),
    });
  const ok = () => ({ code: 0, stdout: "" });
  const pushed = (name: string) => gitCalls.some((a) => a[0] === name);

  beforeEach(() => {
    mkdirSync(join(dir, "clone", ".git"), { recursive: true });
    gitCalls = [];
    gitAnswers = {};
    store.upsertRun(R);
  });

  describe("gateFacts", () => {
    const withArea = () => {
      const c = config();
      const seat = c.crew?.sessions[0]?.seats[0];
      if (seat !== undefined) seat.area = ["src/**"];
      return publisher({ config: c });
    };
    const ANCESTOR = `merge-base --is-ancestor ${MAIN} ${SHA}`;

    it.each([false, true])(
      "checks the Mission Control block itself (changed: %s)",
      async (changed) => {
        const rules = "## Mission Control\n```yaml\nmc:\n  hard_rules: []\n```\n";
        gitAnswers = {
          "ls-remote": lsRemote(),
          [HAVE_MAIN]: "",
          [ANCESTOR]: "",
          "merge-base": BASE,
          "rev-list": "",
          "cat-file": "",
          diff: "CLAUDE.md\0",
          [`show ${BASE}:CLAUDE.md`]: `# Before\n${rules}`,
          [`show ${SHA}:CLAUDE.md`]: `# After\n${changed ? rules.replace("[]", "[src/**]") : rules}`,
        };
        expect(await withArea().gateFacts(R, SHA)).toMatchObject({
          ok: true,
          facts: { missionControlChanged: changed },
        });
      },
    );

    it.each([
      ["before fence", "## Mission Control\nChanged prose\n```yaml\nmc: {}\n```\n", true],
      ["after fence", "## Mission Control\n```yaml\nmc: {}\n```\nChanged prose\n", true],
      [
        "next heading",
        "## Mission Control\n```yaml\nmc: {}\n```\n## Other\nChanged prose\n",
        false,
      ],
    ])("compares the whole section: %s", async (_name, after, changed) => {
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": BASE,
        "rev-list": "",
        "cat-file": "",
        diff: "CLAUDE.md\0",
        [`show ${BASE}:CLAUDE.md`]: "## Mission Control\n```yaml\nmc: {}\n```\n",
        [`show ${SHA}:CLAUDE.md`]: after,
      };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({
        ok: true,
        facts: { missionControlChanged: changed },
      });
    });

    it.each([
      ["added prose", null, "# Repo\nJust prose\n", false],
      ["added block", null, "## Mission Control\n```yaml\nmc: {}\n```\n", true],
      ["deleted prose", "# Repo\nJust prose\n", null, false],
    ])("checks CLAUDE.md %s", async (_name, before, after, changed) => {
      const absent = Object.assign(new Error("path absent"), {
        code: 128,
        stderr: "fatal: path 'CLAUDE.md' does not exist in commit",
      });
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": BASE,
        "rev-list": "",
        diff: "CLAUDE.md\0",
        [`cat-file -e ${BASE}:CLAUDE.md`]: before === null ? absent : "",
        [`cat-file -e ${SHA}:CLAUDE.md`]: after === null ? absent : "",
        [`show ${BASE}:CLAUDE.md`]: before ?? new Error("must not read absent file"),
        [`show ${SHA}:CLAUDE.md`]: after ?? new Error("must not read absent file"),
      };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({
        ok: true,
        facts: { missionControlChanged: changed },
      });
      if (before === null) expect(gitCalls).not.toContainEqual(["show", `${BASE}:CLAUDE.md`]);
      if (after === null) expect(gitCalls).not.toContainEqual(["show", `${SHA}:CLAUDE.md`]);
    });

    it.each(["cat-file", "show"])("holds on other %s read errors", async (command) => {
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": BASE,
        "rev-list": "",
        diff: "CLAUDE.md\0",
        "cat-file": "",
        show: "# Just prose",
        [command]: Object.assign(new Error("object read failed"), { code: 128 }),
      };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({
        ok: true,
        facts: { missionControlChanged: true },
      });
    });

    it("reads main from origin, then the ancestry, the hub-only commits and the strays", async () => {
      store.addRunCommit({ runId: R.id, repoId: "mc", branch: BRANCH, sha: SHA, at: START });
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": `${BASE}\n`,
        "rev-list": `${SHA}\n`,
        diff: "src/a.ts\0docs/b.md\0package.json\0",
      };
      expect(await withArea().gateFacts(R, SHA)).toEqual({
        ok: true,
        facts: {
          mainSha: MAIN,
          containsMain: true,
          hubOnly: true,
          strays: ["docs/b.md", "package.json"],
          webChanged: false,
        },
      });
      expect(gitCalls).toContainEqual(["ls-remote", "--symref", "origin", "HEAD"]);
      expect(gitCalls).toContainEqual(["merge-base", "--is-ancestor", MAIN, SHA]);
      expect(gitCalls).toContainEqual(["rev-list", SHA, "--not", MAIN]);
      expect(gitCalls).toContainEqual([
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        BASE,
        SHA,
        "--",
      ]);
    });

    it("leaves a file this run holds a grant for out of the strays, so its PR is not parked at the gate", async () => {
      store.addRunCommit({ runId: R.id, repoId: "mc", branch: BRANCH, sha: SHA, at: START });
      setRunPathGrants(store, R.id, ["package.json"]);
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": `${BASE}\n`,
        "rev-list": `${SHA}\n`,
        diff: "src/a.ts\0docs/b.md\0package.json\0",
      };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({
        facts: { strays: ["docs/b.md"] },
      });
    });

    it("leaves the files of the run's dependency allowance out of the strays", async () => {
      store.addRunCommit({ runId: R.id, repoId: "mc", branch: BRANCH, sha: SHA, at: START });
      allowRunDependencies(
        store,
        R.id,
        ["package.json", "pnpm-lock.yaml"],
        [{ name: "hyparquet", version: "1.33.2", licence: "MIT" }],
      );
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": `${BASE}\n`,
        "rev-list": `${SHA}\n`,
        diff: "src/a.ts\0docs/b.md\0package.json\0pnpm-lock.yaml\0",
      };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({
        facts: { strays: ["docs/b.md"] },
      });
    });

    it("marks only HUD diffs for the design readiness gate", async () => {
      store.addRunCommit({ runId: R.id, repoId: "mc", branch: BRANCH, sha: SHA, at: START });
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": `${BASE}\n`,
        "rev-list": `${SHA}\n`,
        diff: "apps/web/src/pages/Overview.tsx\0",
      };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({
        ok: true,
        facts: { webChanged: true },
      });
    });

    describe("a second repo's web area", () => {
      const frontend = async (hubRepo: string | undefined, path: string) => {
        store.addRunCommit({ runId: R.id, repoId: "mc", branch: BRANCH, sha: SHA, at: START });
        gitAnswers = {
          "ls-remote": lsRemote(),
          [HAVE_MAIN]: "",
          [ANCESTOR]: "",
          "merge-base": `${BASE}\n`,
          "rev-list": `${SHA}\n`,
          diff: `${path}\0`,
        };
        const c = config();
        if (hubRepo !== undefined) c.hubRepo = hubRepo;
        const seat = c.crew?.sessions[0]?.seats[0];
        if (seat !== undefined) seat.area = ["frontend/**", "apps/**"];
        const rules = freezeRules({
          ...DEFAULT_REPO_RULES,
          areas: { "area:web": ["frontend/**"] },
        });
        return publisher({ config: c, rules: async () => rules }).gateFacts(R, SHA);
      };

      it("takes the repo's configured web globs as the web change", async () => {
        expect(await frontend("hub", "frontend/App.tsx")).toMatchObject({
          ok: true,
          facts: { webChanged: true },
        });
      });

      it("does not take apps/web as a web change on a repo that is not the hub's", async () => {
        expect(await frontend("hub", "apps/web/x.ts")).toMatchObject({
          ok: true,
          facts: { webChanged: false },
        });
      });
    });

    it("recomputes legacy cached facts to identify a HUD diff", async () => {
      store.addRunCommit({ runId: R.id, repoId: "mc", branch: BRANCH, sha: SHA, at: START });
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": `${BASE}\n`,
        "rev-list": `${SHA}\n`,
        diff: "apps/web/src/pages/Overview.tsx\0",
      };
      expect(
        await withArea().gateFacts(R, SHA, {
          sha: SHA,
          mainSha: MAIN,
          containsMain: true,
          hubOnly: true,
          strays: [],
        }),
      ).toMatchObject({ ok: true, facts: { webChanged: true } });
    });

    it("counts a file the repo lists as protected as a stray", async () => {
      store.addRunCommit({ runId: R.id, repoId: "mc", branch: BRANCH, sha: SHA, at: START });
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: "",
        "merge-base": `${BASE}\n`,
        "rev-list": `${SHA}\n`,
        diff: "src/a.ts\0src/pyproject.toml\0",
      };
      const c = config();
      const seat = c.crew?.sessions[0]?.seats[0];
      if (seat !== undefined) seat.area = ["src/**"];
      if (c.repos[0]) c.repos[0].protectedFiles = ["pyproject.toml"];
      expect(await publisher({ config: c }).gateFacts(R, SHA)).toMatchObject({
        facts: { strays: ["src/pyproject.toml"] },
      });
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({ facts: { strays: [] } });
    });

    it("says a branch behind main does not contain it, and a foreign commit is not hub-only", async () => {
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [ANCESTOR]: exit1,
        "merge-base": `${BASE}\n`,
        "rev-list": `${SHA}\n`,
        diff: "",
      };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({
        ok: true,
        facts: { containsMain: false, hubOnly: false },
      });
    });

    it("fetches main when the clone lacks it", async () => {
      let fetched = false;
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: () => {
          if (!fetched) throw exit1;
          return "";
        },
        fetch: () => {
          fetched = true;
          return "";
        },
        [ANCESTOR]: "",
        "merge-base": `${BASE}\n`,
        "rev-list": "",
        diff: "",
      };
      expect((await withArea().gateFacts(R, SHA)).ok).toBe(true);
      expect(pushed("fetch")).toBe(true);
    });

    it("reuses the known facts when the sha and main's tip are unchanged", async () => {
      gitAnswers = { "ls-remote": lsRemote() };
      const known = {
        sha: SHA,
        mainSha: MAIN,
        containsMain: true,
        hubOnly: true,
        strays: [],
        webChanged: false,
      };
      expect(await withArea().gateFacts(R, SHA, known)).toEqual({
        ok: true,
        facts: { mainSha: MAIN, containsMain: true, hubOnly: true, strays: [], webChanged: false },
      });
      expect(gitCalls).toHaveLength(1);
    });

    it("reads origin's tip once for a tick that shares it, not once per run", async () => {
      gitAnswers = { "ls-remote": lsRemote() };
      const p = withArea();
      const tip = await p.originTip(R);
      expect(tip).toEqual({ ok: true, defaultBranch: "main", mainSha: MAIN });
      const known = {
        sha: SHA,
        mainSha: MAIN,
        containsMain: true,
        hubOnly: true,
        strays: [],
        webChanged: false,
      };
      if (!tip.ok) throw new Error("no tip");
      for (let i = 0; i < 12; i++) {
        expect(await p.gateFacts(R, SHA, known, tip)).toMatchObject({ ok: true });
      }
      expect(gitCalls.filter((a) => a[0] === "ls-remote")).toHaveLength(1);
    });

    it("refuses a sha that is not a sha without running git", async () => {
      expect(await withArea().gateFacts(R, "--upload-pack=x")).toMatchObject({
        ok: false,
        transient: false,
      });
      expect(gitCalls).toEqual([]);
    });

    it("answers a transient refusal when git fails", async () => {
      gitAnswers = { "ls-remote": new Error("network") };
      expect(await withArea().gateFacts(R, SHA)).toMatchObject({ ok: false, transient: true });
    });
  });

  describe("markReady", () => {
    it("runs gh pr ready for the PR", async () => {
      ghAnswers = [ok];
      expect(await publisher().markReady(R)).toEqual({ ok: true });
      expect(ghCalls).toEqual([["pr", "ready", "12", "--repo=o/mc"]]);
    });

    it("checks the live PR head before marking an away PR ready", async () => {
      ghAnswers = [
        () => ({
          code: 0,
          stdout: JSON.stringify({ state: "OPEN", headRefOid: BASE }),
          stderr: "",
        }),
      ];
      expect(await publisher().markReady(R, SHA)).toMatchObject({
        ok: false,
        text: MERGE_HEAD_MOVED,
      });
      expect(ghCalls.some((a) => a[1] === "ready")).toBe(false);
      ghAnswers = [
        () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: SHA }), stderr: "" }),
        ok,
        () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: SHA }), stderr: "" }),
      ];
      expect(await publisher().markReady(R, SHA)).toEqual({ ok: true });
    });

    it("undoes ready when the head moves during the write", async () => {
      ghAnswers = [
        () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: SHA }), stderr: "" }),
        ok,
        () => ({
          code: 0,
          stdout: JSON.stringify({ state: "OPEN", headRefOid: BASE }),
          stderr: "",
        }),
        ok,
      ];
      expect(await publisher().markReady(R, SHA)).toMatchObject({
        ok: false,
        text: MERGE_HEAD_MOVED,
      });
      expect(ghCalls.at(-1)).toEqual(["pr", "ready", "12", "--repo=o/mc", "--undo"]);
    });

    it.each(["unreadable", "moved"])(
      "reports failed rollback after a %s post-ready view",
      async (after) => {
        ghAnswers = [
          () => ({
            code: 0,
            stdout: JSON.stringify({ state: "OPEN", headRefOid: SHA }),
            stderr: "",
          }),
          ok,
          () =>
            after === "unreadable"
              ? { code: 1, stdout: "", stderr: "network" }
              : {
                  code: 0,
                  stdout: JSON.stringify({ state: "OPEN", headRefOid: BASE }),
                  stderr: "",
                },
          () => ({ code: 1, stdout: "", stderr: "undo failed" }),
        ];
        expect(await publisher().markReady(R, SHA)).toEqual({
          ok: false,
          transient: true,
          text: READY_UNDO_FAILED,
        });
        expect(ghCalls.at(-1)).toEqual(["pr", "ready", "12", "--repo=o/mc", "--undo"]);
      },
    );

    it("answers a transient refusal when gh fails, a final one with no PR", async () => {
      ghAnswers = [() => ({ code: 1, stdout: "", stderr: "boom" })];
      expect(await publisher().markReady(R)).toMatchObject({ ok: false, transient: true });
      expect(await publisher().markReady(run())).toMatchObject({ ok: false, transient: false });
    });
  });

  describe("merge", () => {
    const mainSame = () => {
      gitAnswers = {
        "ls-remote": lsRemote(),
        [HAVE_MAIN]: "",
        [`merge-base --is-ancestor ${MAIN} ${SHA}`]: "",
      };
    };

    it("rechecks away mode after reading GitHub and before the merge write", async () => {
      mainSame();
      ghAnswers = [
        () => {
          store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
          return view("OPEN")();
        },
      ];
      expect(await publisher().merge(R, SHA)).toMatchObject({
        ok: false,
        text: AWAY_WRITES_REFUSED,
      });
      expect(ghCalls.some((a) => a[1] === "merge")).toBe(false);
    });

    it("merges with a merge commit, matching the head, and none of the forbidden flags", async () => {
      mainSame();
      ghAnswers = [view("OPEN"), ok];
      expect(await publisher().merge(R, SHA)).toEqual({ ok: true });
      expect(ghCalls).toEqual([
        [
          "pr",
          "view",
          "12",
          "--repo=o/mc",
          "--json",
          "state,headRefOid,baseRefName,headRefName,isCrossRepository,mergeable",
        ],
        ["pr", "merge", "12", "--repo=o/mc", "--merge", `--match-head-commit=${SHA}`],
      ]);
      expect(ghCalls.flat().filter((a) => FORBIDDEN.includes(a))).toEqual([]);
    });

    it("counts a PR that is already merged as success, sending nothing", async () => {
      ghAnswers = [view("MERGED")];
      expect(await publisher().merge(R, SHA)).toEqual({ ok: true });
      expect(ghCalls).toHaveLength(1);
    });

    it("refuses a conflicting PR transiently without attempting to merge", async () => {
      mainSame();
      ghAnswers = [view("OPEN", SHA, { mergeable: "CONFLICTING" })];
      expect(await publisher().merge(R, SHA)).toEqual({
        ok: false,
        text: MERGE_CONFLICTING,
        transient: true,
      });
      expect(MERGE_CONFLICTING).toBe("the PR conflicts with main");
      expect(ghCalls.map((c) => c[1])).toEqual(["view"]);
    });

    it("refuses finally when the head is not the sha", async () => {
      ghAnswers = [view("OPEN", OTHER)];
      expect(await publisher().merge(R, SHA)).toMatchObject({ ok: false, transient: false });
      expect(ghCalls).toHaveLength(1);
    });

    it("refuses finally when the PR is closed", async () => {
      ghAnswers = [view("CLOSED")];
      expect(await publisher().merge(R, SHA)).toMatchObject({ ok: false, transient: false });
    });

    it("merges when main has moved past the branch without checking ancestry", async () => {
      mainSame();
      gitAnswers[`merge-base --is-ancestor ${MAIN} ${SHA}`] = exit1;
      ghAnswers = [view("OPEN"), ok];
      expect(await publisher().merge(R, SHA)).toEqual({ ok: true });
      expect(ghCalls).toContainEqual([
        "pr",
        "merge",
        "12",
        "--repo=o/mc",
        "--merge",
        `--match-head-commit=${SHA}`,
      ]);
      expect(gitCalls.some((args) => args[0] === "merge-base")).toBe(false);
    });

    it("refuses transiently when gh merge fails", async () => {
      mainSame();
      ghAnswers = [view("OPEN"), () => ({ code: 1, stdout: "", stderr: "502" }), view("OPEN")];
      expect(await publisher().merge(R, SHA)).toMatchObject({ ok: false, transient: true });
    });

    it("refuses finally a PR that is cross-repository, from another branch, or into another base", async () => {
      for (const extra of [
        { isCrossRepository: true },
        { headRefName: "feature/7-other" },
        { baseRefName: "release" },
      ]) {
        mainSame();
        ghAnswers = [view("OPEN", SHA, extra)];
        expect(await publisher().merge(R, SHA)).toEqual({
          ok: false,
          text: MERGE_PR_NOT_RUNS,
          transient: false,
        });
        expect(ghCalls.filter((c) => c[1] === "merge")).toEqual([]);
        ghCalls = [];
      }
    });

    it("answers a refused merge with the conflict when GitHub now reports one", async () => {
      mainSame();
      ghAnswers = [
        view("OPEN"),
        () => ({ code: 1, stdout: "", stderr: "Pull request o/mc#12 is not mergeable" }),
        view("OPEN", SHA, { mergeable: "CONFLICTING" }),
      ];
      expect(await publisher().merge(R, SHA)).toEqual({
        ok: false,
        text: MERGE_CONFLICTING,
        transient: true,
      });
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "merge", "view"]);
    });

    it.each(["MERGEABLE", "UNKNOWN"])(
      "keeps gh's own refusal when the PR still reads %s, so the engine counts it",
      async (mergeable) => {
        mainSame();
        ghAnswers = [
          view("OPEN"),
          () => ({ code: 1, stdout: "", stderr: "the base branch policy prohibits the merge" }),
          view("OPEN", SHA, { mergeable }),
        ];
        const r = await publisher().merge(R, SHA);
        expect(r).toMatchObject({ ok: false, transient: true });
        expect(r.ok === false && r.text).not.toBe(MERGE_CONFLICTING);
      },
    );

    it("reports a conflict before the base check", async () => {
      mainSame();
      ghAnswers = [view("OPEN", SHA, { baseRefName: "release", mergeable: "CONFLICTING" })];
      expect(await publisher().merge(R, SHA)).toMatchObject({ text: MERGE_CONFLICTING });
      expect(gitCalls).toEqual([]);
    });

    it("counts a merge whose reply was lost as success when the PR is then merged", async () => {
      mainSame();
      ghAnswers = [view("OPEN"), () => ({ code: 1, stdout: "", stderr: "502" }), view("MERGED")];
      expect(await publisher().merge(R, SHA)).toEqual({ ok: true });
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "merge", "view"]);
    });

    it("merges one at a time in a repo", async () => {
      mainSame();
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      ghAnswers = [
        view("OPEN"),
        async () => {
          await held;
          return ok();
        },
        view("OPEN"),
        ok,
      ];
      const p = publisher();
      const first = p.merge(R, SHA);
      const second = p.merge(R, SHA);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "merge"]);
      release();
      await Promise.all([first, second]);
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "merge", "view", "merge"]);
    });
  });

  describe("closeIssue", () => {
    const MERGED_AT = "2026-11-28T19:29:00Z";
    const prBody = (body: string) => () => ({
      code: 0,
      stdout: JSON.stringify({ body, mergedAt: MERGED_AT }),
    });
    const open = () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", stateReason: "" }) });
    const reopened = () => ({
      code: 0,
      stdout: JSON.stringify({ state: "OPEN", stateReason: "REOPENED" }),
    });
    const reopenedAt = (createdAt: string) => () => ({
      code: 0,
      stdout: JSON.stringify({
        data: { repository: { issue: { timelineItems: { nodes: [{ createdAt }] } } } },
      }),
    });

    it("closes an open issue as completed", async () => {
      ghAnswers = [prBody("Closes #7."), open, ok];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true });
      expect(ghCalls).toEqual([
        ["pr", "view", "12", "--repo=o/mc", "--json=body,mergedAt"],
        ["issue", "view", "7", "--repo=o/mc", "--json", "state,stateReason"],
        ["issue", "close", "7", "--repo=o/mc", "--reason=completed"],
      ]);
    });

    it("leaves the issue open for the body the hub writes from a Part of note", async () => {
      ghAnswers = [prBody(runPrBody(TICKET, "Part of #7: stage 3.", null, true))];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true, left: true });
      expect(ghCalls.map((c) => c[1])).toEqual(["view"]);
    });

    it("closes an issue the PR body does not name", async () => {
      ghAnswers = [prBody("Did a thing."), open, ok];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true });
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "view", "close"]);
    });

    it.each([
      "Part of #7.",
      "refs #7",
      "REFS #7",
      "Slice 1 of 4.",
      "Refs, not Closes.",
      "Part of #7, Closes #8",
    ])("leaves the issue open when the PR body says %j", async (body) => {
      ghAnswers = [prBody(body)];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true, left: true });
      expect(ghCalls).toHaveLength(1);
    });

    it.each(["Part of #7. Closes #7.", "Refs #7\nfixes #7", "Resolves: #7 (Part of #7)"])(
      "closes the issue when the PR body also closes it: %j",
      async (body) => {
        ghAnswers = [prBody(body), open, ok];
        expect(await publisher().closeIssue(R)).toEqual({ ok: true });
        expect(ghCalls.map((c) => c[1])).toEqual(["view", "view", "close"]);
      },
    );

    it("ignores a part-only reference to another repo's same-numbered issue", async () => {
      ghAnswers = [prBody("Part of other/project#7."), open, ok];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true });
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "view", "close"]);
    });

    it("a foreign closing reference does not cancel a real part-only one", async () => {
      ghAnswers = [prBody("Part of o/mc#7. Closes other/project#7.")];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true, left: true });
    });

    it("counts an issue already closed as success", async () => {
      ghAnswers = [
        prBody("Closes #7"),
        () => ({ code: 0, stdout: JSON.stringify({ state: "CLOSED" }) }),
      ];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true });
      expect(ghCalls).toHaveLength(2);
    });

    it("leaves open a ticket reopened after its PR merged, on every pass", async () => {
      // the merge closed it, someone reopened it: the hub never closes it again, restart or not
      for (let pass = 0; pass < 2; pass++) {
        ghCalls = [];
        ghAnswers = [prBody("Closes #7."), reopened, reopenedAt("2026-11-28T20:28:46Z")];
        expect(await publisher().closeIssue(R)).toEqual({ ok: true, left: true });
        expect(ghCalls.map((c) => c[1])).toEqual(["view", "view", "graphql"]);
      }
    });

    it("closes a ticket reopened before its PR merged", async () => {
      ghAnswers = [prBody("Closes #7."), reopened, reopenedAt("2026-11-28T18:00:00Z"), ok];
      expect(await publisher().closeIssue(R)).toEqual({ ok: true });
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "view", "graphql", "close"]);
    });

    it.each([
      ["no event", { data: { repository: { issue: { timelineItems: { nodes: [] } } } } }],
      ["a null event", { data: { repository: { issue: { timelineItems: { nodes: [null] } } } } }],
      [
        "an event with no time",
        { data: { repository: { issue: { timelineItems: { nodes: [{}] } } } } },
      ],
      [
        "an event with a bad time",
        { data: { repository: { issue: { timelineItems: { nodes: [{ createdAt: "soon" }] } } } } },
      ],
      ["no timeline", { data: { repository: { issue: null } } }],
    ])("never closes a reopened ticket when GitHub gives %s", async (_what, answer) => {
      ghAnswers = [
        prBody("Closes #7."),
        reopened,
        () => ({ code: 0, stdout: JSON.stringify(answer) }),
      ];
      expect(await publisher().closeIssue(R)).toMatchObject({ ok: false, transient: true });
      expect(ghCalls.map((c) => c[1])).toEqual(["view", "view", "graphql"]);
    });

    it("refuses transiently when gh cannot read when the ticket was reopened", async () => {
      ghAnswers = [prBody("Closes #7."), reopened, () => ({ code: 1, stdout: "" })];
      expect(await publisher().closeIssue(R)).toMatchObject({ ok: false, transient: true });
    });

    it("refuses transiently when gh cannot read the PR", async () => {
      ghAnswers = [() => ({ code: 1, stdout: "" })];
      expect(await publisher().closeIssue(R)).toMatchObject({ ok: false, transient: true });
    });

    it("refuses transiently when gh cannot read the issue", async () => {
      ghAnswers = [prBody("Closes #7"), () => ({ code: 1, stdout: "" })];
      expect(await publisher().closeIssue(R)).toMatchObject({ ok: false, transient: true });
    });
  });

  describe("deleteRemoteBranch", () => {
    const PUSH = [
      "push",
      "--porcelain",
      `--force-with-lease=refs/heads/${BRANCH}:${SHA}`,
      "origin",
      "--delete",
      `refs/heads/${BRANCH}`,
    ];

    it("deletes only the merged tip, with a lease", async () => {
      gitAnswers = { "ls-remote": lsRemote(MAIN, SHA), push: "" };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toEqual({ ok: true });
      expect(gitCalls).toContainEqual(PUSH);
      expect(gitCalls.flat().filter((a) => FORBIDDEN.includes(a))).toEqual([]);
    });

    it("counts a branch already gone as success, pushing nothing", async () => {
      gitAnswers = { "ls-remote": lsRemote(MAIN, null) };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toEqual({ ok: true });
      expect(pushed("push")).toBe(false);
    });

    it("keeps a branch someone has pushed to since", async () => {
      gitAnswers = {
        "ls-remote": lsRemote(MAIN, OTHER),
        "rev-parse": "",
        "merge-base": exit1,
      };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toMatchObject({
        ok: false,
        transient: false,
      });
      expect(pushed("push")).toBe(false);
    });

    it("refuses finally when the lease does not hold at the push", async () => {
      gitAnswers = {
        "ls-remote": lsRemote(MAIN, SHA),
        push: Object.assign(
          new Error("Command failed: git push\nerror: failed to push some refs"),
          {
            code: 1,
            stdout: `!\trefs/heads/${BRANCH}:refs/heads/${BRANCH}\t[rejected] (stale info)\n`,
          },
        ),
      };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toMatchObject({
        ok: false,
        transient: false,
      });
    });

    it("counts a branch deleted between the check and the push as success", async () => {
      let asked = 0;
      const rejected = Object.assign(new Error("Command failed: git push"), {
        code: 1,
        stdout: `!\trefs/heads/${BRANCH}:refs/heads/${BRANCH}\t[rejected] (stale info)\n`,
      });
      gitAnswers = {
        "ls-remote": () => lsRemote(MAIN, ++asked === 1 ? SHA : null),
        push: rejected,
      };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toEqual({ ok: true });
      expect(asked).toBe(2);
    });

    it("counts a push that fails because the branch has gone as success", async () => {
      let asked = 0;
      gitAnswers = {
        "ls-remote": () => lsRemote(MAIN, ++asked === 1 ? SHA : null),
        push: new Error("error: unable to delete: remote ref does not exist"),
      };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toEqual({ ok: true });
    });

    it("keeps the push's refusal when the re-check cannot read origin", async () => {
      let asked = 0;
      gitAnswers = {
        "ls-remote": () => {
          if (++asked === 1) return lsRemote(MAIN, SHA);
          throw new Error("fatal: unable to access origin");
        },
        push: Object.assign(new Error("Command failed: git push"), {
          code: 1,
          stdout: `!\trefs/heads/${BRANCH}:refs/heads/${BRANCH}\t[rejected] (stale info)\n`,
        }),
      };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toMatchObject({
        ok: false,
        transient: false,
      });
      expect(asked).toBe(2);
    });

    it("still refuses finally when the branch is still there after a refused push", async () => {
      gitAnswers = {
        "ls-remote": lsRemote(MAIN, SHA),
        push: Object.assign(new Error("Command failed: git push"), {
          code: 1,
          stdout: `!\trefs/heads/${BRANCH}:refs/heads/${BRANCH}\t[rejected] (stale info)\n`,
        }),
      };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toMatchObject({
        ok: false,
        transient: false,
      });
    });

    it("refuses a branch that is not of the run's shape, or is another issue's", async () => {
      const p = publisher();
      for (const branch of ["main", "feature/8-other", "release/7-x", null]) {
        expect(await p.deleteRemoteBranch(run({ branch }), SHA)).toMatchObject({
          ok: false,
          transient: false,
        });
      }
      expect(gitCalls).toEqual([]);
    });

    it("never deletes origin's default branch", async () => {
      gitAnswers = {
        "ls-remote": `ref: refs/heads/${BRANCH}\tHEAD\n${MAIN}\tHEAD\n${SHA}\trefs/heads/${BRANCH}\n`,
      };
      expect(await publisher().deleteRemoteBranch(R, SHA)).toMatchObject({ ok: false });
      expect(pushed("push")).toBe(false);
    });
  });

  describe("deleteLocalBranch", () => {
    it("deletes the branch when its tip is the merged sha", async () => {
      gitAnswers = { "rev-parse": `${SHA}\n`, branch: "" };
      expect(await publisher().deleteLocalBranch(MERGED_RUN)).toEqual({ ok: true });
      expect(gitCalls).toContainEqual(["branch", "-D", BRANCH]);
    });

    it("deletes it when its tip is an ancestor of main", async () => {
      gitAnswers = {
        "rev-parse": `${OTHER}\n`,
        "ls-remote": lsRemote(),
        "merge-base": "",
        branch: "",
      };
      expect(await publisher().deleteLocalBranch(MERGED_RUN)).toEqual({ ok: true });
      expect(gitCalls).toContainEqual(["merge-base", "--is-ancestor", OTHER, MAIN]);
    });

    it("fetches main when the clone lacks the merge commit, then deletes", async () => {
      let fetched = false;
      gitAnswers = {
        "rev-parse": (args) => {
          if (args.includes(`${MAIN}^{commit}`) && !fetched) throw exit1;
          return `${OTHER}\n`;
        },
        "ls-remote": lsRemote(),
        fetch: () => {
          fetched = true;
          return "";
        },
        "merge-base": "",
        branch: "",
      };
      expect(await publisher().deleteLocalBranch(MERGED_RUN)).toEqual({ ok: true });
      expect(pushed("fetch")).toBe(true);
      expect(gitCalls).toContainEqual(["branch", "-D", BRANCH]);
    });

    it("refuses transiently when the fetch fails", async () => {
      gitAnswers = {
        "rev-parse": (args) => {
          if (args.includes(`${MAIN}^{commit}`)) throw exit1;
          return `${OTHER}\n`;
        },
        "ls-remote": lsRemote(),
        fetch: new Error("network"),
      };
      expect(await publisher().deleteLocalBranch(MERGED_RUN)).toMatchObject({
        ok: false,
        transient: true,
      });
      expect(pushed("branch")).toBe(false);
    });

    it("keeps a branch with commits that were not merged", async () => {
      gitAnswers = {
        "rev-parse": `${OTHER}\n`,
        "ls-remote": lsRemote(),
        "merge-base": exit1,
      };
      expect(await publisher().deleteLocalBranch(MERGED_RUN)).toMatchObject({
        ok: false,
        transient: false,
      });
      expect(pushed("branch")).toBe(false);
    });

    it("counts a branch already gone as success", async () => {
      gitAnswers = { "rev-parse": exit1 };
      expect(await publisher().deleteLocalBranch(MERGED_RUN)).toEqual({ ok: true });
    });

    it("refuses a branch not of the run's shape", async () => {
      expect(await publisher().deleteLocalBranch(run({ branch: "main" }))).toMatchObject({
        ok: false,
      });
      expect(gitCalls).toEqual([]);
    });
  });
});

describe("fileMinorFindings", () => {
  const setup = () => {
    const r = run({ loop: { phase: "done", epoch: 0, prNumber: 12 } as Run["loop"] });
    store.upsertRun(r);
    mkdirSync(join(dir, "crew"), { recursive: true });
    return r;
  };
  it("files the exact findings with area and chore labels, adds the project item, and remembers it", async () => {
    const r = setup();
    const lines = "- `a.ts:2` — Keep this.\n- `b.ts` — Also this.";
    let file = "";
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({
          body: `${MINOR_HEADING}\n\n${lines}\n\n## Tests\n- Passed`,
          labels: [{ name: "area:server" }, { name: "bug" }],
        }),
      }),
      () => ({ code: 0, stdout: "[]" }),
      (args) => {
        expect(args).toContain("--title=Tech debt: minor findings from #12");
        expect(args).toContain("--label=area:server,chore");
        file = args.find((a) => a.startsWith("--body-file="))?.slice(12) ?? "";
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(readFileSync(file, "utf8")).toBe(`Minor findings from #12.\n\n${lines}\n`);
        return { code: 0, stdout: "https://github.com/o/mc/issues/81\n" };
      },
      (args) => {
        expect(store.run(r.id)?.loop?.minorIssueNumber).toBe(81);
        expect(args).toEqual([
          "project",
          "item-add",
          "1",
          "--owner=o",
          "--url=https://github.com/o/mc/issues/81",
        ]);
        return { code: 0, stdout: "" };
      },
    );
    expect(await createPublisher(deps()).fileMinorFindings(r, 12)).toEqual({
      ok: true,
      issueNumber: 81,
    });
    expect(existsSync(file)).toBe(false);
    expect(store.run(r.id)?.loop?.minorIssueNumber).toBe(81);
    // a later pass files nothing new but re-adds the item, in case a restart cut the first add
    ghAnswers.push((args) => {
      expect(args).toEqual([
        "project",
        "item-add",
        "1",
        "--owner=o",
        "--url=https://github.com/o/mc/issues/81",
      ]);
      return { code: 0, stdout: "" };
    });
    expect(await createPublisher(deps()).fileMinorFindings(store.run(r.id) ?? r, 12)).toEqual({
      ok: true,
      issueNumber: 81,
    });
    expect(ghCalls).toHaveLength(5);
  });
  it("appends findings to the configured open rolling tech-debt issue", async () => {
    const r = setup();
    let file = "";
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({ body: `${MINOR_HEADING}\n\n- Finding`, labels: [] }),
      }),
      (args) => {
        expect(args).toEqual(["issue", "view", "656", "--repo=o/mc", "--json=state,comments"]);
        return { code: 0, stdout: JSON.stringify({ state: "OPEN", comments: [] }) };
      },
      (args) => {
        expect(args.slice(0, 3)).toEqual(["issue", "comment", "656"]);
        file = args.find((a) => a.startsWith("--body-file="))?.slice(12) ?? "";
        expect(readFileSync(file, "utf8")).toBe("Minor findings from #12.\n\n- Finding\n");
        return { code: 0, stdout: "" };
      },
    );
    expect(await createPublisher(deps()).fileMinorFindings(r, 12, 656)).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
  });
  it("falls back to a per-PR issue when no rolling issue is open", async () => {
    const r = setup();
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({ body: `${MINOR_HEADING}\n\n- Finding`, labels: [] }),
      }),
      (args) => {
        expect(args.slice(0, 2)).toEqual(["issue", "list"]);
        return { code: 0, stdout: "[]" };
      },
      () => ({ code: 0, stdout: "https://github.com/o/mc/issues/81\n" }),
      () => ({ code: 0, stdout: "" }),
    );
    expect(await createPublisher(deps()).fileMinorFindings(r, 12)).toMatchObject({
      ok: true,
      issueNumber: 81,
    });
  });
  it("appends findings to the rolling issue discovered by title", async () => {
    const r = setup();
    let file = "";
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({ body: `${MINOR_HEADING}\n\n- Finding`, labels: [] }),
      }),
      (args) => {
        expect(args.slice(0, 2)).toEqual(["issue", "list"]);
        return {
          code: 0,
          stdout: JSON.stringify([{ number: 656, title: "Tech debt: the rolling list" }]),
        };
      },
      (args) => {
        expect(args).toContain("656");
        return { code: 0, stdout: JSON.stringify({ state: "OPEN", comments: [] }) };
      },
      (args) => {
        expect(args.slice(0, 3)).toEqual(["issue", "comment", "656"]);
        file = args.find((a) => a.startsWith("--body-file="))?.slice(12) ?? "";
        expect(readFileSync(file, "utf8")).toBe("Minor findings from #12.\n\n- Finding\n");
        return { code: 0, stdout: "" };
      },
    );
    expect(await createPublisher(deps()).fileMinorFindings(r, 12)).toEqual({ ok: true });
    expect(ghCalls.some((args) => args[1] === "create")).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
  it("does not append duplicate findings when the merge event repeats", async () => {
    const r = setup();
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({ body: `${MINOR_HEADING}\n\n- Finding`, labels: [] }),
      }),
      () => ({
        code: 0,
        stdout: JSON.stringify({
          state: "OPEN",
          comments: [{ body: "Minor findings from #12.\n\n- Finding\n" }],
        }),
      }),
    );
    expect(await createPublisher(deps()).fileMinorFindings(r, 12, 656)).toEqual({ ok: true });
    expect(ghCalls).toHaveLength(2);
  });
  it("falls back when the configured rolling tech-debt issue is closed", async () => {
    const r = setup();
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({ body: `${MINOR_HEADING}\n\n- Finding`, labels: [] }),
      }),
      () => ({ code: 0, stdout: JSON.stringify({ state: "CLOSED", comments: [] }) }),
      () => ({ code: 0, stdout: "https://github.com/o/mc/issues/81\n" }),
      () => ({ code: 0, stdout: "" }),
    );
    expect(await createPublisher(deps()).fileMinorFindings(r, 12, 656)).toMatchObject({
      ok: true,
      issueNumber: 81,
    });
  });
  it.each([
    "GraphQL: Could not resolve to an issue or pull request with the number of 656. (repository.issue)",
    "GraphQL: Could not resolve to an Issue with the number of 656. (repository.issue)",
    "HTTP 404: Not Found",
  ])(
    "falls back when the configured rolling tech-debt issue no longer exists: %s",
    async (stderr) => {
      const r = setup();
      ghAnswers.push(
        () => ({
          code: 0,
          stdout: JSON.stringify({ body: `${MINOR_HEADING}\n\n- Finding`, labels: [] }),
        }),
        () => ({ code: 1, stdout: "", stderr }),
        () => ({ code: 0, stdout: "https://github.com/o/mc/issues/81\n" }),
        () => ({ code: 0, stdout: "" }),
      );
      expect(await createPublisher(deps()).fileMinorFindings(r, 12, 656)).toMatchObject({
        ok: true,
        issueNumber: 81,
      });
    },
  );
  it("refuses, without filing, on any other gh error viewing the rolling issue", async () => {
    const r = setup();
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({ body: `${MINOR_HEADING}\n\n- Finding`, labels: [] }),
      }),
      () => ({ code: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." }),
    );
    expect(await createPublisher(deps()).fileMinorFindings(r, 12, 656)).toMatchObject({
      ok: false,
    });
    expect(ghCalls).toHaveLength(2);
  });
  it("refuses RETRO's fallback instead of silently dropping findings", async () => {
    ghAnswers.push(() => ({
      code: 0,
      stdout: JSON.stringify({
        body: `${MINOR_HEADING}\n\nRETRO logged 2 minor findings; they are listed in Mission Control.`,
        labels: [],
      }),
    }));
    expect(await createPublisher(deps()).fileMinorFindings(setup(), 12)).toMatchObject({
      ok: false,
    });
    expect(ghCalls).toHaveLength(1);
  });
  it.each([0, 1, 2])(
    "recovers a creation interrupted before saving its number (%s matches)",
    async (matches) => {
      const r = setup();
      ghAnswers.push(
        () => ({
          code: 0,
          stdout: JSON.stringify({ body: `${MINOR_HEADING}\n- Finding`, labels: [] }),
        }),
        () => ({ code: 0, stdout: "[]" }),
        () => {
          expect(store.run(r.id)?.loop).toHaveProperty("minorIssueCreation", { prNumber: 12 });
          throw new Error("connection lost after issue creation");
        },
      );
      expect(await createPublisher(deps()).fileMinorFindings(r, 12)).toMatchObject({ ok: false });
      expect(store.run(r.id)?.loop).toHaveProperty("minorIssueCreation", { prNumber: 12 });
      ghCalls.length = 0;
      ghAnswers.push((args) => {
        expect(args.slice(0, 2)).toEqual(["issue", "list"]);
        expect(args).toContain("--state=all");
        return {
          code: 0,
          stdout: JSON.stringify([
            ...Array.from({ length: matches }, (_, i) => ({
              number: 81 + i,
              title: "Tech debt: minor findings from #12",
              body: "Minor findings from #12.\n\n- Finding\n",
            })),
            {
              number: 90,
              title: "Tech debt: minor findings from #120",
              body: "Minor findings from #12.\n",
            },
            {
              number: 91,
              title: "Tech debt: minor findings from #12",
              body: "Minor findings from #120.\n",
            },
          ]),
        };
      });
      if (matches === 1) ghAnswers.push(() => ({ code: 0, stdout: "" }));
      const result = await createPublisher(deps()).fileMinorFindings(store.run(r.id) ?? r, 12);
      expect(result).toMatchObject(matches === 1 ? { ok: true, issueNumber: 81 } : { ok: false });
      expect(ghCalls[0]?.slice(0, 2)).toEqual(["issue", "list"]);
      expect(ghCalls.some((args) => args[1] === "create")).toBe(false);
    },
  );
  it("files nothing without a minor section", async () => {
    ghAnswers.push(() => ({
      code: 0,
      stdout: JSON.stringify({ body: "## Tests\n- Passed", labels: [] }),
    }));
    expect(await createPublisher(deps()).fileMinorFindings(setup(), 12)).toEqual({ ok: true });
    expect(ghCalls).toHaveLength(1);
  });
  it("returns a failed create and removes the body file", async () => {
    let file = "";
    ghAnswers.push(
      () => ({
        code: 0,
        stdout: JSON.stringify({ body: `${MINOR_HEADING}\n- Finding`, labels: [] }),
      }),
      () => ({ code: 0, stdout: "[]" }),
      (args) => {
        file = args.find((a) => a.startsWith("--body-file="))?.slice(12) ?? "";
        return { code: 1, stdout: "", stderr: "denied" };
      },
    );
    expect(await createPublisher(deps()).fileMinorFindings(setup(), 12)).toMatchObject({
      ok: false,
      text: expect.stringContaining("denied"),
    });
    expect(existsSync(file)).toBe(false);
  });
  it("refuses a draft workspace without calling GitHub", async () => {
    const c = config();
    const repo = c.repos[0];
    if (repo === undefined) throw new Error("missing repo");
    repo.autonomy = "draft";
    expect(await createPublisher(deps({ config: c })).fileMinorFindings(setup(), 12)).toMatchObject(
      { ok: false },
    );
    expect(ghCalls).toEqual([]);
  });
});

describe("pushesFrom", () => {
  const A = "a".repeat(40);
  const M = "c".repeat(40);
  const B = "b".repeat(40);
  const push = (before: string, after: string, actor: string | null) => ({
    before,
    after,
    activity_type: "push",
    actor: actor === null ? null : { login: actor },
  });
  /** Answers the activity read with `body`, and `gh api user` with `me`. */
  const answering =
    (body: unknown, seen: string[] = [], me = "op"): GhRunner =>
    async (args) => {
      seen.push(args.join(" "));
      const out = args[1] === "user" ? { login: me } : body;
      return { code: 0, stdout: JSON.stringify(out), stderr: "" };
    };
  const from = (gh: GhRunner, logins = ["op"]) =>
    createPublisher(deps({ gh })).pushesFrom(run(), A, B, logins);

  it("is true when every push from the run's push to the head was by an allowed login, in any case", async () => {
    const seen: string[] = [];
    const gh = answering([push(M, B, "OP"), push(A, M, "op")], seen);
    expect(await from(gh)).toBe(true);
    expect(seen[0]).toContain("activity_type=push");
    expect(seen[0]).toContain(encodeURIComponent(`refs/heads/${BRANCH}`));
  });

  it("asks for plain pushes only, one page of 100, so a chain past that page is not proven", async () => {
    const seen: string[] = [];
    // a force push or a branch creation is never asked for: only activity_type=push
    expect(await from(answering([push(A, B, "op")], seen))).toBe(true);
    const query = seen.find((a) => a.includes("activity")) ?? "";
    expect(query).toContain("activity_type=push&per_page=100");
    expect(query).not.toMatch(/force_push|branch_creation|page=2/);
    // 101 pushes from the run's own to the head: the page holds the latest 100, which stop short
    const shas = Array.from({ length: 102 }, (_, i) =>
      i === 0 ? A : i === 101 ? B : i.toString(16).padStart(40, "0"),
    );
    const chain = shas.slice(1).map((after, i) => push(shas[i] as string, after, "op"));
    expect(await from(answering([...chain].reverse().slice(0, 100)))).toBe(false);
    // the same chain all on the page is proven: only the page limit stopped it
    expect(await from(answering(chain))).toBe(true);
  });

  it("is false when the committer login is the right one but the pusher is a foreign account", async () => {
    // the activity record names who pushed; a commit's committer is whatever its maker wrote
    expect(await from(answering([push(A, B, "stranger")]))).toBe(false);
    expect(await from(answering([push(M, B, "op"), push(A, M, "stranger")]))).toBe(false);
    expect(await from(answering([push(A, B, null)]))).toBe(false);
  });

  it("takes a push by an allowed account, whoever wrote the commits", async () => {
    expect(await from(answering([push(A, B, "op")]))).toBe(true);
  });

  it("is false when the chain of pushes does not reach the run's push", async () => {
    expect(await from(answering([push(M, B, "op")]))).toBe(false);
    expect(await from(answering([]))).toBe(false);
    expect(await from(answering([push(B, A, "op")]))).toBe(false);
  });

  it("with no logins configured, trusts the account gh acts as", async () => {
    const seen: string[] = [];
    expect(await from(answering([push(A, B, "op")], seen, "op"), [])).toBe(true);
    expect(seen.some((a) => a.includes("api user"))).toBe(true);
    expect(await from(answering([push(A, B, "stranger")], [], "op"), [])).toBe(false);
  });

  it("always trusts the account gh acts as, whatever logins are configured", async () => {
    expect(await from(answering([push(A, B, "op")], [], "op"), ["someone-else"])).toBe(true);
    expect(await from(answering([push(A, B, "stranger")], [], "op"), ["someone-else"])).toBe(false);
  });

  it("is false with a failed read or no way to read the gh account", async () => {
    expect(await from(async () => ({ code: 1, stdout: "", stderr: "boom" }))).toBe(false);
    const noUser: GhRunner = async (args) =>
      args[1] === "user"
        ? { code: 1, stdout: "", stderr: "no" }
        : { code: 0, stdout: JSON.stringify([push(A, B, "op")]), stderr: "" };
    expect(await from(noUser, [])).toBe(false);
  });

  it("asks again after a pause when the first read did not yet show the push", async () => {
    let t = 1_000_000;
    let body: unknown[] = [];
    const p = createPublisher(
      deps({
        now: () => t,
        gh: async () => ({ code: 0, stdout: JSON.stringify(body), stderr: "" }),
      }),
    );
    // GitHub's activity has not caught up with the PR yet
    expect(await p.pushesFrom(run(), A, B, ["op"])).toBe(false);
    body = [push(A, B, "op")];
    // inside the pause the no is kept; after it the chain is read again and proven
    t += 1000;
    expect(await p.pushesFrom(run(), A, B, ["op"])).toBe(false);
    t += 60_000;
    expect(await p.pushesFrom(run(), A, B, ["op"])).toBe(true);
  });

  it("reads the activity once for a run, push and head, keeps nothing for a failed read, and lets go when the run ends", async () => {
    const seen: string[] = [];
    const p = createPublisher(deps({ gh: answering([push(A, B, "op")], seen) }));
    expect(await p.pushesFrom(run(), A, B, ["op"])).toBe(true);
    expect(await p.pushesFrom(run(), A, B, ["op"])).toBe(true);
    const reads = () => seen.filter((a) => a.includes("activity")).length;
    expect(reads()).toBe(1);
    p.runEnded(run().id);
    expect(await p.pushesFrom(run(), A, B, ["op"])).toBe(true);
    expect(reads()).toBe(2);
    let fail = true;
    const q = createPublisher(
      deps({
        gh: async (args) =>
          fail
            ? { code: 1, stdout: "", stderr: "boom" }
            : { code: 0, stdout: JSON.stringify([push(A, B, "op")]), stderr: args.join(" ") },
      }),
    );
    expect(await q.pushesFrom(run(), A, B, ["op"])).toBe(false);
    fail = false;
    expect(await q.pushesFrom(run(), A, B, ["op"])).toBe(true);
  });
});

describe("runningStepsOf", () => {
  it("names each running job and the step it is in", () => {
    expect(
      runningStepsOf({
        jobs: [
          {
            name: "lint",
            status: "in_progress",
            steps: [
              { name: "Install", status: "completed" },
              { name: "Fast-tier pytest (#3613)", status: "in_progress" },
            ],
          },
          { name: "e2e", status: "in_progress", steps: [] },
          { name: "build", status: "completed", steps: [] },
          { name: "deploy", status: "queued" },
        ],
      }),
    ).toEqual([
      { job: "lint", step: "Fast-tier pytest (#3613)" },
      { job: "e2e", step: null },
    ]);
    expect(runningStepsOf(null)).toEqual([]);
    expect(runningStepsOf({ jobs: "x" })).toEqual([]);
  });
});
