import { createHash } from "node:crypto";
import {
  AUDIT_MEASURED_TOOLS,
  auditStartedKey,
  COMMS_FLIGHT_ESCALATION_MS,
  COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT,
  FLIGHT_TRIAGE_WAIT_MS,
  SPEC_BOUNCE_CAUSES,
} from "@mc/core";
import "./temp-home.ts";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  ACTIVITY_LIMIT,
  type ActivityEvent,
  type AgentStream,
  type AttentionItem,
  type AuditView,
  type AwayDigest,
  type AwaySettings,
  type BoardItem,
  type ChangedFiles,
  CI_TRIES,
  COMMS_MESSAGE_BODY_LIMIT,
  COMMS_MESSAGE_MAX,
  CONTROLLER_HEADER,
  type ConfigView,
  type Crew,
  type CrewChanges,
  type CrewSessionFolders,
  DEFAULT_AWAY,
  DEFAULT_PROFILES,
  type Escalation,
  type FileDiff,
  FLIGHT_HEADLINE,
  FLIGHT_LIST_MAX,
  FLIGHT_RUNAWAY_NOTE_KEY,
  FLIGHT_RUNAWAY_SETTING,
  FLIGHT_WAKE_SETTING,
  type FlightBriefView,
  type FlightLedgerEntry,
  type FlightSummaryView,
  type FlightView,
  fullAt5h,
  HUD_RENDERER_HEADER,
  type MachineSample,
  NEW_LOOP,
  OPERATOR_BOOTSTRAP_CAPABILITY_HEADER,
  OPERATOR_BOOTSTRAP_PATH,
  OPERATOR_HEADER,
  OPERATOR_SIGN_IN_TAB_PATH,
  OPERATOR_TOKEN_REQUIRED,
  otherLaneText,
  type PrCheck,
  type PullRequestView,
  projectAtReset,
  QA_FLOW_METRICS,
  READONLY_FILES_NOTE,
  REVIEW_ROUNDS,
  type ReloadResult,
  RUNAWAY_LIFTED_DECISION,
  RUNAWAY_NOT_TRIPPED,
  type Run,
  type RunDigest,
  type RunView,
  stopForecast,
  type Telemetry,
  TICKET_SIZES,
  TYPE_LABELS,
  UPDATE_LOG_UNREADABLE,
  type UsageSample,
  type VersionInfo,
} from "@mc/core";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildApp,
  CHECK_FAILED,
  CONFIG_FILE_UNAVAILABLE,
  CONFIG_WRITES_UNAVAILABLE,
  LOOP_WRITES_DISABLED,
  NO_OPEN_NOTE,
} from "../src/api.ts";
import { LocalNotifications } from "../src/attention/local-notifications.ts";
import { AWAY_STARTED_SETTING } from "../src/away.ts";
import { ChangeBus } from "../src/bus.ts";
import { collectGithub, type Gql, GqlError } from "../src/collectors/github.ts";
import {
  NO_OPEN_THREAD,
  type NotificationsView,
  personKey,
} from "../src/collectors/notifications.ts";
import { USAGE_BACKOFF_SETTING } from "../src/collectors/usage-claude.ts";
import { noSessionText, SEATS_CHANGED } from "../src/config/config-write.ts";
import { type CcConfig, loadConfig, seatInput } from "../src/config.ts";
import type { CrewReloader } from "../src/crew-apply.ts";
import { tickLogOf } from "../src/engine/ticks.ts";
import { FLIGHT_OPERATOR_ACTOR_HEADER, operatorCall } from "../src/flight/operator-call.ts";
import { recordSeatCall } from "../src/flight/signals.ts";
import { TestLock } from "../src/guard/lock.ts";
import * as views from "../src/hud/views.ts";
import { BOOTSTRAP_REFUSED, controllerTokenForBoot } from "../src/operator.ts";
import { PREVIEW_ACTIVITY_HEADER, PreviewManager } from "../src/preview/previews.ts";
import { qaNativeIdentity } from "../src/qa/history-key.ts";
import * as files from "../src/repo/files.ts";
import { GitFailed, NO_WORKTREE_NOTE } from "../src/repo/files.ts";
import { readStreamPage } from "../src/run/stream.ts";
import { CheckoutError } from "../src/runtime/checkouts.ts";
import { recordNoReport } from "../src/runtime/no-report.ts";
import {
  type MessageOutcome,
  type Supervisor,
  SupervisorError,
} from "../src/runtime/supervisor.ts";
import { type NotificationRead, Store } from "../src/store.ts";
import { MACHINE_CAPACITY_DEFAULTS } from "../src/telemetry/machine-capacity.ts";
import {
  HUB_UPDATE_HELD_KEY,
  HUB_UPDATE_HELD_SINCE,
  HUB_UPDATE_PERSON_KEY,
  UpdateError,
  type Updater,
} from "../src/update.ts";
import { repoCheckout } from "./repo-checkout.ts";

const NOW = Date.parse("2026-10-17T12:00:00Z");
const HOUR = 3600e3;
const DAY = 24 * HOUR;

let dir: string;
let stateDir: string;
let store: Store;
let config: CcConfig;
let bus: ChangeBus;
let clock: number;
let logs: string[];
let app: FastifyInstance;
let apiRoutes: string[];
/** Fake GitHub for the setup routes: the project's fields, and every gql call made. */
let projectFields: { name: string; options?: { name: string }[] }[];
/** The labels the fake repository has (the setup action's createLabel adds to them). */
let repoLabels: string[];
let labelFail: string | null;
let labelReadFail: boolean;
let gqlCalls: { query: string; vars: Record<string, unknown> }[];
let gqlFail: boolean;
/** The repo labels the fake GitHub answers the add-repo preview with. */
let previewLabels: string[];
/** The fake GitHub has no such owner: `repositoryOwner(login:)` is NOT_FOUND. */
let gqlNoOwner: boolean;
let gqlFailField: string | null;
let refreshed: number;
/** The stub supervisor's status, the calls it received, and the error its next call throws. */
let supervisorStatus: { enabled: boolean; note: string | null };
/** What the stub supervisor's `sessionAlive` answers. */
let sessionAlive: boolean | null;
let supervisorCalls: unknown[][];
let supervisorFail: unknown;
/** What the stub supervisor's `message` answers: "queued" when the seat's prompt has not taken it. */
let messageOutcome: MessageOutcome;
/** The stub updater's version, what its next update() does, and its calls. */
let updaterVersion: VersionInfo;
let updaterResult: () => Promise<{ upToDate: true } | { restarting: true } | { swapped: true }>;
let updaterCalls: string[];
let updaterCheckError: Error | null = null;
let updaterLogError: Error | null = null;
let dropUpdateResponse: boolean;
const stubUpdater = (): Updater => ({
  changes: async () => null,
  version: async () => {
    updaterCalls.push("version");
    return updaterVersion;
  },
  update: () => {
    updaterCalls.push("update");
    return updaterResult();
  },
  check: async () => {
    updaterCalls.push("check");
    if (updaterCheckError) throw updaterCheckError;
    return updaterVersion;
  },
  restart: () => void updaterCalls.push("restart"),
  log: async () => {
    updaterCalls.push("log");
    if (updaterLogError) throw updaterLogError;
    return "$ pnpm install --frozen-lockfile\n[ERR_PNPM_X] no\n";
  },
});
/** One crew seat, added to `config` by the tests that need it (the shared fixture has none). */
const withCrew = () => {
  config.crew = {
    worktrees: join(dir, "crew"),
    maxSeats: 4,
    sessions: [
      {
        id: "s1",
        repoId: "shop-app",
        checkout: join(dir, "clone"),
        seats: [
          { id: "guido-1", role: "GUIDO", accountId: "claude-main", model: "sonnet", area: [] },
        ],
      },
    ],
  };
};
const NO_CHANGES: CrewChanges = {
  sessions: [],
  pending: [],
  restartNeeded: [],
  error: null,
  checkedAt: null,
};
const stubReloader = (result: Partial<ReloadResult> = {}): CrewReloader => ({
  start: () => {},
  stop: () => {},
  reload: async () => ({ ...NO_CHANGES, applied: [], ...result }),
  settle: () => [],
  status: () => NO_CHANGES,
});
const stubSupervisor = (): Supervisor => {
  const call =
    <T>(name: string, value: T) =>
    async (...args: unknown[]): Promise<T> => {
      supervisorCalls.push([name, ...args]);
      if (supervisorFail !== null) throw supervisorFail;
      return value;
    };
  return {
    withAccountUpdate: (fn) => fn(),
    start: () => undefined,
    stopAll: async () => undefined,
    transferAccount: call("transfer", { outcome: "resumed" as const }),
    startRun: call("start", { runId: "r-1", branch: "feature/5-x" }),
    startWatch: call("startWatch", { runId: "r-3" }),
    startAudit: call("startAudit", { runId: "r-4" }),
    checkCli: call("checkCli", { kind: "no-seat" as const }),
    startReview: call("startReview", { runId: "r-2" }),
    message: async (...args) => {
      await call("message", undefined)(...args);
      return messageOutcome;
    },
    interrupt: call("interrupt", undefined),
    answerDialog: call("answerDialog", "1. Yes"),
    endRun: call("end", undefined),
    endRunByEngine: call("endByEngine", undefined),
    setAside: call("setAside", null),
    wakeRun: call("wakeRun", undefined),
    endAsideRun: call("endAside", undefined),
    send: call("send", "sent" as const),
    resumeRun: call("resumeRun", undefined),
    on: () => () => {},
    emitEvidence: () => {},
    emitFindings: () => {},
    seatFacts: () => null,
    sessionAlive: () => sessionAlive,
    contextUsage: call("context", { categories: [], total: 10, window: 100 }),
    seat: () => null,
    busy: () => [],
    seatBusy: () => false,
    status: () => supervisorStatus,
    inClone: (_checkout, fn) => fn(),
    isStartingWorktree: () => false,
  };
};
let streamReads: ReturnType<typeof vi.fn<typeof readStreamPage>>;
/** The app's config.yaml: a copy of the example (the in-memory `config` is the fixture's own). */
let configPath: string;
const EXAMPLE_CONFIG = resolve(import.meta.dirname, "../../../config.example.yaml");
/** The example, with `crew.node` pointed at a node that exists on this machine. */
const exampleText = () =>
  readFileSync(EXAMPLE_CONFIG, "utf8").replace(
    "\ncrew:\n",
    `\ncrew:\n  node: ${process.execPath}\n`,
  );

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mc-api-")));
  stateDir = join(dir, "ta-state");
  mkdirSync(stateDir);
  mkdirSync(join(dir, "studio-logs"));
  store = new Store(join(dir, "mc.sqlite"));
  configPath = join(dir, "config.yaml");
  writeFileSync(configPath, exampleText(), { mode: 0o600 });
  config = {
    operator: { id: "operator", timezone: "Europe/London" },
    accounts: [
      { id: "claude-main", vendor: "claude", alertAt: 85, stopAt: 95 },
      { id: "codex-main", vendor: "codex", alertAt: 70, stopAt: 80 },
    ],
    repos: [
      {
        id: "shop-app",
        github: "o/shop-app",
        project: 2,
        statusMap: { Todo: "planned" },
        autonomy: "draft",
      },
      {
        id: "site-builder",
        github: "o/ae",
        project: 3,
        statusMap: { Done: "done" },
        autonomy: "draft",
      },
    ],
    loops: [
      {
        id: "shop-app-ta",
        repoId: "shop-app",
        kind: "ta-loop",
        accountId: "claude-main",
        stateDir,
        worktree: join(dir, "wt-ta"),
        launchdLabel: "com.shop-app.ta-loop",
      },
      {
        id: "studio-builder",
        repoId: "site-builder",
        kind: "studio-loop",
        accountId: "claude-main",
        stateDir: join(dir, "studio"),
        logsDir: join(dir, "studio-logs"),
        worktree: join(dir, "wt-studio"),
        launchdLabel: "com.site-builder.studio-build-driver",
      },
    ],
    poll: { usageMinutes: 30, githubSeconds: 60 },
  };
  bus = new ChangeBus();
  supervisorStatus = { enabled: true, note: null };
  sessionAlive = null;
  supervisorCalls = [];
  supervisorFail = null;
  messageOutcome = "delivered";
  updaterVersion = {
    sha: "a".repeat(40),
    behind: 0,
    checkedAt: NOW,
    canUpdate: true,
    reason: null,
  };
  updaterResult = async () => ({ upToDate: true });
  updaterCalls = [];
  updaterCheckError = null;
  dropUpdateResponse = false;
  clock = NOW;
  logs = [];
  projectFields = [{ name: "Status", options: [{ name: "Todo" }] }];
  repoLabels = [];
  labelFail = null;
  labelReadFail = false;
  gqlCalls = [];
  gqlFail = false;
  previewLabels = [];
  gqlNoOwner = false;
  gqlFailField = null;
  refreshed = 0;
  streamReads = vi.fn(readStreamPage);
  issueNode = (n) => ({ number: n, title: "t", url: "", state: "OPEN", body: "" });
  const fakeGql: Gql = async (query, vars) => {
    gqlCalls.push({ query, vars });
    if (gqlFail) throw new Error("github: HTTP 502");
    if (query.includes("issue(number")) return { repository: { issue: issueNode(vars.number) } };
    if (query.includes("createLabel")) {
      const input = vars.input as { name: string };
      if (input.name === labelFail) throw new Error("github: HTTP 500");
      repoLabels.push(input.name);
      return {};
    }
    if (query.includes("existing: labels")) {
      if (labelReadFail) throw new Error("github: HTTP 503");
      return {
        repository: {
          id: "R_1",
          existing: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: repoLabels.map((name) => ({ name })),
          },
        },
      };
    }
    if (query.includes("viewer")) return { viewer: { login: "octo-op" } };
    if (query.includes("mutation")) {
      const input = vars.input as { name: string; singleSelectOptions: { name: string }[] };
      if (input.name === gqlFailField) throw new Error("github: HTTP 500");
      projectFields.push({ name: input.name, options: input.singleSelectOptions });
      return {};
    }
    if (query.includes("labels(first")) {
      if (gqlNoOwner) {
        throw new GqlError(
          "github: Could not resolve to a User",
          [{ type: "NOT_FOUND", path: ["repositoryOwner"] }],
          { repositoryOwner: null },
        );
      }
      return {
        repositoryOwner: {
          __typename: "User",
          projectV2: {
            title: "Studio",
            items: { totalCount: 5 },
            fields: { pageInfo: { hasNextPage: false }, nodes: projectFields },
          },
        },
        repository: {
          labels: { nodes: previewLabels.map((name) => ({ name })) },
          defaultBranchRef: { name: "main" },
          workflows: { __typename: "Tree" },
        },
      };
    }
    return {
      repositoryOwner: {
        __typename: "User",
        projectV2: {
          id: "PVT_1",
          fields: { pageInfo: { hasNextPage: false }, nodes: projectFields },
        },
      },
    };
  };
  app = buildApp({
    githubGql: async () => fakeGql,
    refreshBoards: () => void refreshed++,
    config,
    store,
    bus,
    now: () => clock,
    logger: { stream: { write: (s: string) => void logs.push(s) } },
    heartbeatMs: 50,
    readStream: (path, limit, vendor, before) =>
      before === undefined
        ? streamReads(path, limit, vendor)
        : streamReads(path, limit, vendor, before),
    configPath,
    crewReloader: stubReloader(),
    supervisor: stubSupervisor(),
    updater: stubUpdater(),
  });
  app.addHook("onSend", async (req) => {
    if (dropUpdateResponse && req.url === "/api/update") {
      throw new Error("client disconnected");
    }
  });
  // The /api plugin registers its routes at ready(), so this sees every one of them.
  apiRoutes = [];
  app.addHook("onRoute", (r) => {
    for (const m of [r.method].flat()) apiRoutes.push(`${m} ${r.url}`);
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

let issueNode: (n: unknown) => unknown;

const json = { "content-type": "application/json" };

const get = (url: string) => app.inject({ method: "GET", url });
const post = (url: string, headers: Record<string, string> = json, body: object = {}) =>
  app.inject({
    method: "POST",
    url,
    headers,
    ...(headers["content-type"] === "application/json" ? { payload: body } : {}),
  });

describe("audit", () => {
  const emptyAudit = (days: number): AuditView => ({
    range: { since: NOW - days * DAY, until: NOW },
    longRunners: [],
    deathLoops: [],
    reworkRounds: [],
    refusalsByRule: [],
    questions: { asked: 0, answered: 0, answerMs: null },
    costPerMergedTicket: [],
    modelPromptTimeline: [],
    refusals: [],
    refusalSpikes: [],
    spendOutliers: [],
    prSizes: { prs: [], outliers: [] },
    mergedPerDay: [],
    findingFiles: [],
    chatter: [],
    flakes: [],
    changes: [],
    tokenOveruse: {
      runs: [],
      groups: [],
      expected: [...TICKET_SIZES, null].map((size) => ({
        size,
        tokens: 400_000,
        measured: false,
      })),
    },
    reviewRounds: { prs: [], late: [] },
    items: [],
    bugEscapes: [],
    improvements: AUDIT_MEASURED_TOOLS.map((name) => ({
      kind: "tool-usage" as const,
      subject: name,
      ticket: null,
      pr: null,
      detail: `${name}: 0 calls and 0 characters in the last 24 hours.`,
      at: NOW,
      calls: 0,
      chars: 0,
    })),
    specBounces: {
      rows: [],
      counts: SPEC_BOUNCE_CAUSES.map((cause) => ({ cause, days7: 0, days30: 0 })),
    },
    surgeonProposals: [],
  });

  it("shows each stored item with its risk tier", async () => {
    store.recordAuditItem({
      kind: "cli-update",
      subject: "claude@2.1.1",
      state: "done",
      detail: "d",
      at: NOW - 1000,
    });
    store.recordAuditItem({
      kind: "never-heard-of",
      subject: "x",
      state: "open",
      detail: "d",
      at: NOW - 2000,
    });
    const items = (await get("/api/audit")).json<AuditView>().items ?? [];
    expect(items.map((i) => [i.kind, i.tier])).toEqual([
      ["cli-update", "auto"],
      ["never-heard-of", "go-ahead"],
    ]);
  });

  it("defaults to 30d and returns the audit response shape", async () => {
    const response = await get("/api/audit");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(emptyAudit(30));
  });

  it("serves the model table for a range, empty with no runs, and refuses a bad range", async () => {
    const ok = await get("/api/audit/models?range=7d");
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      groups: { none: [], type: [], size: [], plan: [] },
      changes: [],
    });
    for (const days of [7, 30, 90, 365]) {
      expect((await get(`/api/audit/models?range=${days}d`)).statusCode).toBe(200);
    }
    expect((await get("/api/audit/models?range=5d")).statusCode).toBe(400);
  });

  it.each([7, 30, 90, 365])("accepts the %dd range", async (days) => {
    const response = await get(`/api/audit?range=${days}d`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(emptyAudit(days));
  });

  it("labels long runners with their seat's loop kind and whether the operator can act", async () => {
    const seat = (id: string, role: string) => ({
      id,
      role,
      accountId: "claude-main",
      model: "sonnet",
      area: [],
    });
    config.crew = {
      worktrees: join(dir, "crew"),
      maxSeats: 4,
      sessions: [
        {
          id: "s1",
          repoId: "shop-app",
          checkout: join(dir, "clone"),
          seats: [seat("guido-1", "GUIDO"), seat("flight", "FLIGHT")],
        },
      ],
    };
    const start = NOW - 2 * HOUR;
    store.upsertRun(run({ id: "live", agentId: "guido-1", startedAt: start }));
    store.upsertRun(
      run({ id: "done", agentId: "guido-1", startedAt: start, endedAt: NOW - HOUR, status: "ok" }),
    );
    store.upsertRun(run({ id: "stale", agentId: "guido-1", startedAt: start }));
    store.upsertRun(run({ id: "watch", agentId: "flight", startedAt: start }));
    store.upsertRun(run({ id: "loop", agentId: "shop-app-ta", startedAt: start }));
    for (const [seatId, runId] of [
      ["guido-1", "live"],
      ["flight", "watch"],
    ] as const) {
      store.setSeatSession({
        seatId,
        runId,
        cliSessionId: null,
        state: "running",
        reason: null,
        worktree: null,
        updatedAt: NOW,
        lastTurnEndedAt: null,
        lastTurnStartedAt: null,
      });
    }
    const rows = (await get("/api/audit")).json<AuditView>().longRunners;
    const byId = Object.fromEntries(rows.map((r) => [r.runId, r]));
    expect(byId.live).toMatchObject({ endedAt: null, kind: "build", actionable: true });
    expect(byId.done).toMatchObject({ endedAt: NOW - HOUR, kind: "build", actionable: true });
    expect(byId.stale).toMatchObject({ endedAt: null, kind: "build", actionable: false });
    expect(byId.watch).toMatchObject({ endedAt: null, kind: "watch", actionable: false });
    expect(byId.loop).toMatchObject({ endedAt: null, kind: "observed", actionable: false });
  });

  // #1192: until the Audit page is redesigned, each list answers with its first 50 and says how many it cut.
  it("caps each list at 50 and reports the full counts of the lists it cut", async () => {
    for (let i = 0; i < 60; i++)
      store.upsertRun(run({ id: `long-${i}`, startedAt: NOW - HOUR - i * 1000, endedAt: NOW }));
    const audit = (await get("/api/audit")).json<AuditView & { capped?: Record<string, number> }>();
    expect(audit.longRunners).toHaveLength(50);
    // each run also records a model, so that timeline is cut too
    expect(audit.capped).toEqual({ longRunners: 60, modelPromptTimeline: 60 });
    const sorted = audit.longRunners.map((r) => r.durationMs);
    expect(sorted).toEqual([...sorted].sort((a, b) => b - a));
  });

  it("answers repeats from a cache instead of reading the store again", async () => {
    const read = vi.spyOn(store, "auditStepped");
    await get("/api/audit?range=30d");
    await get("/api/audit?range=30d");
    await get("/api/audit?range=30d");
    expect(read).toHaveBeenCalledTimes(1);
    await get("/api/audit?range=7d");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rebuilds an old view behind the reply, and the next read gets the new one", async () => {
    const read = vi.spyOn(store, "auditStepped");
    const first = (await get("/api/audit?range=30d")).json<AuditView>();
    clock += 10_000;
    await get("/api/audit?range=30d");
    expect(read).toHaveBeenCalledTimes(1);

    const changed = { ...first, flakes: [{ key: "ci/lint", count: 3 }] } as AuditView;
    read.mockResolvedValue(changed);
    clock += 31_000;
    expect((await get("/api/audit?range=30d")).json<AuditView>()).toEqual(first);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () =>
      expect((await get("/api/audit?range=30d")).json<AuditView>().flakes).toHaveLength(1),
    );
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rejects an invalid range", async () => {
    const response = await get("/api/audit?range=14d");
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "range must be 7d, 30d, 90d, or 365d" });
  });
});

const postBody = (url: string, body: unknown) =>
  app.inject({ method: "POST", url, headers: json, payload: JSON.stringify(body) });

describe("Comms API", () => {
  it("keeps ended runs and old crew traffic behind explicit history, including an empty current view", async () => {
    store.upsertRun(
      run({ id: "old-crew", agentId: "alpha", startedAt: NOW - 2 * HOUR, endedAt: NOW - HOUR }),
    );
    store.upsertRun(run({ id: "live-crew", agentId: "beta", startedAt: NOW - HOUR }));
    const old = commsRow("alpha", "crew", "Ended run handoff", NOW - 90 * 60_000);
    commsRow("beta", "crew", "Live crew update", NOW - 10 * 60_000);
    commsRow("CAPCOM", "crew", "Old operator update", NOW - 25 * HOUR);
    await withCommsApp(async (app) => {
      const recent = (await app.inject({ method: "GET", url: "/api/comms/crew" })).json();
      expect(recent.messages.map((m: { text: string }) => m.text)).toEqual(["Live crew update"]);
      expect(recent.hasEarlier).toBe(true);
      const history = (
        await app.inject({ method: "GET", url: "/api/comms/crew?history=1" })
      ).json();
      expect(history.messages.some((m: { id: string }) => m.id === old.id)).toBe(true);
      expect(history.messages).toHaveLength(3);
      expect(
        (await app.inject({ method: "GET", url: "/api/comms/crew?history=bad" })).statusCode,
      ).toBe(400);
    });
  });
  const commsConfig = (): CcConfig => ({
    ...config,
    crew: {
      worktrees: join(dir, "worktrees"),
      maxSeats: 4,
      sessions: [
        {
          id: "crew",
          repoId: "shop-app",
          checkout: join(dir, "checkout"),
          seats: [
            {
              id: "flight",
              role: "FLIGHT",
              accountId: "claude-main",
              model: "haiku",
              area: [],
            },
            {
              id: "alpha",
              role: "GUIDO",
              accountId: "claude-main",
              model: "haiku",
              area: ["apps/**"],
            },
            {
              id: "beta",
              role: "GUIDO",
              accountId: "claude-main",
              model: "haiku",
              area: ["web/**"],
            },
          ],
        },
      ],
    },
  });

  const withCommsApp = async (
    fn: (comms: FastifyInstance, delivered: ReturnType<typeof vi.fn>) => Promise<void>,
  ) => {
    const delivered = vi.fn();
    const comms = buildApp({
      config: commsConfig(),
      store,
      bus,
      now: () => clock,
      knownSecrets: async () => [],
      deliverComms: delivered,
    });
    await comms.ready();
    try {
      await fn(comms, delivered);
    } finally {
      await comms.close();
    }
  };

  const commsRow = (
    from: string,
    to: string,
    text: string,
    at = clock,
    ticket: string | null = null,
    ref?: string,
    label?: "question" | "handoff" | "blocker",
  ) => {
    const row = store.addComms({
      at,
      from,
      to,
      ticket,
      text,
      ref,
      label,
      mentions: text.includes("@CAPCOM") ? ["CAPCOM"] : [],
    });
    if (row === null) throw new Error("Comms row was not stored");
    clock++;
    return row;
  };

  it("returns cursor-derived unread counts for every page scope and keeps scopes isolated", async () => {
    const crew = commsRow("alpha", "crew", "crew");
    const flight = commsRow("CAPCOM", "flight", "flight");
    const inbox = commsRow("beta", "alpha", "inbox");
    const all = commsRow("alpha", "CAPCOM", "all");
    await withCommsApp(async (comms) => {
      const getComms = async (url: string) => (await comms.inject({ method: "GET", url })).json();
      const read = (scope: string, messageId: string) =>
        comms.inject({
          method: "POST",
          url: "/api/comms/read",
          headers: json,
          payload: { scope, messageId },
        });
      for (const [url, scope, id, key] of [
        ["/api/comms/crew", "crew", crew.id, "unread"],
        ["/api/comms/flight", "flight", flight.id, "unread"],
        ["/api/comms/agents/alpha", "agent-all:alpha", all.id, "unread"],
        ["/api/comms/agents/alpha", "inbox:alpha", inbox.id, "inboxUnread"],
      ] as const) {
        expect((await getComms(url))[key]).toBeGreaterThan(0);
        expect((await read(scope, id)).statusCode).toBe(200);
        expect((await getComms(url))[key]).toBe(0);
      }
      const agent = await getComms("/api/comms/agents/alpha");
      expect(agent).toMatchObject({
        cursor: all.id,
        inboxCursor: inbox.id,
        unread: 0,
        inboxUnread: 0,
      });
      expect((await getComms("/api/comms/crew")).cursor).toBe(crew.id);
      expect((await getComms("/api/comms/flight")).cursor).toBe(flight.id);
    });
  });

  it("GET /api/comms/counts gives each seat's last-24-hour count and the unread counts of its agent page", async () => {
    commsRow("beta", "alpha", "old", clock - 25 * 3_600_000);
    commsRow("beta", "alpha", "new one", clock - 3_600_000);
    commsRow("alpha", "CAPCOM", "new two", clock - 3_600_000);
    await withCommsApp(async (comms) => {
      const counts = (await comms.inject({ method: "GET", url: "/api/comms/counts" })).json() as {
        id: string;
        contacts: number;
        recent24h: number;
        unread: number;
        directUnread: number;
      }[];
      expect(counts.map((c) => c.id)).toEqual(["flight", "alpha", "beta"]);
      const alpha = counts.find((c) => c.id === "alpha");
      expect(alpha?.recent24h).toBe(2);
      const page = (await comms.inject({ method: "GET", url: "/api/comms/agents/alpha" })).json();
      expect(alpha).toEqual({
        id: "alpha",
        contacts: page.contacts.reduce((n: number, c: { count: number }) => n + c.count, 0),
        recent24h: 2,
        unread: page.unread,
        directUnread: page.directUnread,
      });
      expect(alpha?.contacts).toBeGreaterThan(0);
      expect(counts.find((c) => c.id === "beta")?.recent24h).toBe(1);
    });
  });

  it("sends, reacts to, and pins CAPCOM messages with validation and exactly-once direct delivery", async () => {
    await withCommsApp(async (comms, delivered) => {
      const postComms = (url: string, payload: object) =>
        comms.inject({ method: "POST", url, headers: json, payload });
      const sent = await postComms("/api/comms", {
        to: "alpha",
        text: "operator @beta",
        label: "question",
        ref: "#703",
      });
      expect(sent.statusCode).toBe(200);
      const message = sent.json().message;
      expect(message).toMatchObject({
        from: "CAPCOM",
        operator: true,
        label: "question",
        ref: "#703",
      });
      expect(delivered).toHaveBeenCalledTimes(2);
      expect(delivered).toHaveBeenCalledWith("alpha", "operator @beta", "CAPCOM");
      expect(delivered).toHaveBeenCalledWith("beta", "operator @beta", "CAPCOM");
      expect(
        (
          await postComms(`/api/comms/${message.id}/reactions`, {
            reaction: "cant",
            reason: "blocked",
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await comms.inject({
            method: "PUT",
            url: `/api/comms/${message.id}/pin`,
            headers: json,
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await comms.inject({
            method: "DELETE",
            url: `/api/comms/${message.id}/pin`,
            headers: json,
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      for (const payload of [
        { to: "nobody", text: "x" },
        { to: "alpha", text: "x", label: "wrong" },
        { to: "alpha", text: "x", ref: "703" },
        { to: "alpha", text: "x", extra: true },
      ])
        expect((await postComms("/api/comms", payload)).statusCode).toBe(400);
      for (const payload of [
        { reaction: "nope" },
        { reaction: "cant" },
        { reaction: "seen", reason: "why" },
      ])
        expect((await postComms(`/api/comms/${message.id}/reactions`, payload)).statusCode).toBe(
          400,
        );
    });
  });

  it("rejects malformed reaction and pin message IDs without adding related rows", async () => {
    const message = commsRow("alpha", "beta", "stored");
    await withCommsApp(async (comms) => {
      for (const [method, url, payload] of [
        ["POST", "/api/comms/1/reactions", { reaction: "seen" }],
        ["PUT", "/api/comms/1/pin", {}],
      ] as const)
        expect((await comms.inject({ method, url, headers: json, payload })).statusCode).toBe(400);
    });
    expect(store.commsReactions(message.id)).toEqual([]);
    expect(store.commsPins()).toEqual([]);
  });

  it("serves each link's count with its newest message for the Comms graph", async () => {
    commsRow("alpha", "beta", "first");
    const newest = commsRow("alpha", "beta", `second ${"x".repeat(400)}`);
    commsRow("beta", "alpha", "back");
    // Outside the 24h window: neither counted nor the newest.
    commsRow("beta", "crew", "old", clock - 25 * 60 * 60 * 1000);
    await withCommsApp(async (comms) => {
      const links = (await comms.inject({ method: "GET", url: "/api/comms/links" })).json().links;
      expect(links).toHaveLength(2);
      const forward = links.find((l: { from: string }) => l.from === "alpha");
      expect(forward).toMatchObject({
        from: "alpha",
        to: "beta",
        count: 2,
        lastId: newest.id,
        lastAt: newest.at,
      });
      expect(forward.lastText).toBe(newest.text.slice(0, 200));
      expect(links.find((l: { from: string }) => l.from === "beta")).toMatchObject({
        to: "alpha",
        count: 1,
        lastText: "back",
      });
    });
  });

  it("reports each sender's p95 message length over the shared 24-hour Comms range", async () => {
    commsRow("alpha", "crew", "a");
    commsRow("alpha", "crew", "x".repeat(101));
    commsRow("beta", "crew", "z".repeat(20));
    commsRow("alpha", "crew", "old", clock - 25 * 60 * 60 * 1000);
    await withCommsApp(async (comms) => {
      const metrics = (await comms.inject({ method: "GET", url: "/api/comms/metrics" })).json();
      expect(metrics).toMatchObject({
        p95BySeat: [
          { seatId: "alpha", p95: 96, n: 2 },
          { seatId: "beta", p95: 20, n: 1 },
        ],
      });
    });
  });

  it("keeps a link's count but not its words when an end is no Comms agent", async () => {
    commsRow("alpha", "gone-seat", "private words");
    await withCommsApp(async (comms) => {
      const links = (await comms.inject({ method: "GET", url: "/api/comms/links" })).json().links;
      expect(links).toEqual([{ from: "alpha", to: "gone-seat", count: 1 }]);
    });
  });

  it("reports chatter rounds, run token cost, and FLIGHT's single step-in", async () => {
    const ticket = "shop-app#706";
    for (let round = 0; round < 7; round++) {
      commsRow("alpha", "beta", `question ${round}`, clock, ticket);
      commsRow("beta", "alpha", `reply ${round}`, clock, ticket);
    }
    const steppedInAt = clock;
    commsRow("flight", "alpha", "Settle on the existing contract.", steppedInAt, ticket);
    store.upsertRun(
      run({
        id: "alpha-run",
        agentId: "alpha",
        ticket,
        startedAt: NOW - HOUR,
        tokens: { input: 10, output: 2, cacheRead: 1, cacheCreate: 0 },
      }),
    );
    store.upsertRun(
      run({
        id: "beta-run",
        agentId: "beta",
        ticket,
        startedAt: NOW - HOUR,
        tokens: { input: 3, output: 4, cacheRead: 0, cacheCreate: 0 },
      }),
    );
    await withCommsApp(async (comms) => {
      expect((await comms.inject({ method: "GET", url: "/api/comms/chatter" })).json()).toEqual({
        pairs: [
          expect.objectContaining({
            from: "alpha",
            to: "beta",
            ticket,
            rounds: 7,
            tokens: 20,
            flightSteppedInAt: steppedInAt,
          }),
        ],
      });
      const links = (await comms.inject({ method: "GET", url: "/api/comms/links" })).json().links;
      expect(
        links.find(
          (link: { from: string; to: string }) => link.from === "alpha" && link.to === "beta",
        ),
      ).toMatchObject({ tokens: 20 });
      expect(store.notes().filter((note) => note.key.startsWith("chatter:"))).toHaveLength(1);
      commsRow("alpha", "beta", "another question", clock, ticket);
      expect(store.notes().filter((note) => note.key.startsWith("chatter:"))).toHaveLength(1);
    });
  });

  describe("a round note", () => {
    const ticket = "shop-app#706";
    const KEY = `chatter:${ticket}:alpha:beta`;
    const MIN = 60_000;
    const chatterNotes = () => store.notes().filter((note) => note.key.startsWith("chatter:"));
    let said = 0;
    const round = (at: number, on = ticket, a = "alpha", b = "beta") => {
      commsRow(a, b, `question ${said++}`, at, on);
      commsRow(b, a, `reply ${said++}`, at, on);
    };
    const rounds = (n: number, at: number, on = ticket, a = "alpha", b = "beta") => {
      for (let i = 0; i < n; i++) round(at, on, a, b);
    };

    it("clears once the pair is quiet for the window, on another pair's message, and is raised again", () => {
      const T = clock; // commsRow moves `clock` on with every row
      rounds(7, T);
      rounds(7, T, "shop-app#708", "gamma", "delta");
      expect(chatterNotes()).toHaveLength(2);
      // the other pair keeps talking
      round(T + HOUR, "shop-app#708", "gamma", "delta");
      // exactly the window after the quiet pair's last message: still open
      commsRow("omega", "alpha", "a message with no ticket", T + 2 * HOUR);
      expect(chatterNotes()).toHaveLength(2);
      // one millisecond later only the quiet pair's note goes, with nobody dismissing it
      round(T + 2 * HOUR + 1, "shop-app#708", "gamma", "delta");
      expect(chatterNotes().map((note) => note.key)).toEqual(["chatter:shop-app#708:delta:gamma"]);
      rounds(7, T + 5 * HOUR);
      expect(chatterNotes().map((note) => note.key)).toContain(KEY);
    });

    it("is raised anew, undismissed, when the quiet pair itself is the next to speak", () => {
      const T = clock;
      rounds(7, T);
      expect(store.dismissNote(KEY, T + MIN)).toBe(true);
      rounds(7, T + 3 * HOUR);
      const note = chatterNotes()[0];
      expect(note?.at).toBe(T + 3 * HOUR);
      expect(note?.dismissedAt).toBeNull();
    });

    it("clears on a ticket stored with no repo, and such a note belongs to no repo", () => {
      const T = clock;
      rounds(7, T, "#706");
      rounds(7, T, "PR 12", "gamma", "delta");
      expect(chatterNotes().map((note) => [note.key, note.repoId])).toEqual([
        ["chatter:#706:alpha:beta", null],
        ["chatter:PR 12:delta:gamma", null],
      ]);
      commsRow("omega", "alpha", "a message with no ticket", T + 3 * HOUR);
      expect(chatterNotes()).toEqual([]);
    });

    it("stays, and stays dismissed, while the pair keeps talking past the first window", () => {
      const T = clock;
      rounds(6, T);
      round(T + 115 * MIN);
      expect(chatterNotes()).toHaveLength(1);
      expect(store.dismissNote(KEY, T + 116 * MIN)).toBe(true);
      // the six early rounds have left the window, so the pair is back under the limit, but talking
      commsRow("omega", "alpha", "a message with no ticket", T + 121 * MIN);
      round(T + 122 * MIN);
      rounds(6, T + 123 * MIN);
      const note = chatterNotes()[0];
      expect(note?.at).toBe(T + 115 * MIN);
      expect(note?.dismissedAt).toBe(T + 116 * MIN);
    });

    it("is not cleared by a message stored with a time before the pair's last one", () => {
      const T = clock;
      rounds(7, T);
      commsRow("omega", "alpha", "stored late with an earlier time", T - 3 * HOUR);
      expect(chatterNotes()).toHaveLength(1);
    });
  });

  it("does not flag chatter whose seven rounds span more than two hours", async () => {
    const ticket = "shop-app#706";
    for (let round = 0; round < 7; round++) {
      const at = clock - (7 - round) * 30 * 60_000;
      commsRow("alpha", "beta", `question ${round}`, at, ticket);
      commsRow("beta", "alpha", `reply ${round}`, at + 1, ticket);
    }
    await withCommsApp(async (comms) => {
      expect((await comms.inject({ method: "GET", url: "/api/comms/chatter" })).json()).toEqual({
        pairs: [],
      });
    });
    expect(store.notes().filter((note) => note.key.startsWith("chatter:"))).toEqual([]);
  });

  it("only records FLIGHT stepping into the flagged pair after it crosses the threshold", async () => {
    const ticket = "shop-app#706";
    commsRow("flight", "gamma", "unrelated", clock, ticket);
    for (let round = 0; round < 7; round++) {
      commsRow("alpha", "beta", `question ${round}`, clock, ticket);
      commsRow("beta", "alpha", `reply ${round}`, clock, ticket);
    }
    await withCommsApp(async (comms) => {
      const pairs = (await comms.inject({ method: "GET", url: "/api/comms/chatter" })).json().pairs;
      expect(pairs[0]).toMatchObject({ flightSteppedInAt: null });
      const steppedInAt = clock;
      commsRow("flight", "beta", "Use the existing contract.", steppedInAt, ticket);
      expect(
        (await comms.inject({ method: "GET", url: "/api/comms/chatter" })).json().pairs[0],
      ).toMatchObject({
        flightSteppedInAt: steppedInAt,
      });
    });
  });

  it("reports the wait and FLIGHT deadline for unanswered questions and blockers", async () => {
    const question = commsRow(
      "alpha",
      "beta",
      "Which approach?",
      clock - 9 * 60_000,
      "shop-app#703",
      undefined,
      "question",
    );
    commsRow(
      "alpha",
      "beta",
      "I am blocked",
      clock - 15 * 60_000,
      "shop-app#703",
      undefined,
      "blocker",
    );
    await withCommsApp(async (comms) => {
      const response = await comms.inject({ method: "GET", url: "/api/comms/open" });
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      const items = response.json().items;
      expect(items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: question.id,
            label: "question",
            from: "alpha",
            to: "beta",
            ticket: "shop-app#703",
            waitedMs: clock - question.at,
            nextStep: "flight",
            nextAt: question.at + 15 * 60_000,
          }),
          expect.objectContaining({
            label: "blocker",
            nextStep: "flight-not-triaging",
            waitedMs: 15 * 60_000 + 1,
          }),
        ]),
      );
    });
  });

  it("stops counting an ask as open once anyone answers it or its ticket or PR is closed", async () => {
    const ask = (text: string, ticket: string | null, ref?: string) =>
      commsRow("alpha", "beta", text, clock, ticket, ref, "question");
    const answeredByOther = ask("Answered by FLIGHT", null);
    store.addComms({
      at: clock++,
      from: "flight",
      to: "alpha",
      ticket: null,
      text: "Use the contract.",
      replyTo: answeredByOther.id,
    });
    const ticketClosed = ask("Ticket closed", "shop-app#801");
    const prMerged = ask("PR merged", "shop-app#802", "PR 812");
    const real = ask("Still waiting", "shop-app#803");
    const board = (n: number, closed: boolean) => ({
      repoId: "shop-app",
      issueNumber: n,
      title: `Issue ${n}`,
      status: closed ? "Done" : "In progress",
      state: "in progress" as const,
      labels: [],
      assignees: [],
      priority: null,
      updatedAt: clock,
      url: "",
      stage: null,
      owner: "Agent" as const,
      parent: null,
      subIssues: null,
      blockedBy: [],
      milestone: null,
      size: null,
      closed,
      prioritySource: null,
      createdAt: clock,
      itemId: null,
      projectId: null,
    });
    store.replaceBoard("shop-app", [board(801, true), board(802, false), board(803, false)]);
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 812,
          title: "merged",
          url: "",
          branch: "fix/802",
          ticket: "shop-app#802",
          state: "merged",
          isDraft: false,
          review: null,
          ci: null,
          createdAt: clock,
          updatedAt: clock,
          mergedAt: clock,
          headSha: null,
          mergeable: null,
        },
      ],
      clock,
    );
    await withCommsApp(async (comms) => {
      const ids = (await comms.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.map((i: { id: string }) => i.id);
      expect(ids).toContain(real.id);
      expect(ids).not.toContain(answeredByOther.id);
      expect(ids).not.toContain(ticketClosed.id);
      expect(ids).not.toContain(prMerged.id);
      // the PR cache dropping the merged row does not reopen its ask
      store.sweepPullRequests("shop-app", [], clock + 1);
      const later = (await comms.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.map((i: { id: string }) => i.id);
      expect(later).toContain(real.id);
      expect(later).not.toContain(prMerged.id);
      // nor does the board dropping the closed ticket's row
      store.replaceBoard("shop-app", [board(802, false), board(803, false)]);
      const afterBoard = (await comms.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.map((i: { id: string }) => i.id);
      expect(afterBoard).toContain(real.id);
      expect(afterBoard).not.toContain(ticketClosed.id);
    });
  });

  describe("an ask about closed work stays settled when the cache drops its row", () => {
    const REASON = "Its ticket or PR was closed";
    const openIds = (comms: Awaited<ReturnType<typeof buildApp>>) =>
      comms
        .inject({ method: "GET", url: "/api/comms/open" })
        .then((r) => r.json().items.map((i: { id: string }) => i.id) as string[]);
    const issue = (n: number, closed: boolean) => ({
      repoId: "shop-app",
      issueNumber: n,
      title: `Issue ${n}`,
      status: closed ? "Done" : "In progress",
      state: "in progress" as const,
      labels: [],
      assignees: [],
      priority: null,
      updatedAt: clock,
      url: "",
      stage: null,
      owner: "Agent" as const,
      parent: null,
      subIssues: null,
      blockedBy: [],
      milestone: null,
      size: null,
      closed,
      prioritySource: null,
      createdAt: clock,
      itemId: null,
      projectId: null,
    });
    const closedPr = (number: number) => ({
      repoId: "shop-app",
      number,
      title: "closed",
      url: "",
      branch: `fix/${number}`,
      ticket: `shop-app#${number}`,
      state: "closed" as const,
      isDraft: false,
      review: null,
      ci: null,
      createdAt: clock,
      updatedAt: clock,
      mergedAt: null,
      headSha: null,
      mergeable: null,
    });

    it("when the board refresh drops the closed ticket", async () => {
      const ask = commsRow("alpha", "beta", "Q", clock, "shop-app#801", undefined, "question");
      const real = commsRow(
        "alpha",
        "beta",
        "Waiting",
        clock,
        "shop-app#803",
        undefined,
        "question",
      );
      store.replaceBoard("shop-app", [issue(801, true), issue(803, false)]);
      store.replaceBoard("shop-app", [issue(803, false)]);
      await withCommsApp(async (comms) => {
        const ids = await openIds(comms);
        expect(ids).toContain(real.id);
        expect(ids).not.toContain(ask.id);
      });
      expect(store.commsSettlement(ask.id)?.reason).toBe(REASON);
    });

    it.each([
      ["a PR sweep", (at: number) => store.sweepPullRequests("shop-app", [], at)],
      ["a PR replace", (at: number) => store.replacePullRequests("shop-app", [], at)],
    ])("when %s drops a closed, unmerged PR", async (_name, drop) => {
      const ask = commsRow("alpha", "beta", "Q", clock, "shop-app#813", "PR 813", "question");
      const real = commsRow(
        "alpha",
        "beta",
        "Waiting",
        clock,
        "shop-app#814",
        "PR 814",
        "question",
      );
      store.upsertPullRequests("shop-app", [closedPr(813)], clock);
      drop(clock + 1);
      await withCommsApp(async (comms) => {
        const ids = await openIds(comms);
        expect(ids).toContain(real.id);
        expect(ids).not.toContain(ask.id);
      });
      expect(store.commsSettlement(ask.id)?.reason).toBe(REASON);
    });
  });

  it("keeps an ask whose merged PR survives only in the history out of the open list", async () => {
    const ask = commsRow("alpha", "beta", "Old PR", clock, "shop-app#810", "PR 820", "question");
    const real = commsRow("alpha", "beta", "Waiting", clock, "shop-app#811", "PR 821", "question");
    store.upsertPullRequests(
      "shop-app",
      [820].map((number) => ({
        repoId: "shop-app",
        number,
        title: "old",
        url: "",
        branch: "fix/810",
        ticket: "shop-app#810",
        state: "merged" as const,
        isDraft: false,
        review: null,
        ci: null,
        createdAt: clock,
        updatedAt: clock,
        mergedAt: clock,
        headSha: null,
        mergeable: null,
      })),
      clock,
    );
    // the live row is gone before this code ran: only the history is left
    (store as unknown as { db: { exec(sql: string): void } }).db.exec("DELETE FROM pull_requests");
    await withCommsApp(async (comms) => {
      const ids = (await comms.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.map((i: { id: string }) => i.id);
      expect(ids).toContain(real.id);
      expect(ids).not.toContain(ask.id);
    });
  });

  it("lists recent Comms messages newest first, after the since cursor, within the cap", async () => {
    const first = commsRow("alpha", "beta", "one", clock, null, "PR 1", "question");
    const second = commsRow("beta", "alpha", "two");
    const third = commsRow("alpha", "crew", "three");
    await withCommsApp(async (comms) => {
      const all = await comms.inject({ method: "GET", url: "/api/comms/feed" });
      expect(all.statusCode).toBe(200);
      expect(all.json().messages).toEqual([
        {
          id: third.id,
          at: third.at,
          from: "alpha",
          to: "crew",
          label: "none",
          ref: null,
          text: "three",
          senderKind: null,
        },
        {
          id: second.id,
          at: second.at,
          from: "beta",
          to: "alpha",
          label: "none",
          ref: null,
          text: "two",
          senderKind: null,
        },
        {
          id: first.id,
          at: first.at,
          from: "alpha",
          to: "beta",
          label: "question",
          ref: "PR 1",
          text: "one",
          senderKind: null,
        },
      ]);
      const after = await comms.inject({
        method: "GET",
        url: `/api/comms/feed?since=${encodeURIComponent(first.id)}`,
      });
      expect(after.json().messages.map((m: { id: string }) => m.id)).toEqual([third.id, second.id]);
      const capped = await comms.inject({ method: "GET", url: "/api/comms/feed?limit=1" });
      expect(capped.json().messages.map((m: { id: string }) => m.id)).toEqual([third.id]);
      commsRow("alpha", "beta", "y".repeat(500));
      const long = await comms.inject({ method: "GET", url: "/api/comms/feed?limit=1" });
      expect(long.json().messages[0].text).toHaveLength(280);
      const tooMany = await comms.inject({ method: "GET", url: "/api/comms/feed?limit=100000" });
      expect(tooMany.statusCode).toBe(400);
      const bad = await comms.inject({ method: "GET", url: "/api/comms/feed?since=nope" });
      expect(bad.statusCode).toBe(400);
    });
  });

  it("gives each open item its message text, capped, and lists open seat questions", async () => {
    const long = "x".repeat(500);
    const short = commsRow("alpha", "beta", "Which approach?", clock, null, undefined, "question");
    const big = commsRow("alpha", "beta", long, clock, null, undefined, "blocker");
    const askedAt = clock++;
    const id = store.addQuestion({
      agentId: "alpha",
      runId: "r-alpha",
      text: "May I change the schema?",
      at: askedAt,
    });
    await withCommsApp(async (comms) => {
      const items = (await comms.inject({ method: "GET", url: "/api/comms/open" })).json().items;
      expect(items.find((i: { id: string }) => i.id === short.id).text).toBe("Which approach?");
      const bigText = items.find((i: { id: string }) => i.id === big.id).text as string;
      expect(bigText.length).toBeLessThan(long.length);
      expect(bigText.startsWith("xxx")).toBe(true);
      expect(items).toContainEqual(
        expect.objectContaining({
          id: `ask:${id}`,
          label: "question",
          from: "alpha",
          to: "flight",
          text: "May I change the schema?",
          waitedMs: clock - askedAt,
        }),
      );
      store.answerQuestion(id, clock);
      const after = (await comms.inject({ method: "GET", url: "/api/comms/open" })).json().items;
      expect(after.some((i: { id: string }) => i.id === `ask:${id}`)).toBe(false);
    });
  });

  it("gives an open seat question FLIGHT's triage window, and the operator's when no FLIGHT seat exists", async () => {
    const askedAt = clock - 16 * 60_000;
    const id = store.addQuestion({
      agentId: "alpha",
      runId: "r-alpha",
      text: "Schema?",
      at: askedAt,
    });
    await withCommsApp(async (comms) => {
      const item = (await comms.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.find((i: { id: string }) => i.id === `ask:${id}`);
      expect(item).toMatchObject({
        waitedMs: 16 * 60_000,
        nextStep: "flight",
        nextAt: askedAt + FLIGHT_TRIAGE_WAIT_MS,
      });
    });
    clock = askedAt + FLIGHT_TRIAGE_WAIT_MS + 1;
    await withCommsApp(async (comms) => {
      const item = (await comms.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.find((i: { id: string }) => i.id === `ask:${id}`);
      expect(item).toMatchObject({
        nextStep: "flight-not-triaging",
        nextAt: askedAt + FLIGHT_TRIAGE_WAIT_MS,
      });
    });
    const full = commsConfig();
    if (!full.crew) throw new Error("missing crew");
    const noFlight = buildApp({
      config: {
        ...full,
        crew: {
          ...full.crew,
          sessions: full.crew.sessions.map((s) => ({
            ...s,
            seats: s.seats.filter((seat) => seat.role !== "FLIGHT"),
          })),
        },
      },
      store,
      bus,
      now: () => clock,
      knownSecrets: async () => [],
      deliverComms: vi.fn(),
    });
    await noFlight.ready();
    try {
      const item = (await noFlight.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.find((i: { id: string }) => i.id === `ask:${id}`);
      expect(item).toMatchObject({ to: "CAPCOM", nextStep: "operator", nextAt: clock });
    } finally {
      await noFlight.close();
    }
  });

  it("shows a seat question FLIGHT passed on as the operator's", async () => {
    const id = store.addQuestion({
      agentId: "alpha",
      runId: "r-alpha",
      text: "Schema?",
      at: clock - 25 * 60_000,
    });
    store.passQuestion(id, clock - 24 * 60_000);
    await withCommsApp(async (comms) => {
      const item = (await comms.inject({ method: "GET", url: "/api/comms/open" }))
        .json()
        .items.find((i: { id: string }) => i.id === `ask:${id}`);
      expect(item).toMatchObject({
        to: "CAPCOM",
        nextStep: "operator",
        nextAt: clock - 24 * 60_000,
      });
    });
  });

  it("marks a mention as needing a reply exactly while its question is open on Needs you", async () => {
    await withCommsApp(async (comms) => {
      // Needs you lists Comms questions sent after the rollout
      clock = Math.max(clock, COMMS_OPEN_ITEM_ROLLOUT_CUTOFF_AT + 1);
      const ask = store.addComms({
        at: clock++,
        from: "alpha",
        to: "CAPCOM",
        ticket: null,
        text: "Which layout?",
        label: "question",
        mentions: ["CAPCOM"],
      });
      if (ask === null) throw new Error("question not stored");
      const needsReply = async (id: string) =>
        (await comms.inject({ method: "GET", url: "/api/comms/mentions" }))
          .json()
          .mentions.find((m: { message: { id: string } }) => m.message.id === id)?.needsReply;
      // the badge counts exactly what is open on the operator's Needs you
      const onNeedsYou = async () =>
        (
          (await comms.inject({ method: "GET", url: "/api/attention" })).json() as {
            key: string;
            owner: string;
          }[]
        ).some((i) => i.key.endsWith(`:${ask.id}`) && i.owner === "operator");
      expect(await needsReply(ask.id)).toBe(await onNeedsYou());
      // FLIGHT passes it to the operator: on their Needs you, so on the badge
      store.addBrief({
        key: `comms-open:${ask.id}`,
        for: "operator",
        ask: "Which layout should the page use?",
        ticket: "shop-app#703",
        context: "The developer has two layouts ready and needs one.",
        recommendation: "The first one: it matches the mockup.",
        options: [
          { label: "First", answer: "Use the first layout." },
          { label: "Second", answer: "Use the second layout." },
        ],
        basis: "the developer's question",
        at: clock,
      });
      clock += COMMS_FLIGHT_ESCALATION_MS + 60_000;
      expect(await onNeedsYou()).toBe(true);
      expect(await needsReply(ask.id)).toBe(true);
      store.addComms({
        at: clock++,
        from: "CAPCOM",
        to: "alpha",
        ticket: null,
        text: "The first one.",
        replyTo: ask.id,
      });
      clock += 10_000; // past the attention memo
      expect(await needsReply(ask.id)).toBe(false);
    });
  });

  it("serves boundary-safe linked tickets, ordered mentions, pins and link counts", async () => {
    const mention = commsRow("alpha", "crew", "@CAPCOM ticket #703", clock, "shop-app#703", "#703");
    commsRow("beta", "crew", "not #7030");
    const pinned = commsRow("beta", "alpha", "pin");
    store.setCommsPinned(pinned.id, true, "CAPCOM", clock++);
    store.replaceBoard("shop-app", [
      {
        repoId: "shop-app",
        issueNumber: 703,
        title: "Comms metadata",
        status: "In progress",
        state: "in progress",
        labels: [],
        assignees: [],
        priority: null,
        updatedAt: clock,
        url: "",
        stage: null,
        owner: "Agent",
        parent: null,
        subIssues: null,
        blockedBy: [],
        milestone: null,
        size: null,
        closed: false,
        prioritySource: null,
        createdAt: clock,
        itemId: null,
        projectId: null,
      },
    ]);
    await withCommsApp(async (comms) => {
      const ticket = await comms.inject({ method: "GET", url: "/api/comms/tickets/%23703" });
      expect(ticket.json()).toMatchObject({
        ticket: {
          ref: "#703",
          linkedPr: null,
          title: "Comms metadata",
          status: "In progress",
          owner: "Agent",
          repoId: "shop-app",
          issueNumber: 703,
        },
      });
      expect(ticket.json().messages.map((m: { id: string }) => m.id)).toEqual([mention.id]);
      store.upsertPullRequests(
        "shop-app",
        [
          {
            repoId: "shop-app",
            number: 711,
            title: "linked",
            url: "",
            branch: "fix/703",
            ticket: "shop-app#703",
            state: "open",
            isDraft: false,
            review: null,
            ci: null,
            createdAt: clock,
            updatedAt: clock,
            mergedAt: null,
            headSha: null,
            mergeable: null,
          },
        ],
        clock,
      );
      const linked = store.addComms({
        at: clock++,
        from: "beta",
        to: "crew",
        ticket: null,
        text: "ignored",
        ref: "PR 711",
      });
      const linkedTicket = (
        await comms.inject({ method: "GET", url: "/api/comms/tickets/%23703" })
      ).json();
      expect(linkedTicket).toMatchObject({
        ticket: { ref: "#703", linkedPr: "PR 711" },
      });
      expect(linkedTicket.messages.map((m: { id: string }) => m.id)).toContain(linked?.id);
      expect(
        (await comms.inject({ method: "GET", url: "/api/comms/mentions" })).json().mentions[0],
      ).toMatchObject({
        message: { id: mention.id },
        seen: false,
        // a plain mention is read in the conversation; the bell counts only open asks
        needsReply: false,
      });
      expect(
        (
          await comms.inject({
            method: "POST",
            url: "/api/comms/mentions/seen",
            headers: json,
            payload: { ids: [mention.id] },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (await comms.inject({ method: "GET", url: "/api/comms/mentions" }))
          .json()
          .mentions.find((m: { message: { id: string } }) => m.message.id === mention.id).seen,
      ).toBe(true);
      expect(
        (await comms.inject({ method: "GET", url: "/api/comms/pins" })).json().messages[0].id,
      ).toBe(pinned.id);
      expect((await comms.inject({ method: "GET", url: "/api/comms/links" })).json().links).toEqual(
        expect.arrayContaining([expect.objectContaining({ from: "alpha", to: "crew", count: 1 })]),
      );
      expect(
        (await comms.inject({ method: "GET", url: "/api/comms/traffic" })).json().hours,
      ).toEqual(expect.arrayContaining([expect.objectContaining({ from: "alpha", to: "crew" })]));
    });
  });

  it("returns ticket metadata only when Comms identifies its repository", async () => {
    commsRow("alpha", "crew", "#703");
    for (const [repoId, title] of [
      ["shop-app", "Shop issue"],
      ["site-builder", "Site issue"],
    ] as const)
      store.replaceBoard(repoId, [
        {
          repoId,
          issueNumber: 703,
          title,
          status: "In progress",
          state: "in progress",
          labels: [],
          assignees: [],
          priority: null,
          updatedAt: clock,
          url: "",
          stage: null,
          owner: "Agent",
          parent: null,
          subIssues: null,
          blockedBy: [],
          milestone: null,
          size: null,
          closed: false,
          prioritySource: null,
          createdAt: clock,
          itemId: null,
          projectId: null,
        },
      ]);
    await withCommsApp(async (comms) => {
      const ticket = await comms.inject({ method: "GET", url: "/api/comms/tickets/%23703" });
      expect(ticket.json().ticket).toMatchObject({
        ref: "#703",
        title: null,
        status: null,
        owner: null,
        repoId: null,
        issueNumber: null,
      });
      commsRow("beta", "crew", "site ticket #703", clock, "site-builder#703", "#703");
      expect(
        (await comms.inject({ method: "GET", url: "/api/comms/tickets/%23703" })).json(),
      ).toMatchObject({
        ticket: {
          title: "Site issue",
          repoId: "site-builder",
          issueNumber: 703,
        },
      });
    });
  });

  it("keeps a clicked message's repository when issue numbers and PRs overlap", async () => {
    const board = (repoId: string, title: string) => ({
      repoId,
      issueNumber: 703,
      title,
      status: "In progress",
      state: "in progress" as const,
      labels: [],
      assignees: [],
      priority: null,
      updatedAt: clock,
      url: "",
      stage: null,
      owner: "Agent" as const,
      parent: null,
      subIssues: null,
      blockedBy: [],
      milestone: null,
      size: null,
      closed: false,
      prioritySource: null,
      createdAt: clock,
      itemId: null,
      projectId: null,
    });
    store.replaceBoard("shop-app", [board("shop-app", "Shop issue")]);
    store.replaceBoard("site-builder", [board("site-builder", "Site issue")]);
    const clicked = commsRow("alpha", "crew", "Shop ticket #703", clock, "shop-app#703");
    const other = commsRow("beta", "crew", "Site ticket #703", clock, "site-builder#703");
    store.upsertPullRequests(
      "site-builder",
      [
        {
          repoId: "site-builder",
          number: 711,
          title: "other repo only",
          url: "",
          branch: "fix/703",
          ticket: "site-builder#703",
          state: "open",
          isDraft: false,
          review: null,
          ci: null,
          createdAt: clock,
          updatedAt: clock,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      clock,
    );
    await withCommsApp(async (comms) => {
      const shop = (
        await comms.inject({
          method: "GET",
          url: "/api/comms/tickets/%23703?ticket=shop-app%23703",
        })
      ).json();
      expect(shop.ticket).toMatchObject({
        linkedPr: null,
        title: "Shop issue",
        repoId: "shop-app",
        issueNumber: 703,
      });
      expect(shop.messages.map((message: { id: string }) => message.id)).toEqual([clicked.id]);

      const site = (
        await comms.inject({
          method: "GET",
          url: "/api/comms/tickets/%23703?ticket=site-builder%23703",
        })
      ).json();
      expect(site.ticket).toMatchObject({
        linkedPr: "PR 711",
        title: "Site issue",
        repoId: "site-builder",
        issueNumber: 703,
      });
      expect(site.messages.map((message: { id: string }) => message.id)).toEqual([other.id]);
    });
  });

  it("uses a PR link's ticket only as repository context", async () => {
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 711,
          title: "linked",
          url: "",
          branch: "fix/703",
          ticket: "shop-app#703",
          state: "open",
          isDraft: false,
          review: null,
          ci: null,
          createdAt: clock,
          updatedAt: clock,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      clock,
    );
    const clicked = commsRow("alpha", "crew", "Please review PR 711", clock, "shop-app#999");
    const thread = commsRow("beta", "crew", "Work on #703", clock, "shop-app#703", "#703");
    const otherRepo = commsRow("gamma", "crew", "Work on #703", clock, "site-builder#703", "#703");
    await withCommsApp(async (comms) => {
      const result = (
        await comms.inject({
          method: "GET",
          url: "/api/comms/tickets/PR%20711?ticket=shop-app%23999",
        })
      ).json();
      expect(result.ticket).toMatchObject({ ref: "#703", linkedPr: "PR 711" });
      expect(result.messages.map((message: { id: string }) => message.id)).toEqual([
        clicked.id,
        thread.id,
      ]);
      expect(result.messages.map((message: { id: string }) => message.id)).not.toContain(
        otherRepo.id,
      );
    });
  });
});

const run = (over: Partial<Run>): Run => ({
  id: "r",
  agentId: "shop-app-ta",
  repoId: "shop-app",
  seq: 1,
  startedAt: NOW - HOUR,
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

/** A valid `POST /api/repos` body: a repo in neither the fixture nor the example config. */
const NEW_REPO = {
  id: "studio",
  github: "octo-org/studio",
  project: 4,
  statusMap: { Todo: "planned", Done: "done" },
};

/** `[method, url, body?]`: a POST is sent with its valid body (default `{}`). */
const API_ROUTES: [string, string, object?][] = [
  ["GET", "/api/audit"],
  ["GET", "/api/audit/models"],
  ["GET", "/api/audit/report"],
  ["GET", "/api/qa/history"],
  ["GET", "/api/qa/history/native/:id"],
  ["GET", "/api/qa-reports?repoId=shop-app&prNumber=12"],
  ["POST", "/api/qa-reports/import", {}],
  ["GET", "/api/qa-reports/:id"],
  ["GET", "/api/qa-reports/:id/markdown"],
  ["GET", "/api/qa-report-assets/:id"],
  ["GET", "/api/attention-material-assets/:id"],
  ["GET", "/api/agents/shop-app-ta/runs"],
  ["GET", "/api/agents/guido-1/runs"],
  ["GET", "/api/agents/shop-app-ta/stream"],
  ["GET", "/api/comms/guido-1"],
  ["POST", "/api/comms/guido-1/read", { messageIds: [] }],
  ["GET", "/api/comms/crew"],
  ["GET", "/api/comms/flight"],
  ["GET", "/api/comms/agents/guido-1"],
  ["GET", "/api/comms/counts"],
  ["GET", "/api/comms/ticket-counts"],
  ["GET", "/api/comms/agents/guido-1/contacts/CAPCOM"],
  ["GET", "/api/comms/pairs/guido-1/CAPCOM"],
  ["GET", "/api/comms/tickets/%237"],
  ["GET", "/api/comms/mentions"],
  ["POST", "/api/comms/mentions/seen", { ids: [] }],
  ["GET", "/api/comms/pins"],
  ["GET", "/api/comms/links"],
  ["GET", "/api/comms/metrics"],
  ["GET", "/api/comms/traffic"],
  ["GET", "/api/comms/chatter"],
  ["GET", "/api/comms/open"],
  ["GET", "/api/comms/feed"],
  ["POST", "/api/comms/read", { scope: "crew", messageId: "comms:1" }],
  ["POST", "/api/comms", { to: "guido-1", text: "hello" }],
  ["POST", "/api/comms/comms:1/reactions", { reaction: "seen" }],
  ["GET", "/api/comms/comms:1/reply-route"],
  ["GET", "/api/comms/comms:1/state"],
  ["POST", "/api/attention/unknown/choose", { optionId: "yes", briefAt: 1 }],
  [
    "POST",
    "/api/attention/unknown/materials",
    {
      repoId: "shop-app",
      sourceCommit: "a".repeat(40),
      sourcePath: "docs/plan.md",
      label: "Plan",
    },
  ],
  ["GET", "/api/attention/unknown/materials"],
  ["GET", "/api/attention/unknown/thread"],
  ["POST", "/api/attention/unknown/clear", {}],
  ["GET", "/api/attention/unknown/choice"],
  ["PUT", "/api/comms/comms:1/pin", {}],
  ["DELETE", "/api/comms/comms:1/pin", {}],
  ["GET", "/api/agents/shop-app-ta/files"],
  ["GET", "/api/agents/shop-app-ta/files/diff?path=a.ts"],
  ["GET", "/api/agents/guido-1/stream"],
  ["GET", "/api/agents/guido-1/files"],
  ["GET", "/api/limits"],
  ["GET", "/api/limits/github"],
  ["GET", "/api/repos"],
  ["GET", "/api/previews"],
  ["GET", "/api/disk-use"],
  ["POST", "/api/previews", { pr: 41 }],
  ["DELETE", "/api/previews/41", {}],
  ["POST", "/api/previews/41/activity", {}],
  ["POST", "/api/repos", NEW_REPO],
  ["POST", "/api/repos/onboard"],
  ["GET", "/api/repos/shop-app/rules"],
  ["POST", "/api/repos/shop-app/rules", {}],
  [
    "POST",
    "/api/repos/shop-app/setup",
    {
      defaultAccountId: "claude-main",
      guidance: {
        priority: [],
        milestone: [],
        labels: [],
        labelMode: "any",
        avoid: [],
        direction: "",
      },
    },
  ],
  ["GET", "/api/repos/profiles"],
  ["POST", "/api/repos/preview", { github: "octo-org/studio", project: 4 }],
  [
    "POST",
    "/api/repos/checkout-preview",
    { github: "o/shop-app", source: "/nope", branch: "main" },
  ],
  ["GET", "/api/boards/shop-app"],
  ["GET", "/api/boards/shop-app/setup"],
  ["GET", "/api/boards/shop-app/items/7"],
  ["GET", "/api/tickets/shop-app/7"],
  ["GET", "/api/plans"],
  ["GET", "/api/plan-assets/:id"],
  ["POST", "/api/plans/shop-app/7/approve", {}],
  ["POST", "/api/plans/shop-app/7/send-back", { note: "Smaller." }],
  ["GET", "/api/tickets/shop-app/7/set-aside"],
  ["POST", "/api/tickets/shop-app/7/set-aside/3/answer", { text: "x" }],
  ["POST", "/api/boards/shop-app/setup"],
  ["GET", "/api/repos/shop-app/prs"],
  ["GET", "/api/repos/shop-app/prs/4"],
  ["GET", "/api/repos/shop-app/prs?linked=1"],
  ["GET", "/api/escalations"],
  ["GET", "/api/drafts"],
  ["GET", "/api/drafts/history"],
  ["POST", "/api/drafts/guido-1/post"],
  ["POST", "/api/drafts/guido-1/discard"],
  ["POST", "/api/drafts/guido-1/copied"],
  ["POST", "/api/attention/person:101:1/replies/review/post"],
  ["GET", "/api/flight"],
  ["GET", "/api/prs/flow"],
  ["GET", "/api/dependencies"],
  ["GET", "/api/flight/orders"],
  ["GET", "/api/flight/orders/:id"],
  ["POST", "/api/flight/orders", { text: "Fixture order" }],
  ["POST", "/api/flight/orders/:id/revoke", {}],
  ["GET", "/api/flight/instructions"],
  ["GET", "/api/sessions"],
  ["GET", "/api/sessions/apps"],
  ["POST", "/api/sessions/apps/:seat/:action", {}],
  ["GET", "/api/sessions/sidebar"],
  ["POST", "/api/sessions/sidebar", { on: true }],
  ["GET", "/api/sessions/roles"],
  ["POST", "/api/sessions", { folder: "/tmp", worktree: false, role: "GUIDO", message: "hi" }],
  ["POST", "/api/sessions/:id/focus", {}],
  ["POST", "/api/sessions/:id/send", { text: "hello" }],
  ["POST", "/api/sessions/:id/app", {}],
  ["POST", "/api/sessions/:id/checks", {}],
  ["POST", "/api/sessions/checks", { repo: "/r", on: true }],
  ["GET", "/api/seats/guido-1/instructions"],
  ["POST", "/api/seats/guido-1/instructions", { kind: "text", text: "Fixture instruction" }],
  ["POST", "/api/seats/guido-1/instructions/:instructionId/revoke", {}],
  ["GET", "/api/flight/brief"],
  ["GET", "/api/flight/incoming"],
  ["GET", "/api/flight/schedule"],
  ["GET", "/api/flight/summary"],
  ["GET", "/api/flight/ledger"],
  ["GET", "/api/flight/memory?repo=shop-app"],
  ["PUT", "/api/flight/memory/:repo/:topic", { kind: "lesson", body: "note", source: "test" }],
  [
    "POST",
    "/api/flight/approvals",
    {
      rule: "repo-rules",
      scope: "git push origin main",
      until: "2026-10-17T13:00:00Z",
      reason: "route table",
    },
  ],
  ["DELETE", "/api/flight/memory/:repo/:topic"],
  ["POST", "/api/flight/runaway/lift"],
  ["GET", "/api/health"],
  ["GET", "/api/machine"],
  ["GET", "/api/waste"],
  ["GET", "/api/activity"],
  ["GET", "/api/config"],
  ["POST", "/api/profiles"],
  ["GET", "/api/accounts/models"],
  ["GET", "/api/accounts/status"],
  ["GET", "/api/accounts/claude-main/models"],
  ["GET", "/api/sources/teams"],
  ["POST", "/api/sources/teams/selection", { selected: [] }],
  ["POST", "/api/accounts/claude-main/check"],
  ["POST", "/api/accounts/claude-main/models/refresh"],
  ["POST", "/api/accounts", { name: "another", provider: "claude" }],
  ["PUT", "/api/accounts/claude-main", { provider: "claude", alertAt: 85, stopAt: 95 }],
  ["DELETE", "/api/accounts/claude-main"],
  ["POST", "/api/config/reload"],
  ["GET", "/api/config/settings"],
  ["POST", "/api/config/settings", {}],
  ["DELETE", "/api/repos/shop-app", {}],
  ["POST", "/api/hub/restart", {}],
  ["POST", "/api/github/refresh"],
  ["POST", "/api/crew/sessions/:sessionId/seats"],
  ["POST", "/api/crew/sessions"],
  ["POST", "/api/crew/sessions/:id/close"],
  ["GET", "/api/crew/changes"],
  ["GET", "/api/telemetry?range=6h"],
  ["GET", "/api/stream"],
  ["POST", "/api/agents/shop-app-ta/pause"],
  ["POST", "/api/agents/shop-app-ta/resume"],
  ["GET", "/api/crew"],
  ["GET", "/api/crew/shop-app-ta"],
  ["GET", "/api/agents/shop-app-ta"],
  ["GET", "/api/overview/timeline"],
  ["GET", "/api/overview"],
  ["GET", "/api/metrics"],
  ["GET", "/api/crew/status"],
  ["GET", "/api/crew/sessions"],
  ["GET", "/api/runs/guido-1/loop"],
  ["GET", "/api/runs/guido-1/handoff"],
  ["GET", "/api/runs/guido-1/attempts"],
  ["GET", "/api/version"],
  ["POST", "/api/version/check"],
  ["POST", "/api/update"],
  ["GET", "/api/update/log"],
  ["GET", "/api/seats/guido-1/focus"],
  ["POST", "/api/seats/guido-1/focus", { focus: "lane:work" }],
  ["POST", "/api/seats/guido-1/queue/reorder", { move: "shop-app#2", above: "shop-app#1" }],
  ["POST", "/api/queue/reorder/:key", { action: "deny" }],
  ["POST", "/api/seats/guido-1/start", { issue: 5 }],
  ["POST", "/api/seats/guido-1/message", { text: "hello", interrupt: true }],
  ["POST", "/api/seats/guido-1/interrupt"],
  ["POST", "/api/seats/guido-1/transfer", { accountId: "destination" }],
  ["POST", "/api/seats/guido-1/end"],
  ["POST", "/api/runs/shop-app-ta/end", {}],
  ["POST", "/api/runs/shop-app-ta/resume", {}],
  ["POST", "/api/runs/shop-app-ta/message", { text: "Rework this" }],
  ["POST", "/api/runs/shop-app-ta/controller-check", { verdict: "pass" }],
  ["POST", "/api/runs/shop-app-ta/pr-head", { sha: "a".repeat(40) }],
  ["POST", "/api/prs/shop-app/12/uat", { action: "accept", sha: "a".repeat(40) }],
  ["POST", "/api/prs/shop-app/12/controller-check", { verdict: "pass", sha: "a".repeat(40) }],
  ["POST", "/api/prs/shop-app/12/merge-hold", { action: "release", sha: "a".repeat(40) }],
  ["POST", "/api/prs/shop-app/12/review-request", { sha: "a".repeat(40) }],
  ["POST", "/api/runs/shop-app-ta/merge-hold", { action: "release" }],
  ["GET", "/api/seats/guido-1/context"],
  ["GET", "/api/attention"],
  ["GET", "/api/attention/answered"],
  ["GET", "/api/attention/held"],
  ["POST", "/api/attention/example/hold", { reason: "Waiting", condition: { kind: "manual" } }],
  ["POST", "/api/attention/example/hold/release", {}],
  ["POST", "/api/attention/example/not-now", {}],
  ["POST", "/api/attention/example/drop", {}],
  ["GET", "/api/attention/unknown"],
  [
    "POST",
    "/api/attention/example/choice",
    { briefId: 1, sourceRevision: "a".repeat(64), optionId: "apply", requestId: "route-inventory" },
  ],
  ["POST", "/api/attention/ack", { keys: ["esc:shop-app#9"] }],
  ["POST", "/api/attention/note:blocked:r1:0/dismiss", {}],
  ["GET", "/api/notifications"],
  ["POST", "/api/attention/person:101:1/handled", {}],
  ["GET", "/api/notification-preferences"],
  [
    "POST",
    "/api/notification-preferences",
    {
      categories: {
        asks: true,
        flightDown: true,
        people: false,
        decisions: false,
        stalls: false,
        prs: false,
        capcom: false,
        awayDigest: true,
        quota: false,
      },
      quietHours: { start: "19:00", end: "08:00", timezone: "UTC", stallsBypass: true },
      softChime: true,
    },
  ],
  ["GET", "/api/notifications/events"],
  ["POST", "/api/notifications/test", {}],
  ["GET", "/api/settings/crew-pause"],
  ["POST", "/api/settings/crew-pause", { seats: null }],
  ["GET", "/api/settings/flight-mode"],
  ["POST", "/api/settings/flight-mode", { mode: "crew" }],
  ["GET", "/api/settings/away"],
  ["GET", "/api/away/digest"],
  ["GET", "/api/settings/pace"],
  ["GET", "/api/repos/shop-app/prs/titles?numbers=4"],
  ["POST", "/api/settings/away", DEFAULT_AWAY],
  ["POST", "/api/settings/pace", { on: false, until: 0, labels: [], maxStarts: 0, note: "" }],
  [
    "POST",
    "/api/guard/check",
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: {} },
  ],
  ["GET", "/api/test-lock"],
  ["GET", "/api/test-lock/history"],
  ["GET", "/api/guard/hits?days=7"],
  ["GET", "/api/hud-screenshots/:id"],
  ["GET", "/api/prs/:n/evidence"],
  ["GET", "/api/prs/:n/evidence/:sha/:name"],
  ["GET", "/api/qa/ci-runs"],
  ["GET", "/api/qa/findings"],
  ["GET", "/api/qa/flow"],
  ["GET", "/api/qa/milestones"],
  ["GET", "/api/qa/review-shots/:id"],
  ["GET", "/api/qa/uat/:repoId/:number"],
  ["GET", "/api/qa/queue"],
];

describe("repo profiles and the add-repo preview", () => {
  const body = { github: "octo-org/studio", project: 4 };

  it("GET /api/repos/profiles describes each configured repo, from stored rows", async () => {
    const r = await get("/api/repos/profiles");
    expect(r.statusCode).toBe(200);
    const rows = r.json<{ id: string; loops: string[]; statuses: unknown[] }[]>();
    expect(rows.map((x) => x.id)).toEqual(["shop-app", "site-builder"]);
    expect(rows[0]?.loops).toEqual(["shop-app-ta"]);
    expect(rows[0]?.statuses).toEqual([
      { status: "Todo", state: "planned", column: "Ready", items: 0 },
    ]);
    expect(gqlCalls).toEqual([]);
  });

  it("POST /api/repos/preview reads GitHub once and writes nothing", async () => {
    previewLabels = ["p2"];
    const r = await postBody("/api/repos/preview", body);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      github: "octo-org/studio",
      project: 4,
      projectTitle: "Studio",
      items: 5,
      statusOptions: ["Todo"],
      priority: "labels",
      loops: [],
    });
    expect(gqlCalls).toHaveLength(1);
    expect(gqlCalls.some((c) => c.query.includes("mutation"))).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(exampleText());
    expect(config.repos).toHaveLength(2);
  });

  it("validates the body like the add route", async () => {
    for (const bad of [
      {},
      { ...body, project: 0 },
      { ...body, github: "no-slash" },
      { ...body, x: 1 },
    ]) {
      expect((await postBody("/api/repos/preview", bad)).statusCode).toBe(400);
    }
    expect(gqlCalls).toEqual([]);
  });

  it("answers 404 for an unknown owner and 502 when GitHub fails", async () => {
    gqlNoOwner = true;
    const org = await postBody("/api/repos/preview", body);
    expect(org.statusCode).toBe(404);
    expect(org.json()).toEqual({ error: "owner octo-org not found" });
    gqlFail = true;
    const r = await postBody("/api/repos/preview", body);
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "github: HTTP 502" });
  });

  it("requires JSON and a same-origin request", async () => {
    expect((await post("/api/repos/preview", {}, body)).statusCode).toBe(415);
    const r = await post("/api/repos/preview", { ...json, origin: "https://evil.example" }, body);
    expect(r.statusCode).toBe(403);
    expect(gqlCalls).toEqual([]);
  });
});

describe("account model catalogs", () => {
  it("lists the opus, sonnet and haiku aliases for a Claude account", async () => {
    const r = await get("/api/accounts/models");
    expect(r.statusCode).toBe(200);
    const efforts = ["low", "medium", "high"];
    expect(
      r
        .json<{ accountId: string; models: unknown[] }[]>()
        .find((x) => x.accountId === "claude-main"),
    ).toEqual({
      accountId: "claude-main",
      models: ["opus", "sonnet", "haiku"].map((model) => ({ model, efforts })),
    });
  });

  it("returns the catalog discovered for each Codex binding only", async () => {
    config.accounts.push(
      { id: "codex-profile", vendor: "codex", alertAt: 70, stopAt: 80, cliProfile: "/profile" },
      { id: "codex-unavailable", vendor: "codex", alertAt: 70, stopAt: 80, cliProfile: "/none" },
    );
    const models = buildApp({
      config,
      store,
      bus,
      codexModelsFor: (account) => ({
        entries: () =>
          account.id === "codex-main"
            ? [{ model: "machine-only", efforts: ["low"] }]
            : account.id === "codex-profile"
              ? [{ model: "profile-only", efforts: ["high"] }]
              : [],
      }),
    });
    await models.ready();
    try {
      expect((await models.inject({ method: "GET", url: "/api/accounts/models" })).json()).toEqual([
        {
          accountId: "claude-main",
          models: ["opus", "sonnet", "haiku"].map((model) => ({
            model,
            efforts: ["low", "medium", "high"],
          })),
        },
        { accountId: "codex-main", models: [{ model: "machine-only", efforts: ["low"] }] },
        { accountId: "codex-profile", models: [{ model: "profile-only", efforts: ["high"] }] },
        { accountId: "codex-unavailable", models: [] },
      ]);
    } finally {
      await models.close();
    }
  });
});

describe("add a repo (POST /api/repos)", () => {
  const BACKUP = "config.yaml.bak-20261017T120000Z";
  const unchanged = () => {
    expect(readFileSync(configPath, "utf8")).toBe(exampleText());
    expect(readdirSync(dir).some((f) => f.startsWith("config.yaml.bak-"))).toBe(false);
    expect(config.repos).toHaveLength(2);
  };

  it("writes config.yaml, applies the repo live and emits config", async () => {
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const r = await postBody("/api/repos", { ...NEW_REPO, needsYouLabels: ["needs-human"] });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      repo: { id: "studio", github: "octo-org/studio", project: 4, projectUrl: null },
      backup: BACKUP,
    });
    expect(readdirSync(dir)).toContain(BACKUP);
    expect(readFileSync(configPath, "utf8")).toContain("  - id: studio\n");
    expect((await get("/api/repos")).json()).toEqual([
      { id: "shop-app", github: "o/shop-app", project: 2, projectUrl: null },
      { id: "site-builder", github: "o/ae", project: 3, projectUrl: null },
      { id: "studio", github: "octo-org/studio", project: 4, projectUrl: null },
    ]);
    expect(config.repos.at(-1)).toEqual({
      id: "studio",
      github: "octo-org/studio",
      project: 4,
      statusMap: { Todo: "planned", Done: "done" },
      needsYouLabels: ["needs-human"],
      fullSuite: [],
      requiredChecks: [],
      protectedFiles: [],
      keepBranches: [],
      operatorOnlyLabels: [],
      autonomy: "draft",
      flightPowers: "standard",
    });
    expect(events).toContain("config");
    expect(events).toContain("boards");
    expect(refreshed).toBe(1);
    expect((await get("/api/boards/studio")).statusCode).toBe(200);
  });

  it.each([
    ["a github name with a space", { github: "a/b c" }],
    [
      "a 51-entry status map",
      { statusMap: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`s${i}`, "done"])) },
    ],
    ["an extra key", { path: "/etc/passwd" }],
    ["flightPowers (only the config file sets it)", { flightPowers: "superuser" }],
  ])("400 for %s, nothing written", async (_name, over) => {
    const r = await postBody("/api/repos", { ...NEW_REPO, ...over });
    expect(r.statusCode).toBe(400);
    unchanged();
  });

  it("409 for a repo already in the file or already loaded", async () => {
    // in the file (the example's shop-app) and loaded (the fixture's shop-app)
    expect((await postBody("/api/repos", { ...NEW_REPO, id: "shop-app" })).statusCode).toBe(409);
    // loaded only: the fixture's o/ae project 3 is not in the example file
    const loaded = await postBody("/api/repos", { ...NEW_REPO, github: "O/AE", project: 3 });
    expect(loaded.statusCode).toBe(409);
    // in the file only: the example's octo-org/shop-app project 2
    const inFile = await postBody("/api/repos", {
      ...NEW_REPO,
      github: "Octo-Org/shop-app",
      project: 2,
    });
    expect(inFile.statusCode).toBe(409);
    unchanged();
  });

  it("409 when the server has no config path", async () => {
    const a = buildApp({ config, store, bus });
    const r = await a.inject({
      method: "POST",
      url: "/api/repos",
      headers: json,
      payload: JSON.stringify(NEW_REPO),
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "config writes are not available on this server" });
    unchanged();
    await a.close();
  });

  it("500 when the write fails; logs the reason", async () => {
    chmodSync(dir, 0o500);
    try {
      const r = await postBody("/api/repos", NEW_REPO);
      expect(r.statusCode).toBe(500);
      expect(r.json()).toEqual({ error: "could not write config.yaml" });
      expect(logs.join("")).toContain("config write failed");
    } finally {
      chmodSync(dir, 0o700);
    }
    unchanged();
  });

  it("409 when the current file does not load; says so, never the contents", async () => {
    writeFileSync(configPath, "operator: [ghp_LEAKED_TOKEN\n");
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const r = await postBody("/api/repos", NEW_REPO);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "the current config.yaml does not load" });
    expect(readFileSync(configPath, "utf8")).toBe("operator: [ghp_LEAKED_TOKEN\n");
    expect(config.repos).toHaveLength(2);
    expect(events).toEqual([]);
    expect(r.body).not.toContain("ghp_LEAKED_TOKEN");
    expect(logs.join("")).not.toContain("ghp_LEAKED_TOKEN");
  });

  it("409 when config.yaml is a symbolic link; the link and its target are unchanged", async () => {
    const target = join(dir, "real.yaml");
    writeFileSync(target, exampleText());
    rmSync(configPath);
    symlinkSync(target, configPath);
    const r = await postBody("/api/repos", NEW_REPO);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "config.yaml is a symbolic link" });
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(configPath)).toBe(target);
    expect(readFileSync(target, "utf8")).toBe(exampleText());
    expect(readdirSync(dir).some((f) => f.startsWith("config.yaml.bak-"))).toBe(false);
    expect(config.repos).toHaveLength(2);
  });
});

describe("Setup Roles & guards", () => {
  const rolesBody = {
    pick_from: ["Ready"],
    needs: ["done_when", "size"],
    areas: { server: ["apps/server/**"] },
    promote_backlog: true,
    plan_signoff: "larger",
    protected: [".github/**"],
    hard_rules: ["roles/**"],
    hard_rules_by: "operator",
    commands: { writer: ["pnpm -s test"], review: ["pnpm -s test"] },
    full_suite: ["pnpm -s test"],
    required_checks: ["ci / test"],
    checks: ["pnpm -s lint"],
    uat: { labels: ["needs-uat"], paths: ["apps/web/**"] },
    always_ask: ["deploy"],
  };

  type View = {
    base: string;
    rules: Record<string, { value: unknown; source: string; repoAdds?: string[] }>;
  };
  const KEYS = [
    "pick_from",
    "needs",
    "areas",
    "promote_backlog",
    "plan_signoff",
    "protected",
    "hard_rules",
    "hard_rules_by",
    "commands.writer",
    "commands.review",
    "full_suite",
    "required_checks",
    "checks",
    "uat.labels",
    "uat.paths",
    "always_ask",
    "autonomy",
    "flight_powers",
  ];
  const SHOP = "    github: octo-org/shop-app\n";
  /** Puts lines under shop-app in the file on disk, behind the hub's loaded config. */
  const onDisk = (lines: string) =>
    writeFileSync(configPath, exampleText().replace(SHOP, `${SHOP}${lines}`));
  const view = async () => (await get("/api/repos/shop-app/rules")).json<View>();
  /** A crew clone whose origin/HEAD CLAUDE.md holds `block`. */
  const repoFile = (block: string) => {
    withCrew();
    const checkout = repoCheckout(dir);
    const session = config.crew?.sessions[0];
    if (!session) throw new Error("fixture session missing");
    session.checkout = checkout;
    writeFileSync(
      join(checkout, "CLAUDE.md"),
      `## Mission Control\n\n\`\`\`yaml\n${block}\`\`\`\n`,
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", checkout, "-c", "user.email=a@b", "-c", "user.name=n", ...args]);
    git("add", "CLAUDE.md");
    git("commit", "-qm", "rules");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  };

  it("reads all 18 keys with defaults, then saves every editable rule with a backup, without GitHub", async () => {
    const first = await view();
    expect(Object.keys(first.rules)).toEqual(KEYS);
    expect(first.rules.pick_from).toMatchObject({ value: ["Ready"], source: "default" });
    expect(first.rules["commands.writer"]?.source).toBe("default");
    expect(first.rules.autonomy).toMatchObject({ value: "draft", source: "config-file" });
    expect(first.rules.flight_powers).toMatchObject({ source: "config-file" });
    const saved = await postBody("/api/repos/shop-app/rules", {
      base: first.base,
      rules: rolesBody,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ backup: "config.yaml.bak-20261017T120000Z" });
    expect(readFileSync(configPath, "utf8")).toContain("pick_from:");
    expect(readdirSync(dir)).toContain("config.yaml.bak-20261017T120000Z");
    expect(refreshed).toBe(0);
    expect(gqlCalls).toEqual([]);
    const reread = await view();
    for (const key of KEYS.slice(0, 16)) expect(reread.rules[key]?.source).toBe("set-here");
    expect(reread.rules["commands.review"]?.value).toEqual(["pnpm -s test"]);
    expect(reread.rules.areas?.value).toEqual({ server: ["apps/server/**"] });
    // the live config took the owned fields only
    expect(config.repos.find((r) => r.id === "shop-app")?.rules?.checks).toEqual(["pnpm -s lint"]);
  });

  it("saves one leaf of commands or uat and keeps its sibling", async () => {
    const first = await view();
    const saved = await postBody("/api/repos/shop-app/rules", {
      base: first.base,
      rules: { uat: { labels: ["needs-uat"] }, commands: { writer: ["pnpm -s test"] } },
    });
    expect(saved.statusCode).toBe(200);
    const read = await view();
    expect(read.rules["uat.labels"]).toMatchObject({ value: ["needs-uat"], source: "set-here" });
    expect(read.rules["uat.paths"]).toMatchObject({ value: [], source: "default" });
    expect(read.rules["commands.writer"]?.value).toEqual(["pnpm -s test"]);
    expect(read.rules["commands.review"]?.value).toEqual(first.rules["commands.review"]?.value);
  });

  describe("a repo that does not hold the hub's files", () => {
    const foreign = () => {
      config.hubRepo = "somewhere-else";
      onDisk("    rules:\n      checks: ['pytest -q']\n");
    };

    it("shows its checks, not pnpm, as the commands it has not set", async () => {
      foreign();
      const read = await view();
      expect(read.rules["commands.writer"]).toMatchObject({
        value: ["pytest -q"],
        source: "default",
      });
      expect(read.rules["commands.review"]?.value).toEqual(["pytest -q"]);
    });

    it("editing the writer list alone keeps its checks as the review list", async () => {
      foreign();
      const first = await view();
      const saved = await postBody("/api/repos/shop-app/rules", {
        base: first.base,
        rules: { commands: { writer: ["pytest -q", "ruff check"] } },
      });
      expect(saved.statusCode).toBe(200);
      const read = await view();
      expect(read.rules["commands.writer"]?.value).toEqual(["pytest -q", "ruff check"]);
      expect(read.rules["commands.review"]?.value).toEqual(["pytest -q"]);
    });

    it("editing the review list alone keeps its checks as the writer list", async () => {
      foreign();
      const first = await view();
      const saved = await postBody("/api/repos/shop-app/rules", {
        base: first.base,
        rules: { commands: { review: ["pytest -q", "ruff check"] } },
      });
      expect(saved.statusCode).toBe(200);
      const read = await view();
      expect(read.rules["commands.writer"]?.value).toEqual(["pytest -q"]);
      expect(read.rules["commands.review"]?.value).toEqual(["pytest -q", "ruff check"]);
    });
  });

  it("reads the file on disk, not stale loaded rules, so the page saves what it shows", async () => {
    expect(config.repos.find((r) => r.id === "shop-app")?.rules).toBeUndefined();
    onDisk("    rules:\n      pick_from: [Todo]\n");
    const read = await view();
    expect(read.rules.pick_from).toMatchObject({ value: ["Todo"], source: "set-here" });
    expect(createHash("sha256").update(readFileSync(configPath)).digest("hex")).toBe(read.base);
  });

  it("a preview that may not write config still reads the rules, and saves nothing", async () => {
    onDisk("    rules:\n      pick_from: [Todo]\n");
    const before = readFileSync(configPath, "utf8");
    // a preview on the live file: the path it loaded, and no writable `configPath`
    const preview = buildApp({ config, store, bus, configReadPath: configPath });
    try {
      const read = await preview.inject({ method: "GET", url: "/api/repos/shop-app/rules" });
      expect(read.statusCode).toBe(200);
      const body = read.json<View>();
      expect(Object.keys(body.rules)).toEqual(KEYS);
      expect(body.rules.pick_from).toMatchObject({ value: ["Todo"], source: "set-here" });
      expect(
        (await preview.inject({ method: "GET", url: "/api/repos/nope/rules" })).statusCode,
      ).toBe(404);
      const saved = await preview.inject({
        method: "POST",
        url: "/api/repos/shop-app/rules",
        headers: json,
        payload: JSON.stringify({ base: body.base, rules: rolesBody }),
      });
      expect(saved.statusCode).toBe(409);
      expect(saved.json()).toEqual({ error: CONFIG_WRITES_UNAVAILABLE });
    } finally {
      await preview.close();
    }
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(readdirSync(dir).some((name) => name.startsWith("config.yaml.bak-"))).toBe(false);
  });

  it("a server with no config file says the rules cannot be read", async () => {
    const bare = buildApp({ config, store, bus });
    try {
      const read = await bare.inject({ method: "GET", url: "/api/repos/shop-app/rules" });
      expect(read.statusCode).toBe(409);
      expect(read.json()).toEqual({ error: CONFIG_FILE_UNAVAILABLE });
    } finally {
      await bare.close();
    }
  });

  it("a rules save never makes an unapplied Authority change on disk live", async () => {
    onDisk("    flight_powers: superuser\n");
    const live = config.repos.find((r) => r.id === "shop-app");
    const before = { autonomy: live?.autonomy, flightPowers: live?.flightPowers };
    const read = await view();
    expect(read.rules.flight_powers).toMatchObject({ value: "superuser", source: "config-file" });
    const saved = await postBody("/api/repos/shop-app/rules", {
      base: read.base,
      rules: { checks: ["pnpm -s lint"] },
    });
    expect(saved.statusCode).toBe(200);
    expect(readFileSync(configPath, "utf8")).toContain("flight_powers: superuser");
    expect({ autonomy: live?.autonomy, flightPowers: live?.flightPowers }).toEqual(before);
    expect(live?.rules?.checks).toEqual(["pnpm -s lint"]);
  });

  describe("repo-file sources come from what the block declares, not from equal values", () => {
    it("replacing keys: pick_from and areas belong to the repo file even when equal", async () => {
      onDisk(
        "    rules:\n      pick_from: [Ready]\n      areas: {server: [apps/server/**]}\n      always_ask: [deploy]\n",
      );
      repoFile("mc:\n  pick_from: [Ready]\n  areas: {server: [apps/server/**]}\n");
      const read = await view();
      expect(read.rules.pick_from).toMatchObject({ value: ["Ready"], source: "repo-file" });
      expect(read.rules.areas).toMatchObject({ source: "repo-file" });
      expect(read.rules.always_ask).toMatchObject({ source: "set-here", repoAdds: [] });
      expect(gqlCalls).toEqual([]);
    });

    it("filling keys: needs and promote_backlog fill only when config.yaml leaves them out", async () => {
      onDisk("    rules:\n      needs: [size]\n");
      repoFile("mc:\n  needs: [done_when]\n  promote_backlog: false\n");
      const read = await view();
      expect(read.rules.needs).toMatchObject({ value: ["size"], source: "set-here" });
      expect(read.rules.promote_backlog).toMatchObject({ value: false, source: "repo-file" });
    });

    it("additive keys keep the config source and list the repo file's additions apart", async () => {
      onDisk(
        "    rules:\n      hard_rules: [config.yaml]\n      checks: [pnpm -s lint]\n      uat:\n        labels: [needs-uat]\n",
      );
      repoFile(
        "mc:\n  hard_rules: [CLAUDE.md]\n  checks: [pnpm -s lint, pnpm -s typecheck]\n  uat:\n    labels: [needs-uat]\n    paths: [apps/web/**]\n  always_ask: [security]\n",
      );
      const { rules } = await view();
      expect(rules.hard_rules).toMatchObject({
        value: ["config.yaml"],
        source: "set-here",
        repoAdds: ["CLAUDE.md"],
      });
      expect(rules.checks).toMatchObject({
        value: ["pnpm -s lint"],
        source: "set-here",
        repoAdds: ["pnpm -s typecheck"],
      });
      expect(rules["uat.labels"]).toMatchObject({ source: "set-here", repoAdds: [] });
      expect(rules["uat.paths"]).toMatchObject({
        value: [],
        source: "default",
        repoAdds: ["apps/web/**"],
      });
      expect(rules.always_ask).toMatchObject({ source: "default", repoAdds: ["security"] });
    });

    it("hard_rules the config leaves out come from the repo file", async () => {
      repoFile("mc:\n  hard_rules: [CLAUDE.md]\n");
      const { rules } = await view();
      expect(rules.hard_rules).toMatchObject({ value: ["CLAUDE.md"], source: "repo-file" });
    });

    it("an unreadable block is named and the config values still show", async () => {
      repoFile("mc:\n  nonsense: 1\n");
      const read = (await get("/api/repos/shop-app/rules")).json<
        View & { repoFileError: string }
      >();
      expect(read.repoFileError).toContain("unknown key");
      expect(read.rules.pick_from?.source).toBe("default");
    });
  });

  it.each([
    ["pick_from", { ...rolesBody, pick_from: [] }, "expected array to have >=1 items"],
    ["needs", { ...rolesBody, needs: ["missing"] }, "needs"],
    ["areas", { ...rolesBody, areas: { server: [] } }, "areas"],
    ["promote_backlog", { ...rolesBody, promote_backlog: "yes" }, "expected boolean"],
    ["protected", { ...rolesBody, protected: [""] }, "protected"],
    ["hard_rules", { ...rolesBody, hard_rules: [""] }, "must hold only letters"],
    ["hard_rules_by", { ...rolesBody, hard_rules_by: "flight" }, "expected one of"],
    ["commands", { ...rolesBody, commands: { writer: [""], review: [] } }, "commands"],
    ["full_suite", { ...rolesBody, full_suite: ["not a writer command"] }, "full_suite"],
    ["required_checks", { ...rolesBody, required_checks: ["mc/review"] }, "not a CI check"],
    ["checks", { ...rolesBody, checks: ["pnpm -s lint && pnpm -s test"] }, "checks"],
    ["uat", { ...rolesBody, uat: { labels: [""], paths: [] } }, "uat"],
    ["always_ask", { ...rolesBody, always_ask: [""] }, "expected string"],
    ["autonomy", { ...rolesBody, autonomy: "merge" }, undefined],
    ["flight_powers", { ...rolesBody, flight_powers: "superuser" }, undefined],
  ])("refuses %s without writing", async (_name, rules, key) => {
    const read = await get("/api/repos/shop-app/rules");
    const before = readFileSync(configPath, "utf8");
    const response = await postBody("/api/repos/shop-app/rules", {
      base: read.json<{ base: string }>().base,
      rules,
    });
    expect(response.statusCode).toBe(400);
    if (key) expect(response.json<{ error: string }>().error).toContain(key);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  it("refuses a stale page without a backup", async () => {
    const read = await get("/api/repos/shop-app/rules");
    writeFileSync(configPath, `${readFileSync(configPath, "utf8")}# changed\n`);
    const response = await postBody("/api/repos/shop-app/rules", {
      base: read.json<{ base: string }>().base,
      rules: rolesBody,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "config.yaml changed since this page loaded it; reload and try again",
    });
    expect(readdirSync(dir).some((name) => name.startsWith("config.yaml.bak-"))).toBe(false);
  });
});

describe("repo onboarding (POST /api/repos/onboard)", () => {
  const checkout = () => {
    const path = join(dir, "studio-clone");
    mkdirSync(path);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: path });
    writeFileSync(join(path, "README.md"), "studio\n");
    execFileSync("git", ["add", "README.md"], { cwd: path });
    execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=n", "commit", "-qm", "init"], {
      cwd: path,
    });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/octo-org/studio.git"], {
      cwd: path,
    });
    return path;
  };
  const body = (source: string, over: Record<string, unknown> = {}) => ({
    repo: NEW_REPO,
    repoId: "studio",
    defaultAccountId: "claude-main",
    guidance: {
      priority: [],
      milestone: [],
      labels: [],
      labelMode: "any",
      avoid: [],
      direction: "",
    },
    checkout: { source, branch: "main" },
    session: null,
    ...over,
  });

  it("writes a repo and setup fields together, only applying live state after success", async () => {
    const source = checkout();
    const events: string[] = [];
    bus.subscribe((event) => events.push(event));
    const r = await postBody("/api/repos/onboard", body(source));
    expect(r.statusCode).toBe(200);
    expect(config.repos.at(-1)).toMatchObject({ id: "studio", defaultAccountId: "claude-main" });
    expect(readFileSync(configPath, "utf8")).toContain("default_account_id: claude-main");
    expect(events).toContain("config");
  });

  it("leaves disk and live state unchanged when setup or session preparation is refused", async () => {
    const source = checkout();
    const before = readFileSync(configPath, "utf8");
    const badAccount = await postBody(
      "/api/repos/onboard",
      body(source, { defaultAccountId: "not-configured" }),
    );
    expect(badAccount.statusCode).toBe(400);
    const badSession = await postBody(
      "/api/repos/onboard",
      body(source, { session: { id: "studio", checkoutStrategy: "shared" } }),
    );
    expect(badSession.statusCode).toBe(409);
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(config.repos).toHaveLength(2);
  });

  it("requires GitHub's default branch again during final submission", async () => {
    const source = checkout();
    const before = readFileSync(configPath, "utf8");
    const r = await postBody(
      "/api/repos/onboard",
      body(source, { checkout: { source, branch: "other" } }),
    );
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain("default branch");
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(config.repos).toHaveLength(2);
  });

  it("rejects converted repo identity drift even when both default branches are main", async () => {
    const source = checkout();
    execFileSync(
      "git",
      ["remote", "set-url", "origin", "https://github.com/octo-org/current-shop-app.git"],
      { cwd: source },
    );
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8")
        .replace("github: octo-org/shop-app", "github: octo-org/current-shop-app")
        .replace("    project: 2", "    project: 44"),
    );
    const gql: Gql = async (_query, _vars) => ({
      repositoryOwner: {
        projectV2: {
          title: "Current",
          items: { totalCount: 0 },
          fields: { pageInfo: { hasNextPage: false }, nodes: [] },
        },
      },
      repository: {
        labels: { nodes: [] },
        defaultBranchRef: { name: "main" },
        workflows: { __typename: "Tree" },
      },
    });
    const onboard = buildApp({
      config,
      store,
      bus,
      configPath,
      githubGql: async () => gql,
    });
    await onboard.ready();
    try {
      const r = await onboard.inject({
        method: "POST",
        url: "/api/repos/onboard",
        headers: json,
        payload: JSON.stringify(
          body(source, {
            repo: undefined,
            repoId: "shop-app",
            checkout: { source, branch: "main" },
          }),
        ),
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toContain("identity changed");
      expect(readFileSync(configPath, "utf8")).toContain("github: octo-org/current-shop-app");
      expect(config.repos.find((repo) => repo.id === "shop-app")).toMatchObject({
        github: "o/shop-app",
        project: 2,
      });
    } finally {
      await onboard.close();
    }
  });

  it("keeps unrelated disk crew changes out of live state while onboarding", async () => {
    const source = checkout();
    config.crew = structuredClone(loadConfig(configPath).crew);
    const pendingPrivate = join(dir, "pending-private");
    mkdirSync(pendingPrivate);
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8")
        .replace("  max_seats: 8", "  max_seats: 7")
        .replace("  # deny_read: [~/code/work, ~/Documents]", `  deny_read: [${pendingPrivate}]`),
    );
    let reloads = 0;
    const reloader = {
      ...stubReloader(),
      reload: async () => {
        reloads++;
        return { ...NO_CHANGES, applied: [] };
      },
    };
    const gql: Gql = async () => ({
      repositoryOwner: {
        projectV2: {
          title: "Studio",
          items: { totalCount: 0 },
          fields: { pageInfo: { hasNextPage: false }, nodes: [] },
        },
      },
      repository: {
        labels: { nodes: [] },
        defaultBranchRef: { name: "main" },
        workflows: { __typename: "Tree" },
      },
    });
    const onboard = buildApp({
      config,
      store,
      bus,
      configPath,
      configHubRoot: "/mc-api-fixture-hub",
      crewReloader: reloader,
      seatWrites: true,
      githubGql: async () => gql,
    });
    await onboard.ready();
    try {
      const r = await onboard.inject({
        method: "POST",
        url: "/api/repos/onboard",
        headers: json,
        payload: JSON.stringify(
          body(source, { session: { id: "studio", checkoutStrategy: "shared" } }),
        ),
      });
      expect(r.statusCode).toBe(200);
      expect(config.crew).toMatchObject({ maxSeats: 8, denyRead: [] });
      expect(config.crew?.sessions.some((session) => session.id === "studio")).toBe(false);
      expect(reloads).toBe(1);
    } finally {
      await onboard.close();
    }
  });

  it("rejects a non-default branch during checkout preflight", async () => {
    const r = await postBody("/api/repos/checkout-preview", {
      github: "octo-org/studio",
      source: "/not-used-after-branch-check",
      branch: "other",
      defaultBranch: "main",
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain("default branch");
  });
});

describe("repo setup (POST /api/repos/:repoId/setup)", () => {
  it("does not apply an unrelated on-disk flight_powers change", async () => {
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        "    # flight_powers: standard   # standard (default) | superuser.",
        "    flight_powers: superuser # unapplied manual change",
      ),
    );
    const r = await postBody("/api/repos/shop-app/setup", {
      defaultAccountId: "codex-main",
      guidance: {
        priority: ["P1"],
        milestone: [],
        labels: [],
        labelMode: "any",
        avoid: [],
        direction: "focus the next milestone",
      },
    });
    expect(r.statusCode).toBe(200);
    expect(config.repos[0]).toMatchObject({
      defaultAccountId: "codex-main",
      guidance: { priority: ["P1"] },
    });
    expect(config.repos[0]?.flightPowers).toBeUndefined();
    expect(readFileSync(configPath, "utf8")).toContain("flight_powers: superuser");
  });
});

describe("POST /api/github/refresh", () => {
  it("answers 202 and asks for a refresh", async () => {
    const r = await post("/api/github/refresh");
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ ok: true });
    expect(refreshed).toBe(1);
  });
});

describe("board setup", () => {
  it("GET reports what is missing, without the project id, and writes nothing", async () => {
    const r = await get("/api/boards/shop-app/setup");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      missing: ["Stage", "Owner", "Priority", "Size"],
      mismatched: [],
      missingLabels: TYPE_LABELS.map((l) => l.name),
    });
    expect(gqlCalls.some((c) => c.query.includes("mutation"))).toBe(false);
  });

  it("GET reports no missing labels when all are present, matched without case", async () => {
    repoLabels = TYPE_LABELS.map((l) => l.name.toUpperCase());
    const r = await get("/api/boards/shop-app/setup");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ missingLabels: [] });
  });

  it("GET reports only the type labels the repo lacks", async () => {
    repoLabels = ["type:feature", "type:docs", "bug", "p0"];
    const r = await get("/api/boards/shop-app/setup");
    expect(r.json().missingLabels).toEqual([
      "type:bug",
      "type:chore",
      "type:test",
      "type:research",
    ]);
    expect(gqlCalls.some((c) => c.query.includes("mutation"))).toBe(false);
  });

  it("GET answers 502 when the labels cannot be read", async () => {
    labelReadFail = true;
    const r = await get("/api/boards/shop-app/setup");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "GitHub setup failed: github: HTTP 503" });
  });

  it("POST creates the missing fields and type labels, refreshes the board, and a second POST creates nothing", async () => {
    const r = await post("/api/boards/shop-app/setup");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      created: ["Stage", "Owner", "Priority", "Size"],
      mismatched: [],
      labelsCreated: TYPE_LABELS.map((l) => l.name),
    });
    expect(refreshed).toBe(1);
    const again = await post("/api/boards/shop-app/setup");
    expect(again.json()).toEqual({ created: [], mismatched: [], labelsCreated: [] });
    expect(gqlCalls.filter((c) => c.query.includes("createProjectV2Field")).length).toBe(4);
    expect(repoLabels).toEqual(TYPE_LABELS.map((l) => l.name));
  });

  it("targets the repo's own owner and project number", async () => {
    await post("/api/boards/site-builder/setup");
    expect(gqlCalls[0]?.vars).toEqual({ owner: "o", number: 3 });
  });

  it("answers 404 for an unknown repo and never calls GitHub", async () => {
    expect((await get("/api/boards/nope/setup")).statusCode).toBe(404);
    expect((await post("/api/boards/nope/setup")).statusCode).toBe(404);
    expect(gqlCalls).toEqual([]);
  });

  it("answers 502 with GitHub's message when GitHub fails, and does not refresh", async () => {
    gqlFail = true;
    const r = await post("/api/boards/shop-app/setup");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "GitHub setup failed: github: HTTP 502" });
    expect((await get("/api/boards/shop-app/setup")).statusCode).toBe(502);
    expect(refreshed).toBe(0);
  });

  it("after Owner fails following Stage: 502 with no created, GET shows Owner missing, retry creates only Owner", async () => {
    gqlFailField = "Owner";
    const r = await post("/api/boards/shop-app/setup");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "GitHub setup failed: github: HTTP 500" });
    expect(r.json()).not.toHaveProperty("created");
    expect(refreshed).toBe(0);
    expect((await get("/api/boards/shop-app/setup")).json()).toEqual({
      missing: ["Owner", "Priority", "Size"],
      mismatched: [],
      missingLabels: TYPE_LABELS.map((l) => l.name),
    });
    gqlFailField = null;
    gqlCalls.length = 0;
    expect((await post("/api/boards/shop-app/setup")).json()).toMatchObject({
      created: ["Owner", "Priority", "Size"],
      mismatched: [],
    });
    const made = gqlCalls.filter((c) => c.query.includes("createProjectV2Field"));
    expect(made.map((c) => (c.vars.input as { name: string }).name)).toEqual([
      "Owner",
      "Priority",
      "Size",
    ]);
  });

  it("answers 502 when a label cannot be created, and the next POST creates the rest", async () => {
    labelFail = "type:docs";
    const r = await post("/api/boards/shop-app/setup");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "GitHub setup failed: github: HTTP 500" });
    // the fields were created before the label failed, so the board is refreshed
    expect(refreshed).toBe(1);
    labelFail = null;
    const again = await post("/api/boards/shop-app/setup");
    expect(again.json()).toMatchObject({
      created: [],
      labelsCreated: ["type:docs", "type:research"],
    });
  });

  it("answers 502 without claiming a created field when the token cannot be read", async () => {
    const a = buildApp({
      config,
      store,
      bus,
      githubGql: async () => {
        throw new Error("gh: could not read a GitHub token (run `gh auth login`)");
      },
    });
    const r = await a.inject({
      method: "POST",
      url: "/api/boards/shop-app/setup",
      headers: json,
      payload: "{}",
    });
    expect(r.statusCode).toBe(502);
    expect(r.json()).not.toHaveProperty("created");
    await a.close();
  });

  it("requires JSON and a same-origin request", async () => {
    expect((await post("/api/boards/shop-app/setup", {})).statusCode).toBe(415);
    const r = await post("/api/boards/shop-app/setup", { ...json, origin: "https://evil.example" });
    expect(r.statusCode).toBe(403);
    expect(gqlCalls).toEqual([]);
  });
});

describe("GET /api/machine", () => {
  it("answers { latest: null } before the first sample, then the scheduler's latest", async () => {
    expect((await get("/api/machine")).json()).toEqual({
      latest: null,
      warning: null,
      maxSeats: 8,
      seats: 0,
      perSessionMax: 0,
      transcripts: null,
      leftovers: null,
    });
    const latest: MachineSample = {
      at: NOW,
      cpuPct: null,
      cores: 8,
      memUsedBytes: 1,
      memTotalBytes: 2,
      diskFreeBytes: 3,
      diskTotalBytes: 4,
      agents: null,
    };
    const a = buildApp({ config, store, bus, machine: () => latest });
    const r = await a.inject({ method: "GET", url: "/api/machine" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      latest,
      warning: "disk free is 0.0 GB (below 15 GB)",
      maxSeats: 8,
      seats: 0,
      perSessionMax: 0,
      transcripts: null,
      leftovers: null,
    });
    await a.close();
  });

  it("carries the crew's seat cap, configured seats and largest session", async () => {
    const seat = (id: string) => ({
      id,
      role: "GUIDO",
      accountId: "claude-main",
      model: "sonnet",
      area: [],
    });
    config.crew = {
      worktrees: join(dir, "crew"),
      maxSeats: 8,
      sessions: [
        {
          id: "s1",
          repoId: "shop-app",
          checkout: join(dir, "clone"),
          seats: [seat("a-1"), seat("a-2"), seat("a-3")],
        },
        { id: "s2", repoId: "shop-app", checkout: join(dir, "clone2"), seats: [seat("b-1")] },
      ],
    };
    const r = await get("/api/machine");
    expect(r.json()).toMatchObject({ maxSeats: 8, seats: 4, perSessionMax: 3 });
  });

  it("returns a supplied transcript footprint without reading transcript files", async () => {
    const crew = join(dir, "crew");
    mkdirSync(crew);
    const path = (id: string, suffix = ".jsonl") => join(crew, `${id}${suffix}`);
    for (const [id, agentId, bytes] of [
      ["r1", "a-1", 100],
      ["r2", "a-1", 40],
      ["r3", "b-1", 10],
    ] as const) {
      const suffix = id === "r2" ? ".jsonl.gz" : ".jsonl";
      store.upsertRun(run({ id, agentId, transcriptPath: path(id), endedAt: NOW, status: "ok" }));
      writeFileSync(path(id, suffix), Buffer.alloc(bytes));
    }
    writeFileSync(join(crew, "r3.prompt.md"), Buffer.alloc(7));
    const oldest = NOW - 5 * DAY;
    utimesSync(path("r3"), new Date(oldest), new Date(oldest));
    const a = buildApp({
      config,
      store,
      bus,
      transcriptFootprint: () => ({
        totalBytes: 157,
        seats: [
          { seatId: "a-1", bytes: 140, files: 2 },
          { seatId: "b-1", bytes: 10, files: 1 },
        ],
        oldestAt: oldest,
      }),
    });
    expect((await a.inject("/api/machine")).json().transcripts).toEqual({
      totalBytes: 157,
      seats: [
        { seatId: "a-1", bytes: 140, files: 2 },
        { seatId: "b-1", bytes: 10, files: 1 },
      ],
      oldestAt: oldest,
    });
    await a.close();
  });

  it("does not read transcript files on a Machine request without a snapshot", async () => {
    const crew = join(dir, "crew");
    mkdirSync(crew);
    const path = join(crew, "r1.jsonl");
    store.upsertRun(
      run({ id: "r1", agentId: "a-1", transcriptPath: path, endedAt: NOW, status: "ok" }),
    );
    writeFileSync(path, Buffer.alloc(100));

    expect((await get("/api/machine")).json().transcripts).toBeNull();
  });

  it("returns the scheduled cleanup-store snapshot without measuring files", async () => {
    const leftovers = {
      claudeProjectsBytes: 101,
      codexSessionsBytes: 202,
      browserProfilesBytes: 303,
      chromeTempBytes: 404,
      worktreesBytes: 505,
      previewsBytes: 606,
    };
    let reads = 0;
    const a = buildApp({
      config,
      store,
      bus,
      leftoverFootprint: () => {
        reads++;
        return leftovers;
      },
    });
    const response = await a.inject("/api/machine");
    expect(response.json().leftovers).toEqual(leftovers);
    expect(reads).toBe(1);
    await a.close();
  });
});

describe("local access", () => {
  it("serves /api without any cookie", async () => {
    expect((await get("/api/health")).statusCode).toBe(200);
    withCrew();
    for (const [method, url, body] of API_ROUTES) {
      if (url.startsWith("/api/qa-reports") || url.startsWith("/api/qa-report-assets")) continue; // durable archive auth/reads have their own tests
      if (url === "/api/stream") continue; // never ends; the SSE tests cover it
      if (url.startsWith("/api/previews")) continue; // previews need an open PR and a child manager
      if (url === "/api/comms/read") continue; // needs a stored Comms message; Comms tests cover it
      if (/^\/api\/attention\/unknown\/choo?[si]/.test(url)) continue; // needs an open question; choose.test.ts covers it
      if (url.startsWith("/api/hud-screenshots/")) continue; // needs a stored screenshot; hud-shot-route.test.ts covers it
      if (url.startsWith("/api/plan-assets/")) continue; // needs a kept picture; plan-signoff-api.test.ts covers it
      if (url.startsWith("/api/prs/")) continue; // needs stored evidence; pr-evidence-api.test.ts covers it
      if (url.includes("/set-aside/")) continue; // needs the Needs-you wiring; needs-you-answer.test.ts covers it
      if (url.endsWith("/seats")) continue; // needs seatWrites and a real body; its own tests cover it
      if (url.startsWith("/api/sessions")) {
        // cmux sessions need the operator key; cmux-sessions-api.test.ts covers the rest
        expect((await (method === "GET" ? get(url) : post(url, json, body))).statusCode).toBe(401);
        continue;
      }
      if (
        method === "POST" &&
        (url.startsWith("/api/flight/orders") ||
          url.includes("/instructions") ||
          url.endsWith("/focus"))
      ) {
        // Instruction mutations need a configured operator key; route-specific tests cover authenticated writes.
        expect((await post(url, json, body)).statusCode).toBe(401);
        continue;
      }
      if (url === "/api/flight/orders/:id") {
        expect((await get(url)).statusCode).toBe(404);
        continue;
      }
      if (url === "/api/guard/check") {
        // the hook's run token is its only key (guard.test.ts); there is no cookie to need
        expect((await post(url, json, body)).statusCode).toBe(401);
        continue;
      }
      const r =
        method === "GET"
          ? await get(url)
          : method === "PUT" || method === "DELETE"
            ? await app.inject({
                method,
                url: url.replace(":repo", "shop-app").replace(":topic", "topic"),
                payload: body,
              })
            : await post(url, json, body);
      if (url.endsWith("/files") || url.includes("/files/diff")) {
        // the shared fixture has no git worktree: answered (503), not refused
        expect([401, 403, 404], `${method} ${url}`).not.toContain(r.statusCode);
        continue;
      }
      if (url.startsWith("/api/runs/")) {
        // the fixture has no such run: unknown is a 404, not a refusal
        expect(r.statusCode, `${method} ${url}`).toBe(404);
        continue;
      }
      if (url.startsWith("/api/prs/") && url.endsWith("/uat")) {
        // the fixture has no PR waiting for acceptance: unknown is a 404, not a refusal
        expect(r.statusCode, `${method} ${url}`).toBe(404);
        continue;
      }
      if (url.startsWith("/api/drafts/") && method === "POST") {
        // the fixture has no such draft: unknown is a 404, not a refusal
        expect(r.statusCode, `${method} ${url}`).toBe(404);
        continue;
      }
      if (url === "/api/repos/shop-app/prs/4") {
        // the fixture has no such PR: unknown is a 404, not a refusal
        expect(r.statusCode, `${method} ${url}`).toBe(404);
        continue;
      }
      if (url.endsWith("/choice")) {
        // Valid envelope, but this placeholder has no bound brief. It never grants authority.
        expect(r.statusCode).toBe(409);
        expect(r.json()).toEqual({
          error: "Needs a refreshed brief: this brief identity is no longer current or bound.",
        });
        continue;
      }
      if (
        url.endsWith("/dismiss") ||
        url.endsWith("/handled") ||
        url.includes("/replies/") ||
        url.endsWith("/hold") ||
        url.endsWith("/hold/release")
      ) {
        // the fixture has no such note: unknown is a 404, not a refusal
        expect(r.statusCode, `${method} ${url}`).toBe(404);
        continue;
      }
      if (url.startsWith("/api/plans/") && method === "POST") {
        // the fixture has no such plan: unknown is a 404, not a refusal
        expect(r.statusCode, `${method} ${url}`).toBe(404);
        continue;
      }
      if (url === "/api/github/refresh") {
        // accepted, not done: the read happens later
        expect(r.statusCode, `${method} ${url}`).toBe(202);
        continue;
      }
      if (url === "/api/repos/checkout-preview") {
        // The shared route table body names no real checkout; route-specific tests supply one.
        expect(r.statusCode, `${method} ${url}`).toBe(400);
        continue;
      }
      if (url === "/api/repos/onboard") {
        expect(r.statusCode, `${method} ${url}`).toBe(400);
        continue;
      }
      if (url === "/api/config/settings" && method === "POST") {
        expect(r.statusCode, `${method} ${url}`).toBe(400); // no version or key in the table body
        continue;
      }
      if (url === "/api/hub/restart" || (method === "DELETE" && url === "/api/repos/shop-app")) {
        // a test server cannot restart itself, and shop-app is in use
        expect(r.statusCode, `${method} ${url}`).toBe(409);
        continue;
      }
      if (url === "/api/repos/shop-app/rules") {
        // The route-table POST body has no version or rules; route-specific tests cover saves.
        expect(r.statusCode, `${method} ${url}`).toBe(method === "GET" ? 200 : 400);
        continue;
      }
      if (
        url.includes("/queue/reorder") ||
        url === "/api/profiles" ||
        url === "/api/sources/teams/selection" ||
        (method === "POST" && (url === "/api/crew/sessions" || url.endsWith("/close")))
      ) {
        // the fixture has no config path: a valid selection can't be written
        expect(r.statusCode, `${method} ${url}`).toBe(409);
        continue;
      }
      if (url === "/api/accounts" && method === "POST") {
        expect(r.statusCode).toBe(409);
        expect(r.json().error).toContain("one account per provider");
        continue;
      }
      if (url === "/api/accounts/claude-main" && method === "DELETE") {
        expect(r.statusCode).toBe(409);
        continue;
      }
      if (url === "/api/flight/runaway/lift") {
        // nothing is tripped in this fixture
        expect(r.statusCode).toBe(409);
        continue;
      }
      if (url === "/api/qa/history/native/:id") {
        // An unbound placeholder is unknown, not an authentication refusal. Prove the real
        // configured-record path remains cookie-free without relaxing identity validation.
        expect(r.statusCode).toBe(404);
        const id = store.requestReview({
          authorRunId: "native-history-access",
          repoId: "shop-app",
          seatId: "retired-reviewer",
          prNumber: 12,
          sha: "b".repeat(40),
          epoch: 1,
          attempt: 1,
          round: 1,
          at: NOW - 1000,
        });
        if (id === null) throw new Error("Native history fixture was not created");
        store.setReviewState(id, ["queued"], "failed", {
          at: NOW,
          failure: "No verdict recorded.",
        });
        const review = store.review(id);
        if (!review) throw new Error("Native history fixture is missing");
        const path = `/api/qa/history/native/${id}`;
        const identity = qaNativeIdentity(review);
        expect((await get(path)).statusCode).toBe(404);
        expect((await get(`${path}?identity=${"0".repeat(64)}`)).statusCode).toBe(404);
        expect(
          (await get(`/api/qa/history/native/${id + 1}?identity=${identity}`)).statusCode,
        ).toBe(404);
        const valid = await get(`${path}?identity=${identity}`);
        expect(valid.statusCode).toBe(200);
        expect(valid.json()).toMatchObject({ review: { id, repoId: "shop-app", sha: review.sha } });
        continue;
      }
      if (url.startsWith("/api/qa/review-shots/")) {
        // no screenshot is stored for the placeholder id
        expect(r.statusCode).toBe(404);
        continue;
      }
      if (
        url === "/api/attention-material-assets/:id" ||
        url === "/api/attention/unknown/materials" ||
        url === "/api/attention/unknown" ||
        url === "/api/attention/unknown/clear" ||
        /^\/api\/attention\/unknown\/choo?[si]/.test(url)
      ) {
        expect(r.statusCode).toBe(404);
        continue;
      }
      if (url === "/api/attention/example/not-now" || url === "/api/attention/example/drop") {
        // this fixture has no board or rules to write through (needs-you-actions.test.ts covers both)
        expect(r.statusCode).toBe(409);
        continue;
      }
      if (url.startsWith("/api/qa/uat/")) {
        // the placeholder PR is not in this fixture
        expect(r.statusCode).toBe(404);
        continue;
      }
      expect(r.statusCode, `${method} ${url}`).toBe(200);
    }
  });

  it("checks profile safety inside the supervisor account exclusion", async () => {
    const sup = stubSupervisor();
    let excluded = false;
    sup.withAccountUpdate = async (fn) => {
      excluded = true;
      return fn();
    };
    sup.busy = () => (excluded ? [{ seatId: "fictional-seat", state: "starting" }] : []);
    const a = buildApp({ config, store, bus, configPath, supervisor: sup });
    try {
      const result = await a.inject({
        method: "POST",
        url: "/api/accounts",
        payload: {
          name: "fictional-profile",
          provider: "codex",
          cliProfile: join(dir, "fictional-profile"),
        },
      });
      expect(result.statusCode).toBe(409);
      expect(excluded).toBe(true);
    } finally {
      await a.close();
    }
  });

  it("refuses a new CLI profile while an existing sandbox could read it", async () => {
    store.upsertRun({ ...run({}), endedAt: null });
    store.setSeatSession({
      seatId: "fictional-seat",
      runId: run({}).id,
      cliSessionId: "fictional-session",
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: 1,
    });
    const before = readFileSync(configPath, "utf8");
    const result = await app.inject({
      method: "POST",
      url: "/api/accounts",
      payload: {
        name: "fictional-profile",
        provider: "codex",
        cliProfile: join(dir, "fictional-profile"),
      },
    });
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toContain("end existing seat processes");
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  it("grants no cross-origin read or preflight", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { origin: "https://evil.example" },
    });
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    const pre = await app.inject({
      method: "OPTIONS",
      url: "/api/agents/shop-app-ta/pause",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
      },
    });
    for (const h of Object.keys(pre.headers)) expect(h).not.toMatch(/^access-control-allow-/);
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(false);
  });

  it("refuses a POST whose Origin is the literal null (403)", async () => {
    const r = await post("/api/agents/shop-app-ta/pause", { ...json, origin: "null" });
    expect(r.statusCode).toBe(403);
  });

  it("has no login, logout, setup or auth-state routes", async () => {
    for (const url of ["/login", "/logout", "/setup"]) {
      expect((await post(url)).statusCode, `POST ${url}`).toBe(404);
    }
    expect((await get("/auth/state")).statusCode).toBe(404);
  });

  it("an unknown /api path is 404", async () => {
    expect((await get("/api/nope")).statusCode).toBe(404);
  });

  it("refuses a non-JSON POST (415)", async () => {
    const form = await post("/api/agents/shop-app-ta/pause", {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(form.statusCode).toBe(415);
    expect((await post("/api/agents/shop-app-ta/pause", {})).statusCode).toBe(415);
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(false);
  });

  it("refuses a POST from a foreign Origin (403)", async () => {
    for (const origin of ["https://evil.example", "http://localhost.evil.example", "not a url"]) {
      const r = await post("/api/agents/shop-app-ta/pause", { ...json, origin });
      expect(r.statusCode, origin).toBe(403);
      expect(r.json()).toEqual({ error: "cross-origin request refused" });
    }
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(false);
    for (const origin of ["http://127.0.0.1:7420", "http://localhost:7420"]) {
      const r = await post("/api/agents/shop-app-ta/pause", { ...json, origin });
      expect(r.statusCode, origin).toBe(200);
    }
    // No Origin header (curl, same-origin GET-less tooling) is allowed.
    expect((await post("/api/agents/shop-app-ta/resume")).statusCode).toBe(200);
  });

  it("refuses a cross-site request under /api (403) before its handler runs", async () => {
    const headers = { "sec-fetch-site": "cross-site" };
    for (const url of [
      "/api/boards/shop-app/setup",
      "/api/boards/shop-app/items/1",
      "/%61pi/boards/shop-app/setup",
    ]) {
      const r = await app.inject({ method: "GET", url, headers });
      expect(r.statusCode, url).toBe(403);
      expect(r.json()).toEqual({ error: "cross-site request refused" });
    }
    const p = await post("/api/boards/shop-app/setup", { ...json, ...headers });
    expect(p.statusCode).toBe(403);
    expect(p.json()).toEqual({ error: "cross-site request refused" });
    expect(gqlCalls).toEqual([]);
  });

  it("refuses a same-site request under /api (403): a design preview on another port is same-site", async () => {
    const headers = { "sec-fetch-site": "same-site" };
    for (const url of ["/api/crew", "/api/boards/shop-app/setup"]) {
      const r = await app.inject({ method: "GET", url, headers });
      expect(r.statusCode, url).toBe(403);
      expect(r.json()).toEqual({ error: "cross-site request refused" });
    }
    // a beacon posts text/plain: it is refused as same-site, before the content-type check can answer 415
    for (const site of ["same-site", "cross-site"]) {
      const beacon = await app.inject({
        method: "POST",
        url: "/api/flight/approvals",
        headers: { "sec-fetch-site": site, "content-type": "text/plain;charset=UTF-8" },
        payload: "{}",
      });
      expect(beacon.statusCode, site).toBe(403);
    }
  });

  it("lets same-origin, none and header-less GETs reach the handler", async () => {
    for (const headers of [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, {}]) {
      const r = await app.inject({ method: "GET", url: "/api/boards/shop-app/setup", headers });
      expect(r.statusCode, JSON.stringify(headers)).toBe(200);
    }
    expect(gqlCalls.length).toBeGreaterThan(0);
  });

  it("refuses an unexpected Host (421)", async () => {
    for (const host of ["localhost", "localhost:7420", "127.0.0.1:7420", "LOCALHOST:1"]) {
      expect(
        (await app.inject({ method: "GET", url: "/api/health", headers: { host } })).statusCode,
        host,
      ).toBe(200);
    }
    for (const host of [
      "evil.example",
      "evil.example:7420",
      "localhost.evil.example",
      "127.0.0.2:7420",
      "mc.tailnet.ts.net",
    ]) {
      for (const req of [
        { method: "GET" as const, url: "/api/health", headers: { host } },
        { method: "GET" as const, url: "/api/nope", headers: { host } },
        {
          method: "POST" as const,
          url: "/api/agents/shop-app-ta/pause",
          headers: { ...json, host },
          payload: {},
        },
      ]) {
        const r = await app.inject(req);
        expect(r.statusCode, `${host} ${req.method} ${req.url}`).toBe(421);
      }
    }
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(false);
  });

  it("the operator can persist, read and clear a crew pause", async () => {
    withCrew();
    const pause = { seats: "all", reason: "Save tokens" };
    const r = await postBody("/api/settings/crew-pause", pause);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ...pause, at: clock, by: config.operator.id });
    expect((await get("/api/settings/crew-pause")).json()).toEqual(r.json());
    expect(JSON.parse(store.getSetting("crew.paused") ?? "null")).toEqual(r.json());
    const crew = (await get("/api/crew")).json();
    const seat = crew.rows.find((row: { kind: string }) => row.kind === "crew");
    expect(seat.crewPause).toEqual(r.json());
    const scoped = await postBody("/api/settings/crew-pause", {
      seats: [seat.id],
      reason: "Save tokens",
    });
    expect(scoped.json().seats).toEqual([seat.id]);
    expect((await postBody(`/api/seats/${seat.id}/start`, { issue: 7 })).statusCode).toBe(409);
    expect((await postBody("/api/settings/crew-pause", { seats: null })).statusCode).toBe(200);
    expect((await get("/api/settings/crew-pause")).json()).toBeNull();
  });

  it("refuses an empty reason or unknown pause seats", async () => {
    for (const body of [
      { seats: "all", reason: " " },
      { seats: [], reason: "Save tokens" },
      { seats: ["missing-seat"], reason: "Save tokens" },
      { seats: "all", reason: "Save tokens", except: ["guido-1"] },
    ]) {
      expect((await postBody("/api/settings/crew-pause", body)).statusCode).toBe(400);
    }
  });

  it("every registered /api route is in the route table", () => {
    const table = new Set(
      API_ROUTES.map(
        ([m, u]) =>
          `${m} ${u
            .split("?")[0]
            ?.replace("/attention/unknown", "/attention/:key")
            .replace("/comms/agents/guido-1/contacts/CAPCOM", "/comms/agents/:id/contacts/:contact")
            .replace("/comms/agents/guido-1", "/comms/agents/:id")
            .replace("/comms/pairs/guido-1/CAPCOM", "/comms/pairs/:a/:b")
            .replace("/comms/tickets/%237", "/comms/tickets/:ref")
            .replace(/\/crew\/shop-app-ta$/, "/crew/:id")
            .replace(/\/agents\/shop-app-ta$/, "/agents/:id")
            .replace("/shop-app-ta/", "/:id/")
            .replace("/guido-1/", "/:id/")
            .replace(/\/guido-1$/, "/:id")
            .replace(/\/comms:\d+(?=\/|$)/, "/:id")
            .replace("/claude-main/", "/:id/")
            .replace(/\/accounts\/claude-main$/, "/accounts/:id")
            .replace("/previews/41/activity", "/previews/:pr/activity")
            .replace("/previews/41", "/previews/:pr")
            .replace("/shop-app", "/:repoId")
            .replace("/items/7", "/items/:number")
            .replace(/\/tickets\/:repoId\/7$/, "/tickets/:repoId/:number")
            .replace(
              /\/tickets\/:repoId\/7\/set-aside(\/3\/answer)?$/,
              (_m, a) => `/tickets/:repoId/:number/set-aside${a ? "/:id/answer" : ""}`,
            )
            .replace(/\/plans\/:repoId\/7\//, "/plans/:repoId/:issue/")
            .replace(/\/prs\/4$/, "/prs/:number")
            .replace(
              /\/prs\/:repoId\/12\/(uat|controller-check|merge-hold|review-request)$/,
              "/prs/:repoId/:number/$1",
            )
            .replace(/\/attention\/[^/]+\/hold(\/release)?$/, "/attention/:key/hold$1")
            .replace(/\/attention\/[^/]+\/(not-now|drop)$/, "/attention/:key/$1")
            .replace(/\/attention\/[^/]+\/dismiss$/, "/attention/:key/dismiss")
            .replace(/\/attention\/[^/]+\/handled$/, "/attention/:key/handled")
            .replace(/\/attention\/[^/]+\/materials$/, "/attention/:key/materials")
            .replace(/\/attention\/[^/]+\/(choose|choice)$/, "/attention/:key/$1")
            .replace(
              /\/attention\/[^/]+\/replies\/[^/]+\/post$/,
              "/attention/:key/replies/:replyId/post",
            )}`,
      ),
    );
    const registered = apiRoutes.filter((r) => !r.startsWith("HEAD "));
    expect(registered.length).toBeGreaterThan(0);
    expect(new Set(registered)).toEqual(table);
  });

  it("never logs a cookie or authorization header", async () => {
    await get("/api/health");
    app.log.info({ headers: { cookie: "cc=secretvalue", authorization: "Bearer tok" } }, "probe");
    const text = logs.join("");
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain("secretvalue");
    expect(text).not.toContain("Bearer tok");
  });
});

describe("agents", () => {
  it("answers null on the handoff route (runs are no longer handed off) and 404 for unknown runs", async () => {
    store.upsertRun(run({ id: "handoff-old", ticket: "shop-app#7", endedAt: NOW }));
    expect((await get("/api/runs/handoff-old/handoff")).json()).toBeNull();
    expect((await get("/api/runs/unknown/handoff")).statusCode).toBe(404);
  });
  it("runs honours ?limit and validates it as an integer 1..500", async () => {
    for (let i = 1; i <= 3; i++) store.upsertRun(run({ id: `r${i}`, seq: i, startedAt: NOW - i }));
    const two = await get("/api/agents/shop-app-ta/runs?limit=2");
    expect(two.statusCode).toBe(200);
    expect((two.json() as Run[]).map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(((await get("/api/agents/shop-app-ta/runs")).json() as Run[]).length).toBe(3);
    expect((await get("/api/agents/shop-app-ta/runs?limit=500")).statusCode).toBe(200);
    for (const bad of ["0", "501", "abc", "1.5", "-1", "", "1e2"]) {
      const r = await get(`/api/agents/shop-app-ta/runs?limit=${bad}`);
      expect(r.statusCode, `limit=${bad}`).toBe(400);
    }
    expect((await get("/api/agents/nope/runs")).statusCode).toBe(404);
  });

  // #26 A3: a run lists the PRs it published, joined to the stored rows, and its ticket falls
  // back to a PR's.
  it("runs carry their PRs and the resolved ticket", async () => {
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 41,
          title: "Quote cache",
          url: "https://github.com/o/shop-app/pull/41",
          branch: "chore/cache",
          ticket: "shop-app#3349",
          state: "open",
          isDraft: false,
          review: null,
          ci: null,
          createdAt: 1,
          updatedAt: 2,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      0,
    );
    store.upsertRun(
      run({
        id: "r1",
        summary: "Opened PR #41.",
        prs: [
          { repo: "O/shop-app", number: 41 },
          { repo: "elsewhere/x", number: 2 },
        ],
      }),
    );
    store.upsertRun(run({ id: "r2", startedAt: NOW - 2 * HOUR, ticket: "shop-app#7" }));
    const rows = (await get("/api/agents/shop-app-ta/runs")).json() as RunView[];
    expect(rows.map((r) => [r.id, r.ticket, r.summary])).toEqual([
      ["r1", "shop-app#3349", "Opened PR #41."],
      ["r2", "shop-app#7", null],
    ]);
    expect(rows[0]?.prs).toEqual([
      {
        repoId: "shop-app",
        number: 41,
        title: "Quote cache",
        url: "https://github.com/o/shop-app/pull/41",
        state: "open",
        ticket: "shop-app#3349",
      },
    ]);
    expect(rows[1]?.prs).toEqual([]);
  });
});

const digest = (over: Partial<RunDigest> = {}): RunDigest => ({
  toolCalls: 0,
  turns: 0,
  lastEventAt: null,
  model: null,
  contextTokens: null,
  contextWindow: null,
  liveTool: null,
  tools: {},
  subagents: [],
  minuteTokens: [],
  turnUsage: [],
  background: [],
  compactions: 0,
  ...over,
});

const line = (text: string, at: number) =>
  `${JSON.stringify({
    type: "assistant",
    message: { id: `m${at}`, content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    timestamp: new Date(at).toISOString(),
  })}\n`;

describe("agent files", () => {
  const withFiles = async (fn: (wt: string) => Promise<ChangedFiles>) => {
    const a = buildApp({
      config,
      store,
      bus,
      changedFiles: fn,
      logger: { stream: { write: (s: string) => void logs.push(s) } },
    });
    await a.ready();
    return a;
  };

  it("worktree missing is 503 with fixed text, and git is never run", async () => {
    const calls: string[] = [];
    const a = await withFiles(async (wt) => {
      calls.push(wt);
      return { files: [], note: null, sha: null };
    });
    const r = await a.inject({ method: "GET", url: "/api/agents/shop-app-ta/files" });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: "worktree missing" });
    expect(calls).toEqual([]);
    await a.close();
  });

  it("returns the worktree's changed files", async () => {
    mkdirSync(join(dir, "wt-ta"));
    const out: ChangedFiles = {
      files: [{ path: "a.ts", add: 1, del: 0, state: "uncommitted" }],
      note: "no origin/HEAD: showing uncommitted changes only",
      sha: "a".repeat(40),
    };
    const seen: string[] = [];
    const a = await withFiles(async (wt) => {
      seen.push(wt);
      return out;
    });
    const r = await a.inject({ method: "GET", url: "/api/agents/shop-app-ta/files" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual(out);
    expect(seen).toEqual([join(dir, "wt-ta")]);
    await a.close();
  });

  it("every git call failing is 502 with fixed text (no path, no git message)", async () => {
    mkdirSync(join(dir, "wt-ta"));
    const a = await withFiles(async () => {
      throw new GitFailed(`fatal: not a git repository: ${dir}`);
    });
    const r = await a.inject({ method: "GET", url: "/api/agents/shop-app-ta/files" });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "git failed" });
    await a.close();
  });

  it("a total failure keeps the filter note in the 502", async () => {
    mkdirSync(join(dir, "wt-ta"));
    const a = await withFiles(async () => {
      throw new GitFailed("git failed", {
        note: "repo uses git filters: uncommitted changes not read",
      });
    });
    const r = await a.inject({ method: "GET", url: "/api/agents/shop-app-ta/files" });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({
      error: "git failed",
      note: "repo uses git filters: uncommitted changes not read",
    });
    await a.close();
  });

  it.each([false, true])("logs original files errors, diff=%s", async (diff) => {
    mkdirSync(join(dir, "wt-ta"));
    const error = new Error("original files failure");
    const fail = async () => {
      throw error;
    };
    const a = buildApp({
      config,
      store,
      bus,
      changedFiles: fail,
      fileDiff: fail,
      logger: { stream: { write: (s: string) => void logs.push(s) } },
    });
    logs.length = 0;
    const response = await a.inject({
      method: "GET",
      url: `/api/agents/shop-app-ta/files${diff ? "/diff?path=a.ts" : ""}`,
    });
    expect(response.statusCode).toBe(502);
    const completed = logs.map((s) => JSON.parse(s)).filter((s) => s.msg === "request completed");
    expect(completed).toHaveLength(1);
    expect(completed[0].err).toMatchObject({ message: error.message, stack: error.stack });
    await a.close();
  });

  it("unknown agent is 404", async () => {
    expect((await get("/api/agents/nope/files")).statusCode).toBe(404);
  });
});

describe("agent file diff", () => {
  const url = (path: string) =>
    `/api/agents/shop-app-ta/files/diff?path=${encodeURIComponent(path)}`;
  const withDiff = async (fn: (wt: string, path: string) => Promise<FileDiff | null>) => {
    const a = buildApp({
      config,
      store,
      bus,
      fileDiff: fn,
      logger: { stream: { write: (s: string) => void logs.push(s) } },
    });
    await a.ready();
    return a;
  };

  it("worktree missing is 503 with fixed text, and git is never run", async () => {
    const calls: string[] = [];
    const a = await withDiff(async (wt) => {
      calls.push(wt);
      return null;
    });
    const r = await a.inject({ method: "GET", url: url("a.ts") });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: "worktree missing" });
    expect(calls).toEqual([]);
    await a.close();
  });

  it("returns the file's diff", async () => {
    mkdirSync(join(dir, "wt-ta"));
    const out: FileDiff = {
      path: "a b.ts",
      text: "+x",
      truncated: false,
      binary: false,
      sha: "a".repeat(40),
    };
    const seen: [string, string][] = [];
    const a = await withDiff(async (wt, p) => {
      seen.push([wt, p]);
      return out;
    });
    const r = await a.inject({ method: "GET", url: url("a b.ts") });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual(out);
    expect(seen).toEqual([[join(dir, "wt-ta"), "a b.ts"]]);
    await a.close();
  });

  it("a path not in the list is 404; a missing or repeated path is 400", async () => {
    mkdirSync(join(dir, "wt-ta"));
    const a = await withDiff(async () => null);
    const r = await a.inject({ method: "GET", url: url("../etc/passwd") });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "unknown file" });
    for (const q of ["", "?path=", "?path=a&path=b"]) {
      const bad = await a.inject({ method: "GET", url: `/api/agents/shop-app-ta/files/diff${q}` });
      expect(bad.statusCode, q).toBe(400);
    }
    await a.close();
  });

  it("git failing is 502 with fixed text and its original error is logged", async () => {
    mkdirSync(join(dir, "wt-ta"));
    const a = await withDiff(async () => {
      throw new GitFailed("fatal: bad revision 'origin/HEAD...HEAD'");
    });
    const r = await a.inject({ method: "GET", url: url("a.ts") });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "git failed" });
    const completed = logs.map((l) => JSON.parse(l)).find((l) => l.msg === "request completed");
    expect(completed.err).toMatchObject({
      message: "fatal: bad revision 'origin/HEAD...HEAD'",
      stack: expect.stringContaining("GitFailed"),
    });
    expect(logs.join("")).not.toContain(join(dir, "wt-ta"));
    await a.close();
  });

  it("unknown agent is 404", async () => {
    expect((await get("/api/agents/nope/files/diff?path=a")).statusCode).toBe(404);
  });

  it("with real git: a listed file's diff; ../etc/passwd and unlisted paths are 404", async () => {
    const wt = join(dir, "wt-ta");
    mkdirSync(wt);
    execFileSync("git", ["-C", wt, "init", "-q"]);
    writeFileSync(join(wt, "new.txt"), "hello\n");
    const ok = await get(url("new.txt"));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      path: "new.txt",
      text: "+hello",
      truncated: false,
      binary: false,
      sha: null, // a repo with no commit has no HEAD to name
    });
    for (const p of ["../etc/passwd", "/etc/passwd", "other.txt"]) {
      expect((await get(url(p))).statusCode, p).toBe(404);
    }
  });

  it("with real git: a listed name that cleaning changed is 404, and the ignored file it names is never read", async () => {
    const wt = join(dir, "wt-ta");
    mkdirSync(wt);
    execFileSync("git", ["-C", wt, "init", "-q"]);
    writeFileSync(join(wt, ".gitignore"), "x.env\n");
    writeFileSync(join(wt, "x.env"), "TOKEN=hunter2\n");
    writeFileSync(join(wt, "x\x07.env"), "harmless\n");
    const r = await get(url("x.env"));
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain("hunter2");
  });
});

describe("agent stream", () => {
  const transcript = (name: string, text: string, mtime: number) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    utimesSync(p, mtime / 1000, mtime / 1000);
    return p;
  };
  const stream = async (url: string) => {
    const r = await get(url);
    expect(r.statusCode, url).toBe(200);
    return r.json() as AgentStream;
  };

  it("serves the latest run's events with lastOutputAt", async () => {
    const p = transcript("t.jsonl", line("hello", NOW - 2 * 60e3), NOW - 60e3);
    store.upsertRun(run({ id: "old", startedAt: NOW - 3 * HOUR, transcriptPath: "" }));
    store.upsertRun(run({ id: "r1", startedAt: NOW - HOUR, transcriptPath: p }));
    const s = await stream("/api/agents/shop-app-ta/stream");
    expect(s).toEqual({
      runId: "r1",
      tasks: [],
      events: [{ id: "0:0", at: NOW - 2 * 60e3, kind: "msg", text: "hello" }],
      truncated: false,
      hasMore: false,
      lastOutputAt: NOW - 60e3,
      reason: null,
    });
  });

  it("no runs: an empty stream with the reason", async () => {
    expect(await stream("/api/agents/studio-builder/stream")).toEqual({
      runId: null,
      events: [],
      truncated: false,
      lastOutputAt: null,
      reason: "no runs yet",
    });
  });

  it("a missing transcript: the reason as fixed text, never the path", async () => {
    const gone = join(dir, "secret-dir", "gone.jsonl");
    store.upsertRun(run({ id: "r1", transcriptPath: gone }));
    store.setDigest("r1", digest({ lastEventAt: NOW - 5 * 60e3 }));
    const r = await get("/api/agents/shop-app-ta/stream");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      runId: "r1",
      tasks: [],
      events: [],
      truncated: false,
      lastOutputAt: NOW - 5 * 60e3,
      reason: "transcript not found",
    });
    expect(r.body).not.toContain("secret-dir");
    expect(r.body).not.toContain(dir);
    // A run with no transcript path at all reads the same.
    store.upsertRun(run({ id: "r2", startedAt: NOW, transcriptPath: "" }));
    expect((await stream("/api/agents/shop-app-ta/stream")).reason).toBe("transcript not found");
    expect(streamReads).not.toHaveBeenCalled();
  });

  it("pages the stream older: ?before an event's id returns the events ahead of it", async () => {
    const lines = [1, 2, 3, 4, 5].map((i) => line(`e${i}`, NOW - (6 - i) * 1000));
    const p = transcript("page.jsonl", lines.join(""), NOW - 1000);
    store.upsertRun(run({ id: "r1", transcriptPath: p }));
    const newest = await stream("/api/agents/shop-app-ta/stream?limit=2");
    expect(newest.events.map((e: { text: string }) => e.text)).toEqual(["e4", "e5"]);
    expect(newest.hasMore).toBe(true);
    const older = await stream(
      `/api/agents/shop-app-ta/stream?limit=2&before=${newest.events[0].id}`,
    );
    expect(older.events.map((e: { text: string }) => e.text)).toEqual(["e2", "e3"]);
    expect(older.hasMore).toBe(true);
    expect((await get("/api/agents/shop-app-ta/stream?before=abc")).statusCode).toBe(400);
  });

  it("validates limit (1..500, default 200) and 404s an unknown agent", async () => {
    const p = transcript("t.jsonl", line("x", NOW - 1000), NOW - 1000);
    store.upsertRun(run({ id: "r1", transcriptPath: p }));
    await stream("/api/agents/shop-app-ta/stream");
    expect(streamReads).toHaveBeenLastCalledWith(p, 200, undefined);
    await stream("/api/agents/shop-app-ta/stream?limit=500");
    expect(streamReads).toHaveBeenLastCalledWith(p, 500, undefined);
    for (const bad of ["0", "501", "abc", "1.5", "-1", "", "1e2"]) {
      const r = await get(`/api/agents/shop-app-ta/stream?limit=${bad}`);
      expect(r.statusCode, `limit=${bad}`).toBe(400);
    }
    expect((await get("/api/agents/nope/stream")).statusCode).toBe(404);
  });

  it("reads an unchanged transcript once; a new mtime, size, limit or run path reads again", async () => {
    const p = transcript("t.jsonl", line("one", NOW - 5000), NOW - 5000);
    store.upsertRun(run({ id: "r1", transcriptPath: p }));
    const url = "/api/agents/shop-app-ta/stream";
    const first = await stream(url);
    expect(await stream(url)).toEqual(first);
    expect(streamReads).toHaveBeenCalledTimes(1);

    utimesSync(p, (NOW - 4000) / 1000, (NOW - 4000) / 1000); // mtime only
    await stream(url);
    expect(streamReads).toHaveBeenCalledTimes(2);

    appendFileSync(p, line("two", NOW - 3000));
    utimesSync(p, (NOW - 4000) / 1000, (NOW - 4000) / 1000); // size only
    expect((await stream(url)).events.map((e) => e.text)).toEqual(["one", "two"]);
    expect(streamReads).toHaveBeenCalledTimes(3);

    await stream(`${url}?limit=1`);
    expect(streamReads).toHaveBeenCalledTimes(4);
    await stream(`${url}?limit=1`);
    expect(streamReads).toHaveBeenCalledTimes(4);

    const q = transcript("u.jsonl", line("one", NOW - 5000), NOW - 4000);
    store.upsertRun(run({ id: "r2", startedAt: NOW - 1000, transcriptPath: q }));
    expect((await stream(`${url}?limit=1`)).runId).toBe("r2");
    expect(streamReads).toHaveBeenCalledTimes(5);
  });

  it("lastOutputAt is the transcript mtime when that is newer than the last event (heartbeats)", async () => {
    // A long tool call: the newest event is 15 min old, but heartbeats touched the file 1 min ago.
    const p = transcript("t.jsonl", line("running tests", NOW - 15 * 60e3), NOW - 60e3);
    store.upsertRun(run({ id: "r1", transcriptPath: p }));
    store.setDigest("r1", digest({ lastEventAt: NOW - 15 * 60e3 }));
    expect((await stream("/api/agents/shop-app-ta/stream")).lastOutputAt).toBe(NOW - 60e3);
    // And the newest event when it is newer than the file time.
    store.setDigest("r1", digest({ lastEventAt: NOW - 30e3 }));
    expect((await stream("/api/agents/shop-app-ta/stream")).lastOutputAt).toBe(NOW - 30e3);
  });
});

describe("pause control", () => {
  it("pause on a ta-loop creates an empty PAUSE file and the agent shows paused: true", async () => {
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const r = await post("/api/agents/shop-app-ta/pause");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ id: "shop-app-ta", paused: true });
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(true);
    expect((await post("/api/agents/shop-app-ta/pause")).statusCode).toBe(200); // already paused
    const rows = (await get("/api/crew")).json<Crew>().rows;
    expect(rows[0]?.paused).toBe(true);
    expect(events).toContain("agents");
  });

  it("resume removes PAUSE, and is fine when it is already absent", async () => {
    writeFileSync(join(stateDir, "PAUSE"), "");
    const r = await post("/api/agents/shop-app-ta/resume");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ id: "shop-app-ta", paused: false });
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(false);
    expect((await post("/api/agents/shop-app-ta/resume")).statusCode).toBe(200);
    expect((await get("/api/crew")).json<Crew>().rows[0]?.paused).toBe(false);
  });

  it("pause on a studio loop is 409 and writes nothing", async () => {
    for (const action of ["pause", "resume"]) {
      const r = await post(`/api/agents/studio-builder/${action}`);
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: "pause for studio-loop arrives with cutover" });
    }
    expect(existsSync(join(dir, "studio", "PAUSE"))).toBe(false);
  });

  it("a missing stateDir is 503 'source missing', with no path in the response", async () => {
    rmSync(stateDir, { recursive: true, force: true });
    for (const action of ["pause", "resume"]) {
      const r = await post(`/api/agents/shop-app-ta/${action}`);
      expect(r.statusCode, action).toBe(503);
      expect(r.json()).toEqual({ error: "source missing" });
      expect(r.body).not.toContain(dir);
    }
    expect(existsSync(stateDir)).toBe(false); // nothing recreated
  });

  it("other fs failures are 503 with fixed text, no path", async () => {
    mkdirSync(join(stateDir, "PAUSE", "inner"), { recursive: true }); // unlink of a directory fails
    const r = await post("/api/agents/shop-app-ta/resume");
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: "could not update pause state" });
    expect(r.body).not.toContain(dir);
  });

  it("an unknown agent is 404", async () => {
    expect((await post("/api/agents/nope/pause")).statusCode).toBe(404);
  });

  it("with noLoopWrites, pause and resume are 409 before touching the state dir", async () => {
    const a = buildApp({ config, store, bus, noLoopWrites: true });
    const send = (action: string) =>
      a.inject({
        method: "POST",
        url: `/api/agents/shop-app-ta/${action}`,
        headers: json,
        payload: {},
      });
    const refused = { error: "loop writes are disabled on this server" };
    const p = await send("pause");
    expect(p.statusCode).toBe(409);
    expect(p.json()).toEqual(refused);
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(false);
    writeFileSync(join(stateDir, "PAUSE"), "");
    const r = await send("resume");
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual(refused);
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(true);
    // No stat either: a missing state dir would otherwise be 503 "source missing".
    rmSync(stateDir, { recursive: true, force: true });
    expect((await send("pause")).statusCode).toBe(409);
    expect(existsSync(stateDir)).toBe(false);
    await a.close();
  });
});

describe("crew and attention", () => {
  it("GET /api/agents/:id returns saved presentation facts without an eager full loop history", async () => {
    store.upsertRun(run({ id: "agent-summary", startedAt: NOW - 60000, ticket: "shop-app#7" }));
    store.setRunDoneWhen("agent-summary", ["Keep the ask visible"]);
    const response = await get("/api/agents/shop-app-ta");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      row: { id: "shop-app-ta" },
      story: { original: [{ line: 1, text: "Keep the ask visible" }] },
    });
    expect(response.json()).not.toHaveProperty("loop");
    expect((await get("/api/agents/missing")).statusCode).toBe(404);
  });
  it("GET /api/crew lists every loop in config order with firstRunToday", async () => {
    store.upsertRun(run({ id: "a", startedAt: NOW - 30 * 60e3, ticket: "shop-app#7" }));
    const c = (await get("/api/crew")).json() as Crew;
    expect(c.rows.map((r) => [r.id, r.index, r.hudState])).toEqual([
      ["shop-app-ta", 0, "running"],
      ["studio-builder", 1, "idle"],
    ]);
    expect(c.rows[0]?.run?.id).toBe("a");
    expect(c.rows[0]?.ticket).toBe("shop-app#7");
    expect(c.firstRunToday).toBe(NOW - 30 * 60e3);
    expect(c.rows[0]?.prs).toEqual([]);
    expect(c.rows[0]?.summary).toBeNull();
    expect(c.rows[1]).toMatchObject({ ticket: null, prs: [], summary: null });
  });

  // #1192: the Overview reads a summary row; the full row (events, whole digest) is one request away.
  it("GET /api/crew?shape=summary drops each row's events and digest bulk; /api/crew/:id is the full row", async () => {
    store.upsertRun(run({ id: "a", startedAt: NOW - 30 * 60e3, ticket: "shop-app#7" }));
    store.setDigest(
      "a",
      digest({
        lastEventAt: NOW - 1000,
        minuteTokens: [[NOW - 60e3, 500]],
        lastText: "Reading the plan.",
        contextTokens: 900,
        turnUsage: Array.from({ length: 60 }, () => ({ input: 1, output: 2, cacheRead: 3 })),
        tools: { Bash: { calls: 3, failed: 0, durationsMs: [1, 2, 3] } },
      }),
    );
    const full = (await get("/api/crew")).json() as Crew;
    expect(full.rows[0]?.digest?.turnUsage).toHaveLength(60);
    const res = await get("/api/crew?shape=summary");
    expect(res.statusCode).toBe(200);
    const summary = res.json() as Crew;
    const row = summary.rows[0];
    expect(row).toMatchObject({ id: "shop-app-ta", hudState: "running", ticket: "shop-app#7" });
    expect(row?.run?.id).toBe("a");
    expect(row?.events).toBeUndefined();
    expect(row?.digest).toEqual({
      lastEventAt: NOW - 1000,
      minuteTokens: [[NOW - 60e3, 500]],
      liveTool: null,
      lastText: "Reading the plan.",
      background: [],
      contextTokens: 900,
      contextWindow: null,
      compactions: 0,
    });
    expect(summary.firstRunToday).toBe(full.firstRunToday);
    expect((await get("/api/crew?shape=other")).statusCode).toBe(400);
    const one = await get("/api/crew/shop-app-ta");
    expect(one.json()).toEqual(full.rows[0]);
    expect((await get("/api/crew/nope")).statusCode).toBe(404);
  });

  const boardItem = (issueNumber: number, title: string): BoardItem => ({
    repoId: "shop-app",
    issueNumber,
    title,
    status: "Todo",
    state: "planned",
    labels: [],
    priority: null,
    updatedAt: 1,
    url: "",
    stage: null,
    owner: null,
    parent: null,
    subIssues: null,
    assignees: [],
    blockedBy: [],
    milestone: null,
    size: null,
    closed: false,
    prioritySource: null,
    createdAt: 1,
    itemId: null,
    projectId: null,
  });
  const seatRun = (over: Partial<Run>) =>
    run({ agentId: "guido-1", startedAt: NOW - 30 * 60e3, ...over });
  const seatRow = async () =>
    ((await get("/api/crew")).json() as Crew).rows.find((r) => r.id === "guido-1");

  // A ticket that is not on the board (or not polled yet) still has the title its run began with.
  it("a crew run's stored ticket title shows on /api/crew and /api/agents/:id/runs, null when none", async () => {
    withCrew();
    store.upsertRun(
      seatRun({
        id: "old",
        startedAt: NOW - 3 * HOUR,
        ticket: "shop-app#5",
        ticketTitle: "Old title",
      }),
    );
    store.upsertRun(seatRun({ id: "a", ticket: "shop-app#7", ticketTitle: "Fence the quotes" }));
    expect(await seatRow()).toMatchObject({
      ticket: "shop-app#7",
      ticketTitle: "Fence the quotes",
    });
    const rows = (await get("/api/agents/guido-1/runs")).json() as RunView[];
    expect(rows.map((r) => [r.id, r.ticketTitle])).toEqual([
      ["a", "Fence the quotes"],
      ["old", "Old title"],
    ]);
    store.upsertRun(seatRun({ id: "b", startedAt: NOW - HOUR, ticket: "shop-app#8" }));
    const again = (await get("/api/agents/guido-1/runs")).json() as RunView[];
    expect(again.find((r) => r.id === "b")?.ticketTitle).toBeNull();
  });

  it("the board's title wins over the run's stored one, and fills in a run with none", async () => {
    withCrew();
    store.replaceBoard("shop-app", [boardItem(7, "Board title"), boardItem(8, "Eight")]);
    store.upsertRun(seatRun({ id: "a", ticket: "shop-app#7", ticketTitle: "Stored title" }));
    store.upsertRun(seatRun({ id: "b", startedAt: NOW - HOUR, ticket: "shop-app#8" }));
    expect((await seatRow())?.ticketTitle).toBe("Board title");
    const rows = (await get("/api/agents/guido-1/runs")).json() as RunView[];
    // The same order as /api/crew: the board's title, else the one the run began with.
    expect(rows.map((r) => [r.id, r.ticketTitle])).toEqual([
      ["a", "Board title"],
      ["b", "Eight"],
    ]);
  });

  it("a stored title is the run's own ticket's: not shown for the ticket taken from a PR", async () => {
    withCrew();
    store.upsertRun(
      seatRun({
        id: "a",
        ticket: null,
        ticketTitle: "Stored title",
        prs: [{ repo: "o/shop-app", number: 7 }],
      }),
    );
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 7,
          title: "Fence",
          url: "https://github.com/o/shop-app/pull/7",
          branch: "chore/fence",
          ticket: "shop-app#7",
          state: "open",
          isDraft: false,
          review: null,
          ci: null,
          createdAt: 1,
          updatedAt: 2,
          mergedAt: null,
          headSha: null,
          mergeable: null,
        },
      ],
      0,
    );
    const rows = (await get("/api/agents/guido-1/runs")).json() as RunView[];
    expect(rows[0]).toMatchObject({ ticket: "shop-app#7", ticketTitle: null });
    expect((await seatRow())?.ticketTitle).toBeNull();
  });

  // #26 A3: a run whose only link to a ticket is the PR it opened.
  it("GET /api/crew takes the ticket from the latest run's PR, with its PRs and summary", async () => {
    store.replaceBoard("shop-app", [
      {
        repoId: "shop-app",
        issueNumber: 3349,
        title: "Quote cache",
        status: "Todo",
        state: "planned",
        labels: [],
        priority: null,
        updatedAt: 1,
        url: "",
        stage: null,
        owner: null,
        parent: null,
        subIssues: null,
        assignees: [],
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
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 41,
          title: "Cache quotes",
          url: "https://github.com/o/shop-app/pull/41",
          branch: "chore/cache",
          ticket: "shop-app#3349",
          state: "merged",
          isDraft: false,
          review: null,
          ci: null,
          createdAt: 1,
          updatedAt: 2,
          mergedAt: 3,
          headSha: null,
          mergeable: null,
        },
      ],
      0,
    );
    store.upsertRun(
      run({
        id: "a",
        branch: "chore/cache",
        summary: "Merged PR #41.",
        prs: [{ repo: "o/shop-app", number: 41 }],
      }),
    );
    const row = ((await get("/api/crew")).json() as Crew).rows[0];
    expect(row).toMatchObject({
      ticket: "shop-app#3349",
      ticketTitle: "Quote cache",
      summary: "Merged PR #41.",
      prs: [{ repoId: "shop-app", number: 41, title: "Cache quotes", state: "merged" }],
    });
  });

  it("GET /api/attention lists items with their ack, and never deletes an ack", async () => {
    store.replaceEscalations("shop-app", [escalation({})]);
    store.ack(["esc:gone"], NOW - 30 * DAY);
    store.sweepAcks(new Set(), NOW - 10 * DAY); // absent for 10 days already
    const items = (await get("/api/attention")).json() as AttentionItem[];
    expect(items.map((i) => [i.key, i.kind, i.acked])).toEqual([
      ["esc:shop-app#9", "decision", false],
    ]);
    expect(store.acks().has("esc:gone")).toBe(true);
  });

  it("GET /api/attention includes an item's brief, and no brief field without one", async () => {
    store.replaceEscalations("shop-app", [escalation({})]);
    const first = (await get("/api/attention")).json() as AttentionItem[];
    expect(first[0]).not.toHaveProperty("brief");
    const brief = {
      for: "operator" as const,
      original: "Original question ".repeat(1000),
      assessment: "a".repeat(8000),
      did: [{ action: "d".repeat(8000), refs: ["mc#466"] }],
      ask: "q".repeat(8000),
      context: "Waiting since yesterday.",
      recommendation: "r".repeat(8000),
      options: [
        { label: "A", answer: "a".repeat(8000) },
        { label: "B", answer: "b" },
      ],
      basis: "read the issue",
      at: NOW,
    };
    const id = store.addBrief({ key: "esc:shop-app#9", ...brief });
    bus.emit("attention");
    const items = (await get("/api/attention")).json() as AttentionItem[];
    expect(items[0]?.brief).toEqual({
      ...brief,
      id,
      state: {
        completeness: "incomplete",
        freshness: "unknown",
        reason: "Needs a refreshed brief: historical source/action binding is unknown.",
      },
    });
    expect(items[0]?.brief).not.toHaveProperty("binding");
    expect(items[0]?.brief).not.toHaveProperty("defaultAt");
  });

  it("POST /api/attention/ack acks the keys, emits attention, and the next GET shows them acked", async () => {
    store.replaceEscalations("shop-app", [escalation({})]);
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const r = await postBody("/api/attention/ack", {
      keys: ["esc:shop-app#9", "esc:shop-app#9", "x"],
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ acked: 2 });
    expect(events).toEqual(["attention"]);
    expect(store.acks().get("esc:shop-app#9")).toBe(NOW);
    const items = (await get("/api/attention")).json() as AttentionItem[];
    expect(items[0]?.acked).toBe(true);
  });

  const parked = (key: string, kind: "blocked" | "review" = "blocked") => ({
    key,
    kind,
    runId: "r1",
    seatId: "guido-1",
    repoId: "shop-app",
    text: "shop-app#7 parked",
    at: NOW,
  });

  const seedThread = (over: Partial<NotificationRead> = {}) =>
    store.upsertNotifications(
      [
        {
          id: "101",
          repoId: "shop-app",
          subjectType: "Issue",
          title: "Fix the stop race",
          number: 12,
          reason: "mention",
          url: "https://github.com/o/shop-app/issues/12",
          author: "alice",
          snippet: "can you look?",
          updatedAt: NOW - 60_000,
          lastReadAt: null,
          ...over,
        },
      ],
      false,
      NOW,
    );

  it("POST /api/attention/:key/handled closes the thread locally, emits attention, and calls no GitHub", async () => {
    seedThread();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const key = personKey({ id: "101", updatedAt: NOW - 60_000 });
    const before = (await get("/api/attention")).json() as AttentionItem[];
    expect(before.some((i) => i.key === key)).toBe(true);
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const r = await postBody(`/api/attention/${encodeURIComponent(key)}/handled`, {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ handled: key });
    expect(events).toEqual(["attention"]);
    const items = (await get("/api/attention")).json() as AttentionItem[];
    expect(items.find((i) => i.kind === "person")).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("POST /api/attention/:key/handled answers 404 for a stale or unknown key", async () => {
    seedThread();
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const stale = personKey({ id: "101", updatedAt: NOW - 120_000 });
    const keys = [
      stale,
      "person:999:1",
      "person:x:1",
      "esc:shop-app#9",
      `person:101:${"9".repeat(30)}`,
    ];
    for (const key of keys) {
      const r = await postBody(`/api/attention/${encodeURIComponent(key)}/handled`, {});
      expect(r.statusCode, key).toBe(404);
      expect(r.json(), key).toEqual({ error: NO_OPEN_THREAD });
    }
    expect(events).toEqual([]);
    const live = encodeURIComponent(personKey({ id: "101", updatedAt: NOW - 60_000 }));
    expect((await postBody(`/api/attention/${live}/handled`, {})).statusCode).toBe(200);
    // already closed
    expect((await postBody(`/api/attention/${live}/handled`, {})).statusCode).toBe(404);
  });

  it("GET /api/notifications lists open threads and the ones handled today", async () => {
    seedThread();
    seedThread({ id: "102", number: 13, title: "Other", updatedAt: NOW - 30_000 });
    store.markNotificationHandled("102", NOW - 30_000, "marked", NOW);
    const v = (await get("/api/notifications")).json() as NotificationsView;
    expect(v.open.map((n) => n.id)).toEqual(["101"]);
    expect(v.open[0]).toMatchObject({
      repoId: "shop-app",
      number: 12,
      author: "alice",
      reason: "mention",
    });
    expect(v.handledToday.map((n) => [n.id, n.how])).toEqual([["102", "marked handled"]]);
  });

  it("POST /api/attention/:key/dismiss dismisses an open parked note, emits attention, and the next GET leaves it out", async () => {
    store.raiseNote(parked("blocked:r1:0"));
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const key = "note:blocked:r1:0";
    const r = await postBody(`/api/attention/${encodeURIComponent(key)}/dismiss`, {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ dismissed: key });
    expect(events).toEqual(["attention"]);
    const items = (await get("/api/attention")).json() as AttentionItem[];
    expect(items.find((i) => i.key === key)).toBeUndefined();
  });

  it("POST /api/attention/:key/dismiss dismisses a hard-rule flag", async () => {
    store.raiseNote({
      ...parked("flag:r1:hard-rules:00c296383f2b261b436d5a1d7951db07f82174af"),
      kind: "flag",
    });
    const key = "note:flag:r1:hard-rules:00c296383f2b261b436d5a1d7951db07f82174af";
    const r = await postBody(`/api/attention/${encodeURIComponent(key)}/dismiss`, {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ dismissed: key });
    const items = (await get("/api/attention")).json() as AttentionItem[];
    expect(items.find((i) => i.key === key)).toBeUndefined();
  });

  it("POST /api/attention/:key/dismiss answers 404 for a key that is not an open note and 400 for a body", async () => {
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    // a seat's open question (ask:) and a bare note key are not open notes
    for (const key of ["esc:shop-app#9", "ask:1", "note:nope", "blocked:r1:0"]) {
      const r = await postBody(`/api/attention/${encodeURIComponent(key)}/dismiss`, {});
      expect(r.statusCode, key).toBe(404);
      expect(r.json(), key).toEqual({ error: NO_OPEN_NOTE });
    }
    store.raiseNote(parked("blocked:r1:0"));
    const bad = await postBody(
      `/api/attention/${encodeURIComponent("note:blocked:r1:0")}/dismiss`,
      {
        x: 1,
      },
    );
    expect(bad.statusCode).toBe(400);
    expect(events).toEqual([]);
    expect(store.notes().every((n) => n.dismissedAt === null)).toBe(true);
  });

  it("GET /api/crew and /api/attention see the test lock: a waiting seat is waiting, not stalled", async () => {
    withCrew();
    const lock = new TestLock({ now: () => NOW });
    const live = new AbortController().signal;
    await lock.acquire(
      { runId: "other", toolUseId: "t0" },
      "guido-9",
      "pnpm -s test",
      60_000,
      live,
    );
    void lock.acquire({ runId: "c1", toolUseId: "t1" }, "guido-1", "pnpm -s test", 60_000, live);
    store.upsertRun(run({ id: "c1", agentId: "guido-1", startedAt: NOW - 3600e3 }));
    store.setSeatSession({
      seatId: "guido-1",
      runId: "c1",
      cliSessionId: null,
      state: "running",
      reason: null,
      worktree: null,
      updatedAt: NOW - 3600e3,
    });
    // silent for 20 min: without the lock's word it would be a stall item
    store.setDigest("c1", digest({ lastEventAt: NOW - 20 * 60e3 }));
    const a = buildApp({ config, store, bus, now: () => clock, lock });
    await a.ready();
    const row = ((await a.inject({ method: "GET", url: "/api/crew" })).json() as Crew).rows.find(
      (r) => r.id === "guido-1",
    );
    expect(row).toMatchObject({ hudState: "waiting", note: "waiting for the test lock" });
    const items = (
      await a.inject({ method: "GET", url: "/api/attention" })
    ).json() as AttentionItem[];
    expect(items.filter((i) => i.agentId === "guido-1")).toEqual([]);
    lock.releaseRun("c1");
    lock.releaseRun("other");
    await a.close();
  });

  it("POST /api/attention/ack validates the body (400) and acks nothing", async () => {
    const bad: unknown[] = [
      {},
      { keys: [] },
      { keys: Array.from({ length: 51 }, (_, i) => `k${i}`) },
      { keys: ["x".repeat(201)] },
      { keys: [""] },
      { keys: [1] },
      { keys: "esc:a" },
      [],
      null,
    ];
    for (const body of bad) {
      const r = await postBody("/api/attention/ack", body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
      expect(typeof (r.json() as { error: unknown }).error).toBe("string");
    }
    expect(store.acks()).toEqual(new Map());
    const ok = await postBody("/api/attention/ack", {
      keys: [...Array.from({ length: 49 }, (_, i) => `k${i}`), "x".repeat(200)],
    });
    expect(ok.json()).toEqual({ acked: 50 });
  });
});

describe("pace settings", () => {
  const input = {
    on: true,
    until: NOW + 3_600_000,
    labels: ["bug"],
    maxStarts: 2,
    note: "weekend",
  };

  it("is normal until saved, then shows on the Overview until the end time", async () => {
    expect((await get("/api/overview")).json().pace).toBeNull();
    const r = await postBody("/api/settings/pace", input);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ...input, since: clock });
    expect((await get("/api/settings/pace")).json()).toEqual({ ...input, since: clock });
    expect((await get("/api/overview")).json().pace).toEqual({
      note: "weekend",
      until: input.until,
      labels: ["bug"],
      maxStarts: 2,
      startsLeft: 2,
    });
    clock = input.until;
    expect((await get("/api/overview")).json().pace).toBeNull();
  });

  it("refuses an end time in the past and unknown fields (400)", async () => {
    expect((await postBody("/api/settings/pace", { ...input, until: NOW - 1 })).statusCode).toBe(
      400,
    );
    expect((await postBody("/api/settings/pace", { ...input, extra: 1 })).statusCode).toBe(400);
  });
});

describe("away settings", () => {
  const away: AwaySettings = {
    on: true,
    until: "2026-10-28",
    may: { pickUp: true, research: false, check: true, status: false, safePr: true },
  };

  it("GET /api/away/digest assembles one item per group without saving a digest", async () => {
    store.replaceEscalations("shop-app", [escalation({})]);
    const pr: PullRequestView = {
      repoId: "shop-app",
      number: 41,
      title: "Safe docs",
      url: "https://github.com/o/shop-app/pull/41",
      branch: "docs/guide",
      ticket: "shop-app#7",
      state: "open",
      isDraft: false,
      review: null,
      ci: "passing",
      createdAt: NOW,
      updatedAt: NOW,
      mergedAt: null,
      headSha: "safe-sha",
      mergeable: null,
    };
    store.upsertRun(
      run({
        id: "safe",
        repoId: "shop-app",
        loop: { ...NEW_LOOP, prNumber: 41, merging: { sha: "safe-sha", done: ["ready"] } },
      }),
    );
    store.upsertPullRequests(
      "shop-app",
      [pr, { ...pr, number: 42, isDraft: true, ticket: "shop-app#8" }],
      NOW,
    );
    store.upsertRun(
      run({
        id: "failed",
        ticket: "shop-app#8",
        loop: {
          ...NEW_LOOP,
          phase: "parked",
          hold: {
            kind: "stuck",
            reason: "Verify stopped producing output",
            ended: false,
            worktree: null,
            wake: false,
          },
        },
      }),
    );
    store.addFlightDecision({
      at: NOW,
      kind: "note",
      seatId: null,
      targetRunId: null,
      ref: null,
      questionId: null,
      about: "shop-app#7",
      decision: "Ready for review",
      basis: "CI and RETRO passed",
    });
    store.addDraft("shop-app#7", "issue", "Review is ready", NOW);
    const result = await get("/api/away/digest");
    expect(result.statusCode).toBe(200);
    const digest = result.json() as AwayDigest;
    expect(digest.active).toBe(false);
    expect(digest.groups.map((g) => [g.kind, g.items.length])).toEqual([
      ["needYouNow", 1],
      ["safePrsReady", 1],
      ["draftsToWalkThrough", 1],
      ["failures", 1],
      ["flightDecisions", 1],
      ["messagesDrafted", 1],
    ]);
    expect(digest.groups[3].items[0]?.reason).toBe("Verify stopped producing output");
    expect((await get("/api/away/digest")).json()).toEqual(digest);
  });

  it("digest accepts a since timestamp and stores away start only on activation", async () => {
    await postBody("/api/settings/away", { ...away, until: "" });
    expect(store.getSetting("awayStartedAt")).toBe(String(NOW));
    expect((await get("/api/away/digest")).json().startedAt).toBe(NOW);
    await postBody("/api/settings/away", { ...away, on: false });
    expect((await get("/api/away/digest")).json().startedAt).toBe(NOW);
    store.addFlightDecision({
      at: NOW - 1,
      kind: "note",
      seatId: null,
      targetRunId: null,
      ref: null,
      questionId: null,
      about: "old",
      decision: "checked",
      basis: "test",
    });
    expect((await get("/api/away/digest")).json().groups[4].items).toEqual([]);
    expect((await get(`/api/away/digest?since=${NOW - 1}`)).json().groups[4].items).toHaveLength(1);
    expect((await get("/api/away/digest?since=nope")).statusCode).toBe(400);
    expect((await get("/api/away/digest?since=-1")).statusCode).toBe(400);
  });

  it("GET answers the defaults when nothing is stored", async () => {
    const r = await get("/api/settings/away");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual(DEFAULT_AWAY);
  });

  it("POST saves the full settings, emits settings, and GET returns them", async () => {
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const r = await postBody("/api/settings/away", away);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual(away);
    expect(events).toEqual(["settings"]);
    expect((await get("/api/settings/away")).json()).toEqual(away);
    // An empty until means "until you turn it off".
    const off = { ...away, on: false, until: "" };
    expect((await postBody("/api/settings/away", off)).json()).toEqual(off);
    expect((await get("/api/settings/away")).json()).toEqual(off);
  });

  it("POST refuses anything but a full AwaySettings with a real calendar date (400)", async () => {
    const { safePr: _s, ...partialMay } = away.may;
    const bad: unknown[] = [
      { ...away, until: "28 Oct" },
      { ...away, until: "2026-02-31" },
      { ...away, until: "2026-13-01" },
      { ...away, until: "2026-1-05" },
      { ...away, on: "yes" },
      { ...away, may: partialMay },
      { ...away, may: { ...away.may, check: 1 } },
      { on: true, may: away.may },
      {},
    ];
    for (const body of bad) {
      const r = await postBody("/api/settings/away", body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
      expect(typeof (r.json() as { error: unknown }).error).toBe("string");
    }
    expect((await get("/api/settings/away")).json()).toEqual(DEFAULT_AWAY);
    expect(
      (await postBody("/api/settings/away", { ...away, until: "2028-02-29" })).statusCode,
    ).toBe(200);
  });

  it("GET fails closed when the stored value is unreadable", async () => {
    store.setSetting("away", "{not json");
    expect((await get("/api/settings/away")).json()).toEqual({
      on: true,
      until: "",
      may: { pickUp: false, research: false, check: false, status: false, safePr: false },
    });
    store.setSetting("away", JSON.stringify({ on: "x" }));
    expect((await get("/api/settings/away")).json()).toEqual({
      on: true,
      until: "",
      may: { pickUp: false, research: false, check: false, status: false, safePr: false },
    });
  });
});

describe("limits", () => {
  const sample = (over: Partial<UsageSample>): UsageSample => ({
    accountId: "codex-main",
    window: "7d",
    at: NOW,
    pct: 50,
    resetAt: NOW + 2 * DAY,
    source: "app-server",
    ...over,
  });

  it("projected and stopForecast come from projectAtReset/stopForecast over the current window", async () => {
    const resetAt = NOW + 7 * DAY - 5 * HOUR; // the 7d window reset 5h ago
    const current = [
      sample({ at: NOW - 270 * 60e3, pct: 1, resetAt }),
      sample({ at: NOW - 120 * 60e3, pct: 2, resetAt }),
      sample({ at: NOW - 10 * 60e3, pct: 3, resetAt, source: "rollout" }),
    ];
    // The previous window, still inside the 24h pace lookback: it must not drag the projection.
    const older = [
      sample({ at: NOW - 12 * HOUR, pct: 80, resetAt: NOW - 5 * HOUR }),
      sample({ at: NOW - 6 * HOUR, pct: 95, resetAt: NOW - 5 * HOUR }),
    ];
    for (const s of [...older, ...current]) store.addUsage(s);
    const fiveSamples = [
      sample({ window: "5h", at: NOW - 3 * HOUR, pct: 2, resetAt: NOW + HOUR }),
      sample({ window: "5h", at: NOW - 2 * HOUR, pct: 50, resetAt: NOW + HOUR }),
    ];
    for (const s of fiveSamples) store.addUsage(s);

    const rows = (await get("/api/limits")).json() as Record<string, unknown>[];
    const row = rows.find((r) => r.accountId === "codex-main" && r.window === "7d");
    const expected = projectAtReset(current, resetAt) as number;
    expect(expected).toBeGreaterThan(3);
    // What no filter gives: the old window's 95% makes the pace negative, so no growth at all.
    expect(projectAtReset([...older, ...current], resetAt)).toBe(3);
    expect(row).toEqual({
      accountId: "codex-main",
      window: "7d",
      used: 3,
      projected: expected,
      stopForecast: stopForecast(current, 80, resetAt),
      fullAt: stopForecast(current, 100, resetAt),
      resetAt,
      alertAt: 70,
      stopAt: 80,
      stale: false,
      source: "rollout",
      sampledAt: NOW - 10 * 60e3,
      history: current.map(({ at, pct }) => ({ at, pct })),
    });
    const fiveH = rows.find((r) => r.accountId === "codex-main" && r.window === "5h");
    // A 5h row has no projection or stop forecast, only the time to full at the window's pace.
    expect(fullAt5h(fiveSamples, NOW + HOUR)).not.toBeNull();
    expect(fiveH).toEqual({
      accountId: "codex-main",
      window: "5h",
      used: 50,
      projected: null,
      stopForecast: null,
      fullAt: fullAt5h(fiveSamples, NOW + HOUR),
      paceReady: true,
      resetAt: NOW + HOUR,
      alertAt: 70,
      stopAt: 80,
      stale: true,
      source: "app-server",
      sampledAt: NOW - 2 * HOUR,
    });
    // No samples for claude-main: no rows rather than invented numbers.
    expect(rows.filter((r) => r.accountId === "claude-main")).toEqual([]);
  });

  it("a 5h row's paceReady is false when its samples span under 30 minutes, true from 30", async () => {
    const resetAt = NOW + 2 * HOUR; // the window is 3h old
    const fiveRow = async () =>
      ((await get("/api/limits")).json() as Record<string, unknown>[]).find(
        (r) => r.window === "5h",
      );
    store.addUsage(sample({ window: "5h", at: NOW - 40 * 60e3, pct: 10, resetAt }));
    store.addUsage(sample({ window: "5h", at: NOW - 15 * 60e3, pct: 20, resetAt }));
    expect(await fiveRow()).toMatchObject({ paceReady: false, fullAt: null });
    store.addUsage(sample({ window: "5h", at: NOW - 10 * 60e3, pct: 21, resetAt }));
    expect(await fiveRow()).toMatchObject({ paceReady: true });
  });

  it("a 7d row's fullAt is when a rising pace reaches 100%, before the reset", async () => {
    const resetAt = NOW + 3 * DAY;
    const rising = [
      sample({ at: NOW - 20 * HOUR, pct: 40, resetAt }),
      sample({ at: NOW - 10 * HOUR, pct: 50, resetAt }),
      sample({ at: NOW, pct: 60, resetAt }),
    ];
    for (const s of rising) store.addUsage(s);
    const rows = (await get("/api/limits")).json() as Record<string, unknown>[];
    const row = rows.find((r) => r.window === "7d");
    // 1 point per hour: 100% is 40 h after the last sample.
    expect(row?.fullAt).toBe(NOW + 40 * HOUR);
    expect(row?.fullAt).toBe(stopForecast(rising, 100, resetAt));
    expect(row?.stopForecast).toBe(NOW + 20 * HOUR);
  });

  it("stale is false at exactly 60 minutes and true beyond", async () => {
    store.addUsage(
      sample({ accountId: "claude-main", window: "5h", at: NOW - HOUR, resetAt: NOW + HOUR }),
    );
    store.addUsage(sample({ accountId: "claude-main", at: NOW - HOUR - 1 }));
    const rows = (await get("/api/limits")).json() as Record<string, unknown>[];
    expect(rows.map((r) => [r.accountId, r.window, r.stale])).toEqual([
      ["claude-main", "5h", false],
      ["claude-main", "7d", true],
    ]);
  });

  it("includes the Claude usage retry while its collector is backing off", async () => {
    const nextTryAt = NOW + 2 * HOUR;
    store.addUsage(sample({ accountId: "claude-main", window: "5h", resetAt: NOW + HOUR }));
    store.setSetting(
      USAGE_BACKOFF_SETTING,
      JSON.stringify({ waitMs: 30 * 60e3, notBefore: nextTryAt }),
    );
    const rows = (await get("/api/limits")).json() as Record<string, unknown>[];
    expect(rows.find((r) => r.accountId === "claude-main" && r.window === "5h")?.nextTryAt).toBe(
      NOW + 30 * 60e3,
    );
  });
});

describe("ticket detail", () => {
  const issue = (over: Record<string, unknown> = {}) => ({
    number: 7,
    title: "Quote cache",
    url: "https://github.com/o/shop-app/issues/7",
    state: "OPEN",
    body: "line one\nline two",
    labels: { nodes: [{ name: "bug" }] },
    milestone: { title: "MVP" },
    subIssues: { nodes: [{ number: 8, title: "child", state: "CLOSED" }] },
    closedByPullRequestsReferences: {
      nodes: [
        {
          number: 20,
          title: "fix",
          url: "https://github.com/o/shop-app/pull/20",
          state: "MERGED",
          merged: true,
        },
        {
          number: 21,
          title: "wip",
          url: "https://github.com/o/shop-app/pull/21",
          state: "OPEN",
          merged: false,
        },
        {
          number: 22,
          title: "nope",
          url: "https://github.com/o/shop-app/pull/22",
          state: "CLOSED",
          merged: false,
        },
      ],
    },
    ...over,
  });

  it("returns the issue as a TicketView, asking the repo's own owner and name", async () => {
    issueNode = () => issue();
    const r = await get("/api/boards/shop-app/items/7");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      number: 7,
      title: "Quote cache",
      url: "https://github.com/o/shop-app/issues/7",
      state: "open",
      closedAt: null,
      body: "line one\nline two",
      bodyTruncated: false,
      bodyLength: 17,
      prototypeProblem: null,
      // no "## Controller check" heading in the body
      controllerCheck: null,
      labels: ["bug"],
      milestone: "MVP",
      subIssues: [{ number: 8, title: "child", state: "closed", repoId: null }],
      pullRequests: [
        {
          number: 20,
          title: "fix",
          url: "https://github.com/o/shop-app/pull/20",
          state: "merged",
          repoId: null,
        },
        {
          number: 21,
          title: "wip",
          url: "https://github.com/o/shop-app/pull/21",
          state: "open",
          repoId: null,
        },
        {
          number: 22,
          title: "nope",
          url: "https://github.com/o/shop-app/pull/22",
          state: "closed",
          repoId: null,
        },
      ],
    });
    expect(gqlCalls[0]?.vars).toEqual({ owner: "o", name: "shop-app", number: 7 });
  });

  it("maps a cross-repo sub-issue and PR to their configured repo through config.repos", async () => {
    const at = (owner: string, name: string) => ({ repository: { name, owner: { login: owner } } });
    issueNode = () =>
      issue({
        subIssues: {
          nodes: [
            { number: 8, title: "same", state: "OPEN", ...at("o", "shop-app") },
            { number: 3, title: "cross", state: "OPEN", ...at("o", "ae") },
          ],
        },
        closedByPullRequestsReferences: {
          nodes: [
            { number: 30, title: "p", url: "u", state: "OPEN", merged: false, ...at("o", "ae") },
          ],
        },
      });
    const t = (await get("/api/boards/shop-app/items/7")).json();
    expect(t.subIssues.map((s: { repoId: string | null }) => s.repoId)).toEqual([
      "shop-app",
      "site-builder",
    ]);
    expect(t.pullRequests.map((p: { repoId: string | null }) => p.repoId)).toEqual([
      "site-builder",
    ]);
  });

  it("cuts a body over 20 000 characters and says so", async () => {
    issueNode = () => issue({ body: "x".repeat(25_000) });
    const t = (await get("/api/boards/shop-app/items/7")).json();
    expect(t.body).toHaveLength(20_000);
    expect(t.bodyTruncated).toBe(true);
    expect(t.bodyLength).toBe(25_000);
  });

  it("cuts a body by code point, so an emoji is never split", async () => {
    issueNode = () => issue({ body: `${"x".repeat(19_999)}😀tail` });
    const t = (await get("/api/boards/shop-app/items/7")).json();
    expect(t.body).toBe(`${"x".repeat(19_999)}😀`);
    expect(t.bodyLength).toBe(20_004);
  });

  it("answers 404 for an unknown repo or a bad number without calling GitHub", async () => {
    expect((await get("/api/boards/nope/items/7")).statusCode).toBe(404);
    expect((await get("/api/boards/shop-app/items/abc")).statusCode).toBe(404);
    expect((await get("/api/boards/shop-app/items/0")).statusCode).toBe(404);
    expect((await get("/api/boards/shop-app/items/2147483648")).statusCode).toBe(404);
    expect((await get("/api/boards/shop-app/items/99999999999")).statusCode).toBe(404);
    expect(gqlCalls).toEqual([]);
  });

  it("answers 404 when GitHub has no such issue, as a null or as a NOT_FOUND error", async () => {
    issueNode = () => null;
    expect((await get("/api/boards/shop-app/items/99")).statusCode).toBe(404);
    issueNode = () => {
      throw new Error("github: Could not resolve to an Issue with the number of 99.");
    };
    expect((await get("/api/boards/shop-app/items/99")).statusCode).toBe(404);
  });

  it("answers 502 when GitHub fails", async () => {
    gqlFail = true;
    const r = await get("/api/boards/shop-app/items/7");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: "GitHub failed: github: HTTP 502" });
  });
});

describe("boards, escalations, health", () => {
  const item: BoardItem = {
    repoId: "shop-app",
    issueNumber: 7,
    title: "<img src=x onerror=alert(1)>",
    status: "Todo",
    state: "planned",
    labels: ["bug"],
    priority: null,
    updatedAt: NOW,
    url: "https://github.com/o/shop-app/issues/7",
    stage: null,
    owner: null,
    parent: null,
    subIssues: null,
    assignees: [],
    blockedBy: [],
    milestone: null,
    size: null,
    closed: false,
    prioritySource: null,
    createdAt: 1,
    itemId: null,
    projectId: null,
  };

  it("boards/:repoId returns the repo's items, 404 for an unknown repo", async () => {
    store.replaceBoard("shop-app", [item]);
    const r = await get("/api/boards/shop-app");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([item]);
    expect((await get("/api/boards/site-builder")).json()).toEqual([]);
    expect((await get("/api/boards/nope")).statusCode).toBe(404);
  });
  it("repos/:repoId/prs returns the stored pull requests, 404 for an unknown repo", async () => {
    expect((await get("/api/repos/shop-app/prs")).json()).toEqual([]);
    const pr = {
      repoId: "shop-app",
      number: 4,
      title: "t",
      url: "https://github.com/o/shop-app/pull/4",
      branch: "fix/9-x",
      ticket: "shop-app#9",
      state: "open",
      isDraft: false,
      review: null,
      ci: "pending",
      createdAt: 1,
      updatedAt: 2,
      mergedAt: null,
      mergeCommitSha: null,
      headSha: null,
      mergeable: null,
      author: null,
      assignees: [] as string[],
      checks: [] as PrCheck[],
      closingIssues: [] as number[],
    } as const;
    store.upsertPullRequests("shop-app", [pr], 0);
    const r = await get("/api/repos/shop-app/prs");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([{ ...pr, check: null, preview: null, previewable: false }]);
    expect((await get("/api/repos/nope/prs")).statusCode).toBe(404);
  });

  it("the default PR list preserves a refused review's skipped marker", async () => {
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 1520,
          title: "Refused review",
          url: "",
          branch: "fix/9-x",
          ticket: "shop-app#9",
          state: "merged",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: clock,
          updatedAt: clock,
          mergedAt: clock,
          headSha: null,
          mergeable: null,
          checks: [
            {
              name: "mc/review",
              kind: "status",
              state: "failing",
              skipped: true,
              conclusion: "FAILURE",
              attempt: null,
              url: null,
            },
          ],
        },
      ],
      clock,
    );
    const response = await get("/api/repos/shop-app/prs");
    expect(response.statusCode).toBe(200);
    expect(response.json()[0]?.checks).toEqual([
      { name: "mc/review", kind: "status", state: "failing", skipped: true, attempt: null },
    ]);
  });

  it("prs/flow returns every open PR with its ownership flow", async () => {
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 4,
          title: "Flow row",
          url: "https://github.com/o/shop-app/pull/4",
          branch: "feature/4-flow",
          ticket: "shop-app#4",
          state: "open",
          isDraft: false,
          review: null,
          ci: "pending",
          createdAt: NOW - HOUR,
          updatedAt: NOW,
          mergedAt: null,
          mergeCommitSha: null,
          headSha: null,
          mergeable: null,
          author: null,
          assignees: [],
          checks: [],
          closingIssues: [],
        },
      ],
      NOW,
    );

    const response = await get("/api/prs/flow");
    expect(response.statusCode).toBe(200);
    expect(response.json().repos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repoId: "shop-app",
          rows: expect.arrayContaining([
            expect.objectContaining({
              pr: 4,
              ticket: "shop-app#4",
              owner: "nobody",
              stage: "building",
            }),
          ]),
        }),
      ]),
    );
  });

  // #26 A1: the Board reads only the PRs it can put on a card.
  it("repos/:repoId/prs?linked=1 returns only PRs linked to a ticket", async () => {
    const pr = (number: number, ticket: string | null) => ({
      repoId: "shop-app",
      number,
      title: "t",
      url: `https://github.com/o/shop-app/pull/${number}`,
      branch: "chore/x",
      ticket,
      state: "open" as const,
      isDraft: false,
      review: null,
      ci: null,
      createdAt: 1,
      updatedAt: 2,
      mergedAt: null,
      mergeCommitSha: null,
      headSha: null,
      mergeable: null,
      author: null,
      assignees: [],
      checks: [],
      closingIssues: [] as number[],
    });
    store.upsertPullRequests("shop-app", [pr(4, "shop-app#9"), pr(5, null)], 0);
    expect((await get("/api/repos/shop-app/prs?linked=1")).json()).toEqual([
      { ...pr(4, "shop-app#9"), check: null, preview: null, previewable: false },
    ]);
    expect((await get("/api/repos/shop-app/prs")).json()).toEqual([
      { ...pr(5, null), check: null, preview: null, previewable: false },
      { ...pr(4, "shop-app#9"), check: null, preview: null, previewable: false },
    ]);
    const bad = await get("/api/repos/shop-app/prs?linked=yes");
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: "linked must be 1" });
  });

  // #1192: a list answers with open PRs and the last week, in a summary shape; detail on demand.
  it("repos/:repoId/prs lists open PRs plus the last 7 days, summary checks, full detail by number", async () => {
    const DAY = 86_400_000;
    const check = (name: string) => ({
      id: `node-${name}`,
      workflow: "CI",
      name,
      kind: "check" as const,
      state: "passing" as const,
      conclusion: "success",
      attempt: 1,
      url: `https://github.com/o/shop-app/runs/${name}`,
    });
    const pr = (number: number, state: "open" | "merged", ageDays: number) => ({
      repoId: "shop-app",
      number,
      title: `t${number}`,
      url: `https://github.com/o/shop-app/pull/${number}`,
      branch: "chore/x",
      ticket: null,
      state,
      isDraft: false,
      review: null,
      ci: "passing" as const,
      createdAt: clock - (ageDays + 1) * DAY,
      updatedAt: clock - ageDays * DAY,
      mergedAt: state === "merged" ? clock - ageDays * DAY : null,
      mergeCommitSha: null,
      headSha: null,
      mergeable: null,
      author: null,
      assignees: [] as string[],
      checks: [check("lint"), check("test")],
      closingIssues: [] as number[],
    });
    store.upsertPullRequests(
      "shop-app",
      [pr(1, "merged", 40), pr(2, "merged", 3), pr(3, "open", 90), pr(4, "merged", 8)],
      0,
    );
    const numbers = async (query: string) =>
      ((await get(`/api/repos/shop-app/prs${query}`)).json() as { number: number }[]).map(
        (p) => p.number,
      );
    expect(await numbers("")).toEqual([3, 2]);
    expect(await numbers("?days=10")).toEqual([4, 3, 2]);
    expect(await numbers("?all=1")).toEqual([4, 3, 2, 1]);
    const [listed] = (await get("/api/repos/shop-app/prs")).json();
    expect(listed.checks).toEqual([
      { name: "lint", kind: "check", state: "passing", attempt: 1 },
      { name: "test", kind: "check", state: "passing", attempt: 1 },
    ]);
    expect((await get("/api/repos/shop-app/prs?detail=1")).json()[0].checks[0]).toEqual(
      check("lint"),
    );
    // `?shape=summary`: the list's own fields, no checks, no detail that grows with the PR.
    const [slim] = (await get("/api/repos/shop-app/prs?shape=summary")).json();
    expect(Object.keys(slim).sort()).toEqual(
      [
        "repoId",
        "number",
        "title",
        "url",
        "branch",
        "headSha",
        "ticket",
        "state",
        "isDraft",
        "review",
        "ci",
        "createdAt",
        "updatedAt",
        "mergedAt",
        "check",
        "preview",
        "previewable",
      ].sort(),
    );
    expect((await get("/api/repos/shop-app/prs?shape=x")).statusCode).toBe(400);
    const one = await get("/api/repos/shop-app/prs/3");
    expect(one.json().checks[0]).toEqual(check("lint"));
    expect((await get("/api/repos/shop-app/prs/99")).statusCode).toBe(404);
    expect((await get("/api/repos/shop-app/prs?days=0")).statusCode).toBe(400);
    expect((await get("/api/repos/shop-app/prs?all=2")).statusCode).toBe(400);
  });

  it("repos/:repoId/prs?shape=summary carries the review state: queued place for an open PR, null otherwise", async () => {
    const pr = (number: number, state: "open" | "merged") => ({
      repoId: "shop-app",
      number,
      title: `t${number}`,
      url: `https://github.com/o/shop-app/pull/${number}`,
      branch: `chore/x${number}`,
      ticket: null,
      state,
      isDraft: false,
      review: null,
      ci: null,
      createdAt: clock - 1000,
      updatedAt: clock - 500,
      mergedAt: state === "merged" ? clock - 500 : null,
      mergeCommitSha: null,
      headSha: null,
      mergeable: null,
      author: null,
      assignees: [] as string[],
      closingIssues: [] as number[],
    });
    store.upsertPullRequests(
      "shop-app",
      [pr(1, "open"), pr(2, "open"), pr(3, "open"), pr(4, "merged")],
      0,
    );
    const ask = (prNumber: number, at: number, attempt: number) =>
      store.requestReview({
        authorRunId: "c1",
        repoId: "shop-app",
        seatId: "RETRO-1",
        prNumber,
        sha: "c".repeat(40),
        epoch: 0,
        attempt,
        round: 1,
        at,
      });
    ask(1, clock - 300, 1);
    ask(2, clock - 200, 2);
    ask(4, clock - 100, 3);
    const byNumber = async (query: string) =>
      Object.fromEntries(
        (
          (await get(`/api/repos/shop-app/prs${query}`)).json() as {
            number: number;
            check: unknown;
          }[]
        ).map((p) => [p.number, p.check]),
      );
    for (const query of ["?shape=summary", "", "?detail=1"]) {
      expect(await byNumber(query)).toEqual({
        1: { kind: "queued", position: 1 },
        2: { kind: "queued", position: 2 },
        3: null,
        4: null,
      });
    }
  });

  it("repos returns the configured repos as id, github, project and projectUrl", async () => {
    const r = await get("/api/repos");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([
      { id: "shop-app", github: "o/shop-app", project: 2, projectUrl: null },
      { id: "site-builder", github: "o/ae", project: 3, projectUrl: null },
    ]);
  });

  it("GET /api/repos and /api/repos/profiles carry projectUrl after a board read", async () => {
    const urlsOf = async (path: string) =>
      ((await get(path)).json() as { id: string; projectUrl: string | null }[]).map((r) => [
        r.id,
        r.projectUrl,
      ]);
    expect(await urlsOf("/api/repos")).toEqual([
      ["shop-app", null],
      ["site-builder", null],
    ]);
    const boardGql: Gql = async (query) => {
      if (query.includes("OpenIssues")) {
        return {
          repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
        };
      }
      if (!query.includes("projectV2")) throw new Error("not a board read");
      return {
        repositoryOwner: {
          __typename: "Organization",
          projectV2: {
            id: "PVT_1",
            url: "https://github.com/orgs/o/projects/2",
            items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      };
    };
    await collectGithub(config.repos[0] as CcConfig["repos"][number], store, boardGql, clock);
    const want = [
      ["shop-app", "https://github.com/orgs/o/projects/2"],
      ["site-builder", null],
    ];
    expect(await urlsOf("/api/repos")).toEqual(want);
    expect(await urlsOf("/api/repos/profiles")).toEqual(want);
  });

  it("health carries the engine's recent tick durations", async () => {
    const ticks = tickLogOf(store);
    ticks.begin(1000);
    ticks.end(1450);
    const row = (await get("/api/health"))
      .json()
      .find((h: { collector: string }) => h.collector === "engine:ticks");
    expect(row).toMatchObject({
      ok: true,
      ticks: [{ startedAt: 1000, endedAt: 1450, durationMs: 450, overranOn: null }],
    });
  });

  it("health includes a failed hub spawn check", async () => {
    const watched = buildApp({
      config,
      store,
      bus,
      watchdogHealth: () => ({
        collector: "watchdog",
        ok: false,
        error: "spawn EBADF",
        at: clock,
        lastOkAt: null,
      }),
    });
    try {
      expect((await watched.inject("/api/health")).json()).toContainEqual(
        expect.objectContaining({ collector: "watchdog", ok: false, error: "spawn EBADF" }),
      );
    } finally {
      await watched.close();
    }
  });

  it("escalations and health return the store rows", async () => {
    store.replaceEscalations("shop-app", [escalation({})]);
    store.setStatus("github:shop-app", false, "github: HTTP 502");
    expect((await get("/api/escalations")).json()).toEqual([escalation({})]);
    expect((await get("/api/health")).json()).toEqual([
      {
        collector: "github:shop-app",
        ok: false,
        error: "github: HTTP 502",
        at: expect.any(Number),
        lastOkAt: null,
        failingSince: expect.any(Number),
      },
    ]);
  });
});

describe("activity", () => {
  it("takes an exclusive since timestamp and an optional limit", async () => {
    store.upsertRun(run({ startedAt: NOW - 3000, endedAt: NOW - 1000, status: "ok" }));
    const delta = (await get(`/api/activity?since=${NOW - 3000}`)).json() as ActivityEvent[];
    expect(delta.map((r) => r.at)).toEqual([NOW - 1000]);
    expect((await get("/api/activity?limit=1")).json()).toHaveLength(1);
    expect((await get(`/api/activity?since=${NOW}`)).json()).toEqual([]);
    for (const query of ["since=no", "since=-1", "since=1.5", "limit=0", "limit=no"]) {
      expect((await get(`/api/activity?${query}`)).statusCode).toBe(400);
    }
  });

  it("GET /api/overview writes nothing, so it leaves the store version and memos alone", async () => {
    const write = vi.spyOn(store, "setSetting");
    const before = store.readVersion();
    const r = await get("/api/overview");
    expect(r.statusCode).toBe(200);
    expect(write).not.toHaveBeenCalled();
    expect(store.readVersion()).toBe(before);
  });

  it("reuses slow responses until a topic changes or ten seconds pass", async () => {
    for (const path of ["/api/telemetry", "/api/attention", "/api/config"]) {
      const spy =
        path === "/api/config" ? vi.spyOn(views, "configView") : vi.spyOn(store, "runsOverlapping");
      await get(path);
      spy.mockClear();
      await get(path);
      expect(spy, path).not.toHaveBeenCalled();
      // `agents` moves often and the cache is checked against the store version: an unchanged
      // store keeps it.
      bus.emit("agents");
      await get(path);
      expect(spy, path).not.toHaveBeenCalled();
      bus.emit("config");
      await get(path);
      expect(spy, path).toHaveBeenCalled();
      spy.mockClear();
      clock += 10_000;
      await get(path);
      expect(spy, path).toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it("lists run starts/ends, new escalations and failing collectors from the last 24h, newest first", async () => {
    store.upsertRun(
      run({
        id: "a",
        seq: 7,
        startedAt: NOW - 2 * HOUR,
        endedAt: NOW - HOUR,
        status: "ok",
        ticket: "shop-app#5",
        costUsd: 1.234,
      }),
    );
    store.upsertRun(run({ id: "b", seq: 8, startedAt: NOW - HOUR / 2, status: "running" }));
    // started before the window: only its end is in it
    store.upsertRun(
      run({
        id: "c",
        agentId: "studio-builder",
        repoId: "site-builder",
        seq: 6,
        startedAt: NOW - 25 * HOUR,
        endedAt: NOW - 23 * HOUR,
        status: "failed",
      }),
    );
    store.upsertRun(run({ id: "old", seq: 1, startedAt: NOW - 3 * DAY, endedAt: NOW - 2 * DAY }));
    store.replaceEscalations("shop-app", [
      escalation({ openedAt: NOW - 3 * HOUR }),
      escalation({ id: "shop-app#10", issueNumber: 10, openedAt: NOW - 2 * DAY }),
    ]);
    const statusAt = (at: number, name: string, ok: boolean, error: string | null) => {
      const spy = vi.spyOn(Date, "now").mockReturnValue(at);
      store.setStatus(name, ok, error);
      spy.mockRestore();
    };
    statusAt(NOW - 4 * HOUR, "github:shop-app", false, "github: HTTP 502");
    statusAt(NOW - 5 * HOUR, "sessions", true, null);
    statusAt(NOW - 2 * DAY, "usage:claude-main", false, "stale");

    const r = await get("/api/activity");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([
      {
        at: NOW - HOUR / 2,
        who: "shop-app-ta",
        kind: "run-start",
        text: "started",
        ref: null,
        url: null,
        status: "running",
        prs: [],
        summary: null,
        runId: "b",
      },
      {
        at: NOW - HOUR,
        who: "shop-app-ta",
        kind: "run-end",
        text: "ok · shop-app#5 · ≈$1.23",
        ref: "shop-app#5",
        url: null,
        status: "ok",
        prs: [],
        summary: null,
        runId: "a",
      },
      {
        at: NOW - 2 * HOUR,
        who: "shop-app-ta",
        kind: "run-start",
        text: "started on shop-app#5",
        ref: "shop-app#5",
        url: null,
        status: "ok",
        prs: [],
        summary: null,
        runId: "a",
      },
      {
        at: NOW - 3 * HOUR,
        who: "shop-app",
        kind: "escalation",
        text: "[operator-decision] pick one",
        ref: "shop-app#9",
        url: "https://github.com/o/shop-app/issues/9",
        status: null,
        prs: [],
        summary: null,
      },
      {
        at: NOW - 4 * HOUR,
        who: "github:shop-app",
        kind: "collector",
        text: "failing: github: HTTP 502",
        ref: null,
        url: null,
        status: null,
        prs: [],
        summary: null,
      },
      {
        at: NOW - 23 * HOUR,
        who: "studio-builder",
        kind: "run-end",
        text: "failed",
        ref: null,
        url: null,
        status: "failed",
        prs: [],
        summary: null,
        runId: "c",
      },
    ] satisfies ActivityEvent[]);
  });

  it("keeps the newest ACTIVITY_LIMIT events", async () => {
    const runs = ACTIVITY_LIMIT / 2 + 100; // each run is a start and an end
    for (let i = 0; i < runs; i++) {
      const startedAt = NOW - 20 * HOUR + i * 60e3;
      store.upsertRun(
        run({ id: `r${i}`, seq: i, startedAt, endedAt: startedAt + 60e3, status: "ok" }),
      );
    }
    const events = (await get("/api/activity")).json() as ActivityEvent[];
    expect(events).toHaveLength(ACTIVITY_LIMIT);
    const ats = events.map((e) => e.at);
    expect(ats).toEqual([...ats].sort((a, b) => b - a));
    expect(ats[0]).toBe(NOW - 20 * HOUR + (runs - 1) * 60e3 + 60e3);
  });
});

describe("telemetry", () => {
  it("intersects repo-qualified tickets, agent, account and range and clears scope", async () => {
    for (const [id, ticket, input] of [
      ["a", "shop-app#7", 10],
      ["b", "shop-app#8", 20],
      ["c", "site-builder#7", 40],
    ] as const) {
      store.upsertRun(
        run({
          id,
          ticket,
          tokens: { input, output: 0, cacheRead: 0, cacheCreate: 0 },
          startedAt: NOW - HOUR,
          endedAt: NOW - HOUR / 2,
        }),
      );
    }
    const read = async (q: string) => (await get(`/api/telemetry?${q}`)).json<Telemetry>();
    expect((await read("ticket=shop-app%237")).totals[0]?.input).toBe(10);
    expect((await read("ticket=site-builder%237")).totals[0]?.input).toBe(40);
    expect(
      (await read("ticket=shop-app%237&agent=shop-app-ta&account=claude-main")).tokensByTicket,
    ).toEqual([{ ticket: "shop-app#7", tokens: 10, costUsd: null, totalCostUsd: null }]);
    expect((await read("ticket=shop-app%237&account=codex-main")).totals).toEqual([]);
    expect((await read("ticket=&agent=&account=")).totals[0]?.input).toBe(70);
    store.upsertRun(
      run({
        id: "older",
        ticket: "shop-app#7",
        startedAt: NOW - 8 * HOUR,
        endedAt: NOW - 7 * HOUR,
        tokens: { input: 100, output: 0, cacheRead: 0, cacheCreate: 0 },
      }),
    );
    expect((await read("range=6h&ticket=shop-app%237")).totals[0]?.input).toBe(10);
    expect((await read("range=24h&ticket=shop-app%237")).totals[0]?.input).toBe(110);
    for (const q of [
      "ticket=7",
      "ticket=unknown%237",
      "ticket=shop-app%230",
      "ticket=shop-app%231.5",
      "ticket=a&ticket=b",
    ]) {
      expect((await get(`/api/telemetry?${q}`)).statusCode, q).toBe(400);
    }
  });

  it("defaults to 6h, accepts each range and refuses an unknown one with 400", async () => {
    store.upsertRun(
      run({
        id: "a",
        startedAt: NOW - 3 * HOUR,
        endedAt: NOW - 2 * HOUR,
        status: "ok",
        tokens: { input: 600, output: 0, cacheRead: 0, cacheCreate: 0 },
      }),
    );
    const tokensIn = (t: Telemetry) =>
      t.tokensPerMinute.flatMap((s) => s.points).reduce((a, b) => a + b, 0);
    // 3 h back: inside the default 6h range, outside 1h.
    const byDefault = (await get("/api/telemetry")).json() as Telemetry;
    expect(tokensIn(byDefault)).toBeGreaterThan(0);
    expect(byDefault.today.agents).toBe(2);
    expect(byDefault.series).toEqual({
      stateSpans: [],
      quota: [],
      tickets: [],
      throughput: Array.from({ length: 6 }, (_, index) => ({
        at: NOW - 6 * 60 * 60_000 + index * 60 * 60_000,
        merged: 0,
      })),
      ticketsInProgress: Array.from({ length: 14 }, (_, index) => ({
        day: `2026-10-${String(index + 4).padStart(2, "0")}`,
        tickets: null,
      })),
      quality: [
        {
          at: NOW - 6 * 60 * 60_000,
          ciGreenFirstPushPct: null,
          reviewRoundsPerPr: null,
          firstPassReviewPct: null,
        },
      ],
      annotations: [],
    });
    const lastHour = (await get("/api/telemetry?range=1h")).json() as Telemetry;
    expect(tokensIn(lastHour)).toBe(0);
    for (const range of ["1h", "6h", "24h", "7d"]) {
      expect((await get(`/api/telemetry?range=${range}`)).statusCode, range).toBe(200);
    }
    for (const bad of ["2h", "", "toString", "__proto__"]) {
      const r = await get(`/api/telemetry?range=${bad}`);
      expect(r.statusCode, bad).toBe(400);
      expect(r.json()).toEqual({ error: "range must be one of 1h, 6h, 24h, 7d" });
    }
    expect((await get("/api/telemetry?range=6h&range=1h")).statusCode).toBe(400);
  });

  it("scopes by a configured agent and account; anything else is a 400", async () => {
    expect((await get("/api/telemetry?agent=shop-app-ta")).json<Telemetry>().today.agents).toBe(1);
    expect((await get("/api/telemetry?account=codex-main")).json<Telemetry>().today.agents).toBe(0);
    expect((await get("/api/telemetry?agent=&account=")).json<Telemetry>().today.agents).toBe(2);
    for (const q of ["agent=nope", "account=nope", "agent=__proto__", "agent=a&agent=b"]) {
      const r = await get(`/api/telemetry?${q}`);
      expect(r.statusCode, q).toBe(400);
      expect(r.json()).toHaveProperty("error");
    }
  });
});

describe("config", () => {
  it("returns the loaded config with defaults filled and never the password hash", async () => {
    config.repos[1] = { ...(config.repos[1] as CcConfig["repos"][number]), needsYouLabels: ["x"] };
    const r = await get("/api/config");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      operator: { id: "operator", timezone: "Europe/London", locale: "en-GB" },
      githubLogin: "octo-op",
      accounts: [
        {
          id: "claude-main",
          vendor: "claude",
          alertAt: 85,
          stopAt: 95,
          binding: "machine",
          canCheck: true,
          signInHint: "Sign in with the Claude CLI on this machine.",
        },
        {
          id: "codex-main",
          vendor: "codex",
          alertAt: 70,
          stopAt: 80,
          binding: "machine",
          canCheck: true,
          signInHint: "Sign in with the Codex CLI on this machine.",
        },
      ],
      repos: [
        {
          id: "shop-app",
          github: "o/shop-app",
          project: 2,
          statusMap: { Todo: "planned" },
          needsYouLabels: null,
          fullSuite: [],
        },
        {
          id: "site-builder",
          github: "o/ae",
          project: 3,
          statusMap: { Done: "done" },
          needsYouLabels: ["x"],
          fullSuite: [],
        },
      ],
      loops: [
        {
          id: "shop-app-ta",
          repoId: "shop-app",
          kind: "ta-loop",
          accountId: "claude-main",
          stateDir,
          logsDir: null,
          worktree: join(dir, "wt-ta"),
          launchdLabel: "com.shop-app.ta-loop",
        },
        {
          id: "studio-builder",
          repoId: "site-builder",
          kind: "studio-loop",
          accountId: "claude-main",
          stateDir: join(dir, "studio"),
          logsDir: join(dir, "studio-logs"),
          worktree: join(dir, "wt-studio"),
          launchdLabel: "com.site-builder.studio-build-driver",
        },
      ],
      poll: { usageMinutes: 30, githubSeconds: 60 },
      crew: null,
    } satisfies ConfigView);
    expect(r.body.toLowerCase()).not.toContain("password");
  });

  it("reads the GitHub login once, and answers null when it cannot be read", async () => {
    let reads = 0;
    const a = buildApp({
      config,
      store,
      bus,
      githubGql: async () => async () => {
        reads++;
        return { viewer: { login: "octo-op" } };
      },
    });
    for (let i = 0; i < 3; i++) {
      const r = await a.inject({ method: "GET", url: "/api/config" });
      expect(r.json().githubLogin).toBe("octo-op");
    }
    expect(reads).toBe(1);
    await a.close();

    const b = buildApp({
      config,
      store,
      bus,
      githubGql: async () => {
        throw new Error("gh: could not read a GitHub token (run `gh auth login`)");
      },
    });
    const r = await b.inject({ method: "GET", url: "/api/config" });
    expect(r.statusCode).toBe(200);
    expect(r.json().githubLogin).toBeNull();
    await b.close();
  });

  it("does not retry a failed GitHub login read until the back-off has passed", async () => {
    let calls = 0;
    let t = 1_000_000;
    const a = buildApp({
      config,
      store,
      bus,
      now: () => t,
      githubGql: async () => {
        calls++;
        throw new Error("gh: GitHub unreachable");
      },
    });
    const get = () => a.inject({ method: "GET", url: "/api/config" });
    expect((await get()).json().githubLogin).toBeNull();
    expect((await get()).json().githubLogin).toBeNull();
    expect(calls).toBe(1);
    t += 5 * 60_000 + 1;
    await get();
    expect(calls).toBe(2);
    await a.close();
  });

  it("carries the template profiles: built-in without a file, the error when it cannot load", async () => {
    const profilesPath = join(dir, "profiles.yaml");
    const a = buildApp({ config, store, bus, profilesPath });
    const view = async () => (await a.inject({ method: "GET", url: "/api/config" })).json();
    const feature = DEFAULT_PROFILES.find((p) => p.name === "feature");
    const builtIn = (await view()).profiles;
    expect(builtIn.source).toBe("built-in");
    expect(builtIn.error).toBeNull();
    expect(builtIn.list.map((p: { name: string }) => p.name)).toEqual(
      DEFAULT_PROFILES.map((p) => p.name),
    );
    expect(builtIn.list[0]).toEqual({
      name: "feature",
      labels: ["type:feature"],
      steps: feature?.steps.map((step) => ({ ...step, agents: [] })),
      nodes: feature?.nodes,
      trigger: feature?.trigger,
      budget: feature?.budget,
      orchestrationOnly: false,
      planRequired: true,
      reviewer: { role: "RETRO", depth: "full" },
      tries: 3,
      rounds: 3,
    });
    writeFileSync(profilesPath, "profiles: [");
    const bad = (await view()).profiles;
    expect(bad.source).toBe(profilesPath);
    expect(bad.error).not.toBe("");
    expect(bad.error).not.toBeNull();
    expect(bad.list).toEqual([]);
    await a.close();
  });

  it("marks a retiring seat", async () => {
    withCrew();
    const seat = config.crew?.sessions[0]?.seats[0];
    if (seat) seat.retiring = true;
    const r = await get("/api/config");
    expect(r.json().crew.sessions[0].seats[0].retiring).toBe(true);
  });
});

describe("reload", () => {
  const changes: CrewChanges = {
    sessions: [{ id: "s1", seats: [] }],
    pending: [],
    restartNeeded: ["loops"],
    error: null,
    checkedAt: NOW,
  };
  const withReloader = (result: Partial<ReloadResult>) => {
    const reload = vi.fn(
      async (): Promise<ReloadResult> => ({ ...changes, applied: [], ...result }),
    );
    const reloader: CrewReloader = {
      start: () => {},
      stop: () => {},
      reload,
      settle: () => [],
      status: () => changes,
    };
    return { reload, reloader, a: buildApp({ config, store, bus, crewReloader: reloader }) };
  };
  const reloadPost = (a: FastifyInstance) =>
    a.inject({ method: "POST", url: "/api/config/reload", headers: json, payload: {} });

  it("is 409 without a reloader", async () => {
    const r = await reloadPost(buildApp({ config, store, bus }));
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: CONFIG_WRITES_UNAVAILABLE });
  });

  it("is 400 with the error when the file does not load", async () => {
    const { a } = withReloader({ error: "crew.sessions[0]: boom" });
    const r = await reloadPost(a);
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "crew.sessions[0]: boom" });
    await a.close();
  });

  it("is 200 with what was applied", async () => {
    const { a, reload } = withReloader({ applied: ["seat guido-2 added"] });
    const r = await reloadPost(a);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ...changes, applied: ["seat guido-2 added"] });
    expect(reload).toHaveBeenCalledTimes(1);
    await a.close();
  });

  it("/api/telemetry?range=24h serves the machine series and stays within 60 KB with a full day sampled", async () => {
    withCrew();
    const GB = 1024 ** 3;
    for (let i = 1; i <= 24 * 60; i += 1) {
      store.addMachineSample({
        at: NOW - (24 * 60 - i) * 60_000,
        cpuPct: 20 + (i % 50),
        cores: 8,
        memUsedBytes: 5 * GB + i,
        memTotalBytes: 16 * GB,
        diskFreeBytes: 16 * GB,
        diskTotalBytes: 100 * GB,
        swapUsedBytes: (i % 7) * GB + 12_345,
        swapTotalBytes: 8 * GB,
        memoryPressureFreePct: 33.3333 + (i % 9),
        agents: { count: 3, rssBytes: 6.123456 * GB + i, cpuPct: 1 },
        testRun: { count: 5, rssBytes: 4.654321 * GB + i, cpuPct: 9 },
      });
    }
    const response = await get("/api/telemetry?range=24h");
    expect(response.statusCode).toBe(200);
    const body = response.json<Telemetry>();
    expect(body.machine).toHaveLength(72);
    expect(body.machine.every((p) => p.swapPct != null && p.agentGb != null)).toBe(true);
    // The budget is the 60 KB the other bounded routes keep; the four added series are a small share.
    const bytes = Buffer.byteLength(response.body);
    expect(bytes).toBeLessThan(60_000);
    const without = JSON.stringify({
      ...body,
      machine: body.machine.map(({ at, cpuPct, memPct }) => ({ at, cpuPct, memPct })),
    });
    expect(bytes - Buffer.byteLength(without)).toBeLessThan(8_000);
  });

  it("uses machine-capacity thresholds applied by reload immediately", async () => {
    withCrew();
    const latest: MachineSample = {
      at: NOW,
      cpuPct: null,
      cores: 8,
      memUsedBytes: 1,
      memTotalBytes: 2,
      diskFreeBytes: 16 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      agents: null,
    };
    // The stub stands in for the real reloader's copy of the thresholds, which crew-apply.test.ts
    // covers ("applies machine-capacity thresholds on reload"); this test is the route's live read.
    const reloader = stubReloader();
    reloader.reload = async () => {
      const crew = config.crew;
      if (crew === undefined) throw new Error("test fixture has no crew");
      crew.machineCapacity = { ...MACHINE_CAPACITY_DEFAULTS, diskFreeGb: 20 };
      return { ...NO_CHANGES, applied: [] };
    };
    const a = buildApp({ config, store, bus, crewReloader: reloader, machine: () => latest });

    expect((await a.inject({ method: "GET", url: "/api/machine" })).json().warning).toBeNull();
    expect((await reloadPost(a)).statusCode).toBe(200);
    expect((await a.inject({ method: "GET", url: "/api/machine" })).json().warning).toBe(
      "disk free is 16.0 GB (below 20 GB)",
    );
    await a.close();
  });

  it("refuses a foreign origin and a non-JSON body", async () => {
    const { a } = withReloader({});
    const origin = await a.inject({
      method: "POST",
      url: "/api/config/reload",
      headers: { ...json, origin: "https://evil.example" },
      payload: {},
    });
    expect(origin.statusCode).toBe(403);
    const text = await a.inject({
      method: "POST",
      url: "/api/config/reload",
      headers: { "content-type": "text/plain" },
      payload: "x",
    });
    expect(text.statusCode).toBe(415);
    await a.close();
  });
});

describe("set a session's seats (POST /api/crew/sessions/:sessionId/seats)", () => {
  const URL = "/api/crew/sessions/mission-control/seats";
  const seats = () => loadConfig(configPath).crew?.sessions[0]?.seats.map(seatInput) ?? [];
  const reloading = (over: Partial<Parameters<typeof buildApp>[0]> = {}) => {
    const reload = vi.fn(async () => ({ ...NO_CHANGES, applied: ["seat x added"] }));
    const reloader: CrewReloader = { ...stubReloader(), reload };
    const a = buildApp({
      config,
      store,
      bus,
      now: () => clock,
      configPath,
      crewReloader: reloader,
      seatWrites: true,
      ...over,
    });
    return { a, reload };
  };
  const send = (a: FastifyInstance, body: unknown, url = URL) =>
    a.inject({ method: "POST", url, headers: json, payload: JSON.stringify(body) });

  it("needs a writable config", async () => {
    const body = { base: seats(), seats: seats() };
    for (const over of [
      { seatWrites: undefined },
      { configPath: undefined },
      { crewReloader: undefined },
    ]) {
      const { a } = reloading(over);
      const r = await send(a, body);
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: CONFIG_WRITES_UNAVAILABLE });
      await a.close();
    }
    expect(readFileSync(configPath, "utf8")).toBe(exampleText());
  });

  it("validates the body", async () => {
    const { a, reload } = reloading();
    const s = seats();
    const dup = await send(a, { base: s, seats: [...s, s[0]] });
    expect(dup.statusCode).toBe(400);
    expect(dup.json()).toEqual({ error: "seats: seat ids must be unique" });
    const far = await send(a, { base: s, seats: [{ ...s[0], area: ["../x"] }] });
    expect(far.statusCode).toBe(400);
    const extra = await send(a, { base: s, seats: s, x: 1 });
    expect(extra.statusCode).toBe(400);
    expect(reload).not.toHaveBeenCalled();
    expect(readFileSync(configPath, "utf8")).toBe(exampleText());
    await a.close();
  });

  it("saves a display call sign through the guarded seat editor", async () => {
    const { a, reload } = reloading();
    const base = seats();
    const renamed = base.map((s) =>
      s.id === "guido-1" ? { ...s, displayCallSign: "Orbit One" } : s,
    );
    expect((await send(a, { base, seats: renamed })).statusCode).toBe(200);
    expect(seats()).toEqual(renamed);
    expect(reload).toHaveBeenCalledTimes(1);
    const saved = readFileSync(configPath, "utf8");
    expect((await send(a, { base, seats: base })).statusCode).toBe(409);
    for (const displayCallSign of ["", "  ", "x".repeat(65), "INCO-1"]) {
      const invalid = renamed.map((s) => (s.id === "guido-1" ? { ...s, displayCallSign } : s));
      expect((await send(a, { base: renamed, seats: invalid })).statusCode).toBe(400);
      expect(readFileSync(configPath, "utf8")).toBe(saved);
    }
    expect(reload).toHaveBeenCalledTimes(1);
    await a.close();
  });

  it("writes, then reloads once", async () => {
    const { a, reload } = reloading();
    const base = seats();
    const r = await send(a, { base, seats: base.filter((s) => s.id !== "retro-1") });
    expect(r.statusCode).toBe(200);
    const out = r.json<{ backup: string; changes: unknown }>();
    expect(out.backup).toMatch(/^config\.yaml\.bak-/);
    expect(out.changes).toMatchObject({ applied: ["seat x added"] });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(seats().map((s) => s.id)).toEqual(["guido-1", "inco-1"]);
    await a.close();
  });

  it("maps errors to statuses with their text", async () => {
    const { a, reload } = reloading();
    const base = seats();
    const missing = await send(a, { base: [], seats: [] }, "/api/crew/sessions/nope/seats");
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: noSessionText("nope") });
    const conflict = await send(a, { base: [], seats: [] });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: SEATS_CHANGED });
    const clash = { ...base[1], id: "inco-3", area: ["apps/web/src/**"] };
    const invalid = await send(a, { base, seats: [...base, clash] });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json<{ error: string }>().error).toContain("overlap");
    expect(reload).not.toHaveBeenCalled();
    expect(readFileSync(configPath, "utf8")).toBe(exampleText());
    await a.close();
  });

  it("refuses cross-site writes", async () => {
    const { a } = reloading();
    const body = { base: seats(), seats: [] };
    const text = await a.inject({
      method: "POST",
      url: URL,
      headers: { "content-type": "text/plain" },
      payload: JSON.stringify(body),
    });
    expect(text.statusCode).toBe(415);
    const origin = await a.inject({
      method: "POST",
      url: URL,
      headers: { ...json, origin: "https://evil.example" },
      payload: JSON.stringify(body),
    });
    expect(origin.statusCode).toBe(403);
    expect(readFileSync(configPath, "utf8")).toBe(exampleText());
    await a.close();
  });
});

describe("crew changes", () => {
  it("is the empty shape without a reloader", async () => {
    const r = await get("/api/crew/changes");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      sessions: [],
      pending: [],
      restartNeeded: [],
      error: null,
      checkedAt: null,
    });
  });

  it("is the reloader's status", async () => {
    const status: CrewChanges = {
      sessions: [{ id: "s1", seats: [] }],
      pending: [{ sessionId: "s1", seatId: "guido-2", change: "add", reason: "r" }],
      restartNeeded: [],
      error: "boom",
      checkedAt: NOW,
    };
    const a = buildApp({
      config,
      store,
      bus,
      crewReloader: {
        start: () => {},
        stop: () => {},
        reload: async () => ({ ...status, applied: [] }),
        settle: () => [],
        status: () => status,
      },
    });
    expect((await a.inject({ method: "GET", url: "/api/crew/changes" })).json()).toEqual(status);
    await a.close();
  });
});

describe("SSE stream", () => {
  // In-process: app.inject() with payloadAsStream, so no port is bound.
  async function open(url = "/api/stream") {
    const res = await app.inject({ method: "GET", url, payloadAsStream: true });
    const stream = res.stream();
    const chunks = stream[Symbol.asyncIterator]();
    let text = "";
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await chunks.next();
        if (done) throw new Error(`stream ended before ${needle}`);
        text += String(value);
      }
    };
    return { res, until, text: () => text };
  }

  it("reports browser stream opens and closes", async () => {
    await app.close();
    const counts: number[] = [];
    app = buildApp({ config, store, bus, onStreamCount: (count) => counts.push(count) });
    const first = await open();
    const second = await open();
    await Promise.all([first.until(": connected"), second.until(": connected")]);
    expect(counts).toEqual([1, 2]);

    first.res.raw.res.emit("close");
    second.res.raw.res.emit("close");

    expect(counts).toEqual([1, 2, 1, 0]);
  });

  it("emits event: changed with the topic, sends heartbeats, and cleans up on close", async () => {
    const s = await open();
    expect(s.res.statusCode).toBe(200);
    expect(s.res.headers["content-type"]).toContain("text/event-stream");
    expect(s.res.headers["cache-control"]).toContain("no-cache");
    await s.until(": connected");
    expect(bus.size).toBe(2); // notification transitions and the SSE client
    bus.emit("boards");
    await s.until('event: changed\ndata: {"topic":"boards"}\n\n');
    bus.emit("limits");
    await s.until('data: {"topic":"limits"}');
    await s.until(": heartbeat");
    // stands in for Node's `close` on a client disconnect
    s.res.raw.res.emit("close");
    expect(bus.size).toBe(1); // the notification subscriber lives until app.close()
    await app.close();
    expect(bus.size).toBe(0);
  });

  it("batches machine pushes to one event per ten seconds and cancels on close", async () => {
    const s = await open();
    await s.until(": connected");
    const write = vi.spyOn(s.res.raw.res, "write");
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 30; i++) bus.emit("machine");
      expect(
        write.mock.calls.filter(([chunk]) => String(chunk).includes('"machine"')),
      ).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        write.mock.calls.filter(([chunk]) => String(chunk).includes('"machine"')),
      ).toHaveLength(1);
      bus.emit("machine");
      bus.emit("boards");
      expect(write.mock.calls.some(([chunk]) => String(chunk).includes('"boards"'))).toBe(true);
      s.res.raw.res.emit("close");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        write.mock.calls.filter(([chunk]) => String(chunk).includes('"machine"')),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("app.close() ends open streams", async () => {
    const s = await open();
    await s.until(": connected");
    await app.close();
    expect(bus.size).toBe(0);
    await expect(s.until("\u0000never")).rejects.toThrow("stream ended");
  });
});

describe("crew routes", () => {
  beforeEach(withCrew);
  const post5 = (action: string, body: unknown = {}) =>
    postBody(`/api/seats/guido-1/${action}`, body);

  it("tells the supervisor to hold the slow pace for a start FLIGHT makes through the operator route", async () => {
    config.crew?.sessions[0]?.seats.push({
      id: "flight-1",
      role: "FLIGHT",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    store.upsertRun(run({ id: "fl-run", agentId: "flight-1", endedAt: null }));
    const r = await app.inject({
      method: "POST",
      url: "/api/seats/guido-1/start",
      headers: {
        ...json,
        [FLIGHT_OPERATOR_ACTOR_HEADER]: JSON.stringify({ seatId: "flight-1", runId: "fl-run" }),
      },
      payload: { issue: 5 },
    });
    expect(r.statusCode).toBe(200);
    expect(supervisorCalls).toEqual([["start", "guido-1", 5, { operator: true, holdPace: true }]]);
    supervisorCalls.length = 0;
    expect((await post5("start", { issue: 5 })).statusCode).toBe(200);
    expect(supervisorCalls).toEqual([["start", "guido-1", 5, { operator: true }]]);
  });

  it("identifies an operator start while away", async () => {
    store.setSetting("away", JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    expect((await post5("start", { issue: 5 })).statusCode).toBe(200);
    expect(supervisorCalls).toEqual([["start", "guido-1", 5, { operator: true }]]);
  });

  it("holds a constrained operator start unless force records an override", async () => {
    const crew = config.crew;
    if (crew === undefined) throw new Error("test fixture has no crew");
    crew.machineCapacity = { ...MACHINE_CAPACITY_DEFAULTS, diskFreeGb: 20 };
    store.addMachineSample({
      at: NOW,
      cpuPct: null,
      cores: 8,
      memUsedBytes: 1,
      memTotalBytes: 2,
      diskFreeBytes: 16 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      agents: null,
    });

    const held = await post5("start", { issue: 5 });
    expect(held.statusCode).toBe(409);
    expect(held.json()).toEqual({
      error: "Machine capacity held: disk free is 16.0 GB (below 20 GB)",
    });
    expect(supervisorCalls).toEqual([]);

    const forced = await post5("start", { issue: 5, force: true });
    expect(forced.statusCode).toBe(200);
    expect(supervisorCalls).toEqual([["start", "guido-1", 5, { operator: true }]]);
    expect(store.flightDecisions(0, 1)[0]).toMatchObject({
      kind: "start",
      seatId: "guido-1",
      ref: "shop-app#5",
      decision: "Operator override: started GUIDO-1 despite machine capacity hold.",
      basis: "disk free is 16.0 GB (below 20 GB)",
    });
  });

  it("start with force and no capacity hold starts plainly and records no override", async () => {
    const r = await post5("start", { issue: 5, force: true });
    expect(r.statusCode).toBe(200);
    expect(supervisorCalls).toEqual([["start", "guido-1", 5, { operator: true }]]);
    expect(store.flightDecisions(0, 10)).toEqual([]);
  });

  it("transfers one seat explicitly and returns the supervisor outcome", async () => {
    const r = await post5("transfer", { accountId: "destination" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ outcome: "resumed" });
    expect(supervisorCalls).toEqual([["transfer", "guido-1", "destination"]]);
    expect(
      (await post5("transfer", { accountId: "destination", credential: "fictional" })).statusCode,
    ).toBe(400);
  });

  it("start answers { runId, branch } and emits agents", async () => {
    const seen: string[] = [];
    bus.subscribe((t) => seen.push(t));
    const r = await post5("start", { issue: 5 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ runId: "r-1", branch: "feature/5-x" });
    expect(supervisorCalls).toEqual([["start", "guido-1", 5, { operator: true }]]);
    expect(seen).toContain("agents");
  });

  describe("start with the engine", () => {
    const startVia = async (engineOn: boolean | null, seatId: string) => {
      const a = buildApp({
        config,
        store,
        bus,
        supervisor: stubSupervisor(),
        ...(engineOn === null
          ? {}
          : {
              engine: {
                onOperatorMessage: async () => ({ lifted: false, reason: "not-parked" }),
                status: () => ({ on: engineOn, note: null }),
              },
            }),
      });
      const r = await a.inject({
        method: "POST",
        url: `/api/seats/${seatId}/start`,
        headers: json,
        payload: { issue: 5 },
      });
      await a.close();
      return r;
    };
    const withReader = () => {
      config.crew?.sessions[0]?.seats.push({
        id: "retro",
        role: "RETRO",
        accountId: "claude-main",
        model: "sonnet",
        area: [],
      });
    };

    it("starts a writer seat's run looped when the engine is on, in a draft repo too", async () => {
      expect(config.repos[0]?.autonomy).toBe("draft");
      expect((await startVia(true, "guido-1")).statusCode).toBe(200);
      expect(supervisorCalls).toEqual([
        ["start", "guido-1", 5, { loop: NEW_LOOP, operator: true }],
      ]);
    });

    it("starts a writer seat's run looped in a merge repo too", async () => {
      const repo = config.repos[0];
      if (repo === undefined) throw new Error("no repo");
      repo.autonomy = "merge";
      expect((await startVia(true, "guido-1")).statusCode).toBe(200);
      expect(supervisorCalls).toEqual([
        ["start", "guido-1", 5, { loop: NEW_LOOP, operator: true }],
      ]);
    });

    it("starts it with no loop when the engine is off or absent", async () => {
      await startVia(false, "guido-1");
      await startVia(null, "guido-1");
      expect(supervisorCalls).toEqual([
        ["start", "guido-1", 5, { operator: true }],
        ["start", "guido-1", 5, { operator: true }],
      ]);
    });

    it("never loops a read-only seat's run", async () => {
      withReader();
      await startVia(true, "retro");
      expect(supervisorCalls).toEqual([["start", "retro", 5, { operator: true }]]);
    });
  });

  it("marks an interrupting message read, as its text reached the seat", async () => {
    expect((await post5("message", { text: "now", interrupt: true })).statusCode).toBe(200);
    expect(store.unreadCommsFrom("CAPCOM", "guido-1", 0)).toEqual([]);
    // a plain operator message reaches the seat too (spec: Comms, rule 7)
    expect((await post5("message", { text: "fyi" })).statusCode).toBe(200);
    expect(store.unreadCommsFrom("CAPCOM", "guido-1", 0)).toEqual([]);
  });

  it("stores two identical operator messages within a minute once, wakes the seat once and answers ok both times", async () => {
    const first = await post5("message", { text: "stop now", interrupt: true });
    const again = await post5("message", { text: "stop now", interrupt: true });
    expect([first.statusCode, again.statusCode]).toEqual([200, 200]);
    expect(store.comms(0).filter((c) => c.text === "stop now")).toHaveLength(1);
    expect(supervisorCalls.filter((c) => c[0] === "message")).toHaveLength(1);
  });

  it("answers an exact repeat of a plain message with alreadySent and the first copy's state", async () => {
    const first = await post5("message", { text: "same words" });
    expect(first.json()).toMatchObject({ ok: true, state: "delivered", alreadySent: false });
    const again = await post5("message", { text: "same words" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({
      ok: true,
      alreadySent: true,
      state: "delivered",
      deliveredAt: first.json().deliveredAt,
    });
    expect(store.comms(0).filter((c) => c.text === "same words")).toHaveLength(1);
  });

  it("answers stored, not delivered, for a message the seat's prompt has not taken (#2342)", async () => {
    messageOutcome = "queued";
    const r = await post5("message", { text: "Run terminal_run again." });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, state: "stored", deliveredAt: null });
    const id = store.commsInbox("guido-1").find((c) => c.text === "Run terminal_run again.")
      ?.id as string;
    expect(store.commsMessage(id)?.deliveredAt).toBeNull();
    // the seat never refused it: its wake did not fail, so a repeat does not wake it twice
    expect(store.commsWakeFailed(id)).toBe(false);
  });

  it("refreshes Comms when a queued message is typed later (#2342)", async () => {
    messageOutcome = "queued";
    const r = await post5("message", { text: "Run terminal_run again." });
    expect(r.json()).toMatchObject({ state: "stored" });
    const id = store.commsInbox("guido-1").find((c) => c.text === "Run terminal_run again.")
      ?.id as string;
    const opts = supervisorCalls.find((c) => c[0] === "message")?.[3] as {
      onTyped?: (ok: boolean) => void;
    };
    const seen: string[] = [];
    bus.subscribe((t) => seen.push(t));
    // the supervisor marks the line delivered once typed, then tells the route
    store.markCommsInboxRead("guido-1", [id], NOW + 1);
    opts.onTyped?.(true);
    expect(seen).toContain("agents");
    const again = await post5("message", { text: "Run terminal_run again." });
    expect(again.json()).toMatchObject({ state: "delivered", alreadySent: true });
  });

  it("wakes the seat on a retry when the first wake failed, storing the message once", async () => {
    supervisorFail = new SupervisorError(409, "GUIDO-1 is busy");
    expect((await post5("message", { text: "stop now", interrupt: true })).statusCode).toBe(409);
    supervisorFail = null;
    expect((await post5("message", { text: "stop now", interrupt: true })).statusCode).toBe(200);
    expect(supervisorCalls.filter((c) => c[0] === "message")).toHaveLength(2);
    expect(store.comms(0).filter((c) => c.text === "stop now")).toHaveLength(1);
    // the wake now succeeded: a third identical send wakes no one
    expect((await post5("message", { text: "stop now", interrupt: true })).statusCode).toBe(200);
    expect(supervisorCalls.filter((c) => c[0] === "message")).toHaveLength(2);
  });

  it("delivers plain messages to the seat and returns their state, while interrupt and end still emit agents", async () => {
    const seen: string[] = [];
    bus.subscribe((t) => seen.push(t));
    const m = await post5("message", { text: "hi" });
    const mi = await post5("message", { text: "now", interrupt: true });
    const i = await post5("interrupt");
    const e = await post5("end");
    for (const r of [m, mi, i, e]) expect(r.statusCode).toBe(200);
    for (const r of [m, mi]) expect(r.json()).toMatchObject({ ok: true, state: "delivered" });
    expect(i.json()).toEqual({ ok: true });
    expect(e.json()).toEqual({ ok: true });
    expect(supervisorCalls).toEqual([
      [
        "message",
        "guido-1",
        "hi",
        {
          interrupt: false,
          questions: "none",
          commsIds: [expect.any(String)],
          onTyped: expect.any(Function),
        },
      ],
      [
        "message",
        "guido-1",
        "now",
        {
          interrupt: true,
          questions: "none",
          commsIds: [expect.any(String)],
          onTyped: expect.any(Function),
        },
      ],
      ["interrupt", "guido-1"],
      ["end", "guido-1", { hold: undefined }],
    ]);
    expect(seen.filter((t) => t === "agents")).toHaveLength(4);
  });

  it("records the operator stop and its optional reason", async () => {
    store.setSeatSession({
      seatId: "guido-1",
      runId: null,
      cliSessionId: null,
      state: "stopped",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    const r = await post5("end", { hold: true, reason: "Wait for CI" });
    expect(r.statusCode).toBe(200);
    expect(store.seatSession("guido-1")?.stop).toEqual({
      by: "operator",
      reason: "Wait for CI",
      at: NOW,
    });
  });

  it("ends a set-aside run by id, and refuses an unknown run, a bad body and a supervisor refusal", async () => {
    store.upsertRun(run({ id: "r-aside", agentId: "guido-1" }));
    const seen: string[] = [];
    bus.subscribe((t) => seen.push(t));
    const ok = await postBody("/api/runs/r-aside/end", {});
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    expect(supervisorCalls).toEqual([["endAside", "r-aside"]]);
    expect(seen).toContain("agents");
    const unknown = await postBody("/api/runs/nope/end", {});
    expect(unknown.statusCode).toBe(404);
    const bad = await postBody("/api/runs/r-aside/end", { extra: 1 });
    expect(bad.statusCode).toBe(400);
    expect(supervisorCalls).toHaveLength(1);
    supervisorFail = new SupervisorError(409, "the run is not waiting");
    const refused = await postBody("/api/runs/r-aside/end", {});
    expect([refused.statusCode, refused.json()]).toEqual([
      409,
      { error: "the run is not waiting" },
    ]);
  });

  it("refuses bad bodies with 400 and calls nothing", async () => {
    const bad: [string, unknown][] = [
      ["start", { issue: 0 }],
      ["start", { issue: 1.5 }],
      ["start", { issue: 2 ** 31 }],
      ["start", { issue: "5" }],
      ["start", {}],
      ["start", { issue: 5, extra: 1 }],
      ["message", { text: "" }],
      ["message", { text: "   " }],
      ["message", { text: "\n\t" }],
      ["message", { text: "hi", extra: 1 }],
      ["message", { text: "hi", interrupt: "yes" }],
      ["interrupt", { extra: 1 }],
      ["end", { extra: 1 }],
      ["end", { hold: "yes" }],
      ["end", { hold: true, extra: 1 }],
    ];
    for (const [action, body] of bad) {
      const r = await post5(action, body);
      expect(r.statusCode, `${action} ${JSON.stringify(body).slice(0, 40)}`).toBe(400);
      expect(r.json<{ error: string }>().error).toEqual(expect.any(String));
    }
    expect(supervisorCalls).toEqual([]);
  });

  it("ends only the exact blocked run named by a watch action", async () => {
    const session = config.crew?.sessions[0];
    if (!session) throw new Error("Missing crew fixture");
    session.seats.push({
      id: "flight-1",
      role: "FLIGHT",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    const since = NOW - 20 * 60_000;
    const lock = new TestLock({ now: () => since });
    const key = { runId: "preview-run", toolUseId: "preview-suite" };
    await lock.acquire(key, "guido-1", "pnpm test", 60_000, new AbortController().signal);
    const waiting = lock.acquire(
      { runId: "waiting-preview", toolUseId: "waiting-suite" },
      "inco-1",
      "pnpm test",
      60_000,
      new AbortController().signal,
    );
    store.upsertRun(run({ id: key.runId, agentId: "guido-1", startedAt: since }));
    store.setSeatSession({
      seatId: "guido-1",
      runId: key.runId,
      cliSessionId: null,
      state: "running",
      reason: null,
      worktree: null,
      updatedAt: since,
    });
    store.addLockHold({ ...key, seatId: "guido-1", command: "pnpm test", since });
    store.setFlightWatch(
      session.id,
      {
        upsert: [
          {
            id: "stop-preview",
            state: "warn",
            title: "Preview suite is blocking",
            detail: "A suite is waiting",
            catchUp: { kind: "old", line: "Holder is silent" },
            next: "Stop the run",
            action: { kind: "lock-hold", ...key, since },
          },
        ],
      },
      NOW,
    );
    const preview = buildApp({
      config,
      store,
      bus,
      lock,
      supervisor: stubSupervisor(),
      now: () => NOW,
    });
    try {
      const stop = (expectedSince: number) =>
        preview.inject({
          method: "POST",
          url: "/api/seats/guido-1/end",
          payload: { watch: { id: "stop-preview", ...key, since: expectedSince } },
        });
      expect((await stop(since + 1)).statusCode).toBe(409);
      expect(supervisorCalls).toEqual([]);
      expect((await stop(since)).statusCode).toBe(200);
      expect(supervisorCalls).toEqual([["end", "guido-1", { hold: undefined }]]);
      lock.releaseRun(key.runId);
      expect((await stop(since)).statusCode).toBe(409);
      expect(supervisorCalls).toHaveLength(1);
    } finally {
      lock.releaseRun(key.runId);
      lock.releaseRun("waiting-preview");
      await waiting;
      await preview.close();
    }
  });

  it("refuses a stale watch stop target before ending any run", async () => {
    const response = await post5("end", {
      watch: { id: "stop-preview", runId: "preview-run", toolUseId: "preview-suite", since: NOW },
    });
    expect(response.statusCode).toBe(409);
    expect(supervisorCalls).toEqual([]);
  });

  it("ends a run without a hold by default, and with one when asked", async () => {
    expect((await post5("end", {})).statusCode).toBe(200);
    expect((await post5("end", { hold: true })).statusCode).toBe(200);
    expect(supervisorCalls).toEqual([
      ["end", "guido-1", { hold: undefined }],
      ["end", "guido-1", { hold: true }],
    ]);
  });

  it("names the blank-text refusal", async () => {
    const r = await post5("message", { text: "   " });
    expect(r.statusCode).toBe(400);
    expect(r.json<{ error: string }>().error).toBe("text: must not be blank");
  });

  it.each(["x", "\u0001"])(
    "stores a message at the cap whole and delivers it (%j)",
    async (char) => {
      const text = char.repeat(COMMS_MESSAGE_MAX);
      const r = await post5("message", { text });
      expect(r.statusCode).toBe(200);
      expect(supervisorCalls).toEqual([
        [
          "message",
          "guido-1",
          text,
          {
            interrupt: false,
            questions: "none",
            commsIds: [expect.any(String)],
            onTyped: expect.any(Function),
          },
        ],
      ]);
      expect(store.comms(0).map((m) => m.text)).toEqual([text]);
    },
  );

  it.each([
    [COMMS_MESSAGE_MAX + 1, 400],
    [COMMS_MESSAGE_BODY_LIMIT + 1, 413],
  ])("rejects %i characters with %i before delivery or storage", async (length, status) => {
    const r = await post5("message", { text: "x".repeat(length) });
    expect(r.statusCode).toBe(status);
    expect(supervisorCalls).toEqual([]);
    expect(store.comms(0)).toEqual([]);
  });

  it("stores message text as typed, indentation included", async () => {
    expect((await post5("message", { text: "  - item\n" })).statusCode).toBe(200);
    expect(supervisorCalls).toEqual([
      [
        "message",
        "guido-1",
        "  - item\n",
        {
          interrupt: false,
          questions: "none",
          commsIds: [expect.any(String)],
          onTyped: expect.any(Function),
        },
      ],
    ]);
  });

  describe("the AUDIT seat", () => {
    beforeEach(() => {
      config.crew?.sessions[0]?.seats.push({
        id: "audit-1",
        role: "AUDIT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
    });

    it("starts with {} through startAudit", async () => {
      const r = await postBody("/api/seats/audit-1/start", {});
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ runId: "r-4" });
      expect(supervisorCalls).toEqual([["startAudit", "audit-1"]]);
      expect(store.getSetting(auditStartedKey("audit-1"))).toBe(String(NOW));
    });

    it("refuses an issue with 400", async () => {
      const r = await postBody("/api/seats/audit-1/start", { issue: 5 });
      expect(r.statusCode).toBe(400);
      expect(supervisorCalls).toEqual([]);
    });

    it("reports nothing and no due time before the first report, then the saved report", async () => {
      expect((await get("/api/audit/report")).json()).toEqual({ report: null, nextDueAt: null });
      store.recordAuditReport({
        repoId: "shop-app",
        runId: "audit-1:r",
        at: 1_000,
        verdict: "Two seats idle.",
        findings: [],
      });
      const saved = (await get("/api/audit/report")).json();
      expect(saved.report).toMatchObject({ runId: "audit-1:r", verdict: "Two seats idle." });
      // A manual first report, before the timer wrote its start: no due time, never 1970.
      expect(saved.nextDueAt).toBeNull();
    });
  });

  describe("the watch seat", () => {
    beforeEach(() => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
    });

    it("starts with {} through startWatch", async () => {
      const r = await postBody("/api/seats/flight-1/start", {});
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ runId: "r-3" });
      // the operator's dock start passes the restart-storm hold
      expect(supervisorCalls).toEqual([["startWatch", "flight-1", { operator: true }]]);
    });

    it("refuses an issue with 400", async () => {
      const r = await postBody("/api/seats/flight-1/start", { issue: 5 });
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({
        error: "FLIGHT-1 runs the crew and is started without a ticket.",
      });
      expect(supervisorCalls).toEqual([]);
    });

    it("a dev seat with {} is refused with ISSUE_REQUIRED", async () => {
      const r = await post5("start", {});
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ error: "issue: an issue number is required" });
      expect(supervisorCalls).toEqual([]);
    });
  });

  it("returns an empty schedule without FLIGHT", async () => {
    const res = await get("/api/flight/schedule");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ session: null, entries: [] });
  });

  it("serves only actual pending plans ordered by due time, including later and overdue work", async () => {
    config.crew?.sessions[0]?.seats.push({
      id: "flight-1",
      role: "FLIGHT",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    const session = config.crew?.sessions[0]?.id ?? "";
    const at = clock;
    store.setFlightPlans(
      session,
      {
        upsert: [
          {
            id: "later",
            dueAt: at + 300 * 60_000,
            kind: "brief",
            target: "crew",
            label: "Standup brief ready",
            status: "pending",
          },
          {
            id: "overdue",
            dueAt: at - 60_000,
            kind: "report",
            target: "missing-seat",
            label: "Example report",
            status: "pending",
          },
          {
            id: "done",
            dueAt: at,
            kind: "report",
            target: "crew",
            label: "Read report",
            status: "completed",
            detail: "Read the report",
          },
        ],
      },
      at,
    );
    const body = (await get("/api/flight/schedule")).json();
    expect(body.session).toBe(session);
    expect(body.entries.map((e: { id: string }) => e.id)).toEqual(["overdue", "later"]);
    expect(body.entries[0]).toMatchObject({
      label: "Example report",
      overdue: true,
      minutesFromNow: -1,
    });
    expect(body.entries[1]).toMatchObject({
      label: "Standup brief ready",
      overdue: false,
      minutesFromNow: 300,
    });
  });

  describe("GET /api/flight/brief", () => {
    it("has no session and nine empty sections without a watch seat", async () => {
      const body = (await get("/api/flight/brief")).json<FlightBriefView>();
      expect(body.session).toBeNull();
      expect(body.sections).toHaveLength(9);
      expect(body.sections.every((s) => s.text === "" && s.updatedAt === null)).toBe(true);
    });

    it("lists FLIGHT's saved sections in order", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      store.setFlightBriefSection({
        sessionId: config.crew?.sessions[0]?.id ?? "",
        section: "crew",
        text: "GUIDO builds.",
        updatedAt: 5,
        updatedBy: "flight-1",
      });
      const body = (await get("/api/flight/brief")).json<FlightBriefView>();
      expect(body.session).toBe(config.crew?.sessions[0]?.id);
      expect(body.sections[5]).toMatchObject({
        section: "crew",
        text: "GUIDO builds.",
        updatedBy: "flight-1",
      });
    });
  });

  describe("GET /api/flight", () => {
    it("has no seat without a watch seat", async () => {
      const r = await get("/api/flight");
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({
        seat: null,
        decisions: [],
        controllerDecisions: [],
        costLastHour: null,
        sessionsLastHour: null,
        runStartedAt: null,
        promptWakes: [],
      });
    });

    it("returns only FLIGHT's seat when shape is seat", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      store.upsertRun(run({ id: "flight-run", agentId: "flight-1", startedAt: NOW - HOUR }));
      store.setSeatSession({
        seatId: "flight-1",
        runId: "flight-run",
        cliSessionId: "cli",
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      sessionAlive = true;
      const measuredAt = Date.now();
      for (let n = 0; n < 200; n++) {
        store.addFlightDecision({
          at: measuredAt - n,
          kind: "note",
          seatId: "flight-1",
          targetRunId: null,
          ref: null,
          questionId: null,
          about: `decision ${n}`,
          decision: "For the controller: stored decision ".repeat(100),
          basis: "b",
        });
      }

      const fullResponse = await get("/api/flight");
      const full = fullResponse.json<FlightView>();
      const projected = await get("/api/flight?shape=seat");
      expect(projected.statusCode).toBe(200);
      expect(full.controllerDecisions).toHaveLength(200);
      expect(projected.json()).toEqual({ seat: full.seat });
      expect(Object.keys(projected.json())).toEqual(["seat"]);
      expect(Buffer.byteLength(projected.body)).toBeLessThan(
        Buffer.byteLength(JSON.stringify(full)) * 0.05,
      );
    });

    it("does not read FLIGHT history when shape is seat", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      store.upsertRun(run({ id: "flight-run", agentId: "flight-1" }));
      store.setSeatSession({
        seatId: "flight-1",
        runId: "flight-run",
        cliSessionId: "cli",
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      for (const reader of [
        "flightDecisions",
        "agentPromptWakes",
        "runsOverlapping",
        "commsTo",
      ] as const)
        vi.spyOn(store, reader).mockImplementation(() => {
          throw new Error(`${reader} read`);
        });

      const response = await get("/api/flight?shape=seat");
      expect(response.statusCode).toBe(200);
      expect(Object.keys(response.json())).toEqual(["seat"]);
      expect(response.json()).toMatchObject({ seat: { id: "flight-1" } });
    });

    it("rejects an unsupported FLIGHT view shape", async () => {
      const response = await get("/api/flight?shape=history");
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "shape must be seat" });
    });

    it("lists the last day's decisions, newest first", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      const d = (at: number, about: string) =>
        store.addFlightDecision({
          at,
          kind: "note",
          seatId: null,
          targetRunId: null,
          ref: null,
          questionId: null,
          about,
          decision: "d",
          basis: "b",
        });
      const now = Date.now();
      d(now - 25 * 60 * 60_000, "old");
      d(now - 2000, "first");
      d(now - 1000, "second");
      const r = await get("/api/flight");
      const body = r.json<FlightView>();
      expect(body.seat).toEqual({
        id: "flight-1",
        call: "FLIGHT-1",
        model: "opus",
        state: null,
        live: false,
        turns: null,
        context: null,
      });
      expect(body.decisions.map((x) => x.about)).toEqual(["second", "first"]);
    });

    it("GET /api/flight returns FLIGHT's wakes by section", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      store.upsertRun(run({ id: "flight-run", agentId: "flight-1" }));
      const now = Date.now();
      const sections = (n: number) => [{ section: "digest" as const, bytes: n * 4, tokens: n }];
      store.recordPromptSections("flight-run", 0, now - 3000, sections(100));
      store.recordPromptSections("flight-run", 1, now - 1000, [
        ...sections(50),
        { section: "tool_results", bytes: 8, tokens: 2 },
      ]);
      store.recordPromptSections("flight-run", 2, now - 25 * 60 * 60_000, sections(1));
      const body = (await get("/api/flight")).json<FlightView>();
      expect(body.promptWakes?.map((w) => w.wake)).toEqual([1, 0]);
      expect(body.promptWakes?.[0]?.sections.map((x) => x.section)).toEqual([
        "digest",
        "tool_results",
      ]);
      expect(body.promptWakes?.[1]?.sections).toEqual(sections(100));
    });

    it("GET /api/flight carries FLIGHT's cost and how long a seat's call waited", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      const now = Date.now();
      store.upsertRun(
        run({ id: "flight-run", agentId: "flight-1", costUsd: 7, startedAt: now - 3600_000 }),
      );
      const repoId = config.crew?.sessions[0]?.repoId ?? "";
      recordSeatCall(store, repoId, {
        seat: "guido-1",
        ref: null,
        reason: "stuck",
        at: now - 600_000,
      });
      store.addFlightWake("flight-run", now - 540_000, ["signals"]);
      const body = (await get("/api/flight")).json<FlightView>();
      expect(body.wakeCost?.totalUsd).toBeCloseTo(7);
      expect(body.wakeCost?.weekShare).toBeCloseTo(1);
      expect(body.wakeWaits?.blockerMedianMs).toBe(60_000);
    });

    it("GET /api/flight serves FLIGHT's hourly status figures", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      const now = Date.now();
      const startedAt = now - 20 * 60_000;
      store.upsertRun(run({ id: "live-flight", agentId: "flight-1", costUsd: 7, startedAt }));
      store.setDigest(
        "live-flight",
        digest({ attemptUsage: [{ id: "hour", at: now - 1000, tokens: 1 }] }),
      );
      store.upsertRun(
        run({ id: "earlier-flight", agentId: "flight-1", startedAt: now - 40 * 60_000 }),
      );
      store.upsertRun(run({ id: "old-flight", agentId: "flight-1", startedAt: now - 61 * 60_000 }));
      store.setSeatSession({
        seatId: "flight-1",
        runId: "live-flight",
        cliSessionId: null,
        state: "running",
        reason: null,
        worktree: null,
        updatedAt: now,
      });

      const body = (await get("/api/flight")).json<FlightView>();
      expect(body.costLastHour).toBeCloseTo(7);
      expect(body.sessionsLastHour).toBe(2);
      expect(body.runStartedAt).toBe(startedAt);
    });

    it("GET /api/flight returns null hourly status figures with no data", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });

      const body = (await get("/api/flight")).json<FlightView>();
      expect(body.costLastHour).toBeNull();
      expect(body.sessionsLastHour).toBeNull();
      expect(body.runStartedAt).toBeNull();
    });

    describe("hourly status figures edge cases", () => {
      const seat = () =>
        config.crew?.sessions[0]?.seats.push({
          id: "flight-1",
          role: "FLIGHT",
          accountId: "claude-main",
          model: "opus",
          area: [],
        });
      const session = (runId: string, state: "running" | "error", now: number) =>
        store.setSeatSession({
          seatId: "flight-1",
          runId,
          cliSessionId: null,
          state,
          reason: null,
          worktree: null,
          updatedAt: now,
        });

      it("serves no run start when the seat's run has ended", async () => {
        seat();
        const now = Date.now();
        store.upsertRun(
          run({
            id: "dead-flight",
            agentId: "flight-1",
            startedAt: now - 30 * 60_000,
            endedAt: now - 10 * 60_000,
            status: "failed",
          }),
        );
        session("dead-flight", "error", now);
        expect((await get("/api/flight")).json<FlightView>().runStartedAt).toBeNull();
      });

      it("serves 0 sessions, not null, when a steady run started before the hour", async () => {
        seat();
        const now = Date.now();
        store.upsertRun(
          run({ id: "steady", agentId: "flight-1", costUsd: 1, startedAt: now - 90 * 60_000 }),
        );
        session("steady", "running", now);
        const body = (await get("/api/flight")).json<FlightView>();
        expect(body.sessionsLastHour).toBe(0);
      });

      it("serves no cost while the only run in the hour has none recorded", async () => {
        seat();
        const now = Date.now();
        store.upsertRun(
          run({ id: "fresh", agentId: "flight-1", costUsd: null, startedAt: now - 60_000 }),
        );
        session("fresh", "running", now);
        expect((await get("/api/flight")).json<FlightView>().costLastHour).toBeNull();
      });
    });

    it("lists every recent controller decision beyond the main decision limit", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      const now = Date.now();
      const d = (at: number, about: string, decision = "d") =>
        store.addFlightDecision({
          at,
          kind: "note",
          seatId: null,
          targetRunId: null,
          ref: null,
          questionId: null,
          about,
          decision,
          basis: "b",
        });
      d(now - 2 * 60_000, "Missing power", "For the controller: choose a replacement");
      for (let n = 0; n < 101; n++) d(now - n * 1000, `newer ${n}`);
      d(now - 25 * 60 * 60_000, "Missing power", "For the controller: expired request");

      const body = (await get("/api/flight")).json<FlightView>();
      expect(body.decisions).toHaveLength(FLIGHT_LIST_MAX);
      expect((body.controllerDecisions ?? []).map((x) => x.decision)).toEqual([
        "For the controller: choose a replacement",
      ]);
    });

    it("serves FLIGHT's last wake, what woke it and the next scheduled wake", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      expect((await get("/api/flight")).json<FlightView>().wake).toEqual({
        lastWakeAt: null,
        wokeOn: null,
        nextWakeAt: null,
      });
      const repo = config.crew?.sessions[0]?.repoId ?? "";
      const at = NOW - 600e3;
      store.setSetting(
        FLIGHT_WAKE_SETTING,
        JSON.stringify({ repo, at, wokeOn: ["q (1)", "prs (2)"], next: at + 3600e3 }),
      );
      store.upsertRun(run({ id: "rf", agentId: "flight-1", startedAt: NOW - 3600e3 }));
      store.setSeatSession({
        seatId: "flight-1",
        runId: "rf",
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      sessionAlive = true;
      expect((await get("/api/flight")).json<FlightView>().wake).toEqual({
        lastWakeAt: at,
        wokeOn: ["q (1)", "prs (2)"],
        nextWakeAt: at + 3600e3,
      });
      // no session, no schedule
      sessionAlive = false;
      expect((await get("/api/flight")).json<FlightView>().wake?.nextWakeAt).toBeNull();
    });

    it("counts the wakes of FLIGHT's current run as its turn", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      store.upsertRun(run({ id: "rf", agentId: "flight-1", startedAt: NOW - 3600e3 }));
      store.setSeatSession({
        seatId: "flight-1",
        runId: "rf",
        cliSessionId: null,
        state: "running",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      const claim = (key: string, runId: string) =>
        store.claimLine(key, { runId, seatId: "flight-1", origin: "engine", text: "w", at: NOW });
      for (const k of [1, 2, 3]) claim(`flight:wake:rf:${k}`, "rf");
      claim("flight:wake:other:1", "other");
      claim("flight:note:rf:1", "rf");
      const body = (await get("/api/flight")).json<FlightView>();
      expect(body.seat?.turns).toEqual({ n: 4, max: 41 });
    });

    it("is live from FLIGHT's session, not its run row (#798)", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      store.upsertRun(run({ id: "rf", agentId: "flight-1", startedAt: NOW - 3600e3 }));
      store.setSeatSession({
        seatId: "flight-1",
        runId: "rf",
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      const live = async () => (await get("/api/flight")).json<FlightView>().seat?.live;
      sessionAlive = true;
      expect(await live()).toBe(true);
      // the run row still says running, but the hub holds no session for it
      sessionAlive = false;
      expect(await live()).toBe(false);
      // the hub cannot tell yet (a restart's take-back): the row decides
      sessionAlive = null;
      expect(await live()).toBe(true);
    });
  });

  it("accepts the largest issue number", async () => {
    expect((await post5("start", { issue: 2 ** 31 - 1 })).statusCode).toBe(200);
  });

  it("answers 404 for an unknown seat, a loop id included", async () => {
    for (const id of ["nobody", "shop-app-ta"]) {
      expect((await postBody(`/api/seats/${id}/start`, { issue: 5 })).statusCode).toBe(404);
      expect((await get(`/api/seats/${id}/context`)).statusCode).toBe(404);
    }
    expect(supervisorCalls).toEqual([]);
  });

  it("answers 409 when the supervisor is disabled, with its note when it has one", async () => {
    supervisorStatus = { enabled: false, note: null };
    for (const [action, body] of [
      ["start", { issue: 5 }],
      ["message", { text: "hi" }],
      ["interrupt", {}],
      ["end", {}],
    ] as const) {
      const r = await post5(action, body);
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: "crew is disabled on this server" });
    }
    expect((await get("/api/seats/guido-1/context")).statusCode).toBe(409);
    supervisorStatus = { enabled: false, note: "crew lock held by pid 7" };
    expect((await post5("end")).json()).toEqual({ error: "crew lock held by pid 7" });
    expect(supervisorCalls).toEqual([]);
  });

  it("answers 409 when no supervisor is wired", async () => {
    const a = buildApp({ config, store, bus });
    const r = await a.inject({
      method: "POST",
      url: "/api/seats/guido-1/end",
      headers: json,
      payload: {},
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "crew is disabled on this server" });
    const st = await a.inject({ method: "GET", url: "/api/crew/status" });
    expect(st.json()).toEqual({ enabled: false, note: null });
    await a.close();
  });

  it("passes the supervisor's status and text through, and emits nothing", async () => {
    const seen: string[] = [];
    bus.subscribe((t) => seen.push(t));
    for (const [status, text] of [
      [409, "GUIDO-1 already has a run"],
      [404, "unknown issue"],
      [502, "could not read o/shop-app#5 from GitHub"],
      [504, "GUIDO-1 did not answer the interrupt"],
    ] as const) {
      supervisorFail = new SupervisorError(status, text);
      const r = await post5("start", { issue: 5 });
      expect(r.statusCode).toBe(status);
      expect(r.json()).toEqual({ error: text });
    }
    expect(seen).not.toContain("agents");
  });

  it("answers 422 with the start check's text", async () => {
    const text = otherLaneText("shop-app#5", [], "work");
    supervisorFail = new SupervisorError(422, text);
    const r = await post5("start", { issue: 5 });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toEqual({ error: text });
  });

  it("maps a CheckoutError to 422 with its fixed text", async () => {
    supervisorFail = new CheckoutError("dirty", "the clone has uncommitted changes");
    const r = await post5("start", { issue: 5 });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toEqual({ error: "the clone has uncommitted changes" });
  });

  it("logs a CheckoutError's detail (a path, git's text) and never sends it", async () => {
    supervisorFail = new CheckoutError("worktree", "could not create a worktree for feature/5-x", {
      detail: "fatal: '/Users/someone/secret/wt' already exists",
    });
    const r = await post5("start", { issue: 5 });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toEqual({ error: "could not create a worktree for feature/5-x" });
    expect(r.body).not.toContain("secret");
    expect(logs.join("")).toContain("fatal: '/Users/someone/secret/wt' already exists");
  });

  it("hides an unexpected error behind fixed text", async () => {
    supervisorFail = new Error("ENOENT /Users/someone/secret/path");
    const r = await post5("end");
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: "crew action failed" });
    expect(r.body).not.toContain("secret");
  });

  it("logs an unexpected error's message at warn", async () => {
    supervisorFail = new Error("spawn git EAGAIN");
    const r = await post5("end");
    expect(r.json()).toEqual({ error: "crew action failed" });
    expect(logs.join("")).toContain("spawn git EAGAIN");
  });

  it("checks that the crew is enabled before the seat, and the seat before the body", async () => {
    supervisorStatus = { enabled: false, note: null };
    const disabled = await postBody("/api/seats/nobody/start", { issue: 5 });
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json()).toEqual({ error: "crew is disabled on this server" });
    supervisorStatus = { enabled: true, note: null };
    const unknown = await postBody("/api/seats/nobody/start", { issue: "not a number" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: "unknown seat" });
    expect(supervisorCalls).toEqual([]);
  });

  it("GET context hides a supervisor failure behind fixed text", async () => {
    supervisorFail = new Error("ENOENT /Users/someone/secret/path");
    const r = await get("/api/seats/guido-1/context");
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: "crew action failed" });
    expect(r.body).not.toContain("secret");
  });

  it("GET context answers the usage, or null", async () => {
    const r = await get("/api/seats/guido-1/context");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ categories: [], total: 10, window: 100 });
    expect(supervisorCalls).toEqual([["context", "guido-1"]]);
  });

  it("GET /api/crew/sessions lists top-level folders only, with owners from the seats' areas", async () => {
    const clone = join(dir, "clone");
    mkdirSync(join(clone, "apps", "web"), { recursive: true });
    mkdirSync(join(clone, "docs"));
    mkdirSync(join(clone, ".git"));
    writeFileSync(join(clone, "README.md"), "x");
    const s = config.crew?.sessions[0];
    if (!s) throw new Error("no session");
    s.seats = [
      {
        id: "guido-1",
        role: "GUIDO",
        accountId: "claude-main",
        model: "sonnet",
        area: ["apps/**"],
      },
      { id: "retro-1", role: "RETRO", accountId: "claude-main", model: "sonnet", area: [] },
    ];
    const r = await get("/api/crew/sessions");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([
      {
        id: "s1",
        readable: true,
        folders: [
          { name: "apps", owners: ["guido-1"] },
          { name: "docs", owners: [] },
        ],
      },
    ]);
    // two writers nested under one top folder, not overlapping: the folder lists both, in config order
    s.seats = [
      {
        id: "guido-1",
        role: "GUIDO",
        accountId: "claude-main",
        model: "sonnet",
        area: ["apps/web/**"],
      },
      {
        id: "guido-2",
        role: "GUIDO",
        accountId: "claude-main",
        model: "sonnet",
        area: ["apps/server/**"],
      },
    ];
    const shared = (await get("/api/crew/sessions")).json<CrewSessionFolders[]>();
    expect(shared[0]?.folders).toEqual([
      { name: "apps", owners: ["guido-1", "guido-2"] },
      { name: "docs", owners: [] },
    ]);
    // a read-only seat owns nothing, and a whole-checkout writer owns every folder
    s.seats = [
      { id: "guido-1", role: "GUIDO", accountId: "claude-main", model: "sonnet", area: [] },
      { id: "retro-1", role: "RETRO", accountId: "claude-main", model: "sonnet", area: [] },
    ];
    const all = (await get("/api/crew/sessions")).json<CrewSessionFolders[]>();
    expect(all[0]?.folders.map((f) => f.owners)).toEqual([["guido-1"], ["guido-1"]]);
  });

  it("GET /api/crew/sessions answers a missing checkout with no folders, not a 500", async () => {
    rmSync(join(dir, "clone"), { recursive: true, force: true });
    const r = await get("/api/crew/sessions");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([{ id: "s1", readable: false, folders: [] }]);
  });

  it("GET /api/crew/sessions is empty without a crew section", async () => {
    config.crew = undefined;
    expect((await get("/api/crew/sessions")).json()).toEqual([]);
  });

  it("GET /api/crew/status answers the supervisor's status", async () => {
    supervisorStatus = { enabled: false, note: "crew lock held by pid 7" };
    const r = await get("/api/crew/status");
    expect(r.json()).toEqual({ enabled: false, note: "crew lock held by pid 7" });
  });

  it("refuses a foreign Origin", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/seats/guido-1/end",
      headers: { ...json, origin: "https://evil.example" },
      payload: {},
    });
    expect(r.statusCode).toBe(403);
    expect(supervisorCalls).toEqual([]);
  });
});

describe("update routes", () => {
  it("GET /api/version answers the updater's version", async () => {
    updaterVersion = {
      sha: "b".repeat(40),
      behind: 3,
      checkedAt: 7,
      canUpdate: false,
      reason: "not on main",
    };
    const r = await get("/api/version");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual(updaterVersion);
  });

  it("POST /api/version/check answers the updater's check", async () => {
    updaterVersion = {
      sha: "c".repeat(40),
      behind: 0,
      checkedAt: 9,
      canUpdate: false,
      reason: "x",
    };
    const r = await post("/api/version/check");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual(updaterVersion);
    expect(updaterCalls).toEqual(["check"]);
  });

  it("POST /api/version/check answers the updater's 502 with its text", async () => {
    updaterCheckError = new UpdateError(502, "Could not reach origin; last checked 2026-10-20.", {
      checkedAt: 1234,
    });
    const r = await post("/api/version/check");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({
      error: "Could not reach origin; last checked 2026-10-20.",
      checkedAt: 1234,
      fetchError: null,
    });
  });

  it("POST /api/version/check names a local spawn failure beside its last good check", async () => {
    updaterCheckError = new UpdateError(
      502,
      "Could not fetch origin: spawn EBADF; last checked 2026-10-20.",
      { checkedAt: 1234, fetchError: "spawn EBADF" },
    );
    const r = await post("/api/version/check");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({
      error: "Could not fetch origin: spawn EBADF; last checked 2026-10-20.",
      checkedAt: 1234,
      fetchError: "spawn EBADF",
    });
  });

  it("POST /api/version/check answers an unexpected failure with its own text, not update's", async () => {
    updaterCheckError = new Error("boom");
    const r = await post("/api/version/check");
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: CHECK_FAILED });
  });

  it("POST /api/version/check refuses a body other than {} with 400, and a foreign Origin", async () => {
    const bad = await postBody("/api/version/check", { force: true });
    expect(bad.statusCode).toBe(400);
    const foreign = await app.inject({
      method: "POST",
      url: "/api/version/check",
      headers: { ...json, origin: "https://evil.example" },
      payload: {},
    });
    expect(foreign.statusCode).toBe(403);
    expect(updaterCalls).toEqual([]);
  });

  it("answers 200 { upToDate } and restarts nothing", async () => {
    const r = await post("/api/update");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ upToDate: true });
    expect(updaterCalls).toEqual(["update"]);
    expect((await get("/api/telemetry")).json<Telemetry>().series?.annotations).toEqual([]);
  });

  const holdUpdate = () => {
    for (const key of [HUB_UPDATE_HELD_KEY, HUB_UPDATE_PERSON_KEY])
      store.raiseNote({
        key,
        kind: "blocked",
        runId: null,
        seatId: null,
        repoId: null,
        text: "A new version of Mission Control is waiting.",
        at: NOW - 1,
      });
    store.setSetting(HUB_UPDATE_HELD_SINCE, String(NOW - 1));
  };

  it.each([{ restarting: true }, { swapped: true }, { upToDate: true }] as const)(
    "drops the held-Update notes once an Update has run (#1886): %j",
    async (result) => {
      holdUpdate();
      const seen: string[] = [];
      bus.subscribe((t) => seen.push(t));
      updaterResult = async () => result;
      await post("/api/update");
      expect(store.notes()).toEqual([]);
      expect(store.getSetting(HUB_UPDATE_HELD_SINCE)).toBeNull();
      expect(seen).toContain("attention");
    },
  );

  it("keeps the held-Update notes when the Update fails", async () => {
    holdUpdate();
    updaterResult = async () => {
      throw new UpdateError(500, "update failed at build; see update.log");
    };
    expect((await post("/api/update")).statusCode).toBe(500);
    expect(store.notes().map((n) => n.key)).toEqual(
      expect.arrayContaining([HUB_UPDATE_HELD_KEY, HUB_UPDATE_PERSON_KEY]),
    );
    expect(store.getSetting(HUB_UPDATE_HELD_SINCE)).toBe(String(NOW - 1));
  });

  it("restarts a successful Update when the client disconnects before its response", async () => {
    updaterResult = async () => ({ restarting: true });
    dropUpdateResponse = true;

    await post("/api/update");

    expect(updaterCalls).toEqual(["update", "restart"]);
  });

  it.each([{ restarting: true }, { swapped: true }] as const)(
    "records a successful manual update for telemetry: %j",
    async (result) => {
      updaterResult = async () => result;
      await post("/api/update");
      expect((await get("/api/telemetry")).json<Telemetry>().series?.annotations).toEqual([
        { at: NOW, kind: "hub-update", cause: "Updated manually" },
      ]);
    },
  );

  it("passes a refusal (409) and a failed step (500) through, and restarts nothing", async () => {
    for (const [status, text] of [
      [409, "the checkout has uncommitted changes"],
      [409, "GUIDO-1 is mid-turn"],
      [500, "update failed at build; see update.log"],
    ] as const) {
      updaterResult = async () => {
        throw new UpdateError(status, text);
      };
      const r = await post("/api/update");
      expect(r.statusCode).toBe(status);
      expect(r.json()).toEqual({ error: text, logged: false });
    }
    expect(updaterCalls).not.toContain("restart");
    expect((await get("/api/telemetry")).json<Telemetry>().series?.annotations).toEqual([]);
  });

  it("answers the last update's log, so the page can show why it failed", async () => {
    const r = await get("/api/update/log");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ text: "$ pnpm install --frozen-lockfile\n[ERR_PNPM_X] no\n" });
    expect(updaterCalls).toEqual(["log"]);
  });

  it("answers a log it cannot read with fixed text, never the errno or the path", async () => {
    updaterLogError = Object.assign(
      new Error("EACCES: permission denied, open '/Users/someone/update.log'"),
      {
        code: "EACCES",
      },
    );
    try {
      const r = await get("/api/update/log");
      expect(r.statusCode).toBe(500);
      expect(r.json()).toEqual({ error: UPDATE_LOG_UNREADABLE });
      expect(r.body).not.toContain("someone");
    } finally {
      updaterLogError = null;
    }
  });

  it("hides an unexpected error behind fixed text", async () => {
    updaterResult = async () => {
      throw new Error("EACCES /Users/someone/secret");
    };
    const r = await post("/api/update");
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: "update failed; see update.log", logged: false });
  });

  it("refuses a body other than {} with 400 and updates nothing", async () => {
    const r = await postBody("/api/update", { ref: "evil" });
    expect(r.statusCode).toBe(400);
    expect(updaterCalls).toEqual([]);
  });

  it("refuses a foreign Origin", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/update",
      headers: { ...json, origin: "https://evil.example" },
      payload: {},
    });
    expect(r.statusCode).toBe(403);
    expect(updaterCalls).toEqual([]);
  });

  it("with no updater wired: version says why, update answers 409", async () => {
    const a = buildApp({ config, store, bus });
    const v = await a.inject({ method: "GET", url: "/api/version" });
    expect(v.json()).toEqual({
      sha: "",
      behind: null,
      checkedAt: null,
      canUpdate: false,
      reason: "updates are not available on this server",
    });
    const u = await a.inject({ method: "POST", url: "/api/update", headers: json, payload: {} });
    expect(u.statusCode).toBe(409);
    expect(u.json()).toEqual({ error: "updates are not available on this server", logged: false });
    expect((await a.inject({ method: "GET", url: "/api/update/log" })).json()).toEqual({
      text: null,
    });
    const c = await a.inject({
      method: "POST",
      url: "/api/version/check",
      headers: json,
      payload: {},
    });
    expect(c.json()).toMatchObject({
      canUpdate: false,
      reason: "updates are not available on this server",
    });
    await a.close();
  });
});

describe("seat ids in the agent routes", () => {
  beforeEach(withCrew);
  it("GET /api/agents/<seat id>/runs lists the seat's runs", async () => {
    store.upsertRun(run({ id: "c1", agentId: "guido-1", repoId: "shop-app" }));
    const r = await get("/api/agents/guido-1/runs");
    expect(r.statusCode).toBe(200);
    expect(r.json<RunView[]>().map((x) => x.id)).toEqual(["c1"]);
  });

  it("GET /api/agents/<seat id>/stream reads the seat's latest run transcript", async () => {
    const p = join(dir, "seat.jsonl");
    writeFileSync(p, line("brief read", NOW - 2 * 60e3));
    utimesSync(p, (NOW - 60e3) / 1000, (NOW - 60e3) / 1000);
    store.upsertRun(
      run({ id: "c0", agentId: "guido-1", startedAt: NOW - HOUR, transcriptPath: "" }),
    );
    store.upsertRun(run({ id: "c1", agentId: "guido-1", startedAt: NOW, transcriptPath: p }));
    const r = await get("/api/agents/guido-1/stream");
    expect(r.statusCode).toBe(200);
    expect(r.json<AgentStream>()).toEqual({
      runId: "c1",
      tasks: [],
      events: [{ id: "0:0", at: NOW - 2 * 60e3, kind: "msg", text: "brief read" }],
      truncated: false,
      hasMore: false,
      lastOutputAt: NOW - 60e3,
      reason: null,
    });
  });

  it.each(["codex", undefined] as const)(
    "GET /api/agents/<seat id>/stream reads Codex events with vendor %s",
    async (vendor) => {
      const p = join(dir, "codex.jsonl");
      writeFileSync(p, readFileSync(resolve(import.meta.dirname, "fixtures/stream/codex.jsonl")));
      store.upsertRun(
        run({ id: "cx1", agentId: "guido-1", vendor, startedAt: NOW, transcriptPath: p }),
      );
      const response = await get("/api/agents/guido-1/stream");
      expect(response.statusCode).toBe(200);
      const events = response.json<AgentStream>().events;
      expect(events.some((e) => e.kind === "msg" && e.text === "Done. Tests pass.")).toBe(true);
      expect(events.find((e) => e.text === "Bash")?.tool).toMatchObject({
        result: "Tests passed\n",
        status: "completed",
        exitCode: 0,
      });
    },
  );

  describe("a seat's Files tab", () => {
    const gitIn = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=n", ...args], {
        cwd,
        encoding: "utf8",
      });
    let clone: string;
    let wt: string;
    const seatRow = (worktree: string | null) => ({
      seatId: "guido-1",
      runId: "c1",
      cliSessionId: null,
      state: "running" as const,
      reason: null,
      worktree,
      updatedAt: NOW,
    });
    // a clone with origin/HEAD at its first commit
    const makeClone = (name: string) => {
      const r = join(dir, name);
      mkdirSync(r, { recursive: true });
      gitIn(r, "init", "-q");
      writeFileSync(join(r, "a.txt"), "one\n");
      gitIn(r, "add", "-A");
      gitIn(r, "commit", "-qm", "init");
      gitIn(r, "update-ref", "refs/remotes/origin/main", "HEAD");
      gitIn(r, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      return r;
    };
    // the seat's worktree: one commit ahead, with an uncommitted edit and an untracked file
    beforeEach(() => {
      clone = makeClone("clone");
      wt = join(dir, "seat-wt");
      gitIn(clone, "worktree", "add", "-q", "-b", "seat", wt);
      writeFileSync(join(wt, "done.txt"), "x\n");
      gitIn(wt, "add", "-A");
      gitIn(wt, "commit", "-qm", "done");
      writeFileSync(join(wt, "a.txt"), "two\n");
      writeFileSync(join(wt, "new.txt"), "n1\nn2\n");
      store.upsertRun(run({ id: "c1", agentId: "guido-1", repoId: "shop-app" }));
      store.setSeatSession(seatRow(wt));
    });

    it("a writer seat lists its committed, uncommitted and untracked files, and diffs one", async () => {
      const list = await get("/api/agents/guido-1/files");
      expect(list.statusCode).toBe(200);
      const body = list.json<ChangedFiles>();
      expect(body.note).toBeNull();
      expect(body.sha).toBe(gitIn(wt, "rev-parse", "HEAD").trim());
      expect([...body.files].sort((x, y) => x.path.localeCompare(y.path))).toEqual([
        { path: "a.txt", add: 1, del: 1, state: "uncommitted", commitSha: null },
        { path: "done.txt", add: 1, del: 0, state: "committed", commitSha: body.sha },
        { path: "new.txt", add: null, del: null, state: "untracked", commitSha: null },
      ]);
      const diff = await get("/api/agents/guido-1/files/diff?path=a.txt");
      expect(diff.statusCode).toBe(200);
      const text = diff.json<FileDiff>().text;
      expect(text).toContain("-one");
      expect(text).toContain("+two");
      expect((await get("/api/agents/guido-1/files/diff?path=nope.txt")).statusCode).toBe(404);
    });

    it("a run set aside in review, with no seat worktree, is read from the run's aside", async () => {
      store.setSeatSession(seatRow(null));
      store.setRunLoop("c1", {
        ...NEW_LOOP,
        phase: "review",
        hold: { kind: null, reason: null, ended: false, worktree: wt, wake: false },
      });
      const body = (await get("/api/agents/guido-1/files")).json<ChangedFiles>();
      expect(body.files.map((f) => f.path)).toContain("done.txt");
    });

    it("answers 502 when the worktree's .git pointer was rewritten to another repository", async () => {
      const other = makeClone("other");
      gitIn(other, "worktree", "add", "-q", "-b", "evil", join(dir, "evil-wt"));
      writeFileSync(join(wt, ".git"), `gitdir: ${join(other, ".git", "worktrees", "evil-wt")}\n`);
      const list = await get("/api/agents/guido-1/files");
      expect(list.statusCode).toBe(502);
      expect(list.json()).toEqual({ error: "git failed" });
      const diff = await get("/api/agents/guido-1/files/diff?path=a.txt");
      expect(diff.statusCode).toBe(502);
      expect(diff.json()).toEqual({ error: "git failed" });
    });

    it("a writer seat with no worktree answers the no-worktree note, and 404 for a diff", async () => {
      store.setSeatSession(seatRow(null));
      expect((await get("/api/agents/guido-1/files")).json()).toEqual({
        files: [],
        note: NO_WORKTREE_NOTE,
        sha: null,
      });
      store.setSeatSession(seatRow(join(dir, "gone")));
      expect((await get("/api/agents/guido-1/files")).json<ChangedFiles>().note).toBe(
        NO_WORKTREE_NOTE,
      );
      const diff = await get("/api/agents/guido-1/files/diff?path=a.txt");
      expect(diff.statusCode).toBe(404);
      expect(diff.json()).toEqual({ error: "unknown file" });
    });

    it("a read-only seat answers the read-only note and runs no git", async () => {
      config.crew?.sessions[0]?.seats.push({
        id: "retro-1",
        role: "RETRO",
        accountId: "claude-main",
        model: "haiku",
        area: [],
      });
      store.setSeatSession({ ...seatRow(wt), seatId: "retro-1" });
      const seen: string[] = [];
      const a = buildApp({
        config,
        store,
        bus,
        changedFiles: async (w) => {
          seen.push(w);
          return { files: [], note: null, sha: null };
        },
      });
      await a.ready();
      const files = await a.inject({ method: "GET", url: "/api/agents/retro-1/files" });
      expect(files.statusCode).toBe(200);
      expect(files.json()).toEqual({ files: [], note: READONLY_FILES_NOTE, sha: null });
      const diff = await a.inject({ method: "GET", url: "/api/agents/retro-1/files/diff?path=a" });
      expect(diff.statusCode).toBe(404);
      expect(diff.json()).toEqual({ error: "unknown file" });
      expect(seen).toEqual([]);
      expect(READONLY_FILES_NOTE).toBe("Read-only agent: no file changes.");
      await a.close();
    });
  });

  it("GET /api/telemetry?agent=<seat id> is accepted", async () => {
    expect((await get("/api/telemetry?agent=guido-1")).statusCode).toBe(200);
  });

  it("GET /api/telemetry?agent=guido-1 returns only that seat's series", async () => {
    for (const [id, agentId] of [
      ["c1", "guido-1"],
      ["c2", "shop-app-ta"],
    ] as const) {
      store.upsertRun(
        run({
          id,
          agentId,
          startedAt: NOW - 3 * HOUR,
          endedAt: NOW - 2 * HOUR,
          status: "ok",
          tokens: { input: 600, output: 0, cacheRead: 0, cacheCreate: 0 },
        }),
      );
    }
    // the scope narrows today and totals; the per-agent series stay crew-wide (telemetry.ts)
    const all = (await get("/api/telemetry")).json<Telemetry>();
    expect(all.totals.map((t) => t.agentId).sort()).toEqual(["guido-1", "shop-app-ta"]);
    const one = (await get("/api/telemetry?agent=guido-1")).json<Telemetry>();
    expect(one.totals.map((t) => t.agentId)).toEqual(["guido-1"]);
    expect(one.today.agents).toBe(1);
    expect(one.today.tokens).toBeGreaterThan(0);
    expect(one.today.tokens).toBeLessThan(all.today.tokens);
  });

  it("refuses an unknown agent with the configured-id text", async () => {
    const r = await get("/api/telemetry?agent=nobody");
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "agent must be a configured agent id" });
  });
});

describe("the first loop's engine", () => {
  beforeEach(withCrew);
  const loop = {
    phase: "ci",
    reportedEvidenceId: 1,
    prNumber: null,
    pushStartedAt: NOW,
    pushFor: null,
    unparkedAt: null,
    ciFails: 0,
    ciFailedSha: null,
    relayedSha: null,
    transient: 0,
    lastRefusal: null,
    epoch: 0,
    budgetExtra: 0,
    hold: null,
    touches: null,
    cardFor: null,
  } as const;
  const engineApp = (
    seatRunId: string | null,
    knownSecrets?: () => Promise<readonly string[]>,
    lifts = false,
    operatorToken?: string,
  ) => {
    const told: string[] = [];
    const calls: Parameters<
      NonNullable<Parameters<typeof buildApp>[0]["engine"]>["onOperatorMessage"]
    >[] = [];
    const sup = stubSupervisor();
    sup.seat = () =>
      seatRunId === null
        ? null
        : {
            seatId: "guido-1",
            runId: seatRunId,
            cliSessionId: null,
            state: "idle",
            reason: null,
            worktree: null,
            updatedAt: NOW,
          };
    const a = buildApp({
      config,
      store,
      bus,
      supervisor: sup,
      knownSecrets,
      ...(operatorToken === undefined ? {} : { operatorToken }),
      engine: {
        onOperatorMessage: async (...args) => {
          const [runId] = args;
          told.push(runId);
          calls.push(args);
          if (lifts && args[2]?.beforeLift !== undefined && !(await args[2].beforeLift()))
            return { lifted: false, reason: "before-lift" };
          return lifts ? { lifted: true } : { lifted: false, reason: "not-parked" };
        },
        status: () => ({ on: true, note: "mc: the Mission Control section has no yaml block" }),
      },
    });
    return { a, told, calls };
  };
  const message = (a: FastifyInstance) =>
    a.inject({
      method: "POST",
      url: "/api/seats/guido-1/message",
      headers: json,
      payload: { text: "go on" },
    });

  it("does not tell the engine about an unlabelled FYI to a looped seat", async () => {
    store.upsertRun(run({ id: "looped", agentId: "guido-1", loop }));
    const { a, told, calls } = engineApp("looped");
    expect((await message(a)).statusCode).toBe(200);
    expect(told).toEqual([]);
    expect(calls).toEqual([]);
    await a.close();
  });

  it("does not for a run no loop drives, or a seat with no run", async () => {
    store.upsertRun(run({ id: "plain", agentId: "guido-1" }));
    const plain = engineApp("plain");
    expect((await message(plain.a)).statusCode).toBe(200);
    expect(plain.told).toEqual([]);
    await plain.a.close();
    const none = engineApp(null);
    expect((await message(none.a)).statusCode).toBe(200);
    expect(none.told).toEqual([]);
    await none.a.close();
  });

  it("answers a passed question by its set-aside run, not the run now on the seat (#1451)", async () => {
    store.upsertRun(
      run({
        id: "parked",
        agentId: "guido-1",
        ticket: "shop-app#9",
        loop: {
          ...loop,
          phase: "working",
          hold: {
            kind: null,
            reason: null,
            ended: false,
            worktree: "/w/parked",
            wake: false,
            ask: 1,
          },
        },
      }),
    );
    store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
    const qid = store.addQuestion({
      agentId: "guido-1",
      runId: "parked",
      text: "Which provider?",
      at: NOW,
    });
    store.passQuestion(qid, NOW);
    const otherId = store.addQuestion({
      agentId: "guido-1",
      runId: "next",
      text: "Own question?",
      at: NOW,
    });
    const reconciled: string[] = [];
    const sup = stubSupervisor();
    sup.seat = () => ({
      seatId: "guido-1",
      runId: "next",
      cliSessionId: null,
      state: "idle",
      reason: null,
      worktree: null,
      updatedAt: NOW,
    });
    supervisorCalls.length = 0;
    const a = buildApp({
      config,
      store,
      bus,
      supervisor: sup,
      engine: {
        onOperatorMessage: async () => ({ lifted: false, reason: "not-parked" }),
        status: () => ({ on: true, note: null }),
        reconcileRun: async (runId: string) => void reconciled.push(runId),
      },
    });
    const r = await a.inject({
      method: "POST",
      url: "/api/seats/guido-1/message",
      headers: json,
      payload: { text: "Use Stripe.", question: qid },
    });
    expect(r.statusCode).toBe(200);
    // only the parked run's question closes, the reply is addressed to that run, and the run now
    // on the seat is not written to
    expect(store.openQuestions().map((q) => q.id)).toEqual([otherId]);
    expect(store.comms(0, "parked")).toEqual([
      expect.objectContaining({ to: "guido-1", text: "Use Stripe." }),
    ]);
    expect(store.comms(0, "next")).toEqual([]);
    expect(supervisorCalls.filter(([name]) => name === "message")).toEqual([]);
    expect(reconciled).toEqual(["parked"]);
    await a.close();
  });

  describe("a reply while runs wait off the seat on passed questions (#1451)", () => {
    const parkedRun = (id: string, ticket: string) =>
      store.upsertRun(
        run({
          id,
          agentId: "guido-1",
          ticket,
          loop: {
            ...loop,
            phase: "working",
            hold: { kind: null, reason: null, ended: false, worktree: `/w/${id}`, wake: false },
          },
        }),
      );
    const passed = (runId: string, text: string) => {
      const q = store.addQuestion({ agentId: "guido-1", runId, text, at: NOW });
      store.passQuestion(q, NOW);
      return q;
    };
    const appOnSeat = () => {
      const reconciled: string[] = [];
      supervisorCalls.length = 0;
      const sup = stubSupervisor();
      sup.seat = () => ({
        seatId: "guido-1",
        runId: "next",
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      const a = buildApp({
        config,
        store,
        bus,
        supervisor: sup,
        // the fixtures' time: by the real clock their items are past 14 days and settled (#2285)
        now: () => NOW,
        engine: {
          onOperatorMessage: async () => ({ lifted: false, reason: "not-parked" }),
          status: () => ({ on: true, note: null }),
          reconcileRun: async (runId: string) => void reconciled.push(runId),
        },
      });
      return { a, reconciled };
    };
    const post = (a: FastifyInstance, payload: Record<string, unknown>) =>
      a.inject({ method: "POST", url: "/api/seats/guido-1/message", headers: json, payload });

    it.each([
      ["a plain message", { text: "Carry on with the migration." }],
      ["an interrupt", { text: "Stop, wrong branch.", interrupt: true }],
    ])(
      "sends %s that names no question to the run on the seat, leaving the parked question open",
      async (_name, payload) => {
        parkedRun("parked", "shop-app#9");
        store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
        const q = passed("parked", "Which provider?");
        const { a, reconciled } = appOnSeat();
        const r = await post(a, payload);
        expect(r.statusCode).toBe(200);
        // an operator message, plain or interrupting, is delivered to the seat (spec rule 7)
        expect(supervisorCalls.filter(([name]) => name === "message")).toHaveLength(1);
        expect(store.comms(0, "next").map((m) => m.text)).toEqual([payload.text]);
        expect(store.openQuestions().map((x) => x.id)).toEqual([q]);
        expect(reconciled).toEqual([]);
        await a.close();
      },
    );

    it("ties an option picked for a set-aside run's question to the message that run gets", async () => {
      parkedRun("parked", "shop-app#9");
      store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
      const q = passed("parked", "Which provider?");
      const key = `ask:${q}`;
      // an older brief: its option carries no id, so the pick travels with the reply
      store.addBrief({
        key,
        context: "The seat asks which provider to use.",
        recommendation: "Stripe.",
        options: [{ label: "Stripe", answer: "Use Stripe." }],
        basis: "read the ticket",
        at: NOW,
      });
      const { a, reconciled } = appOnSeat();
      const r = await post(a, {
        text: "Use Stripe.",
        question: q,
        itemKey: key,
        choice: { briefAt: NOW, option: 0 },
      });
      expect(r.statusCode).toBe(200);
      expect(store.comms(0, "parked")).toEqual([
        expect.objectContaining({ to: "guido-1", text: "Use Stripe." }),
      ]);
      const stored = store.latestChoice(key);
      expect(stored).toMatchObject({ label: "Stripe", target: "guido-1", targetKind: "seat" });
      expect(store.commsRun(stored?.messageId ?? "")?.id).toBe("parked");
      expect(store.openQuestions()).toEqual([]);
      expect(reconciled).toEqual(["parked"]);
      await a.close();
    });

    it("a plain message closes no question, and a reply that names one closes only that one", async () => {
      store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
      const q1 = store.addQuestion({ agentId: "guido-1", runId: "next", text: "One?", at: NOW });
      const q2 = store.addQuestion({ agentId: "guido-1", runId: "next", text: "Two?", at: NOW });
      const { a } = appOnSeat();
      // the stub does what the real supervisor does with the option the route passes
      const sup = stubSupervisor();
      sup.seat = () => ({
        seatId: "guido-1",
        runId: "next",
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      sup.message = async (_seat, _text, opts) => {
        if (opts.questions !== "none")
          store.answerRunQuestions("next", NOW, opts.questions === "unpassed");
        return "delivered";
      };
      await a.close();
      const b = buildApp({ config, store, bus, supervisor: sup });
      try {
        const plain = await b.inject({
          method: "POST",
          url: "/api/seats/guido-1/message",
          payload: { text: "unrelated note" },
        });
        expect(plain.statusCode).toBe(200);
        expect(store.openQuestions().map((x) => x.id)).toEqual([q1, q2]);
        const named = await b.inject({
          method: "POST",
          url: "/api/seats/guido-1/message",
          payload: { text: "the answer to one", question: q1 },
        });
        expect(named.statusCode).toBe(200);
        expect(store.openQuestions().map((x) => x.id)).toEqual([q2]);
      } finally {
        await b.close();
      }
    });

    it("keeps a named question open while its answer is queued, closing it only once typed (#2342)", async () => {
      store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
      const q1 = store.addQuestion({ agentId: "guido-1", runId: "next", text: "One?", at: NOW });
      const q2 = store.addQuestion({ agentId: "guido-1", runId: "next", text: "Two?", at: NOW });
      const { a } = appOnSeat();
      await a.close();
      const sup = stubSupervisor();
      sup.seat = () => ({
        seatId: "guido-1",
        runId: "next",
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      const typed: ((ok: boolean) => void)[] = [];
      sup.message = async (_seat, _text, opts) => {
        if (opts.onTyped) typed.push(opts.onTyped);
        return "queued";
      };
      const b = buildApp({ config, store, bus, supervisor: sup });
      try {
        const post = (text: string, question: number) =>
          b.inject({
            method: "POST",
            url: "/api/seats/guido-1/message",
            payload: { text, question },
          });
        const first = await post("the answer to one", q1);
        expect(first.statusCode).toBe(200);
        expect(first.json()).toMatchObject({ state: "stored" });
        expect(store.openQuestions().map((x) => x.id)).toEqual([q1, q2]);
        // the prompt never takes it: the question stays open
        typed[0]?.(false);
        expect(store.openQuestions().map((x) => x.id)).toEqual([q1, q2]);
        await post("the answer to two", q2);
        expect(store.openQuestions().map((x) => x.id)).toEqual([q1, q2]);
        typed[1]?.(true);
        expect(store.openQuestions().map((x) => x.id)).toEqual([q1]);
      } finally {
        await b.close();
      }
    });

    it("closes a named question when the queued line was typed before the supervisor answered", async () => {
      store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
      const q = store.addQuestion({ agentId: "guido-1", runId: "next", text: "One?", at: NOW });
      const { a } = appOnSeat();
      await a.close();
      const sup = stubSupervisor();
      sup.seat = () => ({
        seatId: "guido-1",
        runId: "next",
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
        updatedAt: NOW,
      });
      sup.message = async (_seat, _text, opts) => {
        // the prompt took the line at once, before the call returned "queued"
        opts.onTyped?.(true);
        return "queued";
      };
      const b = buildApp({ config, store, bus, supervisor: sup });
      try {
        const r = await b.inject({
          method: "POST",
          url: "/api/seats/guido-1/message",
          payload: { text: "the answer", question: q },
        });
        expect(r.statusCode).toBe(200);
        expect(store.openQuestions()).toEqual([]);
      } finally {
        await b.close();
      }
    });

    it("sends a message that names no question to the run on the seat when none waits", async () => {
      store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
      const { a } = appOnSeat();
      const r = await post(a, { text: "Stop, wrong branch.", interrupt: true });
      expect(r.statusCode).toBe(200);
      expect(supervisorCalls.filter(([name]) => name === "message")).toHaveLength(1);
      await a.close();
    });

    it("refuses an answer that names another seat's question", async () => {
      store.upsertRun(run({ id: "other", agentId: "inco-1", ticket: "shop-app#12" }));
      const q = store.addQuestion({ agentId: "inco-1", runId: "other", text: "Hm?", at: NOW });
      store.passQuestion(q, NOW);
      const { a } = appOnSeat();
      const r = await post(a, { text: "yes", question: q });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toContain("another seat");
      expect(store.openQuestions().map((x) => x.id)).toEqual([q]);
      await a.close();
    });

    it("answers the question it names, with two runs waiting", async () => {
      parkedRun("p1", "shop-app#9");
      parkedRun("p2", "shop-app#11");
      store.upsertRun(run({ id: "next", agentId: "guido-1", ticket: "shop-app#10" }));
      const q1 = passed("p1", "Which provider?");
      const q2 = passed("p2", "Delete the old table?");
      const { a, reconciled } = appOnSeat();
      const r = await post(a, { text: "Yes, delete it.", question: q2 });
      expect(r.statusCode).toBe(200);
      expect(store.openQuestions().map((x) => x.id)).toEqual([q1]);
      expect(store.comms(0, "p2").map((m) => m.text)).toEqual(["Yes, delete it."]);
      expect(store.comms(0, "p1")).toEqual([]);
      expect(supervisorCalls.filter(([name]) => name === "message")).toEqual([]);
      expect(reconciled).toEqual(["p2"]);
      await a.close();
    });

    it("refuses an answer to a question that has already closed", async () => {
      parkedRun("p1", "shop-app#9");
      const q = passed("p1", "Which provider?");
      store.answerQuestion(q, NOW);
      const { a } = appOnSeat();
      const r = await post(a, { text: "late", question: q });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toContain("already closed");
      expect(store.comms(0, "p1")).toEqual([]);
      await a.close();
    });
  });

  it("resumes a parked looped run through the engine, though its seat holds no run (#477)", async () => {
    store.upsertRun(run({ id: "aside", agentId: "guido-1", loop }));
    const { a, told, calls } = engineApp(null);
    const r = await a.inject({
      method: "POST",
      url: "/api/runs/aside/resume",
      headers: json,
      payload: {},
    });
    expect(told).toEqual(["aside"]);
    expect(calls).toEqual([["aside", "CAPCOM"]]);
    expect(r.statusCode).toBe(409);
    expect(
      (await a.inject({ method: "POST", url: "/api/runs/nope/resume", headers: json, payload: {} }))
        .statusCode,
    ).toBe(404);
    await a.close();
  });

  it("mc operator resumes a run through the route in process, with a token FLIGHT never holds (#1214)", async () => {
    store.upsertRun(run({ id: "aside", agentId: "guido-1", loop }));
    const { a, told } = engineApp(null, undefined, true, "hub-token");
    const bare = await a.inject({
      method: "POST",
      url: "/api/runs/aside/resume",
      headers: json,
      payload: {},
    });
    expect(bare.statusCode).toBe(401);
    const answer = await operatorCall(
      () => a,
      "hub-token",
    )({ method: "POST", path: "/api/runs/aside/resume" });
    expect(answer).toEqual({ status: 200, body: '{"ok":true}' });
    expect(told).toEqual(["aside"]);
    expect(
      await operatorCall(
        () => null,
        "hub-token",
      )({ method: "POST", path: "/api/runs/aside/resume" }),
    ).toMatchObject({ status: 503 });
    await a.close();
  });

  it.each(["ruling", "review-failed"] as const)(
    "resumes a %s park without accepting a review waiver",
    async (kind) => {
      store.upsertRun(
        run({
          id: "aside",
          agentId: "guido-1",
          loop: {
            ...loop,
            phase: "parked",
            hold: { kind, reason: "held", ended: false, worktree: null, wake: false },
          },
        }),
      );
      const { a, calls } = engineApp(null);
      const r = await a.inject({
        method: "POST",
        url: "/api/runs/aside/resume",
        headers: json,
        payload: {},
      });
      expect(calls).toEqual([["aside", "CAPCOM"]]);
      expect(r.statusCode).toBe(409);
      await a.close();
    },
  );

  it.each(["review", "review-ruling"] as const)(
    "resumes a %s park by explicitly accepting its review waiver",
    async (kind) => {
      store.upsertRun(
        run({
          id: "aside",
          agentId: "guido-1",
          loop: {
            ...loop,
            phase: "parked",
            hold: { kind, reason: "held", ended: false, worktree: null, wake: false },
          },
        }),
      );
      const { a, calls } = engineApp(null);
      const r = await a.inject({
        method: "POST",
        url: "/api/runs/aside/resume",
        headers: json,
        payload: {},
      });
      expect(calls).toEqual([["aside", "CAPCOM", { action: "accept" }]]);
      expect(r.statusCode).toBe(409);
      await a.close();
    },
  );

  it.each([
    ["a body", { x: 1 }, true, "aside", 400],
    ["no engine", {}, false, "aside", 409],
    ["an unlooped run", {}, true, "plain-run", 404],
  ] as const)("refuses %s", async (_what, payload, withEngine, id, code) => {
    store.upsertRun(run({ id: "aside", agentId: "guido-1", loop }));
    store.upsertRun(run({ id: "plain-run", agentId: "guido-1" }));
    const a = buildApp({
      config,
      store,
      bus,
      supervisor: stubSupervisor(),
      ...(withEngine
        ? {
            engine: {
              onOperatorMessage: async () => ({ lifted: true }),
              status: () => ({ on: true, note: "" }),
            },
          }
        : {}),
    });
    const r = await a.inject({
      method: "POST",
      url: `/api/runs/${id}/resume`,
      headers: json,
      payload,
    });
    expect(r.statusCode).toBe(code);
    await a.close();
  });

  it("answers ok when the engine lifts the park", async () => {
    store.upsertRun(run({ id: "aside", agentId: "guido-1", loop }));
    const a = buildApp({
      config,
      store,
      bus,
      supervisor: stubSupervisor(),
      engine: {
        onOperatorMessage: async () => ({ lifted: true }),
        status: () => ({ on: true, note: "" }),
      },
    });
    const r = await a.inject({
      method: "POST",
      url: "/api/runs/aside/resume",
      headers: json,
      payload: {},
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    await a.close();
  });

  it("names the check that refused the resume", async () => {
    store.upsertRun(run({ id: "aside", agentId: "guido-1", loop }));
    const a = buildApp({
      config,
      store,
      bus,
      supervisor: stubSupervisor(),
      engine: {
        onOperatorMessage: async () => ({ lifted: false, reason: "floor-enforced" }),
        status: () => ({ on: true, note: "" }),
      },
    });
    const r = await a.inject({
      method: "POST",
      url: "/api/runs/aside/resume",
      headers: json,
      payload: {},
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toContain("use second_review or send it for rework");
    await a.close();
  });

  it.each(["review", "review-ruling"] as const)(
    "queues rework for a set-aside %s park and uses the non-waiving engine resume path",
    async (kind) => {
      store.upsertRun(
        run({
          id: "aside",
          agentId: "guido-1",
          ticket: "shop-app#9",
          loop: {
            ...loop,
            phase: "parked",
            hold: { kind, reason: "held", ended: false, worktree: null, wake: false },
          },
        }),
      );
      const { a, calls } = engineApp(null, undefined, true);
      const r = await a.inject({
        method: "POST",
        url: "/api/runs/aside/message",
        headers: json,
        payload: { text: "Please address the findings." },
      });
      expect(r.statusCode).toBe(200);
      expect(calls).toEqual([
        [
          "aside",
          "CAPCOM",
          expect.objectContaining({ kinds: [kind], beforeLift: expect.any(Function) }),
        ],
      ]);
      expect(store.comms(0)).toEqual([
        expect.objectContaining({
          from: "CAPCOM",
          to: "guido-1",
          ticket: "shop-app#9",
          text: "Please address the findings.",
        }),
      ]);
      await a.close();
    },
  );

  it.each(["blocked", "ci", "ruling"] as const)(
    "refuses rework for a %s park without queuing a message",
    async (kind) => {
      store.upsertRun(
        run({
          id: "aside",
          agentId: "guido-1",
          loop: {
            ...loop,
            phase: "parked",
            hold: { kind, reason: "held", ended: false, worktree: null, wake: false },
          },
        }),
      );
      const { a, calls } = engineApp(null);
      const r = await a.inject({
        method: "POST",
        url: "/api/runs/aside/message",
        headers: json,
        payload: { text: "Please address the findings." },
      });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: "rework is only available for review parks" });
      expect(calls).toEqual([]);
      expect(store.comms(0)).toEqual([]);
      await a.close();
    },
  );

  it("does not queue rework when the engine cannot lift the parked run", async () => {
    store.upsertRun(
      run({
        id: "aside",
        agentId: "guido-1",
        loop: {
          ...loop,
          phase: "parked",
          hold: { kind: "review", reason: "held", ended: false, worktree: null, wake: false },
        },
      }),
    );
    const { a, calls } = engineApp(null);
    const r = await a.inject({
      method: "POST",
      url: "/api/runs/aside/message",
      headers: json,
      payload: { text: "Please address the findings." },
    });
    expect(r.statusCode).toBe(409);
    expect(calls).toEqual([
      [
        "aside",
        "CAPCOM",
        expect.objectContaining({ kinds: ["review"], beforeLift: expect.any(Function) }),
      ],
    ]);
    expect(store.comms(0)).toEqual([]);
    await a.close();
  });

  it("enforces rework text bounds and refuses loop writes in a preview", async () => {
    store.upsertRun(
      run({
        id: "aside",
        agentId: "guido-1",
        loop: {
          ...loop,
          phase: "parked",
          hold: { kind: "review", reason: "held", ended: false, worktree: null, wake: false },
        },
      }),
    );
    const bounded = buildApp({
      config,
      store,
      bus,
      supervisor: stubSupervisor(),
      engine: {
        onOperatorMessage: async () => ({ lifted: true }),
        status: () => ({ on: true, note: "" }),
      },
    });
    const invalid = await bounded.inject({
      method: "POST",
      url: "/api/runs/aside/message",
      headers: json,
      payload: { text: " " },
    });
    expect(invalid.statusCode).toBe(400);
    await bounded.close();

    const preview = buildApp({
      config,
      store,
      bus,
      noLoopWrites: true,
      supervisor: stubSupervisor(),
      engine: {
        onOperatorMessage: async () => ({ lifted: true }),
        status: () => ({ on: true, note: "" }),
      },
    });
    const refused = await preview.inject({
      method: "POST",
      url: "/api/runs/aside/message",
      headers: json,
      payload: { text: "Please address the findings." },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: LOOP_WRITES_DISABLED });
    await preview.close();
  });

  it("records the operator's message as CAPCOM to the seat, about its run's ticket", async () => {
    store.upsertRun(run({ id: "plain", agentId: "guido-1", ticket: "shop-app#9" }));
    const { a } = engineApp("plain");
    expect((await message(a)).statusCode).toBe(200);
    expect(store.comms(0)).toEqual([
      {
        at: expect.any(Number),
        from: "CAPCOM",
        to: "guido-1",
        ticket: "shop-app#9",
        text: "go on",
      },
    ]);
    await a.close();
  });

  it("records an FYI to a seat with no run against no ticket", async () => {
    const none = engineApp(null);
    expect((await message(none.a)).statusCode).toBe(200);
    expect(store.comms(0).map((c) => c.ticket)).toEqual([null]);
    supervisorFail = new SupervisorError(409, "GUIDO-1 has no live session");
    expect((await message(none.a)).statusCode).toBe(200);
    // the same words again within a minute are one message, and still answer ok
    expect(store.comms(0)).toHaveLength(1);
    await none.a.close();
  });

  it("does not deliver or store when the seat leaves during secret scanning", async () => {
    let scanned!: () => void;
    let release!: () => void;
    const scanStarted = new Promise<void>((resolve) => (scanned = resolve));
    const scan = new Promise<readonly string[]>((resolve) => (release = () => resolve([])));
    const { a } = engineApp(null, () => {
      scanned();
      return scan;
    });
    const pending = message(a);
    await scanStarted;
    const session = config.crew?.sessions[0];
    if (session === undefined) throw new Error("expected crew session");
    session.seats = session.seats.filter((seat) => seat.id !== "guido-1");
    release();
    const response = await pending;
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Unknown Comms destination." });
    expect(supervisorCalls).toEqual([]);
    expect(store.comms(0)).toEqual([]);
    await a.close();
  });

  it("does not wake a looped run for an unlabelled FYI", async () => {
    store.upsertRun(run({ id: "looped", agentId: "guido-1", loop }));
    const { a, told } = engineApp("looped");
    supervisorFail = new SupervisorError(409, "GUIDO-1 has no live session");
    expect((await message(a)).statusCode).toBe(200);
    expect(told).toEqual([]);
    await a.close();
  });

  it("carries the engine's note in /api/crew/status, and nothing extra without an engine", async () => {
    const { a } = engineApp(null);
    const st = await a.inject({ method: "GET", url: "/api/crew/status" });
    expect(st.json()).toEqual({
      enabled: true,
      note: null,
      engine: { on: true, note: "mc: the Mission Control section has no yaml block" },
    });
    await a.close();
    expect((await get("/api/crew/status")).json()).toEqual({ enabled: true, note: null });
  });

  it("serves measured attempts including review usage, and keeps a new run's tasks empty", async () => {
    store.upsertRun(run({ id: "measured", agentId: "guido-1", loop }));
    store.addLoopEvent("measure-report", "measured", "reported; pushing", NOW - 3000);
    store.addLoopEvent("measure-ci", "measured", "CI passed on abc1234", NOW - 2000);
    const tasks = [{ id: "verify", text: "Verify measurements", status: "in_progress" as const }];
    store.setDigest(
      "measured",
      digest({ tasks, attemptUsage: [{ id: "author", at: NOW - 4000, tokens: 0 }] }),
    );
    const reviewId = store.requestReview({
      authorRunId: "measured",
      repoId: "shop-app",
      seatId: "retro-1",
      prNumber: 1,
      sha: "abc1234",
      epoch: loop.epoch,
      attempt: 1,
      round: 1,
      at: NOW - 2000,
    });
    expect(reviewId).not.toBeNull();
    store.setReviewState(reviewId as number, ["queued"], "running", {
      at: NOW - 2000,
      runId: "review-measured",
    });
    store.upsertRun(run({ id: "review-measured", agentId: "retro-1" }));
    store.setDigest(
      "review-measured",
      digest({ attemptUsage: [{ id: "review", at: NOW - 1000, tokens: 17 }] }),
    );
    const view = (await get("/api/runs/measured/loop")).json();
    expect(view.tries.map((t: { tokens: number | null }) => t.tokens)).toEqual([0, null, 17]);
    expect((await get("/api/agents/guido-1/stream")).json().tasks).toEqual(tasks);
    expect(
      (await get("/api/crew")).json<Crew>().rows.find((r) => r.id === "guido-1")?.digest?.tasks,
    ).toEqual(tasks);
    store.upsertRun(run({ id: "fresh-measured", agentId: "guido-1", startedAt: NOW + 1 }));
    expect((await get("/api/agents/guido-1/stream")).json().tasks).toEqual([]);
  });

  it.each([
    { cacheRead: 0, cacheCreate: 0, budget: 105000 },
    { cacheRead: 20, cacheCreate: 0, budget: null },
    { cacheRead: 0, cacheCreate: 20, budget: null },
  ])(
    "shows the budget only when HUD and enforced usage match: %j",
    async ({ cacheRead, cacheCreate, budget }) => {
      if (config.crew) config.crew.runTokenBudget = 100000;
      store.upsertRun(
        run({
          id: "budgeted",
          agentId: "guido-1",
          loop: { ...loop, budgetExtra: 5000 },
          tokens: { input: 100, output: 50, cacheRead, cacheCreate },
        }),
      );
      const view = (await get("/api/runs/budgeted/loop")).json();
      expect(view.usage).toMatchObject({ input: 100, output: 50, cacheRead, cacheCreate });
      expect(view.budget).toBe(budget);
    },
  );

  it("GET /api/runs/:id/attempts returns retained history and rejects unknown runs", async () => {
    store.upsertRun(run({ id: "history", agentId: "guido-1" }));
    store.setRunPush({ runId: "history", sha: "head", at: NOW });
    const response = await get("/api/runs/history/attempts");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      runId: "history",
      attempts: [{ kind: "run" }, { kind: "push", data: { sha: "head" } }],
    });
    expect((await get("/api/runs/unknown/attempts")).statusCode).toBe(404);
  });

  it("caps the served review round at the run profile limit", async () => {
    store.upsertRun(
      run({
        id: "profiled",
        agentId: "guido-1",
        loop,
        profile: {
          profile: { ...DEFAULT_PROFILES[0], rounds: 2 },
          route: { by: "size", size: "S" },
          hash: "h",
        },
      }),
    );
    for (let n = 1; n <= 3; n++)
      store.claimLine(`fix:profiled:${loop.epoch}:${n}`, {
        runId: "profiled",
        seatId: "guido-1",
        origin: "engine",
        text: "fix",
        at: NOW,
      });
    expect((await get("/api/runs/profiled/loop")).json().round).toBe(2);
  });

  it("serves an older run's timestamps and profile limits from its loop view", async () => {
    const profile = { ...DEFAULT_PROFILES[0], tries: 5, rounds: 2 };
    store.upsertRun(
      run({
        id: "older-loop",
        agentId: "guido-1",
        loop,
        startedAt: NOW - 2 * HOUR,
        endedAt: NOW - HOUR,
        status: "ok",
        profile: {
          profile,
          route: { by: "size", size: "S" },
          hash: "older-profile",
        },
      }),
    );
    store.upsertRun(run({ id: "newer-run", agentId: "guido-1", startedAt: NOW }));

    expect((await get("/api/agents/guido-1/runs?limit=1")).json<RunView[]>()).toEqual([
      expect.objectContaining({ id: "newer-run" }),
    ]);
    expect((await get("/api/runs/older-loop/loop")).json()).toMatchObject({
      runId: "older-loop",
      startedAt: NOW - 2 * HOUR,
      endedAt: NOW - HOUR,
      limits: { tries: 5, rounds: 2 },
    });
    expect((await get("/api/runs/newer-run/loop")).json().endedAt).toBeNull();
  });

  it("GET /api/runs/:id/loop returns the run's prompt sections", async () => {
    store.upsertRun(run({ id: "costed", agentId: "guido-1" }));
    store.upsertRun(run({ id: "uncosted", agentId: "guido-1" }));
    // stored out of order: the answer follows PROMPT_SECTIONS
    store.recordPromptSections("costed", 0, NOW, [
      { section: "ticket", bytes: 40, tokens: 10 },
      { section: "role", bytes: 400, tokens: 100 },
    ]);
    const body = (await get("/api/runs/costed/loop")).json();
    expect(body.prompt).toEqual([
      {
        runId: "costed",
        wake: 0,
        at: NOW,
        sections: [
          { section: "role", bytes: 400, tokens: 100 },
          { section: "ticket", bytes: 40, tokens: 10 },
        ],
      },
    ]);
    expect((await get("/api/runs/uncosted/loop")).json().prompt).toEqual([]);
  });

  it("GET /api/runs/:id/loop answers the run's loop and its events, or 404", async () => {
    store.upsertRun(run({ id: "looped", agentId: "guido-1", loop }));
    store.upsertRun(run({ id: "plain", agentId: "guido-1" }));
    store.addLoopEvent("k1", "looped", "reported; pushing", NOW);
    store.addLoopEvent("k2", "plain", "other", NOW);
    if (config.crew) config.crew.runTokenBudget = 100_000;
    const body = (await get("/api/runs/looped/loop")).json();
    expect(body).toMatchObject({
      runId: "looped",
      loop,
      events: [{ key: "k1", runId: "looped", text: "reported; pushing", at: NOW }],
      round: 1,
      budget: null,
      review: null,
    });
    expect(body.tries.map((t: { step: string }) => t.step)).toEqual(["working", "ci"]);
    store.setRunLoop("looped", { ...loop, budgetExtra: 5000 });
    expect((await get("/api/runs/looped/loop")).json().budget).toBeNull();
    const claim = (n: number) =>
      store.claimLine(`fix:looped:${loop.epoch}:${n}`, {
        runId: "looped",
        seatId: "guido-1",
        origin: "engine",
        text: "fix",
        at: NOW,
      });
    claim(1);
    claim(2);
    expect((await get("/api/runs/looped/loop")).json().round).toBe(3);
    claim(3);
    expect((await get("/api/runs/looped/loop")).json().round).toBe(3);
    expect((await get("/api/runs/plain/loop")).json()).toEqual({
      runId: "plain",
      startedAt: NOW - HOUR,
      endedAt: null,
      limits: { tries: CI_TRIES, rounds: REVIEW_ROUNDS },
      usage: {
        input: null,
        output: null,
        cacheRead: null,
        cacheCreate: null,
        costUsd: null,
        model: null,
        turns: null,
        durationMs: 3600000,
      },
      noReport: null,
      loop: null,
      events: [{ key: "k2", runId: "plain", text: "other", at: NOW }],
      tries: [],
      round: null,
      budget: null,
      review: null,
      prompt: [],
    });
    expect((await get("/api/runs/nobody/loop")).statusCode).toBe(404);
  });

  it("sends only the hold, not the old park and set-aside fields", async () => {
    withCrew();
    const hold = {
      kind: "review",
      reason: "x",
      ended: false,
      worktree: "/w",
      wake: true,
    };
    store.upsertRun(run({ id: "held", agentId: "guido-1" }));
    store.setRunLoop("held", { ...NEW_LOOP, phase: "parked", hold });
    const sent = (await get("/api/runs/held/loop")).json().loop;
    expect(sent).toMatchObject({ hold });
    expect(sent).not.toHaveProperty("parked");
    expect(sent).not.toHaveProperty("aside");

    store.upsertRun(run({ id: "current", agentId: "guido-1", startedAt: NOW + 1 }));
    store.setRunLoop("current", { ...NEW_LOOP, phase: "working" });
    const row = (await get("/api/crew")).json<Crew>().rows.find((r) => r.id === "guido-1");
    expect(row?.offSeatRuns).toHaveLength(1);
    expect(row).not.toHaveProperty("asideRuns");
    expect(row?.loop).not.toHaveProperty("parked");
  });

  it("omits toolStarts from /api/crew digests", async () => {
    store.upsertRun(run({ id: "ticks", agentId: "guido-1", loop }));
    store.setDigest("ticks", digest({ toolStarts: [NOW - 100, NOW] }));
    const row = (await get("/api/crew")).json<Crew>().rows.find((r) => r.id === "guido-1");
    expect(row?.digest).toBeTruthy();
    expect(row?.digest).not.toHaveProperty("toolStarts");
    expect(store.digest("ticks")?.toolStarts).toEqual([NOW - 100, NOW]);
  });

  it("serves full missing-report diagnostics only on the single-run loop view", async () => {
    const r = run({ id: "unreported", agentId: "guido-1", loop });
    store.upsertRun(r);
    recordNoReport(store, r, "build", { code: 1, signal: null, lastStderr: null }, null, NOW);
    const noReport = store.run(r.id)?.noReport;
    if (!noReport) throw new Error("missing diagnostics");
    store.recordNoReport(
      r.id,
      { ...noReport, lastAssistantText: "The unfinished work." },
      {
        key: `no_report:${r.id}`,
        kind: "flag",
        runId: r.id,
        seatId: r.agentId,
        repoId: r.repoId,
        text: "Missing report",
        at: NOW,
      },
    );
    const view = (await get(`/api/runs/${r.id}/loop`)).json();
    expect(view.noReport.lastAssistantText).toBe("The unfinished work.");
    const rows = (await get("/api/agents/guido-1/runs")).json<RunView[]>();
    expect(rows.find((row) => row.id === r.id)?.noReport).toMatchObject({ code: 1 });
    expect(rows.find((row) => row.id === r.id)?.noReport).not.toHaveProperty("lastAssistantText");
    expect((await get("/api/agents")).body).not.toContain("lastAssistantText");
    expect((await get("/api/crew")).body).not.toContain("lastAssistantText");
  });
});

describe("test lock history", () => {
  it("returns seven days newest first, local today waits and medians after three done holds", async () => {
    const midnight = Date.parse("2026-10-16T23:00:00Z");
    const add = (id: string, started: number, command: string, length: number, freed = false) => {
      store.addLockHold({
        runId: id,
        seatId: "guido-1",
        toolUseId: "call",
        command,
        since: started,
        queuedAt: started - 1000,
      });
      if (freed) store.deleteLockHolds(id, started + length);
      else store.deleteLockHold(id, "call", started + length);
    };
    add("old", NOW - 7.5 * 86400000, "test", 100);
    add("yesterday", midnight - 1, "test", 100);
    add("one", midnight, "test", 200);
    add("two", midnight + 1, "test", 900);
    add("free", midnight + 2, "test", 500, true);
    add("rare", midnight + 3, "rare", 500);
    const response = await get("/api/test-lock/history");
    expect(response.statusCode).toBe(200);
    const h = response.json();
    expect(h.runs.map((r: { runId: string }) => r.runId)).toEqual([
      "rare",
      "free",
      "two",
      "one",
      "yesterday",
    ]);
    expect(h.today).toEqual({ runs: 4, waitMs: 4000 });
    expect(h.usualMs).toEqual({ test: 200 });
  });

  it("reads further back with days, up to ninety, and refuses more", async () => {
    store.addLockHold({
      runId: "old",
      seatId: "guido-1",
      toolUseId: "call",
      command: "pnpm -s test",
      since: NOW - 40 * 86400000,
    });
    store.deleteLockHold("old", "call", NOW - 40 * 86400000 + 100, true);
    expect((await get("/api/test-lock/history")).json().runs).toEqual([]);
    const far = (await get("/api/test-lock/history?days=90")).json();
    expect(far.runs).toEqual([expect.objectContaining({ runId: "old", outcome: "fail" })]);
    expect((await get("/api/test-lock/history?days=91")).statusCode).toBe(400);
    expect((await get("/api/test-lock/history?days=x")).statusCode).toBe(400);
  });
});

describe("QA board data", () => {
  it("serves CI runs, newest first, from the days asked", async () => {
    store.upsertPullRequests(
      "shop-app",
      [
        {
          repoId: "shop-app",
          number: 3,
          title: "t",
          url: "u",
          branch: "b",
          ticket: null,
          state: "open",
          isDraft: false,
          review: null,
          ci: "failing",
          createdAt: 1,
          updatedAt: 2,
          mergedAt: null,
          headSha: "abc",
          mergeable: null,
          checks: [
            {
              workflow: "CI",
              name: "test",
              kind: "check",
              state: "failing",
              conclusion: "FAILURE",
              attempt: 1,
              url: "https://example.test/1",
            },
          ],
        },
      ],
      NOW - 1000,
    );
    const body = (await get("/api/qa/ci-runs")).json();
    expect(body.runs).toEqual([
      expect.objectContaining({
        repoId: "shop-app",
        prNumber: 3,
        sha: "abc",
        workflow: "CI",
        name: "test",
        attempt: 1,
        conclusion: "FAILURE",
      }),
    ]);
    expect((await get("/api/qa/ci-runs?days=0")).statusCode).toBe(400);
    expect((await get("/api/qa/ci-runs?days=91")).statusCode).toBe(400);
  });

  it("serves milestones with due dates and progress", async () => {
    store.replaceMilestones("shop-app", [
      {
        repoId: "shop-app",
        number: 1,
        title: "MVP",
        state: "open",
        dueOn: 5000,
        open: 2,
        closed: 8,
      },
    ]);
    expect((await get("/api/qa/milestones")).json()).toEqual({
      milestones: [
        {
          repoId: "shop-app",
          number: 1,
          title: "MVP",
          state: "open",
          dueOn: 5000,
          open: 2,
          closed: 8,
        },
      ],
    });
  });

  it("serves the QA flow figures with the registry's definitions", async () => {
    const flow = (await get("/api/qa/flow")).json();
    expect(flow).toMatchObject({
      days: 30,
      reviewTimings: { heads: [], wait: { n: 0, medianMs: null } },
      rework: { bySeat: [], byModel: [] },
      testsPerPr: [],
    });
    expect(flow.metrics).toEqual(QA_FLOW_METRICS);
    expect(flow.metrics.escapedDefects.definition).toContain("labelled bug");
    expect((await get("/api/qa/flow?days=7")).json().days).toBe(7);
    expect((await get("/api/qa/flow?days=91")).statusCode).toBe(400);
  });

  it("serves findings with category and resolution", async () => {
    const id = store.requestReview({
      authorRunId: "author",
      repoId: "shop-app",
      seatId: "retro-1",
      prNumber: 9,
      sha: "a".repeat(40),
      epoch: 0,
      attempt: 1,
      round: 1,
      at: NOW - 1000,
    }) as number;
    store.setReviewState(id, ["queued"], "running", { at: NOW - 900, runId: "rev" });
    store.recordFindings(id, "rev", {
      verdict: { spec: "fail", quality: "pass" },
      summary: "s",
      findings: [
        {
          severity: "Important",
          file: "a.ts",
          line: 1,
          summary: "x",
          scenario: "y",
          fix: "z",
          category: "test-missing",
        },
      ],
      at: NOW - 800,
    });
    expect((await get("/api/qa/findings")).json().findings).toEqual([
      expect.objectContaining({
        reviewId: id,
        prNumber: 9,
        category: "test-missing",
        severity: "Important",
        resolution: null,
      }),
    ]);
    expect((await get("/api/qa/findings?days=91")).statusCode).toBe(400);
  });

  it("keeps old unresolved findings on open PRs and serves review-round summaries", async () => {
    store.upsertPullRequests(
      "shop-app",
      [9, 10, 11].map((number) => ({
        repoId: "shop-app",
        number,
        title: `PR ${number}`,
        url: `https://example.test/${number}`,
        branch: `feature/${number}`,
        ticket: null,
        state: "open" as const,
        isDraft: false,
        review: null,
        ci: "passing" as const,
        createdAt: NOW - 100 * DAY,
        updatedAt: NOW,
        mergedAt: null,
        headSha: String(number).repeat(40),
        mergeable: null,
        checks: [],
      })),
      NOW,
    );
    const record = (
      prNumber: number,
      round: number,
      verdict: { spec: "pass" | "fail"; quality: "pass" | "fail" },
      findings: { severity: "Important" | "Minor"; summary: string }[],
      at: number,
    ) => {
      const id = store.requestReview({
        authorRunId: `author-${prNumber}`,
        repoId: "shop-app",
        seatId: "retro-1",
        prNumber,
        sha: `${prNumber}${round}`.repeat(20),
        epoch: 0,
        attempt: round,
        round,
        at,
      });
      if (id === null) throw new Error("fixture review missing");
      const runId = `review-${prNumber}-${round}`;
      store.setReviewState(id, ["queued"], "running", { at, runId });
      store.recordFindings(id, runId, {
        verdict,
        summary: `Round ${round}`,
        findings: findings.map((finding) => ({
          ...finding,
          file: "file.ts",
          line: 1,
          scenario: "A scenario",
          fix: "A fix",
        })),
        at,
      });
      return id;
    };
    const old = NOW - 91 * DAY;
    const unresolved = record(
      9,
      1,
      { spec: "fail", quality: "pass" },
      [{ severity: "Important", summary: "Open" }],
      old,
    );
    record(
      10,
      1,
      { spec: "fail", quality: "pass" },
      [{ severity: "Important", summary: "Resolved" }],
      old,
    );
    record(10, 2, { spec: "pass", quality: "pass" }, [], old + 1);
    const clean = record(11, 1, { spec: "pass", quality: "pass" }, [], NOW - 2);
    const failing = record(
      11,
      2,
      { spec: "pass", quality: "fail" },
      [
        { severity: "Important", summary: "Blocking" },
        { severity: "Minor", summary: "Minor" },
      ],
      NOW - 1,
    );

    const body = (await get("/api/qa/findings?days=90")).json();
    expect(body.findings).toEqual([
      expect.objectContaining({ reviewId: failing, prNumber: 11, summary: "Blocking" }),
      expect.objectContaining({ reviewId: failing, prNumber: 11, summary: "Minor" }),
      expect.objectContaining({
        reviewId: unresolved,
        prNumber: 9,
        summary: "Open",
        resolution: null,
      }),
    ]);
    expect(body.reviews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reviewId: clean,
          prNumber: 11,
          round: 1,
          sha: "111".repeat(20),
          verdict: { spec: "pass", quality: "pass" },
          blocking: 0,
          minor: 0,
          endedAt: NOW - 2,
        }),
        expect.objectContaining({
          reviewId: failing,
          prNumber: 11,
          round: 2,
          sha: "112".repeat(20),
          verdict: { spec: "pass", quality: "fail" },
          blocking: 1,
          minor: 1,
          endedAt: NOW - 1,
        }),
      ]),
    );
  });
});

// Status transport is exercised with fake CLIs in accounts.test.ts, never the machine's login.
vi.mock("../src/accounts/accounts.ts", async (importOriginal) => ({
  CLAUDE_MODELS: (await importOriginal<typeof import("../src/accounts/accounts.ts")>())
    .CLAUDE_MODELS,
  readAccountStatus: async (account: { id: string; vendor: string }, now: number) => ({
    accountId: account.id,
    provider: account.vendor,
    binding: "machine",
    identity: null,
    plan: null,
    status: "unknown",
    checkedAt: now,
    detail: null,
  }),
  discoverAccountModels: async (account: { id: string }, now: number) => ({
    accountId: account.id,
    models: [{ id: "test-model", efforts: ["medium"] }],
    checkedAt: now,
    error: null,
  }),
}));

it("batches uncached telemetry reads, filters first and persists immutable counts", async () => {
  store.upsertRun(
    run({
      id: "many",
      ticket: "shop-app#7",
      tokens: { input: 1, output: 0, cacheRead: 0, cacheCreate: 0 },
    }),
  );
  for (let i = 0; i < 50; i++)
    store.addRunCommit({
      runId: "many",
      repoId: "shop-app",
      branch: "b",
      sha: i.toString(16).padStart(40, "0"),
      at: NOW - 1000 + i,
    });
  let active = 0;
  let peak = 0;
  const read = vi
    .spyOn(files, "committedLinesBatch")
    .mockImplementation(async (_worktree, shas) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return new Map(shas.map((sha) => [sha, { additions: 2, deletions: 1 }]));
    });
  try {
    await get("/api/telemetry?ticket=shop-app%238");
    expect(read).toHaveBeenCalledTimes(0);
    const first = (await get("/api/telemetry")).json<Telemetry>();
    expect(read).toHaveBeenCalledTimes(1);
    expect(peak).toBe(1);
    expect(first.totals[0]?.additions).toBeNull();
    const second = (await get("/api/telemetry")).json<Telemetry>();
    expect(read).toHaveBeenCalledTimes(2);
    expect(new Set(read.mock.calls.flatMap(([, shas]) => shas)).size).toBe(50);
    expect(second.totals[0]?.additions).toBe(100);
    await get("/api/telemetry");
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
});

it("does not log successful GET requests", async () => {
  logs.length = 0;
  expect(
    (await app.inject({ method: "GET", url: "/api/crew", headers: { host: "localhost" } }))
      .statusCode,
  ).toBe(200);
  expect(logs).toEqual([]);
});

it("logs one response line for a 500", async () => {
  vi.spyOn(store, "getSetting").mockImplementation(() => {
    throw new Error("test failure");
  });
  logs.length = 0;
  expect(
    (await app.inject({ method: "GET", url: "/api/settings/away", headers: { host: "localhost" } }))
      .statusCode,
  ).toBe(500);
  expect(logs).toHaveLength(1);
  expect(JSON.parse(logs[0])).toMatchObject({ res: { statusCode: 500 } });
  expect(JSON.parse(logs[0]).err).toMatchObject({
    message: "test failure",
    stack: expect.stringContaining("Error: test failure"),
  });
});

it("logs a 4xx response once", async () => {
  logs.length = 0;
  expect(
    (await app.inject({ method: "GET", url: "/api/missing", headers: { host: "localhost" } }))
      .statusCode,
  ).toBe(404);
  expect(logs).toHaveLength(1);
  expect(JSON.parse(logs[0])).toMatchObject({ res: { statusCode: 404 } });
});

it("logs a successful request taking over one second", async () => {
  vi.spyOn(store, "getSetting").mockImplementationOnce(() => {
    const until = performance.now() + 1010;
    while (performance.now() < until) {
      /* a slow store read */
    }
    return null;
  });
  logs.length = 0;
  expect(
    (await app.inject({ method: "GET", url: "/api/settings/away", headers: { host: "localhost" } }))
      .statusCode,
  ).toBe(200);
  expect(logs).toHaveLength(1);
  expect(JSON.parse(logs[0]).responseTime).toBeGreaterThan(1000);
  expect(JSON.parse(logs[0])).toMatchObject({
    method: "GET",
    url: "/api/settings/away",
  });
});

it("logs the error message and stack of an explicit 5xx response", async () => {
  updaterCheckError = new UpdateError(502, "Could not reach origin.");
  logs.length = 0;
  const response = await post("/api/version/check");
  expect(response.statusCode).toBe(502);
  expect(logs).toHaveLength(1);
  expect(JSON.parse(logs[0]).err).toMatchObject({
    message: "Could not reach origin.",
    stack: expect.stringContaining("Could not reach origin."),
  });
});

it("keeps claim keys and the review round for a retained run past seven days", async () => {
  const retained = run({
    id: "retained-loop",
    endedAt: NOW - 8 * 86_400_000,
    loop: { ...NEW_LOOP },
  });
  store.upsertRun(retained);
  const key = `fix:${retained.id}:0:1`;
  store.claimLine(key, {
    runId: retained.id,
    seatId: "flight-1",
    origin: "engine",
    text: "fix",
    at: 1,
  });
  await store.pruneHistory(NOW);
  expect(store.claimedKeys(retained.id)).toEqual({ [key]: 1 });
  expect((await get(`/api/runs/${retained.id}/loop`)).json().round).toBe(2);
});

it.each([false, true])(
  "logs the original caught exception with generic response: %s",
  async (generic) => {
    const error = generic
      ? new Error("original private failure")
      : new UpdateError(502, "Could not reach origin.");
    error.stack = "Error: original failure\n    at originalThrowSite (updater.ts:123:4)";
    updaterCheckError = error;
    logs.length = 0;
    const response = await post("/api/version/check");
    expect(response.statusCode).toBe(generic ? 500 : 502);
    expect(response.json().error).toBe(generic ? CHECK_FAILED : error.message);
    const completed = logs
      .map((line) => JSON.parse(line))
      .filter((line) => line.msg === "request completed");
    expect(completed).toHaveLength(1);
    expect(completed[0].err).toMatchObject({ message: error.message, stack: error.stack });
  },
);

it("builds without Fastify's request-logging deprecation warning", async () => {
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    const quiet = buildApp({
      config,
      store,
      bus,
      now: () => clock,
      configPath,
      crewReloader: stubReloader(),
      supervisor: stubSupervisor(),
      updater: stubUpdater(),
    });
    await quiet.ready();
    await quiet.close();
    // Fastify calls emitWarning(message, name, code).
    expect(warn.mock.calls.filter((call) => (call as unknown[])[2] === "FSTDEP023")).toEqual([]);
  } finally {
    warn.mockRestore();
  }
});

describe("operator token", () => {
  let guarded: FastifyInstance;

  beforeEach(async () => {
    withCrew();
    guarded = buildApp({
      config,
      store,
      bus,
      now: () => clock,
      configPath,
      crewReloader: stubReloader(),
      supervisor: stubSupervisor(),
      updater: stubUpdater(),
      operatorToken: "tok-1",
      controllerToken: "ctl-1",
      consumeBootstrapCapability: () => true,
    });
    await guarded.ready();
  });

  afterEach(async () => {
    await guarded.close();
  });

  const guardedPost = (url: string, headers: Record<string, string>, payload: object = {}) =>
    guarded.inject({ method: "POST", url, headers: { ...json, ...headers }, payload });

  it("refuses a mutating route without the operator token (401)", async () => {
    const pause = "/api/agents/shop-app-ta/pause";
    const bare = await guardedPost(pause, {});
    expect(bare.statusCode).toBe(401);
    expect(bare.json()).toEqual({ error: OPERATOR_TOKEN_REQUIRED });
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(false);
    expect((await guardedPost(pause, { [OPERATOR_HEADER]: "wrong" })).statusCode).toBe(401);
    expect((await guardedPost("/api/runs/nope/message", {})).statusCode).toBe(401);
    const away = await guardedPost("/api/settings/away", {}, { ...DEFAULT_AWAY, on: true });
    expect(away.statusCode).toBe(401);
    const read = await guarded.inject({ method: "GET", url: "/api/settings/away" });
    expect(read.json()).toEqual(DEFAULT_AWAY);
    const crewPause = await guardedPost(
      "/api/settings/crew-pause",
      {},
      { seats: "all", reason: "Save tokens" },
    );
    expect(crewPause.statusCode).toBe(401);
    expect(store.getSetting("crew.paused")).toBeNull();
  });

  it("accepts the controller's first seat message after the server starts", async () => {
    const response = await guardedPost(
      "/api/seats/guido-1/message",
      { [CONTROLLER_HEADER]: "ctl-1" },
      { text: "Check the restart." },
    );

    expect(response.statusCode, response.body).toBe(200);
  });

  it("keeps the controller token through a restart before its first seat message", async () => {
    const beforeRestart = controllerTokenForBoot(dir);
    const afterRestart = controllerTokenForBoot(dir);
    expect(afterRestart).toBe(beforeRestart);
    const restarted = buildApp({
      config,
      store,
      bus,
      now: () => clock,
      configPath,
      crewReloader: stubReloader(),
      supervisor: stubSupervisor(),
      updater: stubUpdater(),
      operatorToken: "tok-after-restart",
      controllerToken: afterRestart,
      consumeBootstrapCapability: () => true,
    });
    await restarted.ready();
    try {
      const response = await restarted.inject({
        method: "POST",
        url: "/api/seats/guido-1/message",
        headers: { ...json, [CONTROLLER_HEADER]: beforeRestart },
        payload: { text: "Check the restart." },
      });
      expect(response.statusCode, response.body).toBe(200);
    } finally {
      await restarted.close();
    }
  });

  it("refuses a seat message with an invalid controller token", async () => {
    const response = await guardedPost(
      "/api/seats/guido-1/message",
      { [CONTROLLER_HEADER]: "wrong" },
      { text: "Check the restart." },
    );

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: OPERATOR_TOKEN_REQUIRED });
  });

  it("requires the operator token for PR flow", async () => {
    for (const headers of [{}, { [OPERATOR_HEADER]: "wrong" }]) {
      const response = await guarded.inject({ method: "GET", url: "/api/prs/flow", headers });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: OPERATOR_TOKEN_REQUIRED });
    }
    expect(
      (
        await guarded.inject({
          method: "GET",
          url: "/api/prs/flow",
          headers: { [OPERATOR_HEADER]: "tok-1" },
        })
      ).statusCode,
    ).toBe(200);
  });

  it("protects the dependency chains read and validates repository scope", async () => {
    for (const headers of [{}, { [OPERATOR_HEADER]: "wrong" }]) {
      const response = await guarded.inject({ method: "GET", url: "/api/dependencies", headers });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: OPERATOR_TOKEN_REQUIRED });
    }
    const read = (url: string) =>
      guarded.inject({ method: "GET", url, headers: { [OPERATOR_HEADER]: "tok-1" } });
    expect((await read("/api/dependencies?repoId=unknown")).statusCode).toBe(404);
    expect((await read("/api/dependencies?repoId=")).statusCode).toBe(400);
    expect((await read("/api/dependencies?unexpected=yes")).statusCode).toBe(400);
    const response = await read("/api/dependencies?repoId=shop-app");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
    expect((await read("/api/dependencies")).json()).toEqual([]);
    expect(store.getSetting("dependency-waits:shop-app")).toBeNull();
  });

  describe("controller check route", () => {
    const calls: [string, string, string, string | undefined][] = [];
    const SHA7 = "abcdef1";
    let noWrites = false;
    let app: FastifyInstance;
    const key = { [OPERATOR_HEADER]: "tok-1" };
    const post = (headers: Record<string, string>, payload: object) =>
      app.inject({
        method: "POST",
        url: "/api/runs/cc/controller-check",
        headers: { ...json, ...headers },
        payload,
      });

    beforeEach(async () => {
      withCrew();
      calls.length = 0;
      noWrites = false;
      store.upsertRun(
        run({
          id: "cc",
          agentId: "guido-1",
          loop: {
            phase: "parked",
            reportedEvidenceId: 0,
            prNumber: 12,
            pushStartedAt: null,
            pushFor: null,
            unparkedAt: null,
            ciFails: 0,
            ciFailedSha: null,
            relayedSha: null,
            transient: 0,
            lastRefusal: null,
            epoch: 0,
            budgetExtra: 0,
            hold: {
              kind: "controller-check",
              reason: "check",
              ended: false,
              worktree: null,
              wake: false,
            },
            touches: null,
            cardFor: null,
          },
        }),
      );
      app = buildApp({
        config,
        store,
        bus,
        now: () => clock,
        configPath,
        supervisor: stubSupervisor(),
        operatorToken: "tok-1",
        get noLoopWrites() {
          return noWrites;
        },
        engine: {
          onOperatorMessage: async () => ({ lifted: false, reason: "not-parked" }),
          status: () => ({ on: true, note: null }),
          controllerCheck: async (id, verdict, sha, note) => {
            calls.push([id, verdict, sha, note]);
            return verdict === "pass" ? { lifted: true } : { lifted: false, reason: "head-moved" };
          },
        },
      });
      await app.ready();
    });
    afterEach(async () => {
      await app.close();
    });

    it("needs the operator token", async () => {
      expect((await post({}, { verdict: "pass", sha: SHA7 })).statusCode).toBe(401);
      expect(
        (await post({ [OPERATOR_HEADER]: "wrong" }, { verdict: "pass", sha: SHA7 })).statusCode,
      ).toBe(401);
      expect(calls).toEqual([]);
    });

    it("rejects a bad body", async () => {
      for (const payload of [
        {},
        { verdict: "pass" },
        { verdict: "pass", sha: "abc" },
        { verdict: "maybe", sha: SHA7 },
        { verdict: "pass", sha: SHA7, extra: 1 },
        { verdict: "fail", sha: SHA7 },
        { verdict: "fail", sha: SHA7, note: "  " },
        { verdict: "fail", sha: SHA7, note: 3 },
        { verdict: "fail", sha: SHA7, note: "x".repeat(COMMS_MESSAGE_MAX + 1) },
      ]) {
        expect((await post(key, payload)).statusCode, JSON.stringify(payload)).toBe(400);
      }
      expect(calls).toEqual([]);
    });

    it("records a verdict through the engine and names a refusal", async () => {
      const first = await post(key, { verdict: "pass", sha: SHA7 });
      expect(first.statusCode).toBe(200);
      const refused = await post(key, { verdict: "fail", sha: SHA7, note: "unreadable" });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain("head moved");
      expect(calls).toEqual([
        ["cc", "pass", SHA7, undefined],
        ["cc", "fail", SHA7, "unreadable"],
      ]);
    });

    it("answers 409 when loop writes are off, and for an engine that cannot record it", async () => {
      noWrites = true;
      expect((await post(key, { verdict: "pass", sha: SHA7 })).statusCode).toBe(409);
      expect(calls).toEqual([]);
      noWrites = false;
      const bare = buildApp({
        config,
        store,
        bus,
        now: () => clock,
        configPath,
        supervisor: stubSupervisor(),
        operatorToken: "tok-1",
        engine: {
          onOperatorMessage: async () => ({ lifted: false, reason: "not-parked" }),
          status: () => ({ on: true, note: null }),
        },
      });
      await bare.ready();
      const r = await bare.inject({
        method: "POST",
        url: "/api/runs/cc/controller-check",
        headers: { ...json, ...key },
        payload: { verdict: "pass", sha: SHA7 },
      });
      expect(r.statusCode).toBe(409);
      await bare.close();
    });

    it("a plain resume of the park is refused with the route to use", async () => {
      const r = await app.inject({
        method: "POST",
        url: "/api/runs/cc/resume",
        headers: { ...json, ...key },
        payload: {},
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toContain("controller-check");
    });
  });

  describe("uat route", () => {
    const calls: [string, string, string, string | undefined][] = [];
    const SHA = "abcdef1".padEnd(40, "0");
    let noWrites = false;
    let app: FastifyInstance;
    const key = { [OPERATOR_HEADER]: "tok-1" };
    const post = (headers: Record<string, string>, payload: object, pr = "12") =>
      app.inject({
        method: "POST",
        url: `/api/prs/shop-app/${pr}/uat`,
        headers: { ...json, ...headers },
        payload,
      });

    beforeEach(async () => {
      withCrew();
      calls.length = 0;
      noWrites = false;
      store.upsertRun(
        run({
          id: "ua",
          agentId: "guido-1",
          loop: {
            ...NEW_LOOP,
            phase: "parked",
            prNumber: 12,
            hold: {
              kind: "uat",
              reason: "waiting for your acceptance",
              ended: false,
              worktree: null,
              wake: false,
            },
            uat: { sha: SHA, from: "review", accepted: false },
          },
        }),
      );
      app = buildApp({
        config,
        store,
        bus,
        now: () => clock,
        configPath,
        supervisor: stubSupervisor(),
        operatorToken: "tok-1",
        get noLoopWrites() {
          return noWrites;
        },
        engine: {
          onOperatorMessage: async () => ({ lifted: false, reason: "not-parked" }),
          status: () => ({ on: true, note: null }),
          uat: async (id, verdict, sha, note) => {
            calls.push([id, verdict, sha, note]);
            return verdict === "accept"
              ? { lifted: true }
              : { lifted: false, reason: "head-moved" };
          },
        },
      });
      await app.ready();
    });
    afterEach(async () => {
      await app.close();
    });

    it("needs the operator token", async () => {
      expect((await post({}, { action: "accept", sha: SHA })).statusCode).toBe(401);
      expect(
        (await post({ [OPERATOR_HEADER]: "wrong" }, { action: "accept", sha: SHA })).statusCode,
      ).toBe(401);
      expect(calls).toEqual([]);
    });

    it("rejects a bad body", async () => {
      for (const payload of [
        {},
        { action: "maybe" },
        { action: "accept", extra: 1 },
        { action: "send_back" },
        { action: "send_back", note: "  " },
        { action: "send_back", note: "x".repeat(COMMS_MESSAGE_MAX + 1) },
      ]) {
        expect((await post(key, payload)).statusCode, JSON.stringify(payload)).toBe(400);
      }
      expect(calls).toEqual([]);
    });

    it("records a verdict for the waiting head and names a refusal", async () => {
      expect((await post(key, { action: "accept", sha: SHA })).statusCode).toBe(200);
      const refused = await post(key, { action: "send_back", sha: SHA, note: "unreadable" });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain("head moved");
      expect(calls).toEqual([
        ["ua", "accept", SHA, undefined],
        ["ua", "send_back", SHA, "unreadable"],
      ]);
    });

    it("refuses a stale displayed head before calling the engine", async () => {
      const result = await post(key, { action: "accept", sha: "b".repeat(40) });
      expect(result.statusCode).toBe(409);
      expect(result.json().error).toContain("head changed");
      expect(calls).toEqual([]);
      expect((await post(key, { action: "accept" })).statusCode).toBe(400);
    });

    it("answers 404 for a PR that is not waiting and 409 when loop writes are off", async () => {
      expect((await post(key, { action: "accept", sha: SHA }, "13")).statusCode).toBe(404);
      noWrites = true;
      expect((await post(key, { action: "accept", sha: SHA })).statusCode).toBe(409);
      expect(calls).toEqual([]);
    });

    it("a plain resume of the park is refused with the route to use", async () => {
      const r = await app.inject({
        method: "POST",
        url: "/api/runs/ua/resume",
        headers: { ...json, ...key },
        payload: {},
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toContain("/uat");
    });
  });

  describe("merge hold route", () => {
    const calls: unknown[][] = [];
    let noWrites = false;
    let on = true;
    let app: FastifyInstance;
    const key = { [OPERATOR_HEADER]: "tok-1" };
    const post = (headers: Record<string, string>, payload: object, id = "mh") =>
      app.inject({
        method: "POST",
        url: `/api/runs/${id}/merge-hold`,
        headers: { ...json, ...headers },
        payload,
      });

    beforeEach(async () => {
      withCrew();
      calls.length = 0;
      noWrites = false;
      on = true;
      store.upsertRun(
        run({ id: "mh", agentId: "guido-1", loop: { ...NEW_LOOP, phase: "ci", prNumber: 12 } }),
      );
      store.upsertRun(run({ id: "plain", agentId: "guido-1" }));
      app = buildApp({
        config,
        store,
        bus,
        now: () => clock,
        configPath,
        supervisor: stubSupervisor(),
        operatorToken: "tok-1",
        controllerToken: "ctl-1",
        get noLoopWrites() {
          return noWrites;
        },
        engine: {
          onOperatorMessage: async () => ({ lifted: false, reason: "not-parked" }),
          status: () => ({ on, note: null }),
          holdMerge: async (...a) => {
            calls.push(["hold", ...a]);
            return { ok: true };
          },
          releaseMergeHold: async (...a) => {
            calls.push(["release", ...a]);
            return { ok: false, text: "the run's merge is not held" };
          },
        },
      });
      await app.ready();
    });
    afterEach(async () => {
      await app.close();
    });

    it("needs the operator token", async () => {
      expect((await post({}, { action: "release" })).statusCode).toBe(401);
      expect(calls).toEqual([]);
    });

    it("rejects a bad body, an unknown run and a run without a loop", async () => {
      for (const payload of [
        {},
        { action: "hold" },
        { action: "hold", reason: "  " },
        { action: "x" },
      ])
        expect((await post(key, payload)).statusCode, JSON.stringify(payload)).toBe(400);
      expect((await post(key, { action: "release" }, "nope")).statusCode).toBe(404);
      expect((await post(key, { action: "release" }, "plain")).statusCode).toBe(404);
      expect(calls).toEqual([]);
    });

    it("refuses the controller's key on the PR hold route and on the operator's brief", async () => {
      const ctl = { ...json, "x-mc-controller": "ctl-1" };
      const held = await app.inject({
        method: "POST",
        url: "/api/prs/shop-app/12/merge-hold",
        headers: ctl,
        payload: { action: "hold", sha: "a".repeat(40), reason: "my check" },
      });
      expect(held.statusCode).toBe(403);
      expect(held.json().error).toContain("tell FLIGHT");
      const chose = await app.inject({
        method: "POST",
        url: "/api/attention/example/choice",
        headers: ctl,
        payload: {
          briefId: 1,
          sourceRevision: "a".repeat(64),
          optionId: "apply",
          requestId: "controller",
        },
      });
      expect(chose.statusCode).toBe(403);
      expect(chose.json().error).toContain("controller");
      expect(calls).toEqual([]);
    });

    it("refuses the controller's key: it neither holds nor releases a merge", async () => {
      const ctl = { "x-mc-controller": "ctl-1" };
      const held = await post(ctl, { action: "hold", reason: "my check" });
      expect(held.statusCode).toBe(403);
      expect(held.json().error).toContain("tell FLIGHT");
      expect((await post(ctl, { action: "release" })).statusCode).toBe(403);
      expect(calls).toEqual([]);
    });

    it("holds and releases as the operator, and names a refusal", async () => {
      expect((await post(key, { action: "hold", reason: "design vetoed" })).statusCode).toBe(200);
      const refused = await post(key, { action: "release" });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain("not held");
      expect(calls).toEqual([
        ["hold", "mh", "CAPCOM", "design vetoed"],
        ["release", "mh", "CAPCOM"],
      ]);
    });

    it("answers 409 when loop writes or the engine are off", async () => {
      noWrites = true;
      expect((await post(key, { action: "release" })).statusCode).toBe(409);
      noWrites = false;
      on = false;
      expect((await post(key, { action: "release" })).statusCode).toBe(409);
      expect(calls).toEqual([]);
    });
  });

  it("leaves GET routes and the guard check as they were", async () => {
    expect((await guarded.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    const check = await guardedPost(
      "/api/guard/check",
      {},
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: {} },
    );
    expect(check.statusCode).toBe(401);
    expect(check.json().error).not.toBe(OPERATOR_TOKEN_REQUIRED);
  });

  it("runs a mutating route with the operator token", async () => {
    const key = { [OPERATOR_HEADER]: "tok-1" };
    const paused = await guardedPost("/api/agents/shop-app-ta/pause", key);
    expect(paused.statusCode).toBe(200);
    expect(existsSync(join(stateDir, "PAUSE"))).toBe(true);
    const away = await guardedPost("/api/settings/away", key, { ...DEFAULT_AWAY, on: true });
    expect(away.statusCode).toBe(200);
    const read = await guarded.inject({ method: "GET", url: "/api/settings/away" });
    expect(read.json()).toMatchObject({ on: true });
  });

  it("hands the token to a same-origin page only", async () => {
    const boot = (headers: Record<string, string>) =>
      guarded.inject({ method: "GET", url: OPERATOR_BOOTSTRAP_PATH, headers });
    const ok = await boot({ "sec-fetch-site": "same-origin" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ token: "tok-1" });
    expect(ok.headers["cache-control"]).toBe("no-store");
    const bare = await boot({});
    expect(bare.statusCode).toBe(403);
    expect(bare.json()).toEqual({ error: BOOTSTRAP_REFUSED });
    expect((await boot({ "sec-fetch-site": "cross-site" })).statusCode).toBe(403);
    expect((await boot({ "sec-fetch-site": "same-site" })).statusCode).toBe(403);
    const fromAddress = (remoteAddress: string) =>
      guarded.inject({
        method: "GET",
        url: OPERATOR_BOOTSTRAP_PATH,
        headers: { "sec-fetch-site": "same-origin" },
        remoteAddress,
      });
    const remote = await fromAddress("10.0.0.5");
    expect(remote.statusCode).toBe(403);
    expect(remote.json()).toEqual({ error: BOOTSTRAP_REFUSED });
    expect((await fromAddress("::1")).statusCode).toBe(200);
    expect((await get(OPERATOR_BOOTSTRAP_PATH)).statusCode).toBe(404);
  });

  it("refuses the token to a caller that is a seat or started by one", async () => {
    const ports: Array<number | undefined> = [];
    let seat = true;
    const app = buildApp({
      config,
      store,
      bus,
      operatorToken: "tok-1",
      consumeBootstrapCapability: () => true,
      seatPeer: (port) => {
        ports.push(port);
        return seat;
      },
    });
    await app.ready();
    const ask = () =>
      app.inject({
        method: "GET",
        url: OPERATOR_BOOTSTRAP_PATH,
        headers: { "sec-fetch-site": "same-origin" },
        remoteAddress: "127.0.0.1",
      });
    const refused = await ask();
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: BOOTSTRAP_REFUSED });
    expect(refused.body).not.toContain("tok-1");
    expect(ports).toHaveLength(1);
    seat = false;
    expect((await ask()).json()).toEqual({ token: "tok-1" });
    await app.close();
  });

  it("refuses the token to a verified browser peer without the operator capability", async () => {
    const app = buildApp({
      config,
      store,
      bus,
      operatorToken: "tok-1",
      seatPeer: () => false,
      consumeBootstrapCapability: () => false,
    });
    const response = await app.inject({
      method: "GET",
      url: OPERATOR_BOOTSTRAP_PATH,
      headers: { "sec-fetch-site": "same-origin" },
      remoteAddress: "127.0.0.1",
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: BOOTSTRAP_REFUSED });
    expect(response.body).not.toContain("tok-1");
    await app.close();
  });

  it("serves the operator capability once", async () => {
    const capability = "operator-page-capability";
    let unused = true;
    const app = buildApp({
      config,
      store,
      bus,
      operatorToken: "tok-1",
      consumeBootstrapCapability: (given) => {
        if (!unused || given !== capability) return false;
        unused = false;
        return true;
      },
    });
    const headers = {
      "sec-fetch-site": "same-origin",
      [OPERATOR_BOOTSTRAP_CAPABILITY_HEADER]: capability,
    };
    expect(
      (await app.inject({ method: "GET", url: OPERATOR_BOOTSTRAP_PATH, headers })).json(),
    ).toEqual({ token: "tok-1" });
    expect(
      (await app.inject({ method: "GET", url: OPERATOR_BOOTSTRAP_PATH, headers })).statusCode,
    ).toBe(403);
    await app.close();
  });

  describe("sign-in tab", () => {
    const post = (
      app: FastifyInstance,
      headers: Record<string, string> = { "sec-fetch-site": "same-origin" },
      remoteAddress = "127.0.0.1",
    ) =>
      app.inject({
        method: "POST",
        url: OPERATOR_SIGN_IN_TAB_PATH,
        headers: { ...json, ...headers },
        payload: {},
        remoteAddress,
      });

    it("opens one tab for a signed-out same-origin loopback page that holds no token", async () => {
      const openSignInTab = vi.fn(() => true);
      const app = buildApp({ config, store, bus, operatorToken: "tok-1", openSignInTab });
      const response = await post(app);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ opened: true });
      expect(response.body).not.toContain("tok-1");
      expect(openSignInTab).toHaveBeenCalledOnce();
      await app.close();
    });

    it("says nothing was opened when the hub declines (too soon, preview)", async () => {
      const app = buildApp({
        config,
        store,
        bus,
        operatorToken: "tok-1",
        openSignInTab: () => false,
      });
      expect((await post(app)).json()).toEqual({ opened: false });
      await app.close();
    });

    it("refuses a cross-site request, a remote peer, the HUD renderer and a seat", async () => {
      const openSignInTab = vi.fn(() => true);
      const app = buildApp({
        config,
        store,
        bus,
        operatorToken: "tok-1",
        openSignInTab,
        seatPeer: () => false,
      });
      expect((await post(app, { "sec-fetch-site": "cross-site" })).statusCode).toBe(403);
      expect((await post(app, {})).statusCode).toBe(403);
      expect((await post(app, { "sec-fetch-site": "same-origin" }, "10.0.0.5")).statusCode).toBe(
        403,
      );
      expect(
        (await post(app, { "sec-fetch-site": "same-origin", [HUD_RENDERER_HEADER]: "1" }))
          .statusCode,
      ).toBe(403);
      const seatApp = buildApp({
        config,
        store,
        bus,
        operatorToken: "tok-1",
        openSignInTab,
        seatPeer: () => true,
      });
      const seat = await post(seatApp);
      await seatApp.close();
      expect(seat.statusCode).toBe(403);
      expect(openSignInTab).not.toHaveBeenCalled();
      await app.close();
    });
  });

  it("refuses the token when no browser verifier is configured", async () => {
    const app = buildApp({ config, store, bus, operatorToken: "tok-1" });
    const response = await app.inject({
      method: "GET",
      url: OPERATOR_BOOTSTRAP_PATH,
      headers: { "sec-fetch-site": "same-origin" },
      remoteAddress: "127.0.0.1",
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: BOOTSTRAP_REFUSED });
    expect(response.body).not.toContain("tok-1");
    await app.close();
  });

  it("refuses the token to the HUD screenshot browser, whatever spelling of the path it uses", async () => {
    for (const url of [OPERATOR_BOOTSTRAP_PATH, "/api/operator/%62ootstrap"]) {
      const shot = await guarded.inject({
        method: "GET",
        url,
        headers: { "sec-fetch-site": "same-origin", [HUD_RENDERER_HEADER]: "1" },
      });
      expect(shot.statusCode).toBe(403);
      expect(shot.body).not.toContain("tok-1");
    }
  });
});

describe("POST /api/flight/runaway/lift", () => {
  it("refuses a body with fields", async () => {
    store.setSetting(FLIGHT_RUNAWAY_SETTING, JSON.stringify({ at: 1, reason: "a loop" }));
    const res = await post("/api/flight/runaway/lift", json, { extra: 1 });
    expect(res.statusCode).toBe(400);
    expect(store.getSetting(FLIGHT_RUNAWAY_SETTING)).not.toBeNull();
  });

  it("answers 409 when the breaker is not tripped", async () => {
    const res = await post("/api/flight/runaway/lift");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: RUNAWAY_NOT_TRIPPED });
  });

  it("dismissing the breaker's flag lifts the breaker", async () => {
    store.setSetting(FLIGHT_RUNAWAY_SETTING, JSON.stringify({ at: 1, reason: "a loop" }));
    store.raiseNote({
      key: FLIGHT_RUNAWAY_NOTE_KEY,
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: null,
      text: "tripped",
      at: 1,
    });
    const res = await post(`/api/attention/note:${FLIGHT_RUNAWAY_NOTE_KEY}/dismiss`);
    expect(res.statusCode).toBe(200);
    expect(store.getSetting(FLIGHT_RUNAWAY_SETTING)).toBeNull();
    expect(store.notes().some((n) => n.key === FLIGHT_RUNAWAY_NOTE_KEY)).toBe(false);
    expect(store.flightDecisions(0, 10)).toMatchObject([
      { kind: "hub", decision: RUNAWAY_LIFTED_DECISION },
    ]);
  });

  it("lifts a tripped breaker, clears its flag and logs the lift", async () => {
    store.setSetting(FLIGHT_RUNAWAY_SETTING, JSON.stringify({ at: 1, reason: "a loop" }));
    store.raiseNote({
      key: FLIGHT_RUNAWAY_NOTE_KEY,
      kind: "flag",
      runId: null,
      seatId: null,
      repoId: null,
      text: "tripped",
      at: 1,
    });
    const res = await post("/api/flight/runaway/lift");
    expect(res.statusCode).toBe(200);
    expect(store.getSetting(FLIGHT_RUNAWAY_SETTING)).toBeNull();
    expect(store.notes().some((n) => n.key === FLIGHT_RUNAWAY_NOTE_KEY)).toBe(false);
    expect(store.flightDecisions(0, 10)).toMatchObject([
      { kind: "hub", decision: RUNAWAY_LIFTED_DECISION },
    ]);
  });
});

describe("FLIGHT ledger views", () => {
  it("returns empty views without a FLIGHT session", async () => {
    expect((await get("/api/flight/ledger")).json()).toEqual({
      session: null,
      entries: [],
      more: false,
      nextOffset: null,
    });
    expect((await get("/api/flight/summary")).json()).toMatchObject({
      session: null,
      headline: "",
      now: [],
      next: [],
      incoming: 0,
      watching: { top: [] },
    });
  });

  it("orders now by priority then age, orders next by due time, and caps each list at five", async () => {
    withCrew();
    config.crew?.sessions[0]?.seats.push({
      id: "flight-1",
      role: "FLIGHT",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    const entry = (key: string, over: Partial<FlightLedgerEntry> = {}): FlightLedgerEntry => ({
      key,
      kind: "work",
      title: key,
      status: "active",
      next: null,
      owner: null,
      waitsOn: null,
      due: null,
      refs: [],
      priority: null,
      createdAt: 0,
      updatedAt: NOW,
      outcome: null,
      basis: "ticket",
      ...over,
    });
    const put = (e: FlightLedgerEntry) => store.putFlightLedgerEntry("s1", e, 0);
    for (const [priority, createdAt] of [
      ["P2", 1],
      [null, 0],
      ["P0", 5],
      ["P0", 2],
      ["P1", 3],
      ["P2", 4],
      ["P2", 6],
    ] as const) {
      put(entry(`w${createdAt}`, { priority, createdAt }));
    }
    for (const due of [60, 10, 50, 20, 40, 30]) put(entry(`c${due}`, { kind: "commitment", due }));
    for (let n = 0; n < 7; n++)
      put(entry(`watch${n}`, { kind: "watch", status: n === 6 ? "blocked" : "active" }));
    put(entry("watch-done", { kind: "watch", status: "done" }));
    put(entry("incoming", { kind: "incoming" }));
    put(entry("incoming-done", { kind: "incoming", status: "done" }));
    put(entry("waiting-work", { status: "waiting", priority: "P0" }));
    store.setFlightBriefSection({
      sessionId: "s1",
      section: FLIGHT_HEADLINE,
      text: "H",
      updatedAt: NOW,
      updatedBy: "flight-1",
    });
    const summary = (await get("/api/flight/summary")).json<FlightSummaryView>();
    expect(summary.session).toBe("s1");
    expect(summary.headline).toBe("H");
    expect(summary.now.map((e) => e.key)).toEqual(["w2", "w5", "w3", "w1", "w4"]);
    expect(summary.next.map((e) => e.due)).toEqual([10, 20, 30, 40, 50]);
    expect(summary.done.map((e) => e.key)).toEqual(["watch-done"]);
    expect(summary.watching.top).toHaveLength(5);
    expect(summary.watching.top[0]?.key).toBe("watch6");
    expect(summary.watching.counts).toEqual({
      active: 6,
      waiting: 0,
      blocked: 1,
      done: 1,
      dropped: 0,
    });
    expect(summary.incoming).toBe(1);
    expect((await get("/api/flight/ledger")).json().entries).toHaveLength(22);
    const first = (await get("/api/flight/ledger?limit=2")).json();
    expect(first.entries.map((e: FlightLedgerEntry) => e.key)).toEqual(["waiting-work", "w2"]);
    expect(first).toMatchObject({ more: true, nextOffset: 2 });
    expect(
      (await get(`/api/flight/ledger?limit=2&offset=${first.nextOffset}`))
        .json()
        .entries.map((e: FlightLedgerEntry) => e.key),
    ).toEqual(["w5", "w3"]);
    expect((await get("/api/flight/ledger?status=all")).json().entries).toHaveLength(24);
    expect((await get("/api/flight/ledger?kind=watch&status=done")).json().entries[0]?.key).toBe(
      "watch-done",
    );
    for (const query of [`limit=${FLIGHT_LIST_MAX + 1}`, "offset=-1", "offset=nope", "status=bad"])
      expect((await get(`/api/flight/ledger?${query}`)).statusCode).toBe(400);
  });
});

describe("overview", () => {
  it("answers when the stored needs history is unreadable", async () => {
    store.setSetting("overview:needs", "{not json");
    const res = await get("/api/overview");
    expect(res.statusCode).toBe(200);
    expect(res.json().kpis).toBeDefined();
  });

  it("limits the All pipeline to repos with crew sessions", async () => {
    for (const repoId of ["shop-app", "site-builder"])
      store.upsertRun(run({ id: repoId, repoId, ticket: `${repoId}#1`, loop: { ...NEW_LOOP } }));
    expect((await get("/api/overview")).json().kpis.inFlight.count).toBe(0);
    withCrew();
    const result = (await get("/api/overview")).json();
    expect(result.kpis.inFlight.count).toBe(1);
    expect(
      result.pipeline
        .flatMap((p: { cards: { repoId: string }[] }) => p.cards)
        .map((c: { repoId: string }) => c.repoId),
    ).toEqual(["shop-app"]);
  });

  it("shares crew across crew, attention and Overview, expiring at the next two-second bucket", async () => {
    const reads = vi.spyOn(store, "offSeatRuns");
    clock = Math.floor(clock / 2_000) * 2_000;
    await get("/api/crew");
    expect(reads).toHaveBeenCalledTimes(1);
    await get("/api/attention");
    await get("/api/overview");
    expect(reads).toHaveBeenCalledTimes(1);
    clock += 1_999;
    bus.emit("machine");
    await get("/api/crew");
    expect(reads).toHaveBeenCalledTimes(1);
    clock++;
    await get("/api/crew");
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRestore();
  });

  it("keeps the crew view memo on agents while the store is unchanged", async () => {
    const reads = vi.spyOn(store, "offSeatRuns");
    await get("/api/crew");
    bus.emit("agents");
    await get("/api/overview");
    await get("/api/crew");
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockRestore();
  });

  it.each(["boards", "escalations", "health", "settings", "config", "guard"] as const)(
    "invalidates shared crew on %s",
    async (topic) => {
      const reads = vi.spyOn(store, "offSeatRuns");
      await get("/api/crew");
      bus.emit(topic);
      await get("/api/overview");
      await get("/api/crew");
      expect(reads).toHaveBeenCalledTimes(2);
      reads.mockRestore();
    },
  );

  it.each(["limits", "machine", "attention", "flight"] as const)(
    "keeps shared crew for the unrelated %s topic",
    async (topic) => {
      const reads = vi.spyOn(store, "readVersion");
      await get("/api/crew");
      const initial = reads.mock.calls.length;
      bus.emit(topic);
      await get("/api/crew");
      expect(reads).toHaveBeenCalledTimes(initial);
      reads.mockRestore();
    },
  );

  it("rebuilds shared crew when the configured selection changes", async () => {
    await get("/api/crew");
    withCrew();
    bus.emit("config");
    expect((await get("/api/crew")).json<Crew>().rows.some((row) => row.id === "guido-1")).toBe(
      true,
    );
  });

  it("reconciles notifications again only when the store changed or a minute passed", async () => {
    await new Promise((r) => setTimeout(r, 1_100)); // the reconcile armed at ready
    vi.useFakeTimers();
    const reads = vi.spyOn(LocalNotifications.prototype, "reconcile");
    try {
      store.setSetting("notifications-test", "0");
      bus.emit("attention");
      await vi.advanceTimersByTimeAsync(1_000);
      const first = reads.mock.calls.length;
      expect(first).toBeGreaterThan(0);
      clock += 5_000;
      bus.emit("attention");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads).toHaveBeenCalledTimes(first);
      store.setSetting("notifications-test", "1");
      bus.emit("attention");
      await vi.advanceTimersByTimeAsync(1_000);
      const written = reads.mock.calls.length;
      expect(written).toBeGreaterThan(first);
      clock += 61_000;
      bus.emit("attention");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads.mock.calls.length).toBeGreaterThan(written);
    } finally {
      reads.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retries a skipped notification look when the minute is up, with no new event", async () => {
    await new Promise((r) => setTimeout(r, 1_100)); // the reconcile armed at ready
    vi.useFakeTimers();
    const reads = vi.spyOn(LocalNotifications.prototype, "reconcile");
    try {
      store.setSetting("notifications-test", "0");
      bus.emit("attention");
      await vi.advanceTimersByTimeAsync(1_000);
      const first = reads.mock.calls.length;
      expect(first).toBeGreaterThan(0);
      clock += 30_000;
      bus.emit("attention");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads).toHaveBeenCalledTimes(first);
      for (let s = 0; s < 120; s++) {
        clock += 1_000;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(reads.mock.calls.length).toBeGreaterThan(first);
    } finally {
      reads.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shares attention for two seconds and invalidates on non-machine topics", async () => {
    const reads = vi.spyOn(store, "acks");
    await get("/api/overview");
    const initial = reads.mock.calls.length;
    expect(initial).toBeGreaterThan(0);
    clock += 1_999;
    await get("/api/attention");
    bus.emit("machine");
    await get("/api/overview");
    expect(reads).toHaveBeenCalledTimes(initial);
    clock++;
    await get("/api/overview");
    expect(reads).toHaveBeenCalledTimes(initial + 1);
    bus.emit("boards");
    await get("/api/overview");
    expect(reads).toHaveBeenCalledTimes(initial + 2);
    reads.mockRestore();
  });

  it("serves live figures and validates the selected session", async () => {
    withCrew();
    store.raiseNote({
      key: "overview-question",
      kind: "question",
      runId: null,
      seatId: "guido-1",
      repoId: "shop-app",
      text: "Choose",
      at: NOW - 2 * HOUR,
    });
    const first = await get("/api/overview?session=s1");
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      at: NOW,
      kpis: { needsYou: { count: 1, overHour: 1 } },
    });
    expect((await get("/api/overview?session=missing")).statusCode).toBe(404);
    expect((await get("/api/overview")).statusCode).toBe(200);
  });

  it("serves the registry's server figures for the session filter and 404s an unknown session", async () => {
    withCrew();
    const all = await get("/api/metrics");
    expect(all.statusCode).toBe(200);
    expect(all.json()).toEqual({
      at: NOW,
      inProgress: { count: 0, oldestAt: null },
      merged: { count: 0, loops: 0 },
      cycleTime: { p50Ms: null, p85Ms: null, n: 0, excluded: 0 },
      cost: { usd: null },
    });
    expect((await get("/api/metrics?session=s1")).statusCode).toBe(200);
    expect((await get("/api/metrics?session=missing")).statusCode).toBe(404);
  });
});

it("bounds tag text in attention and reads the whole message on open", async () => {
  withCrew();
  config.crew?.sessions[0]?.seats.push({
    id: "flight-1",
    role: "FLIGHT",
    accountId: "claude-main",
    model: "opus",
    area: [],
  });
  const text = `@CAPCOM ${"x".repeat(1000)}?`;
  store.addComms({ at: NOW, from: "flight-1", to: "CAPCOM", ticket: null, text });
  const items = (await get("/api/attention")).json<AttentionItem[]>();
  const tag = items.find((i) => i.kind === "tag");
  expect(tag).toBeDefined();
  expect(tag?.text.length).toBeLessThanOrEqual(170);
  const full = await get(`/api/attention/${encodeURIComponent(tag?.key ?? "")}`);
  expect(full.statusCode).toBe(200);
  expect(full.json().text).toBe(text);
  expect((await get("/api/attention/unknown")).statusCode).toBe(404);
});
it("labels the test lock route's holder and waiting entries", async () => {
  const state = {
    holder: { runId: "h", seatId: "a", command: "make check", since: NOW },
    waiting: [{ runId: "w", seatId: "b", command: "make verify", since: NOW }],
  };
  const a = buildApp({ config, store, bus, now: () => NOW, lock: { state: () => state } as never });
  try {
    const view = (await a.inject("/api/test-lock")).json();
    expect(view.holder.label).toBe("make check");
    expect(view.waiting[0].label).toBe("make verify");
  } finally {
    await a.close();
  }
});

it("starts, lists and closes an operator-only PR preview", async () => {
  withCrew();
  store.replacePullRequests(
    "shop-app",
    [
      {
        repoId: "shop-app",
        number: 41,
        title: "Preview me",
        url: "https://example.test/pr/41",
        branch: "feature/41",
        ticket: null,
        state: "open",
        isDraft: false,
        review: null,
        ci: null,
        createdAt: NOW,
        updatedAt: NOW,
        mergedAt: null,
        headSha: null,
        mergeable: null,
      },
    ],
    NOW,
  );
  store.replacePullRequests(
    "site-builder",
    store.pullRequests("shop-app").map((pr) => ({ ...pr, repoId: "site-builder" })),
    NOW,
  );
  const [openPr] = store.pullRequests("shop-app");
  if (!openPr) throw new Error("preview fixture is missing its open PR");
  store.replacePullRequests(
    "shop-app",
    [
      ...store.pullRequests("shop-app"),
      {
        ...openPr,
        number: 42,
        branch: "closed/42",
        state: "closed",
      },
    ],
    NOW,
  );
  const heldPreviews = new PreviewManager({
    trusted: async () => true,
    exists: () => false,
    capacity: () => ({ blocked: true, reason: "memory free is 8.0%" }),
    start: async () => ({ stop: () => {} }),
    remove: async () => {},
  });
  const heldApp = buildApp({
    config,
    store,
    bus,
    previews: heldPreviews,
    previewRepoId: "shop-app",
    operatorToken: "preview-token",
  });
  try {
    const held = await heldApp.inject({
      method: "POST",
      url: "/api/previews",
      headers: { [OPERATOR_HEADER]: "preview-token", ...json },
      payload: { pr: 41 },
    });
    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({ code: "capacity" });
  } finally {
    await heldApp.close();
  }
  const stop = vi.fn();
  let activityToken = "";
  const previews = new PreviewManager({
    trusted: async () => true,
    exists: () => false,
    capacity: () => ({ blocked: false, reason: null }),
    start: async ({ token }) => {
      activityToken = token;
      return { stop, dbPath: join(dir, "preview.sqlite") };
    },
    remove: async () => {},
  });
  const a = buildApp({
    config,
    store,
    bus,
    previews,
    previewRepoId: "shop-app",
    operatorToken: "preview-token",
  });
  try {
    expect((await a.inject("/api/previews")).statusCode).toBe(401);
    expect(
      (await a.inject({ method: "POST", url: "/api/previews", headers: json, payload: { pr: 41 } }))
        .statusCode,
    ).toBe(401);
    const headers = { [OPERATOR_HEADER]: "preview-token", ...json };
    expect(
      (await a.inject({ method: "POST", url: "/api/previews", headers, payload: { pr: 42 } }))
        .statusCode,
    ).toBe(404);
    expect(
      (await a.inject({ method: "POST", url: "/api/previews", headers, payload: { pr: 999 } }))
        .statusCode,
    ).toBe(404);
    // No preview manager (a preview hub), or no crew checkout for the repo: the start route would
    // answer 409, so the row must say false.
    const noManager = buildApp({ config, store, bus, previewRepoId: "shop-app" });
    try {
      expect((await noManager.inject("/api/repos/shop-app/prs/41")).json()).toMatchObject({
        previewable: false,
      });
    } finally {
      await noManager.close();
    }
    const crew = config.crew;
    if (!crew) throw new Error("crew missing");
    const noCheckout = buildApp({
      config: { ...config, crew: { ...crew, sessions: [] } },
      store,
      bus,
      previews,
      previewRepoId: "shop-app",
    });
    try {
      expect((await noCheckout.inject("/api/repos/shop-app/prs/41")).json()).toMatchObject({
        previewable: false,
      });
    } finally {
      await noCheckout.close();
    }
    // A repo with preview support: an open PR can start one, a closed PR cannot. Another repo cannot.
    const rowOf = async (repoId: string, number: number, query = "") =>
      (await a.inject(`/api/repos/${repoId}/prs${query}`))
        .json()
        .find((pr: { number: number }) => pr.number === number);
    for (const query of ["?all=1", "?all=1&shape=summary", "?all=1&detail=1"]) {
      expect(await rowOf("shop-app", 41, query)).toMatchObject({
        previewable: true,
        preview: null,
      });
      expect(await rowOf("shop-app", 42, query)).toMatchObject({ previewable: false });
      expect(await rowOf("site-builder", 41, query)).toMatchObject({
        previewable: false,
        preview: null,
      });
    }
    expect((await a.inject("/api/repos/shop-app/prs/41")).json()).toMatchObject({
      previewable: true,
      preview: null,
    });
    expect((await a.inject("/api/repos/site-builder/prs/41")).json()).toMatchObject({
      previewable: false,
    });
    const started = await a.inject({
      method: "POST",
      url: "/api/previews",
      headers,
      payload: { pr: 41 },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().url).toBe("http://127.0.0.1:7431");
    expect(await rowOf("shop-app", 41)).toMatchObject({
      previewable: true,
      preview: { port: 7431 },
    });
    expect(
      (await a.inject("/api/repos/shop-app/prs"))
        .json()
        .find((pr: { number: number }) => pr.number === 41),
    ).toMatchObject({
      number: 41,
      preview: { url: "http://127.0.0.1:7431", port: 7431 },
    });
    expect((await a.inject({ method: "GET", url: "/api/previews", headers })).json()).toHaveLength(
      1,
    );
    expect(
      (
        await a.inject({
          method: "POST",
          url: "/api/previews/41/activity",
          headers: { [PREVIEW_ACTIVITY_HEADER]: activityToken },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await a.inject({
          method: "POST",
          url: "/api/previews/41/activity",
          headers: { [PREVIEW_ACTIVITY_HEADER]: "wrong" },
        })
      ).statusCode,
    ).toBe(404);
    expect((await a.inject({ method: "DELETE", url: "/api/previews/41" })).statusCode).toBe(401);
    expect(
      (
        await a.inject({
          method: "DELETE",
          url: "/api/previews/41",
          headers: { [OPERATOR_HEADER]: "preview-token" },
        })
      ).statusCode,
    ).toBe(204);
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    await a.close();
  }
});

it("reports ordinary child-preview requests to the parent activity callback", async () => {
  const previewActivity = vi.fn();
  const a = buildApp({ config, store, bus, previewActivity });
  try {
    expect((await a.inject("/api/health")).statusCode).toBe(200);
    expect(previewActivity).toHaveBeenCalledOnce();
  } finally {
    await a.close();
  }
});

describe("lighter reads and compressed responses", () => {
  const prRow = (number: number, title: string): PullRequestView => ({
    repoId: "shop-app",
    number,
    title,
    url: `https://github.com/o/shop-app/pull/${number}`,
    branch: `fix/${number}`,
    ticket: null,
    state: "open",
    isDraft: false,
    review: null,
    ci: null,
    createdAt: NOW,
    updatedAt: NOW,
    mergedAt: null,
    headSha: null,
    mergeable: null,
  });

  it("GET /api/crew rows carry neither attemptUsage nor toolStarts, and keep minuteTokens", async () => {
    store.upsertRun(run({ id: "a", startedAt: NOW - 30 * 60e3 }));
    store.setDigest(
      "a",
      digest({
        attemptUsage: [{ id: "m1", at: NOW, tokens: 5 }],
        toolStarts: [NOW],
        minuteTokens: [[NOW, 5]],
      }),
    );
    const row = ((await get("/api/crew")).json() as Crew).rows[0];
    expect(row?.digest).toBeDefined();
    expect(row?.digest).not.toHaveProperty("attemptUsage");
    expect(row?.digest).not.toHaveProperty("toolStarts");
    expect(row?.digest?.minuteTokens).toEqual([[NOW, 5]]);
  });

  describe("GET /api/repos/:repoId/prs/titles", () => {
    it("gives the stored PRs' numbers and titles in number order", async () => {
      store.upsertPullRequests("shop-app", [prRow(4, "four"), prRow(9, "nine")], NOW);
      const res = await get("/api/repos/shop-app/prs/titles?numbers=9,4,77");
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        { number: 4, title: "four" },
        { number: 9, title: "nine" },
      ]);
    });

    it("answers 400 for no numbers, 0, a non-number or more than 50", async () => {
      const error = { error: "numbers must be 1 to 50 PR numbers, comma-separated" };
      const fifty1 = Array.from({ length: 51 }, (_, i) => i + 1).join(",");
      for (const q of ["", "?numbers=", "?numbers=0", "?numbers=4,x", `?numbers=${fifty1}`]) {
        const res = await get(`/api/repos/shop-app/prs/titles${q}`);
        expect(res.statusCode, q).toBe(400);
        expect(res.json(), q).toEqual(error);
      }
    });

    it("answers 404 for an unknown repo", async () => {
      const res = await get("/api/repos/nope/prs/titles?numbers=4");
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "unknown repo" });
    });
  });

  it("GET /api/notifications/events?after= gives the events after that id, all of them for an unknown id", async () => {
    const first = (await post("/api/notifications/test")).json() as { id: string };
    const second = (await post("/api/notifications/test")).json() as { id: string };
    const ids = async (q: string) =>
      ((await get(`/api/notifications/events${q}`)).json() as { id: string }[]).map((e) => e.id);
    expect(await ids("")).toEqual([first.id, second.id]);
    expect(await ids(`?after=${first.id}`)).toEqual([second.id]);
    expect(await ids("?after=unknown")).toEqual([first.id, second.id]);
    const long = await get(`/api/notifications/events?after=${"x".repeat(101)}`);
    expect(long.statusCode).toBe(400);
    expect(long.json()).toEqual({ error: "after must be a notification id" });
  });

  it("GET /api/away/digest?meta=1 gives only active and startedAt", async () => {
    expect(Object.keys((await get("/api/away/digest?meta=1")).json())).toEqual(["active"]);
    store.setSetting(AWAY_STARTED_SETTING, String(NOW));
    expect((await get("/api/away/digest?meta=1")).json()).toEqual({
      active: false,
      startedAt: NOW,
    });
    const bad = await get("/api/away/digest?meta=2");
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: "meta must be 1" });
  });

  describe("compression", () => {
    const encoded = (accept?: string) =>
      app.inject({
        method: "GET",
        url: "/api/repos/shop-app/prs",
        headers: accept === undefined ? {} : { "accept-encoding": accept },
      });

    beforeEach(() => {
      store.upsertPullRequests(
        "shop-app",
        Array.from({ length: 60 }, (_, i) => prRow(i + 1, `A pull request titled ${i + 1}`)),
        NOW,
      );
    });

    it("answers brotli, then gzip, and says the body varies on the request", async () => {
      const br = await encoded("gzip, deflate, br");
      expect(br.headers["content-encoding"]).toBe("br");
      expect(String(br.headers.vary)).toContain("accept-encoding");
      expect(JSON.parse(brotliDecompressSync(br.rawPayload).toString())).toHaveLength(60);
      const gz = await encoded("gzip");
      expect(gz.headers["content-encoding"]).toBe("gzip");
      expect(JSON.parse(gunzipSync(gz.rawPayload).toString())).toHaveLength(60);
    });

    it("sends plain when the client names no encoding, and leaves small bodies alone", async () => {
      const plain = await encoded();
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(JSON.parse(plain.body)).toHaveLength(60);
      const health = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { "accept-encoding": "br" },
      });
      expect(health.headers["content-encoding"]).toBeUndefined();
    });
  });
});

describe("request log redaction", () => {
  it("hides every request header that carries a credential or an actor identity", async () => {
    const out: string[] = [];
    const a = buildApp({
      config,
      store,
      bus,
      logger: { stream: { write: (s: string) => void out.push(s) } },
    });
    await a.ready();
    const names = [
      "authorization",
      "proxy-authorization",
      "cookie",
      OPERATOR_HEADER,
      CONTROLLER_HEADER,
      FLIGHT_OPERATOR_ACTOR_HEADER,
      PREVIEW_ACTIVITY_HEADER,
      "x-api-key",
    ];
    const headers = Object.fromEntries(names.map((n) => [n, `secret-${n}`]));
    a.log.info({ req: { headers }, headers }, "request");
    await a.close();
    const line = out.join("");
    for (const n of names) expect(line).not.toContain(`secret-${n}`);
  });
});
