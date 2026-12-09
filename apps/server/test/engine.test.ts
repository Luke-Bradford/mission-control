import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AWAY_BUG_VERIFIED,
  AWAY_SETTING,
  type AwayDiff,
  answeredLineText,
  answerLineKey,
  asideEventText,
  asideInCiEventText,
  awayBugDecisionAbout,
  type BoardItem,
  CI_EXCERPT_MAX,
  type CiStuckStep,
  CODEX_REVIEW_TOKEN_BUDGET,
  COMMS_MESSAGE_MAX,
  COMMS_TEXT_MAX,
  CONTROLLER_CHECK_HEADING,
  CONTROLLER_CHECK_PARK,
  ciStuckKey,
  ciStuckNoteKey,
  cleanupBranchNoteKey,
  closedIssueText,
  conflictKey,
  controllerCheckFailText,
  controllerCheckParkText,
  DEFAULT_AWAY,
  DEFAULT_PROFILES,
  DEFAULT_REPO_RULES,
  deletedLocalText,
  deletedRemoteText,
  ENGINE_TICK_MS,
  EVIDENCE_REMIND_MS,
  EVIDENCE_RULING_PREFIX,
  FINDING_FIX_MAX,
  FIX_TEXT_MAX,
  fixSentText,
  globMatches,
  hardRulesBySettingKey,
  hardRulesFlagKey,
  hardRulesUnsetNoteKey,
  hardRulesUnsetText,
  leaveSeat,
  leftOpenText,
  localNotDeletedText,
  MC_PR_UNCLOSED,
  MC_PUSH_FAILED,
  MC_PUSH_MERGE,
  MC_PUSH_NO_COMMIT,
  MC_PUSH_ROOT,
  MC_RUN_ENDED,
  MC_SYNC_DIRTY,
  MC_SYNC_NOT_WORKING,
  MC_SYNC_OFF,
  MC_SYNC_UP_TO_DATE,
  MERGE_HOLD_PARK,
  MINOR_POSTED,
  mergedMainText,
  mergedText,
  mergeStepFailedText,
  messageLineKey,
  minorNotPostedText,
  NEW_LOOP,
  NO_CI_AFTER_MS,
  originMovedText,
  type PrCheck,
  type Profile,
  type PullRequestView,
  parkedEventText,
  parkHold,
  pauseWithout,
  prNamedRefText,
  prNotifyText,
  loopOf as profileLoopOf,
  prSecretText,
  pushChecksText,
  pushHoldText,
  pushReferenceText,
  pushSecretText,
  REFUSAL_TRIES,
  RELAY_ATTACH_STUCK_MS,
  REVIEW_STATUS_BLOCKED,
  REVIEW_STATUS_PASSED,
  REVIEW_STATUS_PASSED_NOT_INSTALLED,
  REVIEW_STATUS_QUEUED,
  REVIEW_STATUS_RUNNING,
  REVIEW_STATUS_WAIVED,
  REVIEW_TOKEN_BUDGET,
  type ReviewCheck,
  type ReviewFinding,
  type ReviewRow,
  type Run,
  type RunLoop,
  readyHardRuleNoteKey,
  readyHardRuleText,
  readyMarkedText,
  readyRuledText,
  readyText,
  reviewBudgetFailure,
  reviewCarriedText,
  reviewDroppedText,
  reviewFailedText,
  reviewQueuedText,
  reviewStartedText,
  type SeatSessionRow,
  SYNC_MAIN_GAP_MS,
  seatDef,
  syncFailedText,
  syncMergedText,
  syncTooSoonText,
  type TicketView,
  UAT_PARK,
  uatParkText,
  uatSendBackText,
  wakeFailedText,
  wakeStuckKey,
  wakeStuckText,
  wokenEventText,
  writerSyncConflictText,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeBus } from "../src/bus.ts";
import { writeCrewPause } from "../src/config/crew-pause.ts";
import type { CcConfig, CrewSeatConfig } from "../src/config.ts";
import { asideWakeDue, wakeDueAsideRun } from "../src/engine/aside.ts";
import {
  CLAUDE_REVIEWER_WAIT_MS,
  createEngine,
  designFailedIn,
  type Engine,
  type EngineDeps,
  reviewerOf,
  TIP_MOVED,
} from "../src/engine/engine.ts";
import type {
  FastForwardResult,
  GateFacts,
  GateResult,
  OpenPrResult,
  Publisher,
  PublishResult,
  RerunResult,
  RerunStateResult,
  ReviewPrSnapshot,
  UpdateBranchResult,
} from "../src/engine/publish.ts";
import {
  createPublisher,
  MERGE_CONFLICTING,
  MERGE_HEAD_MOVED,
  MERGE_WAITS_ON_MAIN,
  READY_UNDO_FAILED,
  UPDATE_UP_TO_DATE,
} from "../src/engine/publish.ts";
import { seatMayTake } from "../src/engine/queue.ts";
import { resolveRepoRules } from "../src/engine/rule-config.ts";
import { parseRepoRules, RepoRulesError } from "../src/engine/rules.ts";
import { tickLogOf } from "../src/engine/ticks.ts";
import type { Move } from "../src/github/board.ts";
import { attentionItems } from "../src/hud/hud.ts";
import { activity } from "../src/hud/views.ts";
import { externalReviewKey } from "../src/review/external.ts";
import { REPO_BOT_CHECK_MISSING_MS } from "../src/review/repo-bot.ts";
import {
  type SeatBusy,
  type SeatFacts,
  type SendResult,
  SupervisorError,
  type SupervisorEvent,
} from "../src/runtime/supervisor.ts";
import { Store } from "../src/store.ts";
import { defined } from "./defined.ts";

const START = Date.parse("2026-10-21T10:00:00Z");
const HUB = START + 30 * 60_000;
let REPO = "mc";
const SEAT = "guido-1";
const RETRO = "retro-1";
const KNOWN_SEATS = [SEAT, RETRO, "guido-2", "retro-2", "retro-cx"];
const RUN = "guido-1:20261021T100000Z";
const BRANCH = "feature/7-fix-the-thing";
const SHA = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const MIN = 60_000;

let dir: string;
let store: Store;
let clock: number;
let config: CcConfig;
let h: Harness;

function makeConfig(): CcConfig {
  return {
    operator: { id: "op", timezone: "Europe/London", githubLogins: ["op-login"] },
    accounts: [{ id: "claude-main", vendor: "claude", alertAt: 80, stopAt: 95 }],
    repos: [
      {
        id: REPO,
        github: "o/mc",
        project: 1,
        statusMap: {},
        autonomy: "merge",
      },
    ],
    loops: [],
    poll: { usageMinutes: 30, githubSeconds: 60 },
    crew: {
      worktrees: join(dir, "worktrees"),
      maxSeats: 8,
      runTokenBudget: 1000,
      sessions: [
        {
          id: "mc-crew",
          repoId: REPO,
          checkout: join(dir, "clone"),
          seats: [
            {
              id: SEAT,
              role: "GUIDO",
              accountId: "claude-main",
              model: "haiku",
              area: ["apps/**"],
            },
          ],
        },
      ],
    },
  } as CcConfig;
}

const run = (over: Partial<Run> = {}): Run => ({
  id: RUN,
  agentId: SEAT,
  repoId: REPO,
  seq: 1,
  startedAt: START,
  endedAt: null,
  status: "running",
  sessionId: "cli-1",
  model: "haiku",
  branch: BRANCH,
  ticket: `${REPO}#7`,
  ticketTitle: "Fix the thing",
  costUsd: null,
  tokens: null,
  transcriptPath: "",
  prs: [],
  summary: null,
  loop: { ...NEW_LOOP },
  ...over,
});

const item = (over: Partial<BoardItem> = {}): BoardItem => ({
  repoId: REPO,
  issueNumber: 7,
  title: "Fix the thing",
  status: "In progress",
  state: "in progress",
  labels: [],
  priority: null,
  updatedAt: START,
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
  createdAt: START,
  itemId: "PVTI_1",
  projectId: "PVT_1",
  ...over,
});

const prRow = (over: Partial<PullRequestView> = {}): PullRequestView => ({
  repoId: REPO,
  number: 12,
  title: "t",
  url: "https://github.com/o/mc/pull/12",
  branch: BRANCH,
  ticket: `${REPO}#7`,
  state: "open",
  isDraft: true,
  review: null,
  ci: "pending",
  createdAt: START + 5 * MIN,
  updatedAt: START + 5 * MIN,
  mergedAt: null,
  headSha: SHA,
  mergeable: "MERGEABLE",
  isCrossRepository: false,
  checks: [
    {
      name: "mc/review",
      kind: "status",
      state: "passing",
      conclusion: "SUCCESS",
      attempt: null,
      url: null,
    },
  ],
  ...over,
});

interface Harness {
  engine: Engine;
  logs: string[];
  /** The supervisor has not taken the crew lock yet: its seat() refuses. */
  seatThrows: boolean;
  sent: { runId: string; key: string; text: string }[];
  /** Boundary hook after the mock provider accepted its line, before the caller resumes. */
  duringSend?: () => void;
  pushes: string[];
  prs: { title: string; note: string }[];
  excerpts: string[];
  /** Stale states the engine had put right: a seat id for a turn, `owner:` or `attach:` before it. */
  staleTurns: string[];
  /** The seat's attach never finished: its lines are refused as busy until recovered. */
  stuckAttach: boolean;
  /** When the stuck attach began. */
  attachStartedAt: number;
  /** The CLI refuses (or does not answer) the stale turn's interrupt. */
  interruptRefused: boolean;
  moves: Move[];
  ended: string[];
  endedReasons: Record<string, string | undefined>;
  taken: string[];
  continued: { seatId: string; repoId: string; issue: number }[];
  idleFlightWakes: { seatId: string; repoId: string; issue: number }[];
  nothingFitsWakes: { seatId: string; repoId: string; issue: number }[];
  /** Calls to the queue refill, and what it saw of `taken` each time (order checks). */
  refills: number[];
  listeners: Set<(e: SupervisorEvent) => void>;
  /** The next results of push and openPr, oldest first; empty: success. */
  pushResults: PublishResult[];
  prResults: OpenPrResult[];
  touches: string[];
  touchesByRun?: Record<string, string[]>;
  duringTouches?: (runId: string) => void;
  reviewPrOverride?: (number: number) => ReviewPrSnapshot | null | Promise<ReviewPrSnapshot | null>;
  awayDiff?: AwayDiff | null;
  descends?: boolean;
  hardRuleLists: string[][];
  /** The merge gate's facts (null: unreadable), and the gate reads made. */
  gate: GateFacts | null;
  duringDescendant?: (ancestor: string, head: string) => void;
  gateReads: { sha: string; known: boolean }[];
  /** How many times a pass asked the publisher for origin's tip. */
  tipReads: number;
  /** What one `ls-remote` costs: a tip read, or a gate read that has no shared tip, moves the clock by it. */
  originLatencyMs: number;
  /** A transient refusal for the tip read, as when origin is down. */
  tipError: string | null;
  /** The shared tip each gate read was handed. */
  gateTips: (unknown | undefined)[];
  duringGate?: () => void;
  /** The merge steps the publisher was asked for, in order, with the ended runs seen at the time. */
  steps: string[];
  stepEnded: Record<string, string[]>;
  /** The next results of each merge step, oldest first; empty: success. */
  stepResults: Record<string, (PublishResult & { left?: boolean })[]>;
  minorIssueCalls: (number | undefined)[];
  /** The branch updates asked for, and their next results, oldest first; empty: wait. */
  tip: string;
  mergeHead?: string;
  duringUpdate?: () => void;
  updates: { mainSha: string; worktree: string; behind?: "merge" }[];
  updateResults: UpdateBranchResult[];
  /** The paths of a polled-after-merge request. */
  polls: number;
  moveFails: boolean;
  /** Record each move as a done `board_moves` row, as the real board does. */
  recordMoves: boolean;
  /** A push that never answers (a crash in the middle of a pass). */
  pushHang: boolean;
  /** Runs inside openPr, before it looks at the branch (a commit made meanwhile). */
  duringOpenPr: (() => void) | null;
  openCalls: number;
  /** The next answers of ciExcerpt, oldest first; empty: a real excerpt. */
  excerptTexts: string[];
  /** What ciRunningSteps answers: the jobs still running and their steps. */
  runningSteps: CiStuckStep[];
  /** The shas whose failed runs were re-run, and what rerunFailed answers. */
  reruns: string[];
  /** Runs inside rerunFailed (a poll landing mid-call). */
  duringRerun: (() => void) | null;
  rerunRuns: { id: number; name: string }[] | null | "running";
  busy: boolean;
  noSession: boolean;
  resumes: string[];
  resumeDeferred: (() => Promise<void>) | null;
  resumeFails: boolean;
  facts: SeatFacts | null;
  /** The review seat's process facts. */
  retroFacts: SeatFacts | null;
  /** What the supervisor's busy() names. */
  busyList: SeatBusy[];
  /** Review starts, oldest first. */
  starts: { seat: string; id: number }[];
  /** Makes the next startReview throw. */
  startError: Error | null;
  /** Makes the startReview of one review throw (the others start). */
  startErrorFor: ((id: number) => Error | null) | null;
  /** Runs inside startReview, before it answers. */
  duringStart: (() => void) | null;
  /** PR-body edits, and the next results of postMinorFindings (empty: success). */
  minorCalls: { id: number; sha: string; retro: string }[];
  minorResults: PublishResult[];
  /** The evidence sections written to the PR body. */
  evidenceSections: (string | null)[];
  /** Commit-status writes, and the next results of setReviewStatus (empty: success). */
  statusCalls: { sha: string; state: string; description: string }[];
  statusResults: PublishResult[];
  /** Makes setReviewStatus throw (null: it answers). */
  statusThrows: Error | null;
  /** setAside answers a worktree (else null, the 7b-1 behaviour), and records its calls. */
  asideOn: boolean;
  /** The end of a run does not take (the seat still holds it). */
  endBlocked: boolean;
  asides: string[];
  /** wakeRun's calls, and what it throws (null: it puts the run back on its seat). */
  wakes: string[];
  /** The options of each wakeRun call, and what the next ones answer (a fresh start, or a fallback text). */
  wakeOptions: ({ reviewResume?: boolean } | undefined)[];
  wakeError: Error | null;
  /** The run's local branch no longer exists (localBranchGone answers true). */
  branchGone: boolean;
  /** Held promises the next send and localBranchGone wait on, and how often each was reached. */
  sendGate: Promise<void> | null;
  /** Every key send was called with, claimed or not. */
  sendAttempts: string[];
  branchGate: Promise<void> | null;
  branchChecks: number;
  /** FLIGHT's CI re-runs asked for, and the next answers of rerunRuling and rerunState (empty: one run, pending). */
  rulingReruns: { repo: string; sha: string }[];
  rerunResults: RerunResult[];
  rerunStates: RerunStateResult[];
  /** What worktreeChanges answers (a path list, or a refusal). */
  changes: string[] | { ok: false; text: string; transient: boolean };
  /** The fastForward calls, and what it answers. */
  fastForwards: { runId: string; worktree: string; sha: string }[];
  fastForwardResult: FastForwardResult;
  /** The logins that pushed the commits between the push and the PR head (pushesFrom reads them). */
  pusherLogins: string[];
  endedRuns: string[];
  rules: EngineDeps["rules"];
  make: (over?: Partial<EngineDeps>) => Engine;
}

function harness(): Harness {
  const x: Harness = {
    engine: undefined as unknown as Engine,
    logs: [],
    seatThrows: false,
    sent: [],
    pushes: [],
    prs: [],
    excerpts: [],
    staleTurns: [],
    stuckAttach: false,
    attachStartedAt: 0,
    interruptRefused: false,
    moves: [],
    ended: [],
    endedReasons: {},
    taken: [],
    continued: [],
    idleFlightWakes: [],
    nothingFitsWakes: [],
    refills: [],
    listeners: new Set(),
    pushResults: [],
    prResults: [],
    touches: [],
    hardRuleLists: [],
    gate: {
      mainSha: "d".repeat(40),
      containsMain: true,
      hubOnly: true,
      strays: [],
      webChanged: false,
    },
    gateReads: [],
    tipReads: 0,
    originLatencyMs: 0,
    tipError: null,
    gateTips: [],
    steps: [],
    stepEnded: {},
    stepResults: {},
    minorIssueCalls: [],
    tip: "d".repeat(40),
    updates: [],
    updateResults: [],
    polls: 0,
    moveFails: false,
    recordMoves: false,
    pushHang: false,
    duringOpenPr: null,
    openCalls: 0,
    excerptTexts: [],
    runningSteps: [],
    reruns: [],
    duringRerun: null,
    rerunRuns: [{ id: 77, name: "CI" }],
    busy: false,
    noSession: false,
    resumes: [],
    resumeDeferred: null,
    resumeFails: false,
    facts: { inTurn: false, resumedAt: null, rateLimitedUntil: null },
    retroFacts: { inTurn: false, resumedAt: null, rateLimitedUntil: null },
    busyList: [],
    starts: [],
    startError: null,
    startErrorFor: null,
    duringStart: null,
    minorCalls: [],
    minorResults: [],
    evidenceSections: [],
    statusCalls: [],
    statusResults: [],
    statusThrows: null,
    asideOn: false,
    fastForwards: [],
    fastForwardResult: { ok: true },
    pusherLogins: ["op-login"],
    endedRuns: [],
    endBlocked: false,
    asides: [],
    wakes: [],
    wakeOptions: [],
    wakeError: null,
    branchGone: false,
    sendGate: null,
    sendAttempts: [],
    branchGate: null,
    branchChecks: 0,
    rulingReruns: [],
    rerunResults: [],
    rerunStates: [],
    changes: [],
    rules: async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true }),
    make: (over = {}) => {
      const publisher: Publisher = {
        async reviewPr(r, number) {
          if (x.reviewPrOverride) return x.reviewPrOverride(number);
          const pr = store.pullRequests(r.repoId).find((p) => p.number === number);
          return pr?.headSha
            ? {
                state: pr.state,
                headSha: pr.headSha,
                baseSha: "c".repeat(40),
                mergeCommitSha: pr.mergeCommitSha ?? null,
              }
            : null;
        },
        awayDiff: async () =>
          h.awayDiff === undefined
            ? { base: SHA_B, changes: [{ path: "apps/docs/guide.md", status: "A" }] }
            : h.awayDiff,
        isDescendant: async (_run, ancestor, head) => {
          x.duringDescendant?.(ancestor, head);
          return x.descends ?? ancestor === head;
        },
        // like the real one: no configured logins means the account gh acts as
        pushesFrom: async (_run, _ancestor, _head, logins) =>
          x.pusherLogins.every((login) =>
            (logins.length > 0 ? logins : ["op-login"]).includes(login),
          ),
        runEnded: (runId) => {
          x.endedRuns.push(runId);
        },
        async push(r) {
          x.pushes.push(r.id);
          if (x.pushHang) return new Promise<PublishResult>(() => {});
          const res = x.pushResults.shift() ?? { ok: true };
          const sha = store.newestRunCommit(r.id)?.sha;
          if (res.ok && sha !== undefined) store.setRunPush({ runId: r.id, sha, at: clock });
          return res;
        },
        async openPr(r, ticket, note) {
          x.openCalls++;
          x.duringOpenPr?.();
          const res = x.prResults.shift();
          if (res !== undefined) return res;
          // like the real one: a branch that has moved past the push opens nothing yet
          if (store.runPush(r.id)?.sha !== store.newestRunCommit(r.id)?.sha) {
            return { ok: true, prNumber: null, tipMoved: true };
          }
          // like the real one, a repeat finds the PR it opened
          if (x.prs.length === 0) x.prs.push({ title: ticket.title, note });
          return { ok: true, prNumber: 12 };
        },
        async postMinorFindings(_r, review) {
          x.minorCalls.push(review);
          return x.minorResults.shift() ?? { ok: true };
        },
        async setReviewStatus(_r, sha, state, description) {
          x.statusCalls.push({ sha, state, description });
          if (x.statusThrows !== null) throw x.statusThrows;
          return x.statusResults.shift() ?? { ok: true };
        },
        async ciExcerpt(_repo, sha) {
          x.excerpts.push(sha);
          return x.excerptTexts.shift() ?? "EXCERPT";
        },
        async ciRunningSteps() {
          return x.runningSteps;
        },
        async rerunFailed(_repo, sha) {
          x.reruns.push(sha);
          x.duringRerun?.();
          return x.rerunRuns;
        },
        async rerunRuling(repo, sha) {
          x.rulingReruns.push({ repo, sha });
          return x.rerunResults.shift() ?? { ok: true, runs: [{ id: 11, attempt: 1 }] };
        },
        async rerunState() {
          return x.rerunStates.shift() ?? { ok: true, outcome: "pending" };
        },
        async worktreeChanges() {
          return x.changes;
        },
        async fastForward(r, worktree, sha) {
          x.fastForwards.push({ runId: r.id, worktree, sha });
          return x.fastForwardResult;
        },
        async hardRuleTouches(run, _sha, rules) {
          x.hardRuleLists.push([...rules]);
          x.duringTouches?.(run.id);
          return (x.touchesByRun?.[run.id] ?? x.touches).filter((path) =>
            rules.some((rule) => globMatches(rule, path, true)),
          );
        },
        async originTip() {
          x.tipReads++;
          clock += x.originLatencyMs;
          if (x.tipError !== null) return { ok: false as const, text: x.tipError, transient: true };
          return { ok: true as const, defaultBranch: "main", mainSha: x.gate?.mainSha ?? x.tip };
        },
        async gateFacts(_r, sha, known, tip): Promise<GateResult> {
          x.gateReads.push({ sha, known: known != null });
          x.gateTips.push(tip);
          if (tip === undefined) clock += x.originLatencyMs;
          x.duringGate?.();
          if (x.gate === null) return { ok: false, text: "git is down", transient: true };
          return { ok: true, facts: { ...x.gate, strays: [...x.gate.strays] } };
        },
        mergeHead: async () => x.mergeHead ?? null,
        mainTip: async () => ({ ok: true, sha: x.tip }),
        async updateBranch(r, mainSha, worktree, opts): Promise<UpdateBranchResult> {
          x.updates.push({ mainSha, worktree, ...(opts?.behind ? { behind: opts.behind } : {}) });
          x.duringUpdate?.();
          const res = x.updateResults.shift() ?? { ok: true, kind: "wait" };
          // like the real one, a clean merge is recorded
          if (res.ok && res.kind === "merged") {
            store.addRunCommit({
              runId: r.id,
              repoId: r.repoId,
              branch: BRANCH,
              sha: res.sha,
              at: clock,
            });
          }
          return res;
        },
        setEvidenceSection: async (_r, section) => {
          x.evidenceSections.push(section);
          return { ok: true };
        },
        markReady: (r) => step("ready", r),
        markDraft: (r) => step("draft", r),
        merge: (r) => step("merge", r),
        closeIssue: (r) => step("close", r),
        fileMinorFindings: async (r, _pr, techDebtIssue) => {
          x.minorIssueCalls.push(techDebtIssue);
          return {
            ...(await step("file-minor", r)),
            ...(r.loop?.minorIssueNumber ? { issueNumber: r.loop.minorIssueNumber } : {}),
          };
        },
        deleteRemoteBranch: (r) => step("delete-remote", r),
        deleteLocalBranch: (r) => step("delete-local", r),
        localBranchGone: async () => {
          x.branchChecks += 1;
          await x.branchGate;
          return x.branchGone;
        },
      };
      async function step(name: string, _r: Run): Promise<PublishResult> {
        x.steps.push(name);
        x.stepEnded[name] = x.ended.filter((id) => id === RUN);
        return x.stepResults[name]?.shift() ?? { ok: true };
      }
      return createEngine({
        config,
        store,
        bus: new ChangeBus(),
        supervisor: {
          on(fn) {
            x.listeners.add(fn);
            return () => void x.listeners.delete(fn);
          },
          async send(runId, key, text): Promise<SendResult> {
            x.sendAttempts.push(key);
            await x.sendGate;
            if (x.busy) return "busy";
            const r = store.run(runId);
            if (r === null || r.endedAt !== null) return "gone";
            if (x.noSession) return "no-session";
            const claimed = store.claimLine(key, {
              runId,
              seatId: r.agentId,
              origin: "engine",
              text,
              at: clock,
            });
            if (!claimed) return "dup";
            x.sent.push({ runId, key, text });
            x.duringSend?.();
            return "sent";
          },
          async resumeDeferredRuns() {
            await x.resumeDeferred?.();
          },
          async resumeRun(runId) {
            x.resumes.push(runId);
            if (x.resumeFails) {
              store.setRunEnded(runId, clock, "failed", "exit");
              const row = store.seatSession(SEAT);
              if (row !== null) {
                store.setSeatSession({
                  ...row,
                  state: "error",
                  reason: "could not resume the session",
                });
              }
              return;
            }
            x.noSession = false;
            x.facts = { inTurn: false, resumedAt: clock, rateLimitedUntil: null };
          },
          seat: (id) => {
            // like the real one: a refusal before the lock is held, and for a seat not in the config
            if (x.seatThrows || !KNOWN_SEATS.includes(id)) throw new Error(`no seat ${id}`);
            return store.seatSession(id);
          },
          seatFacts: (id) => (id === RETRO ? x.retroFacts : x.facts),
          // like the real one, one stale state per call: the row's run, the attach, the turn
          async recoverRelay(seatId, runId) {
            const row = store.seatSession(seatId);
            if (row !== null && row.runId !== runId) {
              store.setSeatSession({ ...row, runId });
              x.staleTurns.push(`owner:${seatId}`);
              return "owner";
            }
            if (x.stuckAttach) {
              // by how long it has gone unfinished, as the real one
              if (clock - x.attachStartedAt < RELAY_ATTACH_STUCK_MS) return null;
              x.stuckAttach = false;
              x.busy = false;
              x.staleTurns.push(`attach:${seatId}`);
              return "attach";
            }
            if (x.facts?.inTurn !== true) return null;
            if (x.interruptRefused) return null;
            x.staleTurns.push(seatId);
            x.facts = { ...x.facts, inTurn: false };
            return "turn";
          },
          async strandedWorktree(runId) {
            const r = store.run(runId);
            if (r === null || store.seatSession(r.agentId)?.runId === runId) return null;
            x.staleTurns.push(`aside:${r.agentId}`);
            return join(dir, "wt-stranded");
          },
          async endRunByEngine(runId, reason) {
            const r = store.run(runId);
            if (r === null || r.endedAt !== null || x.endBlocked) return;
            x.ended.push(runId);
            x.endedReasons[runId] = reason;
            store.setRunEnded(runId, clock, "ok", reason ?? "engine");
            if (store.seatSession(r.agentId)?.runId === runId) seatIdle(null, r.agentId);
          },
          async setAside(runId) {
            x.asides.push(runId);
            const r = store.run(runId);
            const row = r === null ? null : store.seatSession(r.agentId);
            if (
              !x.asideOn ||
              x.facts?.inTurn ||
              r === null ||
              row?.runId !== runId ||
              row.worktree === null
            ) {
              return null;
            }
            store.setSeatSession({ ...row, runId: null, cliSessionId: null, worktree: null });
            return { worktree: row.worktree };
          },
          async wakeRun(runId, options) {
            x.wakes.push(runId);
            x.wakeOptions.push(options);
            if (x.wakeError !== null) throw x.wakeError;
            const r = store.run(runId);
            const aside = r?.loop?.hold?.worktree;
            if (r === null || !aside) throw new SupervisorError(409, "the run is not waiting");
            const row = store.seatSession(r.agentId);
            if (row !== null && row.runId !== null)
              throw new SupervisorError(409, "GUIDO-1 already has a run");
            seatIdle(runId, r.agentId);
          },
          busy: () => x.busyList,
          async startReview(seat, id) {
            x.starts.push({ seat, id });
            x.duringStart?.();
            if (x.startError !== null) throw x.startError;
            const refused = x.startErrorFor?.(id) ?? null;
            if (refused !== null) throw refused;
            return { runId: retroRun(id, seat) };
          },
        },
        publisher,
        board: {
          move: async (m) => {
            x.moves.push(m);
            if (x.moveFails) throw new Error("gh is down");
            if (x.recordMoves) {
              store.addBoardMove({
                runId: m.runId,
                repoId: m.repoId,
                issue: m.issue,
                column: m.column,
                state: "done",
                detail: null,
                at: clock,
              });
            }
            return { ok: true, changed: true };
          },
        },
        rules: (repoId, mainSha) => x.rules(repoId, mainSha),
        refillQueues: async () => void x.refills.push(x.taken.length),
        takeNext: async (seatId) => void x.taken.push(seatId),
        continueTicket: async (seatId, repoId, issue) =>
          void x.continued.push({ seatId, repoId, issue }),
        wakeFlightIfIdle: (seatId, repoId, issue) =>
          void x.idleFlightWakes.push({ seatId, repoId, issue }),
        wakeFlightNothingFits: async (seatId, repoId, issue) =>
          void x.nothingFitsWakes.push({ seatId, repoId, issue }),
        pollGithub: () => void x.polls++,
        fetchTicket: async () => ticketView(""),
        enabled: true,
        hubStartedAt: HUB,
        now: () => clock,
        log: (line) => x.logs.push(line),
        ...over,
      });
    },
  };
  x.engine = x.make();
  x.engine.start();
  return x;
}

/** A ticket as the reader returns it, with this body. */
const ticketView = (text: string): TicketView => ({
  number: 7,
  title: "t",
  url: "",
  state: "open",
  body: text,
  bodyTruncated: false,
  labels: [],
  milestone: null,
  subIssues: [],
  pullRequests: [],
});

/** A review run for review `id`, held by the review seat (what the supervisor's start does). */
function retroRun(id: number, seatId = RETRO): string {
  const runId = `${seatId}:${id}`;
  store.upsertRun(
    run({ id: runId, agentId: seatId, seq: id, reviewId: id, branch: null, loop: null }),
  );
  seatIdle(runId, seatId);
  return runId;
}

/** The seat row: idle, holding `runId` (null: no run). */
function seatIdle(runId: string | null, seatId = SEAT) {
  store.setSeatSession({
    seatId,
    runId,
    cliSessionId: "cli-1",
    state: "idle",
    reason: null,
    worktree: join(dir, "wt"),
    updatedAt: clock,
  });
}

const loopOf = (): RunLoop => {
  const l = store.run(RUN)?.loop;
  if (l === undefined || l === null) throw new Error("no loop");
  return l;
};
/** Sets the loop's fields; a park set or cleared here leaves the worktree a run kept off its seat. */
const setLoop = (over: Partial<RunLoop>) => {
  const current = loopOf();
  const kept = "hold" in over && over.hold?.worktree == null ? current.hold?.worktree : null;
  const hold =
    kept && current.hold
      ? {
          ...(over.hold ?? leaveSeat(null, kept, current.hold.wake)),
          worktree: kept,
          wake: current.hold.wake,
        }
      : over.hold;
  store.setRunLoop(RUN, { ...current, ...over, ...("hold" in over ? { hold } : {}) });
};
const commit = (sha = SHA) =>
  store.addRunCommit({ runId: RUN, repoId: REPO, branch: BRANCH, sha, at: clock });
const report = (note = "Changed the thing", sha = SHA) => {
  commit(sha);
  clock += 1000;
  store.addEvidence(RUN, note, clock);
  clock += 1000;
};
const botCheck = (conclusion: string, state: "failing" | "passing", attempt: number) => ({
  ci: "passing" as const,
  checks: [{ name: "review", state, kind: "check" as const, conclusion, attempt, url: null }],
});
/** Gives RUN a profile snapshot; `upsertRun` never rewrites one, so this writes the row directly. */
const giveProfile = (over: Partial<Profile>): void => {
  const feature = DEFAULT_PROFILES.find((p) => p.name === "feature") as Profile;
  const snapshot = {
    profile: { ...feature, ...over },
    route: { by: "size", size: "M" },
  };
  const db = new DatabaseSync(join(dir, "mc.sqlite"));
  try {
    db.prepare("UPDATE runs SET profile = ?, profile_hash = ? WHERE id = ?").run(
      JSON.stringify(snapshot),
      "h",
      RUN,
    );
  } finally {
    db.close();
  }
};
const setPr = (over: Partial<PullRequestView> = {}) =>
  store.upsertPullRequests(REPO, [prRow(over)], clock);
/** Whether the operator message lifted the park; `h.engine.onOperatorMessage` itself says why not. */
const operate = async (...args: Parameters<typeof h.engine.onOperatorMessage>) =>
  (await h.engine.onOperatorMessage(...args)).lifted;
/** CI fails on the pushed sha, is re-run once, and fails again on a later poll: the real failure. */
async function failCi(): Promise<void> {
  setPr({ ci: "failing" });
  await h.engine.reconcileRun(RUN);
  clock += 1000;
  setPr({ ci: "failing" });
}
const noteKeys = () => store.notes().map((n) => n.key);
const loopTexts = () => store.loopEvents(0).map((e) => e.text);
const sentKeys = () => h.sent.map((s) => s.key);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mc-engine-"));
  store = new Store(join(dir, "mc.sqlite"));
  clock = START + 10 * MIN;
  config = makeConfig();
  store.replaceBoard(REPO, [item()]);
  store.upsertRun(run());
  seatIdle(RUN);
  h = harness();
  // the run's first pass moves its card to In progress; the tests start from there
  await h.engine.tick();
  h.moves.length = 0;
});

afterEach(() => {
  h.engine.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("controller PR scratch reviews", () => {
  it("starts a review without an author run and supersedes it when the head changes", async () => {
    h.engine.stop();
    config.crew?.sessions[0]?.seats.push({
      id: RETRO,
      role: "RETRO",
      mode: "scratch",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    const identity = externalReviewKey(REPO, 77);
    const pr: PullRequestView = {
      repoId: REPO,
      number: 77,
      title: "Controller change",
      url: "https://github.com/example/sample/pull/77",
      branch: "controller/change",
      ticket: null,
      state: "open",
      isDraft: false,
      review: null,
      ci: "passing",
      createdAt: clock,
      updatedAt: clock,
      mergedAt: null,
      headSha: SHA,
      mergeable: null,
    };
    store.upsertPullRequests(REPO, [pr], clock);
    const id = defined(
      store.requestReview({
        authorRunId: identity,
        repoId: REPO,
        seatId: RETRO,
        prNumber: 77,
        sha: SHA,
        epoch: 0,
        attempt: 1,
        round: 1,
        at: clock,
      }),
    );
    h.engine = h.make({
      externalReviews: {
        sync: async () => {},
        wanted: (row) =>
          store
            .pullRequests(REPO)
            .some((p) => p.number === row.prNumber && p.state === "open" && p.headSha === row.sha),
      },
    });
    h.engine.start();
    await h.engine.tick();
    expect(h.starts).toContainEqual({ seat: RETRO, id });
    expect(store.review(id)?.state).toBe("running");
    expect(store.run(identity)).toBeNull();
    const reviewRun = store.review(id)?.runId;
    store.upsertPullRequests(REPO, [{ ...pr, headSha: SHA_B }], ++clock);
    await h.engine.tick();
    expect(store.review(id)?.state).toBe("superseded");
    expect(h.ended).toContain(reviewRun);
    expect(h.steps).not.toContain("merge");
    expect(h.moves.some((move) => move.issue === 77)).toBe(false);
  });
});

describe("overlap guards", () => {
  it("wakes an idle seat once when two passes for it overlap", async () => {
    setLoop({ phase: "working", hold: null, prNumber: 12 });
    store.setSeatTurnStarted(SEAT, clock);
    clock += MIN;
    store.addLoopEvent(`${RUN}:ci-failed`, RUN, `CI failed on ${SHA.slice(0, 7)}`, clock);
    let release = () => {};
    h.sendGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const idle = { kind: "idle", seatId: SEAT, runId: RUN, resumed: false } as const;
    for (const fn of h.listeners) fn(idle);
    for (const fn of h.listeners) fn(idle);
    release();
    await vi.waitFor(() => expect(sentKeys().some((k) => k.startsWith(`wake:${RUN}:`))).toBe(true));
    await h.engine.tick();
    expect(sentKeys().filter((k) => k.startsWith(`wake:${RUN}:`))).toHaveLength(1);
    expect(h.sendAttempts.filter((k) => k.startsWith(`wake:${RUN}:`))).toHaveLength(1);
  });

  it("checks a cleanup note's branch once when two sweeps overlap", async () => {
    store.setRunEnded(RUN, clock, "ok", "exit");
    store.raiseNote({
      key: cleanupBranchNoteKey(RUN),
      kind: "blocked",
      runId: RUN,
      seatId: SEAT,
      repoId: REPO,
      text: "branch left",
      at: clock,
    });
    h.branchChecks = 0;
    let release = () => {};
    h.branchGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = h.engine.tick();
    const second = h.engine.tick();
    await vi.waitFor(() => expect(h.branchChecks).toBeGreaterThan(0));
    release();
    await Promise.all([first, second]);
    expect(h.branchChecks).toBe(1);
  });
});

describe("idle-seat wakes", () => {
  it("reminds once for a green head without evidence, then raises Needs-you", async () => {
    setLoop({
      phase: "working",
      hold: null,
      prNumber: 12,
    });
    setPr({ ci: "passing", headSha: SHA });
    store.addLoopEvent(`${RUN}:ci-passed:${SHA}`, RUN, `CI passed on ${SHA.slice(0, 7)}`, clock);
    await h.engine.tick();
    expect(sentKeys()).not.toContain(`evidence-remind:${RUN}:${SHA}`);
    clock += EVIDENCE_REMIND_MS;
    await h.engine.tick();
    expect(sentKeys()).toContain(`evidence-remind:${RUN}:${SHA}`);
    expect(store.claimedKeys(RUN)[`evidence-remind:${RUN}:${SHA}`]).toBe(clock);
    expect(store.run(RUN)?.endedAt).toBeNull();
    expect(store.evidenceCount(RUN)).toBe(0);
    expect(store.run(RUN)?.loop).not.toBeNull();
    h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    clock += EVIDENCE_REMIND_MS + 1;
    await h.engine.tick();
    expect(
      store.notes().some((n) => n.key === `evidence:${RUN}:${SHA}` && n.clearedAt === null),
    ).toBe(true);
    await h.engine.tick();
    expect(sentKeys().filter((key) => key === `evidence-remind:${RUN}:${SHA}`)).toHaveLength(1);
  });

  it("wakes an idle seat for a message from FLIGHT whatever FLIGHT's seat id is, and not for any other seat", async () => {
    config.crew?.sessions[0]?.seats.push({
      id: "fl-main",
      role: "FLIGHT",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    setLoop({ phase: "working", hold: null, prNumber: 12 });
    store.setSeatTurnStarted(SEAT, clock);
    clock += MIN;
    store.addComms({ at: clock, from: "stranger-1", to: SEAT, ticket: null, text: "hello" });
    await h.engine.tick();
    expect(sentKeys().some((key) => key.startsWith(`wake:${RUN}:`))).toBe(false);
    const at = clock + 1;
    store.addComms({ at, from: "fl-main", to: SEAT, ticket: null, text: "please look" });
    clock += 2;
    await h.engine.tick();
    expect(sentKeys().filter((key) => key.startsWith(`wake:${RUN}:`))).toEqual([
      `wake:${RUN}:message:${at}:fl-main`,
    ]);
  });

  it("wakes from the active FLIGHT seat, not a retiring watch seat listed before it", async () => {
    const seats = config.crew?.sessions[0]?.seats;
    if (!seats) throw new Error("no crew");
    for (const id of ["flight-old", "flight-new"])
      seats.push({
        id,
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
        ...(id === "flight-old" ? { retiring: true } : {}),
      });
    setLoop({ phase: "working", hold: null, prNumber: 12 });
    store.setSeatTurnStarted(SEAT, clock);
    clock += MIN;
    const at = clock + 1;
    store.addComms({ at, from: "flight-new", to: SEAT, ticket: null, text: "handed over" });
    clock += 2;
    await h.engine.tick();
    expect(sentKeys().filter((key) => key.startsWith(`wake:${RUN}:`))).toEqual([
      `wake:${RUN}:message:${at}:flight-new`,
    ]);
  });

  it.each([
    ["the FLIGHT session first", true],
    ["the run's session first", false],
  ])(
    "wakes from the one configured FLIGHT in another session, with %s",
    async (_name, flightFirst) => {
      const own = config.crew?.sessions[0];
      if (!own || !config.crew) throw new Error("no crew");
      const flightSession = {
        id: "flight-crew",
        repoId: REPO,
        checkout: own.checkout,
        seats: [
          {
            id: "flight-mc",
            role: "FLIGHT" as const,
            accountId: "claude-main",
            model: "opus",
            area: [],
          },
        ],
      };
      config.crew.sessions = flightFirst ? [flightSession, own] : [own, flightSession];
      setLoop({ phase: "working", hold: null, prNumber: 12 });
      store.setSeatTurnStarted(SEAT, clock);
      clock += MIN;
      store.addComms({ at: clock, from: "stranger-1", to: SEAT, ticket: null, text: "not FLIGHT" });
      await h.engine.tick();
      expect(sentKeys().some((key) => key.startsWith(`wake:${RUN}:`))).toBe(false);
      const at = clock + 1;
      store.addComms({ at, from: "flight-mc", to: SEAT, ticket: null, text: "yours" });
      clock += 2;
      await h.engine.tick();
      expect(sentKeys().filter((key) => key.startsWith(`wake:${RUN}:`))).toEqual([
        `wake:${RUN}:message:${at}:flight-mc`,
      ]);
    },
  );

  it("does not wake or remind a rate-limited, account-stopped, or parked seat", async () => {
    const setup = () => {
      store.setSeatTurnStarted(SEAT, clock);
      store.addLoopEvent(`${RUN}:ci-failed`, RUN, `CI failed on ${SHA.slice(0, 7)}`, clock);
      store.addLoopEvent(
        `${RUN}:ci-passed:${SHA}`,
        RUN,
        `CI passed on ${SHA.slice(0, 7)}`,
        clock - EVIDENCE_REMIND_MS - 1,
      );
      setLoop({ phase: "working", hold: null, prNumber: 12 });
      setPr({ ci: "passing", headSha: SHA });
    };
    const noWakeOrReminder = () => {
      expect(sentKeys().some((key) => key.startsWith(`wake:${RUN}:`))).toBe(false);
      expect(sentKeys()).not.toContain(`evidence-remind:${RUN}:${SHA}`);
    };

    setup();
    h.facts = { inTurn: false, resumedAt: null, rateLimitedUntil: clock + MIN };
    await h.engine.tick();
    noWakeOrReminder();

    h.facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    store.addUsage({
      accountId: "claude-main",
      window: "5h",
      at: clock,
      pct: 96,
      resetAt: clock + MIN,
      source: "test",
    });
    await h.engine.tick();
    noWakeOrReminder();

    clock += MIN + 1;
    store.setSeatSession({ ...(store.seatSession(SEAT) as SeatSessionRow), state: "idle" });
    setLoop({
      phase: "parked",
      hold: { kind: "stuck", reason: "waiting", ended: false, worktree: null, wake: false },
    });
    await h.engine.tick();
    noWakeOrReminder();
  });

  it("tracks reminders by head and clears stale evidence flags", async () => {
    setLoop({ phase: "working", hold: null, prNumber: 12 });
    setPr({ ci: "passing", headSha: SHA });
    store.addLoopEvent(
      `${RUN}:ci-passed:${SHA}`,
      RUN,
      `CI passed on ${SHA.slice(0, 7)}`,
      clock - EVIDENCE_REMIND_MS - 1,
    );
    await h.engine.tick();
    expect(sentKeys()).toContain(`evidence-remind:${RUN}:${SHA}`);

    clock += EVIDENCE_REMIND_MS + 1;
    await h.engine.tick();
    expect(
      store.notes().some((n) => n.key === `evidence:${RUN}:${SHA}` && n.clearedAt === null),
    ).toBe(true);

    setPr({ ci: "passing", headSha: SHA_B });
    store.addLoopEvent(
      `${RUN}:ci-passed:${SHA_B}`,
      RUN,
      `CI passed on ${SHA_B.slice(0, 7)}`,
      clock - EVIDENCE_REMIND_MS - 1,
    );
    await h.engine.tick();
    expect(
      store.notes().some((n) => n.key === `evidence:${RUN}:${SHA}` && n.clearedAt === null),
    ).toBe(false);
    expect(sentKeys()).toContain(`evidence-remind:${RUN}:${SHA_B}`);

    clock += EVIDENCE_REMIND_MS + 1;
    await h.engine.tick();
    expect(
      store.notes().some((n) => n.key === `evidence:${RUN}:${SHA_B}` && n.clearedAt === null),
    ).toBe(true);
  });
});

describe("sync_main", () => {
  const merged: UpdateBranchResult = {
    ok: true,
    kind: "merged",
    sha: SHA_B,
    parent: SHA,
    prSame: true,
  };

  it("merges main into a working run's branch and records it", async () => {
    h.updateResults.push(merged);
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncMergedText(h.tip, SHA_B) });
    // a branch with no commits of its own that main has passed is brought up to main too
    expect(h.updates).toEqual([{ mainSha: h.tip, worktree: join(dir, "wt"), behind: "merge" }]);
    expect(store.runCommits(RUN)).toContain(SHA_B);
    expect(loopOf().phase).toBe("working");
    expect(loopTexts()).toContain(mergedMainText(h.tip));
    expect(h.pushes).toEqual([]);
    expect(h.steps).toEqual([]);
  });

  it("leaves a conflict for the seat and records mainMerge", async () => {
    const files = ["apps/a.ts"];
    h.updateResults.push({ ok: true, kind: "conflict", files });
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: writerSyncConflictText(files) });
    expect(loopOf().mainMerge).toEqual({ mainSha: h.tip, files });
    expect(store.claimedKeys(RUN)[conflictKey(RUN, h.tip)]).toBe(clock);
    await h.engine.reconcileRun(RUN);
    expect(h.sent).toEqual([]);
    expect(loopOf().phase).toBe("working");
  });

  it("repeats pending conflict instructions before the cap and origin tip read", async () => {
    const files = ["apps/a.ts"];
    h.updateResults.push({ ok: true, kind: "conflict", files });
    await h.engine.writerSyncMain(RUN);
    h.mergeHead = h.tip;
    h.tip = SHA_B;
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: writerSyncConflictText(files) });
    expect(h.updates).toHaveLength(1);
  });

  it("preserves loop edits made while the sync is in flight and reports install refusal", async () => {
    const installNote = "dependencies changed; install refused: branch changes package.json";
    h.duringUpdate = () => setLoop({ flightClearedSha: SHA });
    h.updateResults.push({ ...merged, installNote });
    expect(await h.engine.writerSyncMain(RUN)).toEqual({
      text: `${syncMergedText(h.tip, SHA_B)}\n${installNote}`,
    });
    expect(loopOf().flightClearedSha).toBe(SHA);
  });

  it("does not spend the cap on an up-to-date answer", async () => {
    h.updateResults.push({ ok: false, text: UPDATE_UP_TO_DATE, transient: true }, merged);
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: MC_SYNC_UP_TO_DATE });
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncMergedText(h.tip, SHA_B) });
  });

  it("leaves the rate cap unused when the worktree is dirty", async () => {
    h.updateResults.push({ ok: true, kind: "wait" }, merged);
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: MC_SYNC_DIRTY, isError: true });
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncMergedText(h.tip, SHA_B) });
    expect(h.updates).toHaveLength(2);
  });

  it("refuses a run waiting for CI", async () => {
    setLoop({ phase: "ci" });
    expect(await h.engine.writerSyncMain(RUN)).toEqual({
      text: MC_SYNC_NOT_WORKING,
      isError: true,
    });
    expect(h.updates).toEqual([]);
  });

  it("allows one sync per 10 minutes", async () => {
    h.updateResults.push(merged, { ok: false, text: UPDATE_UP_TO_DATE, transient: true });
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncMergedText(h.tip, SHA_B) });
    clock += SYNC_MAIN_GAP_MS - MIN;
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncTooSoonText(1), isError: true });
    expect(h.updates).toHaveLength(1);
    clock += MIN;
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: MC_SYNC_UP_TO_DATE });
    expect(h.updates).toHaveLength(2);
    h.updateResults.push(merged);
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncMergedText(h.tip, SHA_B) });
  });

  it("does not park or use the cap on a merge refusal", async () => {
    h.updateResults.push({ ok: false, text: "git failed", transient: false }, merged);
    expect(await h.engine.writerSyncMain(RUN)).toEqual({
      text: syncFailedText("git failed"),
      isError: true,
    });
    expect(loopOf().phase).toBe("working");
    expect(loopOf().hold?.kind ?? null).toBeNull();
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncMergedText(h.tip, SHA_B) });
  });

  it("refuses when the engine is off or the seat no longer holds the run", async () => {
    seatIdle(null);
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: MC_RUN_ENDED, isError: true });
    h.engine.stop();
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: MC_SYNC_OFF, isError: true });
    expect(h.updates).toEqual([]);
  });

  it("only merges locally in away mode, without marking ready or merging the PR", async () => {
    store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
    h.updateResults.push(merged);
    expect(await h.engine.writerSyncMain(RUN)).toEqual({ text: syncMergedText(h.tip, SHA_B) });
    await h.engine.reconcileRun(RUN);
    expect(h.pushes).toEqual([]);
    expect(h.steps).toEqual([]);
    expect(loopOf().phase).toBe("working");
  });
});

describe("report to a draft PR", () => {
  it("pushes once and opens one PR, with the latest note", async () => {
    report("Changed the thing; deploy by updating");
    await h.engine.reconcileRun(RUN);
    expect(h.pushes).toEqual([RUN]);
    expect(h.prs).toEqual([
      { title: "Fix the thing", note: "Changed the thing; deploy by updating" },
    ]);
    expect(loopOf()).toMatchObject({ phase: "ci", prNumber: 12, transient: 0, pushFor: SHA });
    expect(loopTexts()).toEqual(
      expect.arrayContaining(["reported; pushing", `pushed ${SHA.slice(0, 7)}`, "PR #12 opened"]),
    );
    expect(h.moves).toEqual([{ runId: RUN, repoId: REPO, issue: 7, column: "In progress" }]);
  });

  it("a successful open-pr clears a stale refusal count", async () => {
    report();
    store.setRunPush({ runId: RUN, sha: SHA, at: clock });
    setLoop({
      phase: "ci",
      reportedEvidenceId: 1,
      pushFor: SHA,
      pushStartedAt: clock,
      transient: 2,
      lastRefusal: "gh hiccup",
      cardFor: "ci:0",
    });
    await h.engine.reconcileRun(RUN);
    expect(h.pushes).toEqual([]);
    expect(loopOf()).toMatchObject({ transient: 0, lastRefusal: null, prNumber: 12 });
  });

  it("raises one hard-rule flag per file set across pushes, replacing it when files change", async () => {
    h.touches = [".github/ci.yml"];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().touches).toEqual({
      sha: SHA,
      paths: [".github/ci.yml"],
      flightPowers: "standard",
      hardRulesHash: createHash("sha256")
        .update(JSON.stringify(DEFAULT_REPO_RULES.hardRules))
        .digest("hex"),
    });
    const firstFlag = hardRulesFlagKey(RUN, h.touches);
    expect(noteKeys()).toContain(firstFlag);
    expect(loopTexts()).toContain(`${REPO}#7 touches hard-rule files: .github/ci.yml`);

    report("A second commit", SHA_B);
    await h.engine.reconcileRun(RUN);
    expect(noteKeys().filter((key) => key.startsWith(`flag:${RUN}:hard-rules:`))).toEqual([
      firstFlag,
    ]);

    h.touches = [".github/ci.yml", ".github/workflows/ci.yml"];
    report("A third commit", SHA_C);
    await h.engine.reconcileRun(RUN);
    expect(noteKeys().filter((key) => key.startsWith(`flag:${RUN}:hard-rules:`))).toEqual([
      hardRulesFlagKey(RUN, h.touches),
    ]);
    expect(store.notes().find((note) => note.key === hardRulesFlagKey(RUN, h.touches))?.text).toBe(
      `${REPO}#7 touches hard-rule files: .github/ci.yml, .github/workflows/ci.yml`,
    );
  });

  it("clears the hard-rule flag once its run has ended", async () => {
    h.touches = [".github/ci.yml"];
    report();
    await h.engine.reconcileRun(RUN);
    expect(noteKeys()).toContain(hardRulesFlagKey(RUN, h.touches));
    store.setRunEnded(RUN, clock, "ok", "engine");
    await h.engine.tick();
    expect(noteKeys()).not.toContain(hardRulesFlagKey(RUN, h.touches));
  });

  it("keeps the repo's hard_rules_by for Needs you", async () => {
    h.rules = async () => ({
      ...DEFAULT_REPO_RULES,
      hardRulesSet: true,
      hardRulesBy: "controller",
    });
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    h.touches = [".github/ci.yml"];
    report();
    await h.engine.reconcileRun(RUN);
    expect(store.getSetting(hardRulesBySettingKey(REPO))).toBe("controller");
  });
});

describe("CI and review", () => {
  async function inCi(): Promise<void> {
    report();
    await h.engine.reconcileRun(RUN);
    h.moves.length = 0;
  }

  it("does not resume a missing CLI while its loop is parked", async () => {
    h.facts = null;
    h.noSession = true;
    setLoop({
      phase: "parked",
      hold: { kind: "ruling", reason: "wait", ended: false, worktree: null, wake: false },
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(h.resumes).toEqual([]);
    expect(loopOf().phase).toBe("parked");
  });

  it("ends a run whose PR merged without resuming its missing CLI", async () => {
    await inCi();
    h.facts = null;
    h.noSession = true;
    setPr({ state: "merged", mergedAt: clock, ci: "passing" });
    await h.engine.reconcileRun(RUN);
    expect(h.ended).toEqual([RUN]);
    expect(h.resumes).toEqual([]);
  });

  it("updates PR state without resuming a missing CLI", async () => {
    await inCi();
    h.facts = null;
    h.noSession = true;
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("review");
    expect(h.resumes).toEqual([]);
  });

  it("does not resume a missing CLI when its account is at a stop", async () => {
    await inCi();
    await failCi();
    h.facts = null;
    h.noSession = true;
    store.addUsage({
      accountId: "claude-main",
      window: "5h",
      at: clock,
      pct: 96,
      resetAt: clock + 60 * MIN,
      source: "test",
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(h.resumes).toEqual([]);
  });

  it("passing CI on the pushed sha moves the card to In review and raises one review note", async () => {
    await inCi();
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("review");
    expect(h.moves.map((m) => m.column)).toEqual(["In review"]);
    expect(noteKeys()).toEqual([`review:${RUN}:${SHA}`]);
    expect(store.notes()[0]?.kind).toBe("review");
    // a second poll changes nothing
    const before = JSON.stringify(store.run(RUN)?.loop);
    await h.engine.reconcileRepo(REPO);
    await h.engine.reconcileRun(RUN);
    expect(h.moves).toHaveLength(1);
    expect(store.notes()).toHaveLength(1);
    expect(JSON.stringify(store.run(RUN)?.loop)).toBe(before);
  });

  it("failing CI sends one line with the excerpt, again while the seat was busy, never once claimed", async () => {
    await inCi();
    await failCi();
    h.busy = true;
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({
      phase: "working",
      ciFails: 1,
      ciFailedSha: SHA,
      relayedSha: null,
    });
    expect(h.sent).toEqual([]);
    h.busy = false;
    await h.engine.reconcileRun(RUN);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.key).toBe(`ci:${RUN}:${SHA}`);
    expect(h.sent[0]?.text).toMatch(/^CI failed on aaaaaaa\./);
    expect(h.sent[0]?.text.endsWith("EXCERPT")).toBe(true);
    expect(loopOf().relayedSha).toBe(SHA);
    const excerpts = h.excerpts.length;
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.excerpts).toHaveLength(excerpts);
    expect(store.comms(0)).toEqual([
      {
        at: expect.any(Number),
        from: "MC",
        to: SEAT,
        ticket: `${REPO}#7`,
        text: expect.stringMatching(/^CI failed on aaaaaaa\./),
      },
    ]);
    expect(store.commsPage({ agent: SEAT }, 10).rows[0]?.kind).toBe("notice");
  });

  it("stores a CI failure as a one-line hub notice with a link, and the seat's copy keeps the failing test", async () => {
    await inCi();
    await failCi();
    const excerpt =
      "CI:\n[web-core]\nFAIL  a.test.ts > it works\nAssertionError: expected 1 to be 2\n" +
      "x".repeat(4000);
    h.excerptTexts = [excerpt];
    await h.engine.reconcileRun(RUN);
    // the seat's own copy is whole: the failing test and its error
    const seat = h.sent[0]?.text ?? "";
    expect(seat).toContain("FAIL  a.test.ts > it works");
    expect(seat).toContain("AssertionError: expected 1 to be 2");
    // Comms holds one plain line with a link, as a hub notice
    const row = store.commsPage({ agent: SEAT }, 10).rows[0];
    expect(row).toMatchObject({ from: "MC", senderKind: "hub", kind: "notice" });
    expect(row?.text).toBe(
      `CI failed on ${SHA.slice(0, 7)} in job web-core. https://github.com/o/mc/commit/${SHA}/checks`,
    );
    expect(row?.text).not.toContain("\n");
  });

  it("a CI notice ignores bracketed log tags and keeps colons in job names", async () => {
    await inCi();
    await failCi();
    h.excerptTexts = ["CI:\n[lint: web]\nFAIL test.ts\n[error]\nSome output\n[vite]\nMore output"];
    await h.engine.reconcileRun(RUN);
    expect(store.commsPage({ agent: SEAT }, 10).rows[0]?.text).toMatch(
      /^CI failed on aaaaaaa in job lint: web\. https:/,
    );
  });

  it("a CI notice names every failing job once", async () => {
    await inCi();
    await failCi();
    h.excerptTexts = [
      "CI:\n[web-core: console]\nboom\n\n[server]\nFAIL server.test.ts\n[web-core]\nFAIL repeated.test.ts",
    ];
    await h.engine.reconcileRun(RUN);
    expect(store.commsPage({ agent: SEAT }, 10).rows[0]?.text).toMatch(
      /^CI failed on aaaaaaa in jobs web-core, server\. https:/,
    );
  });

  it.each([CI_EXCERPT_MAX, COMMS_TEXT_MAX + 1])(
    "sends the seat a %i-character CI excerpt whole and keeps only a one-line notice in Comms",
    async (length) => {
      await inCi();
      await failCi();
      const excerpt = "x".repeat(length);
      h.excerptTexts = [excerpt];
      await h.engine.reconcileRun(RUN);
      expect(h.sent).toHaveLength(1);
      const text = h.sent[0]?.text ?? "";
      expect(text.endsWith(excerpt)).toBe(true);
      const comms = store.comms(0)[0]?.text ?? "";
      expect(comms).toBe(`CI failed on aaaaaaa. https://github.com/o/mc/commit/${SHA}/checks`);
      expect(loopOf()).toMatchObject({ phase: "working", hold: null, relayedSha: SHA });
      await h.engine.reconcileRun(RUN);
      expect(h.sent).toHaveLength(1);
      expect(store.comms(0)).toHaveLength(1);
    },
  );

  it("a PR that shows up seconds after its push is not parked as missing ten minutes later", async () => {
    await inCi();
    expect(loopOf()).toMatchObject({ phase: "ci", prNumber: 12 });
    // the poll reads the PR, with the pushed sha as head, two seconds on
    clock += 2000;
    setPr({ ci: "pending" });
    await h.engine.reconcileRun(RUN);
    // and the minute polls and ticks go on while CI is still running
    for (let i = 0; i < 11; i++) {
      clock += MIN;
      setPr({ ci: "pending" });
      await h.engine.tick();
    }
    expect(loopOf().hold?.kind ?? null).toBeNull();
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("review");
  });

  it("a slow job stays in CI until it reports", async () => {
    const web = (over: Partial<PrCheck> = {}): PrCheck => ({
      name: "web",
      kind: "check",
      state: "passing",
      conclusion: "SUCCESS",
      attempt: 1,
      url: null,
      ...over,
    });
    store.upsertPullRequests(
      REPO,
      [101, 102, 103, 104, 105, 106].map((n) =>
        prRow({
          number: n,
          branch: `feature/old-${n}`,
          ticket: null,
          state: "merged",
          mergedAt: START - n * MIN,
          checks: [web({ startedAt: 1000, completedAt: 1000 + 30 * MIN })],
        }),
      ),
      clock,
    );
    await inCi();
    const t0 = clock;
    const running = () =>
      setPr({
        ci: "pending",
        checks: [web({ state: "pending", conclusion: "IN_PROGRESS", startedAt: t0 })],
      });
    for (let i = 0; i < 45; i++) {
      clock += MIN;
      running();
      await h.engine.tick();
    }
    expect(loopOf().hold?.kind ?? null).toBeNull();
    for (let i = 0; i < 20; i++) {
      clock += MIN;
      running();
      await h.engine.tick();
    }
    expect(loopOf()).toMatchObject({ phase: "ci", hold: null });
  });

  it("a failing check is named in the CI failed event", async () => {
    await inCi();
    const failing = {
      ci: "failing" as const,
      checks: [
        {
          name: "check",
          kind: "check" as const,
          state: "failing" as const,
          conclusion: "FAILURE",
          attempt: 1,
          url: null,
        },
      ],
    };
    setPr(failing);
    await h.engine.reconcileRun(RUN);
    clock += 1000;
    setPr(failing);
    await h.engine.reconcileRun(RUN);
    expect(loopTexts()).toContain("CI failed on aaaaaaa (failing: check; every check decides)");
  });

  it("a first CI failure is re-run once, without a word to the seat", async () => {
    await inCi();
    setPr({ ci: "failing" });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(h.reruns).toEqual([SHA]);
    expect(h.sent).toEqual([]);
    expect(h.excerpts).toEqual([]);
    expect(loopOf()).toMatchObject({ phase: "ci", ciFails: 0, rerun: { sha: SHA } });
    expect(loopTexts()).toContain("CI failed on aaaaaaa; re-ran CI");
  });

  it("a poll that lands while gh re-runs still shows the old failure and is waited out", async () => {
    await inCi();
    h.duringRerun = () => {
      clock += 500;
      setPr({ ci: "failing" });
      clock += 500;
    };
    setPr({ ci: "failing" });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(h.sent).toEqual([]);
    expect(loopOf().ciFails).toBe(0);
  });

  it("a pass on the re-run is recorded as a flake, owned by the controller, and the run goes on", async () => {
    await inCi();
    setPr({ ci: "failing" });
    await h.engine.reconcileRun(RUN);
    clock += 1000;
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("review");
    expect(h.sent).toEqual([]);
    expect(h.reruns).toEqual([SHA]);
    expect(loopTexts()).toContain("CI flaked on aaaaaaa: passed on re-run");
    const flake = store.notes().find((n) => n.key === `flake:${RUN}:${SHA}`);
    expect(flake?.text).toContain("CI run 77");
  });

  it("a second failure reaches the seat, and the sha is not re-run again", async () => {
    await inCi();
    await failCi();
    await h.engine.reconcileRun(RUN);
    expect(h.reruns).toEqual([SHA]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.text).toMatch(/^CI failed on aaaaaaa\./);
    expect(loopOf()).toMatchObject({ ciFails: 1, ciFailedSha: SHA });
  });

  describe("a failure after the re-run, held back by stale seat state from before it", () => {
    const EXCERPT =
      "studio:\n1) [chromium] › e2e/board.spec.ts:12:5 › shows the board\nError: expect(locator).toBeVisible() failed";
    type Stale = "turn" | "owner" | "attach" | "busy";
    /** Puts the seat in one stale state that holds the engine's lines back. */
    const goStale = (state: Stale) => {
      store.setSeatTurnStarted(SEAT, clock - MIN);
      if (state === "turn") h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      if (state === "owner") {
        const row = store.seatSession(SEAT);
        if (row === null) throw new Error("no seat row");
        store.setSeatSession({ ...row, runId: null });
      }
      // (busy: a line refused as the hub goes down, before any attach)
      if (state === "attach" || state === "busy") h.busy = true;
      if (state === "attach") {
        h.stuckAttach = true;
        h.attachStartedAt = clock;
      }
    };
    /** Fail, re-run, fail, with the seat stale (`state`) from before the push. */
    async function failWithStaleTurn(state: Stale = "turn"): Promise<number> {
      await inCi();
      goStale(state);
      setPr({ ci: "failing" });
      await h.engine.reconcileRun(RUN);
      clock += 1000;
      h.excerptTexts = [EXCERPT];
      setPr({ ci: "failing" });
      await h.engine.reconcileRun(RUN);
      expect(h.reruns).toEqual([SHA]);
      expect(loopOf()).toMatchObject({ phase: "working", ciFailedSha: SHA });
      expect(h.sent).toEqual([]);
      return clock;
    }

    /** Ticks a minute at a time until the seat has a line or 5 minutes have passed. */
    async function untilSent(failedAt: number): Promise<void> {
      while (h.sent.length === 0 && clock - failedAt < 5 * MIN) {
        clock += MIN;
        await h.engine.tick();
      }
    }

    it.each([
      ["a turn flag left on", "turn", SEAT],
      ["its seat row naming no run", "owner", `owner:${SEAT}`],
      ["an attach that never finished", "attach", `attach:${SEAT}`],
    ] as const)(
      "%s: goes back to the seat within 5 minutes with the failing test's name and error",
      async (_what, state, put) => {
        const failedAt = await failWithStaleTurn(state);
        await untilSent(failedAt);
        expect(clock - failedAt).toBeLessThan(5 * MIN);
        expect(h.staleTurns).toEqual([put]);
        expect(h.sent[0]?.key).toBe(`ci:${RUN}:${SHA}`);
        expect(h.sent[0]?.text).toContain(
          "1) [chromium] › e2e/board.spec.ts:12:5 › shows the board",
        );
        expect(h.sent[0]?.text).toContain("Error: expect(locator).toBeVisible() failed");
        expect(loopOf().relayedSha).toBe(SHA);
      },
    );

    it("a refused interrupt leaves the turn as it is and sends nothing", async () => {
      h.interruptRefused = true;
      const failedAt = await failWithStaleTurn();
      await untilSent(failedAt);
      expect(h.staleTurns).toEqual([]);
      expect(h.sent).toEqual([]);
      expect(h.facts?.inTurn).toBe(true);
    });

    it("a seat another live run holds: sets the run aside and wakes it, within 5 minutes", async () => {
      const other = `${SEAT}:other`;
      store.upsertRun(run({ id: other, seq: 2 }));
      const failedAt = await failWithStaleTurn("owner");
      const row = store.seatSession(SEAT);
      if (row === null) throw new Error("no seat row");
      store.setSeatSession({ ...row, runId: other });
      h.asideOn = true;
      // The holder is mid-turn when the red run is first due back. It must not be interrupted.
      h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      clock += 2 * MIN;
      await h.engine.tick();
      expect(h.asides).toEqual([]);
      h.facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
      await untilSent(failedAt);
      expect(clock - failedAt).toBeLessThan(5 * MIN);
      // The occupied-seat wake is refused. The holder yields between turns, then the red run wakes.
      expect(h.staleTurns).toEqual([`aside:${SEAT}`]);
      expect(h.asides).toEqual([other]);
      expect(h.wakes.filter((runId) => runId === RUN)).toHaveLength(3);
      expect(h.wakes).toContain(other);
      expect(store.run(other)?.loop?.hold).toMatchObject({ worktree: join(dir, "wt"), wake: true });
      expect(h.sent[0]?.key).toBe(`ci:${RUN}:${SHA}`);
      expect(h.sent[0]?.text).toContain("1) [chromium] › e2e/board.spec.ts:12:5 › shows the board");
      expect(loopTexts().some((t) => t.includes("set this run aside"))).toBe(true);
    });

    it("an attach begun after the failure that never finishes: within 5 minutes", async () => {
      const failedAt = await failWithStaleTurn("busy");
      // the hub reattaches 2 minutes after the failure and the replay never finishes
      clock += 2 * MIN;
      h.stuckAttach = true;
      h.attachStartedAt = clock;
      await untilSent(failedAt);
      expect(clock - failedAt).toBeLessThan(5 * MIN);
      expect(h.staleTurns).toEqual([`attach:${SEAT}`]);
      expect(h.sent[0]?.text).toContain("Error: expect(locator).toBeVisible() failed");
    });

    it("leaves a turn begun after the failure alone", async () => {
      const failedAt = await failWithStaleTurn();
      store.setSeatTurnStarted(SEAT, failedAt + 1000);
      clock += 3 * MIN;
      await h.engine.tick();
      expect(h.staleTurns).toEqual([]);
      expect(h.sent).toEqual([]);
    });

    it("leaves a seat waiting on a dialog alone", async () => {
      await failWithStaleTurn();
      const row = store.seatSession(SEAT);
      if (row === null) throw new Error("no seat row");
      store.setSeatSession({ ...row, state: "needs-input" });
      clock += 3 * MIN;
      await h.engine.tick();
      expect(h.staleTurns).toEqual([]);
    });
  });

  it("a re-run gh refused is not tried again; the next failure is the real one", async () => {
    h.rerunRuns = null;
    await inCi();
    await failCi();
    await h.engine.reconcileRun(RUN);
    expect(h.reruns).toEqual([SHA]);
    expect(h.sent).toHaveLength(1);
    expect(loopTexts()).toContain("CI failed on aaaaaaa; no run could be re-run");
  });

  it("a failure seen while the run still has jobs going spends no re-run", async () => {
    h.rerunRuns = "running";
    await inCi();
    await failCi();
    expect(loopOf().rerun).toBeNull();
    expect(h.sent).toEqual([]);
    h.rerunRuns = [{ id: 77, name: "CI" }];
    clock += 1000;
    setPr({ ci: "failing" });
    await h.engine.reconcileRun(RUN);
    expect(h.reruns).toEqual([SHA, SHA]);
    expect(h.sent).toEqual([]);
  });

  it("a seat in a turn is not written to", async () => {
    await inCi();
    await failCi();
    h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    await h.engine.reconcileRun(RUN);
    expect(h.sent).toEqual([]);
    expect(h.excerpts).toEqual([]);
  });

  describe("CI that hangs", () => {
    const lint = (startedAt: number): PullRequestView["checks"] => [
      {
        name: "lint",
        kind: "check",
        state: "pending",
        conclusion: "IN_PROGRESS",
        attempt: 1,
        url: null,
        startedAt,
      },
    ];

    it("a head pending past the limit wakes its author once, with the job and step named", async () => {
      h.runningSteps = [{ job: "lint", step: "Fast-tier pytest (#3613)" }];
      await inCi();
      const pushedAt = clock;
      setPr({ ci: "pending", checks: lint(pushedAt) });
      await h.engine.reconcileRun(RUN);
      clock = pushedAt + 29 * MIN;
      setPr({ ci: "pending", checks: lint(pushedAt) });
      await h.engine.reconcileRun(RUN);
      expect(sentKeys()).not.toContain(ciStuckKey(RUN, SHA));
      clock = pushedAt + 31 * MIN;
      setPr({ ci: "pending", checks: lint(pushedAt) });
      await h.engine.reconcileRun(RUN);
      clock += 5 * MIN;
      await h.engine.reconcileRun(RUN);
      const lines = h.sent.filter((x) => x.key === ciStuckKey(RUN, SHA));
      expect(lines).toHaveLength(1);
      expect(lines[0]?.text).toContain('lint at step "Fast-tier pytest (#3613)"');
      expect(noteKeys()).toContain(ciStuckNoteKey(RUN, SHA));
      expect(loopOf().phase).toBe("ci");
    });
  });
});

describe("refusals", () => {
  it("keeps a 1000-character refusal in CI through to the park, note and loop event", async () => {
    const stderr = "x".repeat(1000 - "gh run list failed: ".length);
    const text = `gh run list failed: ${stderr}`;
    expect(text).toHaveLength(1000);
    const refused = await createPublisher({
      config,
      store,
      bus: new ChangeBus(),
      dbPath: store.path,
      inClone: (_checkout, fn) => fn(),
      knownSecrets: async () => [],
      checks: async () => [],
      gh: async () => ({ code: 1, stdout: "", stderr }),
    }).rerunRuling("o/mc", SHA);
    expect(refused).toEqual({ ok: false, text, transient: true });
    h.pushResults = [refused, refused, refused];
    report();
    for (let i = 0; i < 3; i++) {
      await h.engine.reconcileRun(RUN);
      clock += ENGINE_TICK_MS;
    }
    expect(loopOf().hold?.reason).toBe(text);
    expect(store.notes()[0]?.text).toContain(text);
    expect(loopTexts().some((line) => line.includes(text))).toBe(true);
  });

  it("a refusal that cannot clear parks with its text, the card Blocked and one note", async () => {
    h.pushResults = [{ ok: false, text: "Push refused: the branch moved.", transient: false }];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({
      phase: "parked",
      hold: {
        kind: "refused",
        reason: "Push refused: the branch moved.",
        ended: true,
        worktree: null,
        wake: false,
      },
    });
    expect(h.moves.map((m) => m.column)).toEqual(["In progress", "Blocked"]);
    expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
    expect(store.notes()[0]?.text).toContain("Push refused: the branch moved.");
    expect(h.prs).toEqual([]);
    await h.engine.reconcileRun(RUN);
    expect(store.run(RUN)?.endedAt).not.toBeNull();
  });

  it("a push refused for its checks goes to the seat as a hand-off, once, and does not park the run", async () => {
    const commands = Array.from({ length: 10 }, (_, i) => ({
      command: `pnpm -s check-${i}-${"x".repeat(180)}`,
      state: "missing" as const,
    }));
    const text = pushChecksText("a".repeat(40), commands);
    expect(Array.from(text).length).toBeGreaterThan(COMMS_MESSAGE_MAX);
    h.pushResults = [
      { ok: false, text, transient: false },
      { ok: false, text, transient: false },
    ];
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).not.toBe("parked");
    expect(loopOf().hold?.kind ?? null).toBeNull();
    expect(h.sent.filter((s) => s.text === text)).toHaveLength(1);
    expect(store.comms(0).map((c) => c.text)).toEqual([
      "Push checks failed; the full command list was sent to the seat.",
    ]);
    expect(store.comms(0).every((c) => Array.from(c.text).length <= COMMS_MESSAGE_MAX)).toBe(true);
    expect(store.commsForAgent(SEAT)[0]).toMatchObject({ from: "MC", senderKind: "hub" });
    expect(store.notes()).toEqual([]);
    expect(h.moves.map((m) => m.column)).not.toContain("Blocked");
  });

  it("a push held for FLIGHT's clearance does not park the run or raise a Blocked note", async () => {
    const text = pushHoldText("a".repeat(40), [".github/workflows/x.yml"]);
    h.pushResults = [{ ok: false, text, transient: false }];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).not.toBe("parked");
    expect(loopOf().hold?.kind ?? null).toBeNull();
    expect(loopOf().lastRefusal).toBe(text);
    expect(store.notes()).toEqual([]);
    expect(h.moves.map((m) => m.column)).not.toContain("Blocked");
  });

  it("a checks hand-off restarts the push clock; no progress stays in CI", async () => {
    const text = pushChecksText("a".repeat(40), [{ command: "pnpm -s lint", state: "missing" }]);
    const refusal = { ok: false, text, transient: false } as const;
    h.pushResults = Array.from({ length: 8 }, () => refusal);
    report();
    h.noSession = true; // the seat cannot be told yet: ci was entered, the message not sent
    await h.engine.reconcileRun(RUN);
    h.noSession = false;
    clock += NO_CI_AFTER_MS - 1000;
    await h.engine.reconcileRun(RUN); // hand-off: the window restarts here
    clock += NO_CI_AFTER_MS - 1000; // over NO_CI_AFTER_MS since entering ci, under it since the message
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).not.toBe("parked");
    clock += 2000;
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "ci", hold: null });
    expect(h.sent.some((message) => message.text === text)).toBe(true);
  });

  it("a PR head on top of the seat's push becomes the run's push, and the seat's worktree follows", async () => {
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(loopOf().hold?.kind ?? null).toBeNull();
    expect(loopOf().phase).toBe("ci");
    expect(h.fastForwards).toEqual([{ runId: RUN, worktree: join(dir, "wt"), sha: SHA_B }]);
    expect(loopOf().branchMoved).toBeUndefined();
    expect(loopTexts()).toContain(`the worktree is on ${SHA_B.slice(0, 7)} now`);
    // the seat's next line says its branch moved
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    const told = h.sent.filter((m) => m.key.includes(":branch-moved:"));
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toBe(
      `Your branch moved to ${SHA_B.slice(0, 7)} (1 commit pushed on top); files may have changed, re-read before editing.`,
    );
    // someone else's commit: the merge gate must not count it as the hub's
    expect(store.runCommits(RUN)).toContain(SHA_B);
    expect(store.branchCommits(REPO, BRANCH).has(SHA_B)).toBe(false);
  });

  it("a line already waiting for the seat goes first and carries the branch-moved notice after it", async () => {
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA });
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("ci");
    // an answer is waiting for the seat when someone pushes on top
    setLoop({ pendingLine: { key: `${RUN}:answer:1`, text: "The answer to your question." } });
    setPr({ ci: "pending", headSha: SHA_B });
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    const told = h.sent.filter((m) => m.text.includes("Your branch moved"));
    expect(told).toHaveLength(1);
    expect(told[0]?.key).toBe(`${RUN}:answer:1`);
    expect(told[0]?.text).toBe(
      `The answer to your question.\n\nYour branch moved to ${SHA_B.slice(0, 7)} (1 commit pushed on top); files may have changed, re-read before editing.`,
    );
    expect(loopOf().pendingLine ?? null).toBeNull();
  });

  it("keeps the worktree move held when the hub cannot do it, never asks the seat to merge, and tries again", async () => {
    h.descends = true;
    h.fastForwardResult = { ok: false, text: "diverged", transient: false };
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(loopOf().branchMoved).toMatchObject({ sha: SHA_B, why: "diverged" });
    expect(h.sent.filter((m) => m.text.includes("--ff-only"))).toEqual([]);
    expect(h.sent.filter((m) => m.key.includes(":branch-moved:"))).toEqual([]);
    // a later idle pass tries again, and does not adopt a second time
    const tries = h.fastForwards.length;
    h.fastForwardResult = { ok: true };
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(h.fastForwards).toHaveLength(tries + 1);
    expect(loopOf().branchMoved).toBeUndefined();
    expect(loopOf().hold?.kind ?? null).toBeNull();
    expect(store.runCommits(RUN).filter((c) => c === SHA_B)).toHaveLength(1);
  });

  it("parks with a readable reason when the hub still cannot move the worktree after the window", async () => {
    h.descends = true;
    h.fastForwardResult = { ok: false, text: "diverged", transient: false };
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    setPr({ ci: "pending", headSha: SHA_B });
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "parked", hold: { kind: "stuck" } });
    expect(loopOf().hold?.reason).toContain("could not move");
    expect(loopOf().hold?.reason).toContain("diverged");
    expect(loopOf().branchMoved).toBeUndefined();
  });

  it("drops a held worktree move once the run's push changes", async () => {
    const SHA_C = "c".repeat(40);
    h.descends = true;
    h.fastForwardResult = { ok: false, text: "diverged", transient: false };
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().branchMoved?.sha).toBe(SHA_B);
    store.setRunPush({ runId: RUN, sha: SHA_C, at: clock });
    const tries = h.fastForwards.length;
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().branchMoved).toBeUndefined();
    expect(h.fastForwards).toHaveLength(tries);
  });

  it("holds the move while the seat is starting a turn, then makes it once it is free", async () => {
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    h.busyList = [{ seatId: SEAT, state: "running" }];
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA);
    expect(h.fastForwards).toEqual([]);
    h.busyList = [];
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(h.fastForwards).toHaveLength(1);
  });

  it("a seat with no live session is idle: the head is adopted, and the run is never stuck in CI", async () => {
    h.descends = true;
    h.facts = null;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    for (let i = 0; i < 3; i++) {
      clock += NO_CI_AFTER_MS;
      await h.engine.reconcileRun(RUN);
      expect(loopOf().hold?.kind).not.toBe("stuck");
    }
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(loopOf().phase).toBe("ci");
  });

  it("with no github_logins configured, adopts a head pushed by the account gh acts as", async () => {
    config.operator.githubLogins = [];
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(loopOf().hold?.kind ?? null).toBeNull();
  });

  it("sends the seat nothing while the worktree move is refused: a CI failure waits for the move", async () => {
    h.descends = true;
    h.fastForwardResult = { ok: false, text: "diverged", transient: false };
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().branchMoved?.sha).toBe(SHA_B);
    const sentBefore = h.sent.length;
    const wakesBefore = h.wakes.length;
    for (let i = 0; i < 3; i++) {
      clock += ENGINE_TICK_MS;
      setPr({ ci: "failing", headSha: SHA_B });
      await h.engine.reconcileRun(RUN);
    }
    expect(h.sent).toHaveLength(sentBefore);
    expect(h.wakes).toHaveLength(wakesBefore);
    expect(h.excerpts).toEqual([]);
    expect(h.reruns).toEqual([]);
    // once the hub can move the worktree, the work goes on
    h.fastForwardResult = { ok: true };
    clock += ENGINE_TICK_MS;
    setPr({ ci: "failing", headSha: SHA_B });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().branchMoved).toBeUndefined();
    // the failed check is acted on now: re-run once, as for any first failure
    for (let i = 0; i < 2; i++) {
      clock += ENGINE_TICK_MS;
      setPr({ ci: "failing", headSha: SHA_B });
      await h.engine.reconcileRun(RUN);
    }
    expect(h.reruns.length).toBeGreaterThan(0);
  });

  it("follows only pushes by the operator's accounts; a foreign pusher stays in CI", async () => {
    h.descends = true;
    h.pusherLogins = ["op-login", "someone-else"];
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "ci", hold: null });
    expect(store.runPush(RUN)?.sha).toBe(SHA);
    expect(h.fastForwards).toEqual([]);
  });

  it("a seat commit made while the descent is checked is not lost: nothing is adopted that pass", async () => {
    const SHA_C = "c".repeat(40);
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    h.duringDescendant = () => {
      h.duringDescendant = undefined;
      store.addRunCommit({ runId: RUN, repoId: REPO, branch: BRANCH, sha: SHA_C, at: clock });
    };
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA);
    expect(store.followedCommits(RUN).size).toBe(0);
    expect(h.fastForwards).toEqual([]);
    expect(loopOf().hold?.kind ?? null).toBeNull();
  });

  it("holds the adoption while the seat is in a turn, then makes it once it is idle", async () => {
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA);
    expect(h.fastForwards).toEqual([]);
    expect(loopOf().hold?.kind ?? null).toBeNull();
    h.facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(h.fastForwards).toHaveLength(1);
  });

  it("logs each adoption as a FLIGHT decision", async () => {
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    const logged = store.flightDecisions(0, 50).filter((d) => d.about === "followed commit");
    expect(logged).toHaveLength(1);
    expect(logged[0]?.targetRunId).toBe(RUN);
    // the hub's own call, not a seat's or FLIGHT's
    expect(logged[0]?.seatId).toBeNull();
    expect(logged[0]?.basis).toContain("merge gate still counts it as outside");
  });

  it.each([true, null])(
    "never adopts the head of a PR with isCrossRepository %s",
    async (isCrossRepository) => {
      h.descends = true;
      setPr({ ci: "pending", headSha: SHA_B, isCrossRepository });
      report();
      await h.engine.reconcileRun(RUN);
      clock += NO_CI_AFTER_MS + 1000;
      await h.engine.reconcileRun(RUN);
      expect(loopOf()).toMatchObject({ phase: "ci", hold: null });
      expect(store.runPush(RUN)?.sha).toBe(SHA);
      expect(h.fastForwards).toEqual([]);
    },
  );

  it("never adopts the head of a PR other than the one the loop recorded", async () => {
    h.descends = true;
    // a PR on the run's branch that is not the run's recorded one (#99)
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    setLoop({ prNumber: 99 });
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA);
    expect(h.fastForwards).toEqual([]);
  });

  it("adopts nothing when the run's push changes while the descent is read, though no commit was made", async () => {
    const SHA_C = "c".repeat(40);
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    h.duringDescendant = () => {
      h.duringDescendant = undefined;
      store.setRunPush({ runId: RUN, sha: SHA_C, at: clock });
    };
    await h.engine.reconcileRun(RUN);
    expect(store.followedCommits(RUN).size).toBe(0);
    expect(h.fastForwards).toEqual([]);
  });

  it.each(["runPush", "newestRunCommit"] as const)(
    "the action reads %s again on its own",
    async (which) => {
      const SHA_C = "c".repeat(40);
      {
        h.descends = true;
        setPr({ ci: "pending", headSha: SHA_B });
        report();
        // The first recheck (after the descent read) sees the truth; the action's own read, the
        // second one after it, sees a change.
        let armed = false;
        let reads = 0;
        h.duringDescendant = () => {
          armed = true;
        };
        const real = store[which].bind(store);
        const spy = vi.spyOn(store, which).mockImplementation(((id: string) => {
          const got = real(id);
          if (!armed || got === null) return got;
          reads++;
          return reads >= 2 ? { ...got, sha: SHA_C } : got;
        }) as never);
        await h.engine.reconcileRun(RUN);
        spy.mockRestore();
        expect(reads).toBeGreaterThanOrEqual(2);
        expect(store.followedCommits(RUN).size).toBe(0);
        expect(h.fastForwards).toEqual([]);
      }
    },
  );

  it("drops a held worktree move once the loop's epoch changes, the push staying the same", async () => {
    h.descends = true;
    h.fastForwardResult = { ok: false, text: "diverged", transient: false };
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().branchMoved?.sha).toBe(SHA_B);
    setLoop({ epoch: loopOf().epoch + 1 });
    const tries = h.fastForwards.length;
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().branchMoved).toBeUndefined();
    expect(h.fastForwards).toHaveLength(tries);
  });

  it("a PR merged while the worktree move is refused takes the run to done", async () => {
    h.descends = true;
    h.fastForwardResult = { ok: false, text: "diverged", transient: false };
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().branchMoved?.sha).toBe(SHA_B);
    clock += ENGINE_TICK_MS;
    setPr({ ci: "passing", headSha: SHA_B, state: "merged", mergedAt: clock });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("done");
    expect(loopOf().branchMoved).toBeUndefined();
    // the publisher is told the run has ended
    expect(h.endedRuns).toContain(RUN);
  });

  it("tells the seat the install note that came with a worktree move", async () => {
    h.descends = true;
    h.fastForwardResult = {
      ok: true,
      installNote: "dependencies may have changed; install not run",
    };
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    const told = h.sent.filter((m) => m.key.includes(":branch-moved:"));
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain("Your branch moved to");
    expect(told[0]?.text).toContain("dependencies may have changed; install not run");
  });

  it("lets the publisher go of a run ended outside the engine", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    store.setRunEnded(RUN, clock, "ok", "operator");
    seatIdle(null);
    await h.engine.reconcileRun(RUN);
    expect(h.endedRuns).toContain(RUN);
  });

  it("a head added on top long after the push gets its own window: the first no is not a park, the next pass adopts it", async () => {
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA });
    report();
    await h.engine.reconcileRun(RUN);
    // twelve minutes on, still on the seat's push; then someone pushes on top
    clock += 12 * MIN;
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "pending", headSha: SHA_B });
    h.pusherLogins = ["stranger"]; // GitHub's push activity has not caught up
    await h.engine.reconcileRun(RUN);
    expect(loopOf().hold?.kind ?? null).toBeNull();
    expect(store.runPush(RUN)?.sha).toBe(SHA);
    h.pusherLogins = ["op-login"];
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(loopOf().hold?.kind ?? null).toBeNull();
  });

  it("goes from CI into review on the adopted head", async () => {
    h.descends = true;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    clock += ENGINE_TICK_MS;
    setPr({ ci: "passing", headSha: SHA_B });
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "review", hold: null });
  });

  it("stays in CI when the PR head does not descend from the push", async () => {
    h.descends = false;
    setPr({ ci: "pending", headSha: SHA_B });
    report();
    await h.engine.reconcileRun(RUN);
    clock += NO_CI_AFTER_MS + 1000;
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "ci", hold: null });
    expect(store.runPush(RUN)?.sha).toBe(SHA);
    expect(h.fastForwards).toEqual([]);
  });

  describe("the note's text is written for the operator", () => {
    const speaksToTheSeat =
      /ask the operator|ask them|tell the operator|the operator has been|Try again|your branch|your reply/;
    const parkedOn = async (text: string, transient: boolean) => {
      const r = { ok: false, text, transient } as const;
      h.pushResults = [r, r, r];
      report();
      for (let i = 0; i < 3; i++) {
        await h.engine.reconcileRun(RUN);
        clock += ENGINE_TICK_MS;
      }
      expect(loopOf().phase).toBe("parked");
      expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
      return store.notes()[0]?.text ?? "";
    };

    it.each([
      [
        "a secret",
        pushSecretText("apps/x.ts", 2, "GitHub token"),
        false,
        "only you can take it out",
      ],
      [
        "a commit message that would notify",
        pushReferenceText(SHA, "@octocat"),
        false,
        "only you can reword it",
      ],
      ["a push that failed", MC_PUSH_FAILED, true, "Check the connection"],
      ["a branch with no commit", MC_PUSH_NO_COMMIT, false, "Look at the branch"],
      ["a commit with no parent", MC_PUSH_ROOT, false, "Look at the branch"],
      ["a merge commit", MC_PUSH_MERGE, false, "Look at the branch"],
      ["origin having moved", originMovedText("feature/1-x"), false, "reset origin's branch"],
      [
        "a secret in the PR",
        prSecretText("PR body", 2, "GitHub token"),
        false,
        "report its evidence again",
      ],
      ["a named reference in the PR", prNamedRefText("&sol;"), false, "report its evidence again"],
      ["a mention in the PR", prNotifyText("@octocat"), false, "report its evidence again"],
      ["an unclosed block in the PR", MC_PR_UNCLOSED, false, "report its evidence again"],
    ])("for %s: what was refused and what they can do", async (_what, text, transient, does) => {
      const note = await parkedOn(text, transient);
      expect(note).toContain(text);
      expect(note).toContain(does);
      expect(note.toLowerCase()).toContain("message the seat");
      expect(note).not.toMatch(speaksToTheSeat);
    });
  });

  it("a transient refusal is retried and parks on the third", async () => {
    const down = { ok: false, text: "The push failed.", transient: true } as const;
    h.pushResults = [down, down, down];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "ci", transient: 1, lastRefusal: "The push failed." });
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "ci", transient: 2 });
    clock += ENGINE_TICK_MS;
    await h.engine.reconcileRun(RUN);
    expect(h.pushes).toHaveLength(3);
    expect(loopOf()).toMatchObject({
      phase: "parked",
      hold: { kind: "refused", reason: "The push failed." },
    });
    expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
  });

  it("counts one transient refusal per tick, however often it is tried", async () => {
    const down = { ok: false, text: "The push failed.", transient: true } as const;
    h.pushResults = [down, down, down, down, down];
    report();
    for (let i = 0; i < 5; i++) await h.engine.reconcileRun(RUN);
    // five tries inside one tick: a minute of outage costs one of the three
    expect(h.pushes).toHaveLength(5);
    expect(loopOf()).toMatchObject({ phase: "ci", transient: 1 });
    clock += ENGINE_TICK_MS;
    h.pushResults = [down];
    await h.engine.reconcileRun(RUN);
    expect(loopOf().transient).toBe(2);
  });

  it("counts a tick that arrives a little short of the minute", async () => {
    const down = { ok: false, text: "The push failed.", transient: true } as const;
    h.pushResults = [down, down, down, down];
    report();
    await h.engine.reconcileRun(RUN);
    clock += ENGINE_TICK_MS / 2 - 1;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().transient).toBe(1);
    clock += 1;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().transient).toBe(2);
    clock += ENGINE_TICK_MS - 1000;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().transient).toBe(3);
  });

  it("counts a new commit's first refusal at once, however recent the last was", async () => {
    const down = { ok: false, text: "The push failed.", transient: true } as const;
    h.pushResults = [down, down];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().transient).toBe(1);
    clock += 1000;
    report("Changed it again", SHA_B);
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ pushFor: SHA_B, transient: 1 });
  });

  it("counts the first refusal after the operator's message at once", async () => {
    const down = { ok: false, text: "The push failed.", transient: true } as const;
    h.pushResults = [down, down];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().transient).toBe(1);
    setLoop({
      phase: "parked",
      hold: { kind: "stuck", reason: "stuck", ended: false, worktree: null, wake: false },
    });
    clock += 1000;
    await h.engine.onOperatorMessage(RUN);
    // working again; the seat reports the same commit once more
    clock += 1000;
    store.addEvidence(RUN, "Changed the thing again", clock);
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "ci", transient: 1 });
  });

  it("a push that succeeds clears the count before the PR step", async () => {
    report();
    setLoop({
      phase: "ci",
      reportedEvidenceId: 1,
      pushFor: SHA,
      pushStartedAt: clock,
      transient: 2,
      lastRefusal: "old",
      cardFor: "ci:0",
    });
    h.prResults = [{ ok: false, text: "The PR failed.", transient: true }];
    await h.engine.reconcileRun(RUN);
    // 0 from the push, then 1 for the PR: without the reset it would be 3, and parked
    expect(loopOf()).toMatchObject({ phase: "ci", transient: 1, lastRefusal: "The PR failed." });
  });

  it("looks again at once after a PR step that named no PR", async () => {
    h.prResults = [{ ok: true, prNumber: null }];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().prNumber).toBe(12);
  });

  it("stops the pass at a park: no line goes out after it", async () => {
    h.pushResults = [{ ok: false, text: "Push refused.", transient: false }];
    // rate-limited, and past its reset: a Carry on is due in ci
    store.setSeatSession({ ...(store.seatSession(SEAT) as SeatSessionRow), state: "parked" });
    h.facts = { inTurn: false, resumedAt: null, rateLimitedUntil: clock - 1 };
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("parked");
    expect(h.sent).toEqual([]);
  });

  it("a commit that lands inside the PR step is pushed next, not parked", async () => {
    h.duringOpenPr = () => {
      h.duringOpenPr = null;
      clock += 1000;
      commit(SHA_B);
    };
    report();
    await h.engine.reconcileRun(RUN);
    // push A, the PR step sees the branch has moved (no number), push B, then the PR
    expect(h.pushes).toHaveLength(2);
    expect(h.openCalls).toBe(2);
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(loopOf()).toMatchObject({ phase: "ci", prNumber: 12, transient: 0, hold: null });
    expect(h.prs).toHaveLength(1);
  });

  it("when the PR step keeps finding the tip wrong, it keeps the refusal in CI", async () => {
    report();
    store.setRunPush({ runId: RUN, sha: SHA, at: clock });
    setLoop({ phase: "ci", reportedEvidenceId: 1, pushFor: SHA, pushStartedAt: clock });
    h.prResults = Array.from({ length: 10 }, () => ({
      ok: true as const,
      prNumber: null,
      tipMoved: true,
    }));
    await h.engine.reconcileRun(RUN);
    expect(loopOf().lastRefusal).toBe(TIP_MOVED);
    clock += 11 * MIN;
    await h.engine.reconcileRun(RUN);
    expect(loopOf()).toMatchObject({ phase: "ci", hold: null, lastRefusal: TIP_MOVED });
  });

  it("stops looking again after four passes", async () => {
    h.prResults = Array.from({ length: 10 }, () => ({
      ok: true as const,
      prNumber: null,
      tipMoved: true,
    }));
    report();
    await h.engine.reconcileRun(RUN);
    // pass 1 pushes, passes 2 to 4 try the PR
    expect(h.pushes).toHaveLength(1);
    expect(h.openCalls).toBe(3);
  });

  it("a PR refusal parks the same way", async () => {
    h.prResults = [{ ok: false, text: "an earlier PR is open on this branch", transient: false }];
    report();
    await h.engine.reconcileRun(RUN);
    expect(loopOf().hold?.reason).toBe("an earlier PR is open on this branch");
  });
});

describe("restarts lose nothing", () => {
  const inCiState = (over: Partial<RunLoop> = {}) =>
    setLoop({
      phase: "ci",
      reportedEvidenceId: 1,
      pushFor: SHA,
      pushStartedAt: clock,
      cardFor: "ci:0",
      ...over,
    });

  it("after the report, before the push: the next pass pushes", async () => {
    report();
    // the loop was stored by a pass that died before its actions ran
    inCiState();
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    await h.engine.tick();
    expect(h.pushes).toEqual([RUN]);
    expect(h.prs).toHaveLength(1);
  });

  it("after the push, before the PR: opens the PR without pushing again", async () => {
    report();
    store.setRunPush({ runId: RUN, sha: SHA, at: clock });
    inCiState();
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    await h.engine.tick();
    expect(h.pushes).toEqual([]);
    expect(h.prs).toHaveLength(1);
  });

  it("after the PR opened, before its number was stored: finds it by branch and start time", async () => {
    report();
    store.setRunPush({ runId: RUN, sha: SHA, at: clock });
    inCiState();
    setPr({ ci: "pending" });
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    await h.engine.tick();
    expect(h.pushes).toEqual([]);
    expect(h.prs).toEqual([]);
    expect(loopOf().prNumber).toBe(12);
  });

  it("an earlier run's merged PR on the same branch is not this run's", async () => {
    setPr({ state: "merged", mergedAt: START - MIN, createdAt: START - 60 * MIN, ci: "passing" });
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(h.ended).toEqual([]);
    expect(h.taken).toEqual([]);
    expect(loopOf()).toMatchObject({ phase: "working", prNumber: null });
  });

  it("a resumed seat gets one carry-on line per hub start", async () => {
    h.facts = { inTurn: false, resumedAt: HUB + 1000, rateLimitedUntil: null };
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(sentKeys()).toEqual([`resume:${RUN}:${HUB}`]);
    expect(h.sent[0]?.text).toContain("Carry on with mc#7");
  });

  it("restarting while rate-limited sends one Carry on, however the limit resets", async () => {
    store.setSeatSession({ ...(store.seatSession(SEAT) as SeatSessionRow), state: "parked" });
    h.facts = { inTurn: false, resumedAt: HUB + 1000, rateLimitedUntil: null };
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(sentKeys()).toEqual([`resume:${RUN}:${HUB}`]);
    expect(noteKeys()).toContain(`ratelimit:${RUN}`);
    expect(store.notes().find((n) => n.key === `ratelimit:${RUN}`)?.kind).toBe("ratelimit");
  });

  it("untakes a queue row whose run never began, and keeps one whose run is active", () => {
    store.replaceQueue(SEAT, [
      { repoId: REPO, issue: 7 },
      { repoId: REPO, issue: 8 },
    ]);
    store.takeQueued(SEAT, clock - 10 * MIN);
    h.engine.stop();
    // the seat's active run is on issue 7: the take is real
    h.engine = h.make();
    h.engine.start();
    expect(store.queue(SEAT)[0]?.takenAt).not.toBeNull();
    // a take for an issue the seat is not running is given back
    store.dropQueued(SEAT, REPO, 7);
    store.replaceQueue(SEAT, [{ repoId: REPO, issue: 9 }]);
    store.untake(SEAT, REPO, 7);
    store.takeQueued(SEAT, clock - 10 * MIN);
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    expect(store.queue(SEAT).every((q) => q.takenAt === null)).toBe(true);
  });
});

describe("The operator's message", () => {
  async function parkOnCi(): Promise<void> {
    report();
    await h.engine.reconcileRun(RUN);
    await failCi();
    await h.engine.reconcileRun(RUN);
    setLoop({
      phase: "parked",
      hold: {
        kind: "ci",
        reason: "CI failed 3 times; last on aaaaaaa",
        ended: false,
        worktree: null,
        wake: false,
      },
      ciFails: 3,
    });
    await h.engine.reconcileRun(RUN);
  }

  it("the run's profile try limit parks CI on the first real failure at tries 1", async () => {
    giveProfile({ tries: 1 });
    report();
    await h.engine.reconcileRun(RUN);
    // the first failure is re-run; the second is the real one
    await failCi();
    await h.engine.reconcileRun(RUN);
    expect(store.run(RUN)?.loop?.hold).toMatchObject({
      kind: "ci",
      reason: "CI failed 1 times; last on aaaaaaa",
    });
  });

  it("the engine parks at the snapshot loop's CI cap", async () => {
    const feature = profileLoopOf(DEFAULT_PROFILES.find((p) => p.name === "feature") as Profile);
    if (feature === null) throw new Error("no feature loop");
    giveProfile({
      tries: 3,
      loop: {
        ...feature,
        returns: feature.returns.map((r) => (r.id === "ci-fail" ? { ...r, cap: 2 } : r)),
      },
    });
    setLoop({ ciFails: 1 });
    report();
    await h.engine.reconcileRun(RUN);
    await failCi();
    await h.engine.reconcileRun(RUN);
    expect(store.run(RUN)?.loop?.hold).toMatchObject({
      kind: "ci",
      reason: "CI failed 2 times; last on aaaaaaa",
    });
  });

  it("display gates, checks and max tries cannot bypass the executable CI gate", async () => {
    giveProfile({
      tries: 1,
      steps: [
        {
          name: "verify",
          phase: "ci",
          gate: false,
          max: 10,
          checks: [{ kind: "agent", text: "Finished" }],
        },
      ],
    });
    report();
    await h.engine.reconcileRun(RUN);
    await failCi();
    await h.engine.reconcileRun(RUN);
    expect(store.run(RUN)?.loop?.hold).toMatchObject({
      kind: "ci",
      reason: "CI failed 1 times; last on aaaaaaa",
    });
    expect(h.steps).not.toContain("merge");
  });

  it("un-parks a parked run, and its next park has a new blocked key", async () => {
    await parkOnCi();
    expect(noteKeys()).toContain(`blocked:${RUN}:0`);
    clock += MIN;
    await h.engine.onOperatorMessage(RUN);
    expect(loopOf()).toMatchObject({
      epoch: 1,
      hold: null,
      ciFails: 0,
      transient: 0,
      lastRefusal: null,
      unparkedAt: clock,
    });
    expect(loopOf().phase).not.toBe("parked");
    expect(loopTexts()).toContain("resumed by CAPCOM");
    expect(noteKeys()).not.toContain(`blocked:${RUN}:0`);
    // it parks again: the key is new
    setPr({ state: "closed" });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().hold?.kind).toBe("pr-closed");
    expect(noteKeys()).toEqual([`blocked:${RUN}:1`]);
  });

  it("a closed PR parks the run and writes nothing", async () => {
    await parkOnCi();
    clock += MIN;
    await h.engine.onOperatorMessage(RUN);
    h.pushes.length = 0;
    h.steps.length = 0;
    h.moves.length = 0;
    h.statusCalls.length = 0;
    setPr({ state: "closed" });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("parked");
    expect(loopOf().hold?.kind).toBe("pr-closed");
    expect(h.pushes).toEqual([]);
    expect(h.steps).toEqual([]);
    expect(h.moves).toEqual([]);
    expect(h.statusCalls).toEqual([]);
  });

  it("FLIGHT's un-park records resumed by FLIGHT", async () => {
    await parkOnCi();
    clock += MIN;
    await h.engine.onOperatorMessage(RUN, "FLIGHT");
    expect(loopOf().hold?.kind ?? null).toBeNull();
    expect(loopTexts()).toContain("resumed by FLIGHT");
    expect(loopTexts()).not.toContain("resumed by CAPCOM");
  });

  it("FLIGHT's un-park is limited to the kinds it names, re-checked after waiting", async () => {
    await parkOnCi();
    // the park changes to budget while the call waits its turn on the run's chain
    const waiting = operate(RUN, "FLIGHT", { kinds: ["ci"] });
    setLoop({
      phase: "parked",
      hold: { kind: "budget", reason: "over", ended: false, worktree: null, wake: false },
    });
    expect(await waiting).toBe(false);
    expect(loopOf()).toMatchObject({ phase: "parked", epoch: 0, budgetExtra: 0 });
    // FLIGHT never lifts a budget park, even when it names no kinds
    expect(await operate(RUN, "FLIGHT")).toBe(false);
    expect(loopOf().phase).toBe("parked");
    // a kind it names is lifted, and the call says so
    setLoop({
      phase: "parked",
      hold: { kind: "ci", reason: "x", ended: false, worktree: null, wake: false },
    });
    expect(await operate(RUN, "FLIGHT", { kinds: ["ci"] })).toBe(true);
    expect(loopOf().hold?.kind ?? null).toBeNull();
  });

  it("a parked run whose push is on origin with its PR open goes back to ci, from now", async () => {
    await parkOnCi();
    clock += 40 * MIN;
    setPr({ ci: "pending" });
    await h.engine.onOperatorMessage(RUN);
    // pushed 40 minutes ago and still pending: the clocks run from the message
    expect(loopOf()).toMatchObject({ phase: "ci", pushStartedAt: clock, unparkedAt: clock });
  });

  it("a parked run whose push landed but whose PR never opened goes to ci and tries the PR again", async () => {
    report();
    store.setRunPush({ runId: RUN, sha: SHA, at: clock });
    setLoop({
      phase: "parked",
      hold: {
        kind: "stuck",
        reason: "gh pr create failed",
        ended: false,
        worktree: null,
        wake: false,
      },
      reportedEvidenceId: 1,
      pushFor: SHA,
    });
    h.sent.length = 0;
    clock += 40 * MIN;
    await h.engine.onOperatorMessage(RUN);
    expect(h.openCalls).toBe(1);
    expect(h.sent).toEqual([]);
    expect(loopOf()).toMatchObject({ phase: "ci", prNumber: 12, pushFor: SHA, unparkedAt: clock });
  });

  it("a parked run whose newest commit is not pushed goes back to working", async () => {
    report();
    setLoop({
      phase: "parked",
      hold: { kind: "stuck", reason: "gone quiet", ended: false, worktree: null, wake: false },
      reportedEvidenceId: 1,
    });
    await h.engine.onOperatorMessage(RUN);
    expect(h.openCalls).toBe(0);
    expect(loopOf().phase).toBe("working");
  });

  it("a ruling park resumes into review, a budget park raises the ceiling", async () => {
    setLoop({
      phase: "parked",
      hold: { kind: "ruling", reason: "ruled", ended: false, worktree: null, wake: false },
    });
    await h.engine.onOperatorMessage(RUN);
    expect(loopOf().phase).toBe("review");
    setLoop({
      phase: "parked",
      hold: { kind: "budget", reason: "over", ended: false, worktree: null, wake: false },
    });
    await h.engine.onOperatorMessage(RUN);
    expect(loopOf()).toMatchObject({ phase: "working", budgetExtra: 1000 });
  });

  describe("the template's dollar cap", () => {
    const spend = (vendor: "claude" | "codex" = "claude"): void => {
      giveProfile({ budgetUsd: 12.5 });
      store.upsertRun({ ...(store.run(RUN) as Run), costUsd: 12.5 });
      if (vendor === "codex") {
        // `upsertRun` never rewrites a run's vendor either
        const db = new DatabaseSync(join(dir, "mc.sqlite"));
        try {
          db.prepare("UPDATE runs SET vendor = 'codex' WHERE id = ?").run(RUN);
        } finally {
          db.close();
        }
      }
    };

    it("stops a Claude run that has spent its cap, and Resume refuses it", async () => {
      spend();
      await h.engine.tick();
      expect(loopOf()).toMatchObject({
        phase: "parked",
        hold: { kind: "budget", reason: "used $12.50 of a $12.50 budget" },
      });
      expect(await h.engine.onOperatorMessage(RUN)).toEqual({
        lifted: false,
        reason: "not-parked",
      });
      expect(loopOf().phase).toBe("parked");
    });

    it("gives a Codex run no dollar cap", async () => {
      spend("codex");
      await h.engine.tick();
      expect(loopOf().hold?.kind ?? null).toBeNull();
    });
  });

  it.each(["ruling", "review-failed"] as const)(
    "a %s park resumes without a review waiver",
    async (kind) => {
      setLoop({
        phase: "parked",
        hold: { kind, reason: "held", ended: false, worktree: null, wake: false },
      });
      await h.engine.onOperatorMessage(RUN);
      expect(loopOf()).toMatchObject({ phase: "review", reviewWaivedSha: null });
    },
  );

  it("does nothing to a run that is not parked, has ended, or whose PR was closed", async () => {
    const before = JSON.stringify(loopOf());
    await h.engine.onOperatorMessage(RUN);
    expect(JSON.stringify(loopOf())).toBe(before);

    setLoop({
      phase: "parked",
      hold: { kind: "pr-closed", reason: "closed", ended: false, worktree: null, wake: false },
    });
    await h.engine.onOperatorMessage(RUN);
    expect(loopOf()).toMatchObject({ phase: "parked", epoch: 0 });

    setLoop({
      phase: "parked",
      hold: { kind: "ci", reason: "x", ended: true, worktree: null, wake: false },
    });
    await h.engine.onOperatorMessage(RUN);
    expect(loopOf()).toMatchObject({ phase: "parked", epoch: 0 });

    setLoop({
      phase: "parked",
      hold: { kind: "ci", reason: "x", ended: false, worktree: null, wake: false },
    });
    store.setRunEnded(RUN, clock, "ok", "operator");
    await h.engine.onOperatorMessage(RUN);
    expect(loopOf()).toMatchObject({ phase: "parked", epoch: 0 });
  });
});

describe("a run that ends", () => {
  const stop = () => {
    store.setRunEnded(RUN, clock, "ok", "operator");
    seatIdle(null);
  };

  it("Stop parks the run as ended, with no line, its card Blocked and its note raised", async () => {
    stop();
    for (const fn of h.listeners) {
      fn({ kind: "run-ended", seatId: SEAT, runId: RUN, endedBy: "operator" });
    }
    await h.engine.tick();
    expect(loopOf()).toMatchObject({
      phase: "parked",
      hold: {
        kind: "ended",
        reason: "run ended (stopped)",
        ended: true,
        worktree: null,
        wake: false,
      },
    });
    expect(h.sent).toEqual([]);
    expect(h.moves.map((m) => m.column)).toEqual(["Blocked"]);
    expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
  });

  it("a crash parks it the same way, naming the crash", async () => {
    store.setRunEnded(RUN, clock, "failed", "exit");
    await h.engine.tick();
    expect(loopOf().hold?.reason).toBe("run ended (the process crashed)");
  });

  it("keeps trying until the Blocked move and the note have landed, then stops", async () => {
    stop();
    h.moveFails = true;
    await h.engine.tick();
    expect(loopOf().cardFor).not.toBe("parked:0");
    // the note is lost too
    store.clearNote(`blocked:${RUN}:0`, clock);
    h.moveFails = false;
    await h.engine.tick();
    expect(loopOf().cardFor).toBe("parked:0");
    expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
    const moves = h.moves.length;
    await h.engine.tick();
    await h.engine.tick();
    expect(h.moves).toHaveLength(moves);
    expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
  });

  it("a merged PR found after Stop ends nothing and starts nothing while the seat is busy", async () => {
    stop();
    seatIdle("other-run");
    setPr({ state: "merged", mergedAt: clock, ci: "passing" });
    setLoop({ prNumber: 12 });
    await h.engine.tick();
    expect(h.taken).toEqual([]);
  });
});

describe("merged", () => {
  it("clears missing-report notes at the hub time before notifying attention", async () => {
    const key = `no_report:${RUN}`;
    store.raiseNote({
      key,
      kind: "flag",
      runId: RUN,
      seatId: SEAT,
      repoId: REPO,
      text: "Missing report",
      at: clock - 1000,
    });
    setPr({ state: "merged", mergedAt: clock });
    setLoop({
      prNumber: 12,
      phase: "parked",
      hold: { kind: "silent", reason: "no report", ended: true, worktree: null, wake: false },
    });
    const cleared: unknown[] = [];
    const db = new DatabaseSync(join(dir, "mc.sqlite"));
    const emit = vi.spyOn(ChangeBus.prototype, "emit").mockImplementation((topic) => {
      if (topic === "attention")
        cleared.push(
          db.prepare("SELECT cleared_at FROM attention_notes WHERE key = ?").get(key)?.cleared_at,
        );
    });
    try {
      await h.engine.reconcileRun(RUN);
      expect(loopOf().phase).toBe("done");
      expect(cleared.length).toBeGreaterThan(0);
      expect(cleared.every((at) => at === clock)).toBe(true);
      expect(noteKeys()).not.toContain(key);
    } finally {
      emit.mockRestore();
      db.close();
    }
  });

  it("ends the run once and starts the next ticket once", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    setPr({ state: "merged", ci: "passing", mergedAt: clock });
    await h.engine.reconcileRun(RUN);
    expect(h.ended).toEqual([RUN]);
    expect(h.taken).toEqual([SEAT]);
    expect(loopOf().phase).toBe("done");
    expect(loopTexts()).toContain("merged");
    expect(noteKeys()).toEqual([]);
    // the end is the engine's own: no second pass, however often it ticks
    for (const fn of h.listeners) {
      fn({ kind: "run-ended", seatId: SEAT, runId: RUN, endedBy: "engine" });
    }
    await h.engine.tick();
    await h.engine.tick();
    expect(h.ended).toHaveLength(1);
    // the seat is idle with no run now, so each tick asks it to take again (the real takeNext
    // does nothing without a queued ticket)
    expect(h.taken).toEqual([SEAT, SEAT, SEAT]);
  });
});

describe("taking by rule", () => {
  // the shared beforeEach has ticked once, with the seat holding a live run
  beforeEach(() => {
    h.refills.length = 0;
    h.taken.length = 0;
  });

  it("paused seats wait through a restart; other seats take and unpausing resumes", async () => {
    seatIdle(null);
    config.crew?.sessions[0]?.seats.push({
      id: "guido-2",
      role: "GUIDO",
      accountId: "claude-main",
      model: "haiku",
      area: [],
    });
    store.setSetting(
      "crew.paused",
      JSON.stringify({ seats: [SEAT], reason: "Save tokens", at: clock, by: "operator" }),
    );
    h.engine.stop();
    store.close();
    store = new Store(join(dir, "mc.sqlite"));
    h.engine = h.make();
    h.engine.start();
    await h.engine.tick();
    expect(h.taken).toEqual(["guido-2"]);
    h.taken.length = 0;
    store.setSetting("crew.paused", "null");
    await h.engine.tick();
    expect(h.taken).toEqual([SEAT, "guido-2"]);
  });

  it("an all-seat pause starts no tickets", async () => {
    seatIdle(null);
    store.setSetting(
      "crew.paused",
      JSON.stringify({ seats: "all", reason: "Save tokens", at: clock, by: "operator" }),
    );
    await h.engine.tick();
    expect(h.taken).toEqual([]);
  });

  it("a run-bound exception never deals another ticket after its run ends", async () => {
    const pause = { seats: [SEAT], reason: "Keep new work paused", at: clock, by: "operator" };
    writeCrewPause(
      store,
      pauseWithout(pause, SEAT, {
        runId: RUN,
        by: "FLIGHT",
        at: clock,
        reason: "Finish this run only",
      }),
      clock,
    );
    store.setRunEnded(RUN, clock, "ok", "engine");
    seatIdle(null);
    await h.engine.tick();
    expect(h.taken).toEqual([]);
    expect(store.getSetting("crew.paused")).not.toBe("null");
    writeCrewPause(store, null, clock);
    await h.engine.tick();
    expect(h.taken).toContain(SEAT);
  });

  it("a tick refills the queues, then asks each idle writer seat with no run to take", async () => {
    seatIdle(null);
    await h.engine.tick();
    expect(h.refills).toEqual([0]);
    expect(h.taken).toEqual([SEAT]);
  });

  it("asks a seat with no seat row, and one whose run has ended", async () => {
    config.crew?.sessions[0]?.seats.push({
      id: "guido-2",
      role: "GUIDO",
      accountId: "claude-main",
      model: "haiku",
      area: ["apps/**"],
    });
    await h.engine.tick();
    expect(h.taken).toEqual(["guido-2"]);
    h.taken.length = 0;
    store.setRunEnded(RUN, clock, "ok", "engine");
    await h.engine.tick();
    // the seat row still names the run, which has ended
    expect(h.taken).toEqual([SEAT, "guido-2"]);
  });

  it("gives back a stale take before the seats take", async () => {
    seatIdle(null);
    const seen: (number | null | undefined)[] = [];
    h.engine.stop();
    h.engine = h.make({
      takeNext: async () => void seen.push(store.queue(SEAT)[0]?.takenAt),
    });
    h.engine.start();
    // (after start, which gives every take back itself)
    store.replaceQueue(SEAT, [{ repoId: REPO, issue: 9 }]);
    store.takeQueued(SEAT, clock - 10 * MIN);
    await h.engine.tick();
    expect(seen).toEqual([null]);
  });

  it("asks only writer seats", async () => {
    config.crew?.sessions[0]?.seats.push({
      id: "retro",
      role: "RETRO",
      accountId: "claude-main",
      model: "haiku",
      area: [],
    });
    store.setRunEnded(RUN, clock, "ok", "engine");
    seatIdle(null);
    await h.engine.tick();
    expect(h.taken).toEqual([SEAT]);
  });

  it.each(["stopped", "error", "starting", "running", "parked"] as const)(
    "never asks a %s seat",
    async (state) => {
      store.setSeatSession({
        seatId: SEAT,
        runId: null,
        cliSessionId: "cli-1",
        state,
        reason: null,
        worktree: join(dir, "wt"),
        updatedAt: clock,
      });
      await h.engine.tick();
      expect(h.taken).toEqual([]);
    },
  );

  it("never asks an idle seat that holds a live run", async () => {
    store.upsertRun(run());
    seatIdle(RUN);
    await h.engine.tick();
    expect(h.taken).toEqual([]);
  });

  it("a refill that throws is logged and takes nothing", async () => {
    seatIdle(null);
    h.engine = h.make({
      refillQueues: async () => {
        throw new Error("rules unreadable");
      },
    });
    h.engine.start();
    await h.engine.tick();
    expect(h.taken).toEqual([]);
    expect(h.logs.some((l) => l.includes("refill: rules unreadable"))).toBe(true);
  });
});

describe("the note sweep", () => {
  const note = (key: string, kind: "blocked" | "review" | "flag" | "ratelimit") =>
    store.raiseNote({ key, kind, runId: RUN, seatId: SEAT, repoId: REPO, text: key, at: clock });

  it("clears an ended run's review, flag and rate-limit notes, and its blocked note once its PR is done", async () => {
    setLoop({
      phase: "parked",
      hold: {
        kind: "ended",
        reason: "run ended (stopped)",
        ended: true,
        worktree: null,
        wake: false,
      },
      cardFor: "parked:0",
    });
    store.setRunEnded(RUN, clock, "ok", "operator");
    seatIdle(null);
    note(`blocked:${RUN}:0`, "blocked");
    note(`review:${RUN}:${SHA}`, "review");
    note(`flag:${RUN}:hard-rules:${SHA}`, "flag");
    note(`ratelimit:${RUN}`, "ratelimit");
    await h.engine.tick();
    expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
    setLoop({ prNumber: 12 });
    setPr({ state: "closed" });
    await h.engine.tick();
    expect(noteKeys()).toEqual([]);
  });

  describe("an ended run's blocked note", () => {
    beforeEach(async () => {
      store.setRunEnded(RUN, clock, "ok", "operator");
      seatIdle(null);
      await h.engine.tick();
      expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
    });

    it("stays while the card is where the hub could not move it", async () => {
      // the move failed (or the repo is a draft one): the card was never in Blocked
      store.replaceBoard(REPO, [item({ status: "In progress" })]);
      await h.engine.tick();
      expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
    });

    it("clears once the card the hub moved to Blocked has left it", async () => {
      const id = store.addBoardMove({
        runId: RUN,
        repoId: REPO,
        issue: 7,
        column: "Blocked",
        state: "pending",
        detail: null,
        at: clock,
      });
      store.finishBoardMove(id, "done", null, clock);
      store.replaceBoard(REPO, [item({ status: "Blocked", state: "blocked" })]);
      await h.engine.tick();
      expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
      store.replaceBoard(REPO, [item({ status: "In progress" })]);
      await h.engine.tick();
      expect(noteKeys()).toEqual([]);
    });

    it("clears once another run has taken the ticket", async () => {
      store.upsertRun(run({ id: "later", seq: 2, startedAt: START + 20 * MIN, loop: undefined }));
      await h.engine.tick();
      expect(noteKeys()).toEqual([]);
    });
  });

  it("leaves a live run's notes alone", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    expect(noteKeys()).toEqual([`review:${RUN}:${SHA}`]);
    await h.engine.tick();
    expect(noteKeys()).toEqual([`review:${RUN}:${SHA}`]);
  });
});

describe("off", () => {
  it("does nothing when disabled", async () => {
    h.engine.stop();
    h.listeners.clear();
    h.engine = h.make({ enabled: false });
    h.engine.start();
    report();
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRepo(REPO);
    await h.engine.tick();
    await h.engine.onOperatorMessage(RUN);
    expect(h.listeners.size).toBe(0);
    expect(h.pushes).toEqual([]);
    expect(h.moves).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(store.notes()).toEqual([]);
    expect(loopOf()).toMatchObject({ phase: "working" });
    expect(h.engine.status()).toEqual({ on: false, note: null });
  });

  it("does nothing while another process holds the crew lock", async () => {
    h.engine.stop();
    h.engine = h.make({ crewOn: () => false });
    h.engine.start();
    report();
    await h.engine.reconcileRun(RUN);
    expect(h.pushes).toEqual([]);
  });

  it("reports a repo whose rules cannot be read", async () => {
    h.rules = async () => new RepoRulesError("mc: the Mission Control section has no yaml block");
    await h.engine.tick();
    expect(h.engine.status()).toEqual({
      on: true,
      note: "mc: the Mission Control section has no yaml block",
    });
  });
});

describe("boot", () => {
  const staleTake = () => {
    store.replaceQueue(SEAT, [{ repoId: REPO, issue: 9 }]);
    store.takeQueued(SEAT, clock - 10 * MIN);
  };

  it("never throws or writes while the supervisor does not hold the lock", async () => {
    staleTake();
    h.engine.stop();
    h.seatThrows = true;
    h.engine = h.make({ crewOn: () => false });
    expect(() => h.engine.start()).not.toThrow();
    await expect(h.engine.tick()).resolves.toBeUndefined();
    expect(store.queue(SEAT)[0]?.takenAt).not.toBeNull();
    expect(h.pushes).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it("does its work once the lock is held: start() reconciles, and the next tick untakes", async () => {
    report();
    staleTake();
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.pushes).toEqual([RUN]);
    expect(store.queue(SEAT)[0]?.takenAt).toBeNull();
  });

  it("start() untakes a take of any age, where a tick leaves a fresh one", async () => {
    store.replaceQueue(SEAT, [{ repoId: REPO, issue: 9 }]);
    store.takeQueued(SEAT, clock - 1000);
    await h.engine.tick();
    expect(store.queue(SEAT)[0]?.takenAt).not.toBeNull();
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    expect(store.queue(SEAT)[0]?.takenAt).toBeNull();
  });

  it("start() keeps the take of a run that is active on the ticket", () => {
    store.upsertRun(run({ ticket: `${REPO}#9` }));
    store.replaceQueue(SEAT, [{ repoId: REPO, issue: 9 }]);
    store.takeQueued(SEAT, clock - 1000);
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    expect(store.queue(SEAT)[0]?.takenAt).not.toBeNull();
  });

  it("start() survives a read that fails", () => {
    staleTake();
    h.engine.stop();
    h.seatThrows = true;
    h.engine = h.make();
    expect(() => h.engine.start()).not.toThrow();
    expect(h.logs.join("\n")).toContain("start:");
  });

  it("sweeps an ended run's stale notes at start", () => {
    store.setRunEnded(RUN, clock, "ok", "operator");
    seatIdle(null);
    store.raiseNote({
      key: `review:${RUN}:${SHA}`,
      kind: "review",
      runId: RUN,
      seatId: SEAT,
      repoId: REPO,
      text: "old",
      at: clock,
    });
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    expect(noteKeys()).toEqual([]);
  });

  it("leaves a stale take of a seat that is not configured alone, quietly", () => {
    store.replaceQueue("ghost", [{ repoId: REPO, issue: 9 }]);
    store.takeQueued("ghost", clock - 10 * MIN);
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    expect(h.logs).toEqual([]);
    expect(store.queue("ghost")[0]?.takenAt).not.toBeNull();
  });

  it("gives a stale take back on the tick, not only at start", async () => {
    store.replaceQueue(SEAT, [{ repoId: REPO, issue: 9 }]);
    store.takeQueued(SEAT, clock - 10 * MIN);
    await h.engine.tick();
    expect(store.queue(SEAT)[0]?.takenAt).toBeNull();
  });

  it("leaves a run whose seat is no longer configured alone, quietly", async () => {
    store.upsertRun(run({ id: "ghost-run", agentId: "ghost", seq: 2, ticket: `${REPO}#8` }));
    await h.engine.tick();
    await h.engine.reconcileRun("ghost-run");
    expect(h.logs).toEqual([]);
    expect(loopOf()).toMatchObject({ phase: "working" });
  });
});

describe("tick snapshots", () => {
  it("reads pull requests once per repo and notes once per tick", async () => {
    setPr();
    setLoop({ phase: "review", prNumber: 12 });
    const pullRequests = vi.spyOn(store, "pullRequests");
    const notes = vi.spyOn(store, "notes");

    await h.engine.tick();

    expect(pullRequests).toHaveBeenCalledTimes(1);
    expect(notes).toHaveBeenCalledTimes(1);
  });

  it("keeps a reconcile outside a tick on fresh PR rows", async () => {
    setPr({ ci: "pending" });
    setLoop({ phase: "review", prNumber: 12 });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refilling = false;
    h.engine.stop();
    h.engine = h.make({
      refillQueues: async () => {
        refilling = true;
        await held;
      },
    });
    h.engine.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const pullRequests = vi.spyOn(store, "pullRequests");
    const tick = h.engine.tick();
    try {
      await vi.waitFor(() => expect(refilling).toBe(true));
      const readsDuringTick = pullRequests.mock.calls.length;
      setPr({ ci: "passing" });

      await h.engine.reconcileRepo(REPO);

      expect(pullRequests.mock.calls.length).toBeGreaterThan(readsDuringTick);
    } finally {
      release();
      await tick;
    }
  });
});

describe("FLIGHT settles a ruling", () => {
  /** The author ruled on the CI failure on SHA: parked as `ruling`, PR 12 open with head SHA. */
  async function ruled(): Promise<void> {
    commit();
    store.setRunPush({ runId: RUN, sha: SHA, at: clock });
    setPr({ ci: "failing" });
    setLoop({
      phase: "parked",
      prNumber: 12,
      ciFailedSha: SHA,
      ciFails: 1,
      relayedSha: SHA,
      cardFor: "working:0",
      hold: { kind: "ruling", reason: "ruled", ended: false, worktree: null, wake: false },
    });
  }
  const accept = () => h.engine.acceptRuling(RUN);

  it("re-runs once, waits while it runs, then accepts a pass and clears the failure", async () => {
    await ruled();
    expect(await accept()).toEqual({ kind: "rerun", sha: SHA });
    expect(h.rulingReruns).toEqual([{ repo: "o/mc", sha: SHA }]);
    expect(loopOf().rulingRerun).toEqual({
      sha: SHA,
      runs: [{ id: 11, attempt: 1 }],
      outcome: "pending",
    });
    expect(await accept()).toEqual({ kind: "pending", sha: SHA });
    h.rerunStates = [{ ok: true, outcome: "passed" }];
    expect(await accept()).toEqual({ kind: "accepted", sha: SHA });
    expect(loopOf()).toMatchObject({
      phase: "review",
      ciFailedSha: null,
      hold: null,
      ciFails: 0,
      epoch: 1,
      unparkedAt: clock,
    });
    expect(h.rulingReruns).toHaveLength(1);
    expect(h.polls).toBeGreaterThan(0);
    expect(sentKeys()).toEqual([]);
  });

  it("sends the author the failure when the re-run fails, and refuses", async () => {
    await ruled();
    await accept();
    h.rerunStates = [{ ok: true, outcome: "failed" }];
    expect(await accept()).toEqual({ kind: "refused", sha: SHA });
    expect(loopOf()).toMatchObject({ phase: "working", ciFailedSha: SHA, hold: null });
    expect(sentKeys()).toEqual([`rerun:${RUN}:${SHA}`]);
    expect(h.sent[0]?.text).toBe(
      `CI failed again on ${SHA.slice(0, 7)} when FLIGHT re-ran it, so your ruling was not accepted. Fix it, commit, and report again. The failing output:\nEXCERPT`,
    );
    // the line is sent once
    await h.engine.reconcileRun(RUN);
    expect(h.sent).toHaveLength(1);
  });

  it("re-runs a sha only once: a second ruling on it goes to the operator", async () => {
    await ruled();
    await accept();
    h.rerunStates = [{ ok: true, outcome: "failed" }];
    await accept();
    // the author rules again on the same sha
    setLoop({
      phase: "parked",
      hold: { kind: "ruling", reason: "ruled again", ended: false, worktree: null, wake: false },
    });
    const r = await accept();
    expect(r).toEqual({
      kind: "not",
      text: `${SHA.slice(0, 7)} was already re-run once; pass this ruling to the operator`,
    });
    expect(h.rulingReruns).toHaveLength(1);
  });

  it("refuses a run that is not parked on a ruling, or whose ruled commit is not the PR's head", async () => {
    await ruled();
    setLoop({ hold: { kind: "ci", reason: "x", ended: false, worktree: null, wake: false } });
    expect(await accept()).toEqual({
      kind: "not",
      text: "the run is not parked on a CI ruling",
    });
    setLoop({ hold: { kind: "ruling", reason: "x", ended: true, worktree: null, wake: false } });
    expect(await accept()).toMatchObject({ kind: "not" });
    setLoop({ hold: { kind: "ruling", reason: "x", ended: false, worktree: null, wake: false } });
    setPr({ ci: "failing", headSha: SHA_B });
    expect(await accept()).toEqual({
      kind: "not",
      text: "the ruled commit is no longer its open PR's head",
    });
    expect(h.rulingReruns).toEqual([]);
  });

  it("accepts a ruling when a moved PR head has green CI and queues review on that head", async () => {
    await ruled();
    config.crew?.sessions[0]?.seats.push({
      id: RETRO,
      role: "RETRO",
      mode: "scratch",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    setPr({
      ci: "passing",
      headSha: SHA_B,
      checks: [
        {
          name: "server",
          kind: "check",
          state: "passing",
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
      ],
    });

    expect(await accept()).toEqual({ kind: "accepted", sha: SHA_B });
    expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    expect(loopOf()).toMatchObject({
      phase: "review",
      ciFailedSha: null,
      hold: null,
    });
    expect(store.reviewsOfRun(RUN)).toContainEqual(expect.objectContaining({ sha: SHA_B }));
    expect(loopTexts()).toContain(reviewQueuedText(SHA_B, "RETRO-1"));
    expect(loopTexts()).toContain(
      `CI passed on ${SHA_B.slice(0, 7)} after PR head moved from ${SHA.slice(0, 7)}; FLIGHT accepted the ruling`,
    );
    expect(h.sent).toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining("Sync your worktree before another rework round."),
      }),
    );
  });

  it.each([
    ["pending", "pending", "server", "still pending: server"],
    ["failing", "failing", "server", "failed: server"],
  ] as const)(
    "refuses a ruling when a moved PR head has %s checks",
    async (ci, state, name, message) => {
      await ruled();
      setPr({
        ci,
        headSha: SHA_B,
        checks: [{ name, kind: "check", state, conclusion: state, attempt: 1, url: null }],
      });

      expect(await accept()).toEqual({
        kind: "not",
        text:
          state === "failing"
            ? `checks on the PR's new head ${SHA_B.slice(0, 7)} ${message}`
            : `checks on the PR's new head ${SHA_B.slice(0, 7)} are ${message}`,
      });
    },
  );

  // a pending optional check never holds a crew PR on a moved head; a failing one does, on a moved head or the ruled one
  const optional = (state: "pending" | "failing", headSha?: string) => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing repo");
    repo.requiredChecks = ["server"];
    setPr({
      ci: "passing",
      ...(headSha === undefined ? {} : { headSha }),
      checks: [
        {
          name: "server",
          kind: "check",
          state: "passing",
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
        { name: "supply-chain", kind: "check", state, conclusion: state, attempt: 1, url: null },
      ],
    });
  };

  it("accepts a moved head whose only pending check is not required", async () => {
    await ruled();
    optional("pending", SHA_B);
    expect(await accept()).toEqual({ kind: "accepted", sha: SHA_B });
    expect(loopOf()).toMatchObject({ phase: "review", ciFailedSha: null, hold: null });
  });

  it("does not accept a moved head with a failing check that is not required", async () => {
    await ruled();
    optional("failing", SHA_B);
    expect((await accept()).kind).not.toBe("accepted");
  });

  it("does not accept the ruled head while an optional check still fails", async () => {
    await ruled();
    optional("failing");
    expect((await accept()).kind).not.toBe("accepted");
  });

  it("accepts a ruling whose same head went green on its own, with no re-run asked for", async () => {
    await ruled();
    config.crew?.sessions[0]?.seats.push({
      id: RETRO,
      role: "RETRO",
      mode: "scratch",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    setPr({
      ci: "passing",
      checks: [
        {
          name: "server",
          kind: "check",
          state: "passing",
          conclusion: "SUCCESS",
          attempt: 2,
          url: null,
        },
      ],
    });
    expect(await accept()).toEqual({ kind: "accepted", sha: SHA });
    expect(loopOf()).toMatchObject({ phase: "review", ciFailedSha: null, hold: null });
    expect(h.rulingReruns).toEqual([]);
    expect(store.reviewsOfRun(RUN)).toContainEqual(expect.objectContaining({ sha: SHA }));
    expect(h.sent).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("your ruling is accepted") }),
    );
  });

  it("names the missing required check when the same head is not done and nothing runs", async () => {
    await ruled();
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing repo");
    repo.requiredChecks = ["server", "e2e"];
    setPr({
      ci: "passing",
      checks: [
        {
          name: "server",
          kind: "check",
          state: "passing",
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
      ],
    });
    expect(await accept()).toEqual({ kind: "pending", sha: SHA, waiting: ["e2e"] });
    expect(h.rulingReruns).toEqual([]);
  });

  it("accepts a same head that went green after FLIGHT's re-run failed and the author ruled again", async () => {
    await ruled();
    await accept();
    h.rerunStates = [{ ok: true, outcome: "failed" }];
    await accept();
    setLoop({
      phase: "parked",
      hold: { kind: "ruling", reason: "ruled again", ended: false, worktree: null, wake: false },
    });
    setPr({
      ci: "passing",
      checks: [
        {
          name: "server",
          kind: "check",
          state: "passing",
          conclusion: "SUCCESS",
          attempt: 3,
          url: null,
        },
      ],
    });
    expect(await accept()).toEqual({ kind: "accepted", sha: SHA });
    expect(loopOf()).toMatchObject({ phase: "review", ciFailedSha: null, hold: null });
    expect(loopOf().rulingRerun ?? null).toBeNull();
    expect(h.rulingReruns).toHaveLength(1);
  });

  it("answers pending, and asks for no re-run, while the same head's checks run", async () => {
    await ruled();
    setPr({
      ci: "pending",
      checks: [
        {
          name: "server",
          kind: "check",
          state: "pending",
          conclusion: "PENDING",
          attempt: 2,
          url: null,
        },
      ],
    });
    expect(await accept()).toEqual({ kind: "pending", sha: SHA, waiting: ["server"] });
    expect(h.rulingReruns).toEqual([]);
    expect(loopOf().phase).toBe("parked");
  });

  it("refuses a rerun gh would not start, leaving no re-run recorded", async () => {
    await ruled();
    h.rerunResults = [{ ok: false, text: "no failed Actions run", transient: false }];
    expect(await accept()).toEqual({ kind: "not", text: "no failed Actions run" });
    expect(loopOf().rulingRerun ?? null).toBeNull();
  });

  it("does nothing while the engine is off", async () => {
    await ruled();
    h.engine.stop();
    expect(await accept()).toEqual({ kind: "not", text: "the loop engine is off" });
  });
});

describe("the paths a run's worktree holds uncommitted", () => {
  it("reads the seat's worktree, and null when there is none or it cannot be read", async () => {
    h.changes = ["apps/a.ts"];
    expect(await h.engine.uncommitted(RUN)).toEqual(["apps/a.ts"]);
    h.changes = { ok: false, text: "git failed", transient: true };
    expect(await h.engine.uncommitted(RUN)).toBeNull();
    h.changes = [];
    seatIdle(null);
    expect(await h.engine.uncommitted(RUN)).toBeNull();
    expect(await h.engine.uncommitted("no-such-run")).toBeNull();
  });
});

describe("review round", () => {
  it("reads a Ruling: report as a ruling on the failed sha, and parks", async () => {
    commit();
    setLoop({ ciFailedSha: SHA, ciFails: 1, relayedSha: SHA, cardFor: "working:0" });
    clock += 1000;
    store.addEvidence(RUN, `${EVIDENCE_RULING_PREFIX} the test is flaky, not mine`, clock);
    await h.engine.reconcileRun(RUN);
    expect(loopOf().hold?.kind).toBe("ruling");
  });

  it("fetches a failure's CI log once while the seat is busy", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    await failCi();
    h.busy = true;
    for (let i = 0; i < 3; i++) await h.engine.reconcileRun(RUN);
    expect(h.excerpts).toHaveLength(1);
    expect(h.sent).toEqual([]);
    h.busy = false;
    await h.engine.reconcileRun(RUN);
    expect(h.excerpts).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.text.endsWith("EXCERPT")).toBe(true);
  });

  describe("held CI excerpts", () => {
    async function failedAndBusy(): Promise<void> {
      report();
      await h.engine.reconcileRun(RUN);
      await failCi();
      h.busy = true;
    }

    it("recovers a CLI lost before the CI line and keeps its excerpt for delivery", async () => {
      await failedAndBusy();
      h.busy = false;
      h.noSession = true;
      await h.engine.reconcileRun(RUN);
      expect(h.resumes).toEqual([RUN]);
      expect(h.sent).toEqual([]);
      await h.engine.reconcileRun(RUN);
      expect(h.excerpts).toHaveLength(1);
      expect(h.sent[0]?.text.endsWith("EXCERPT")).toBe(true);
      expect(h.engine.excerptsHeld()).toBe(0);
    });

    it("keeps only a real excerpt: a failed read or an empty answer is asked for again", async () => {
      await failedAndBusy();
      h.excerptTexts = [
        "(the CI log could not be read)",
        "(no failed Actions run to read)",
        "(the failed run's log was empty)",
        "THE LOG",
      ];
      for (let i = 0; i < 4; i++) await h.engine.reconcileRun(RUN);
      expect(h.excerpts).toHaveLength(4);
      expect(h.engine.excerptsHeld()).toBe(1);
      await h.engine.reconcileRun(RUN);
      expect(h.excerpts).toHaveLength(4);
      h.busy = false;
      await h.engine.reconcileRun(RUN);
      expect(h.sent[0]?.text.endsWith("THE LOG")).toBe(true);
      expect(h.engine.excerptsHeld()).toBe(0);
    });

    it("lets go of it when the seat reports a new commit", async () => {
      await failedAndBusy();
      await h.engine.reconcileRun(RUN);
      expect(h.engine.excerptsHeld()).toBe(1);
      clock += 1000;
      report("Fixed it", SHA_B);
      await h.engine.reconcileRun(RUN);
      expect(h.engine.excerptsHeld()).toBe(0);
    });

    it("lets go of it when the run ends", async () => {
      await failedAndBusy();
      await h.engine.reconcileRun(RUN);
      expect(h.engine.excerptsHeld()).toBe(1);
      store.setRunEnded(RUN, clock, "ok", "operator");
      seatIdle(null);
      await h.engine.tick();
      expect(h.engine.excerptsHeld()).toBe(0);
    });
  });

  it("writes nothing to a seat that has moved on to another run", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    await failCi();
    h.busy = true;
    await h.engine.reconcileRun(RUN);
    h.busy = false;
    seatIdle("another-run");
    await h.engine.reconcileRun(RUN);
    expect(h.sent).toEqual([]);
  });

  it("saves the new loop before it acts: a pass cut short leaves it stored", async () => {
    report();
    h.pushHang = true;
    void h.engine.reconcileRun(RUN);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.pushes).toEqual([RUN]);
    expect(loopOf()).toMatchObject({ phase: "ci", reportedEvidenceId: 1 });
  });

  describe("tick diagnostics", () => {
    it("records each tick's start, end and duration", async () => {
      const notes = store.notes.bind(store);
      vi.spyOn(store, "notes").mockImplementation(() => {
        clock += 700;
        return notes();
      });
      const before = tickLogOf(store).recent().length;
      const startedAt = clock;
      await h.engine.tick();
      expect(tickLogOf(store).recent().slice(before)).toEqual([
        { startedAt, endedAt: startedAt + 700, durationMs: 700, overranOn: null },
      ]);
      expect(tickLogOf(store).running()).toBeNull();
    });

    it("logs a tick whose synchronous work starved the timer, naming that work", async () => {
      const notes = store.notes.bind(store);
      vi.spyOn(store, "notes").mockImplementation(() => {
        clock += ENGINE_TICK_MS + 1;
        return notes();
      });
      const before = tickLogOf(store).recent().length;
      await h.engine.tick();
      expect(h.logs.filter((l) => l.includes("still running"))).toEqual([
        expect.stringContaining("on load notes"),
      ]);
      expect(tickLogOf(store).recent().slice(before)).toEqual([
        expect.objectContaining({ overranOn: ["load notes"] }),
      ]);
    });

    it("marks the running tick overrun when one run's pass ends past the interval", async () => {
      report();
      const log = tickLogOf(store);
      const startedAt = clock;
      log.begin(startedAt);
      const run = store.run.bind(store);
      vi.spyOn(store, "run").mockImplementationOnce((id) => {
        clock += ENGINE_TICK_MS + 1;
        return run(id);
      });
      try {
        await h.engine.reconcileRun(RUN);
        expect(h.logs.filter((l) => l.includes("still running"))).toEqual([
          expect.stringContaining(`reconcile ${REPO} ${RUN} `),
        ]);
      } finally {
        log.end(clock);
      }
      expect(log.recent().at(-1)?.overranOn).toEqual([expect.stringContaining(RUN)]);
    });

    it("finishes the tick it records when the tick throws", async () => {
      vi.spyOn(store, "notes").mockImplementation(() => {
        throw new Error("db gone");
      });
      const before = tickLogOf(store).recent().length;
      await expect(h.engine.tick()).rejects.toThrow("db gone");
      expect(tickLogOf(store).running()).toBeNull();
      expect(tickLogOf(store).recent()).toHaveLength(before + 1);
    });

    it("logs a tick still running past its interval once, with the run it is on", async () => {
      report();
      h.pushHang = true;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        void h.engine.tick();
        await vi.advanceTimersByTimeAsync(ENGINE_TICK_MS - 1);
        expect(h.logs.filter((l) => l.includes("still running"))).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await vi.advanceTimersByTimeAsync(3 * ENGINE_TICK_MS);
        const lines = h.logs.filter((l) => l.includes("still running"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`reconcile ${REPO} ${RUN} `);
        expect(tickLogOf(store).running()?.steps.join()).toContain(RUN);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("an ended run settles only when both the move and the note have landed", () => {
    const stop = () => {
      store.setRunEnded(RUN, clock, "ok", "operator");
      seatIdle(null);
    };

    it("a note without its move still gets the move", async () => {
      stop();
      h.moveFails = true;
      await h.engine.tick();
      expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
      h.moveFails = false;
      h.moves.length = 0;
      await h.engine.tick();
      expect(h.moves.map((m) => m.column)).toEqual(["Blocked"]);
      expect(loopOf().cardFor).toBe("parked:0");
    });

    it("a move without its note still gets the note", async () => {
      stop();
      await h.engine.tick();
      expect(loopOf().cardFor).toBe("parked:0");
      store.clearNote(`blocked:${RUN}:0`, clock);
      await h.engine.tick();
      expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
    });

    it("a closed PR does not settle a run whose card has not reached Blocked", async () => {
      setLoop({ prNumber: 12 });
      setPr({ state: "open" });
      stop();
      h.moveFails = true;
      await h.engine.tick();
      expect(noteKeys()).toEqual([`blocked:${RUN}:0`]);
      expect(loopOf().cardFor).not.toBe("parked:0");
      // The operator closes the PR; the move works again
      setPr({ state: "closed" });
      h.moveFails = false;
      h.moves.length = 0;
      await h.engine.tick();
      expect(h.moves.map((m) => m.column)).toEqual(["Blocked"]);
      expect(loopOf().cardFor).toBe("parked:0");
      // the note is not wanted any more, and goes
      expect(noteKeys()).toEqual([]);
    });

    it("a run that ended with its PR already closed still gets its card to Blocked", async () => {
      store.addRunCommit({ runId: RUN, repoId: REPO, branch: BRANCH, sha: SHA, at: clock });
      store.setRunPush({ runId: RUN, sha: SHA, at: clock });
      setLoop({ phase: "ci", reportedEvidenceId: 1, prNumber: 12, pushFor: SHA, cardFor: "ci:0" });
      setPr({ state: "closed" });
      const raised = vi.spyOn(store, "raiseNote");
      stop();
      await h.engine.tick();
      expect(loopOf()).toMatchObject({ phase: "parked", cardFor: "parked:0" });
      expect(loopOf().hold?.ended).toBe(true);
      expect(h.moves.map((m) => m.column)).toEqual(["Blocked"]);
      expect(raised).not.toHaveBeenCalled();
      const moves = h.moves.length;
      await h.engine.tick();
      expect(h.moves).toHaveLength(moves);
    });

    it("a run another run has taken the ticket from moves no card", async () => {
      stop();
      store.upsertRun(run({ id: "later", seq: 2, startedAt: START + 20 * MIN, loop: undefined }));
      await h.engine.tick();
      // the event path reaches the pass itself: it must not move the newer run's card
      for (const fn of h.listeners) {
        fn({ kind: "run-ended", seatId: SEAT, runId: RUN, endedBy: "operator" });
      }
      await h.engine.reconcileRun(RUN);
      expect(h.moves).toEqual([]);
      expect(noteKeys()).toEqual([]);
    });

    it("a note that was swept is not raised again on the event path either", async () => {
      stop();
      h.moveFails = true;
      setLoop({ prNumber: 12 });
      setPr({ state: "closed" });
      for (const fn of h.listeners) {
        fn({ kind: "run-ended", seatId: SEAT, runId: RUN, endedBy: "operator" });
      }
      await h.engine.reconcileRun(RUN);
      // no sweep has run: the note is simply never raised
      expect(noteKeys()).toEqual([]);
    });

    it("a note that was swept is not raised again while the move keeps failing", async () => {
      stop();
      h.moveFails = true;
      setLoop({ prNumber: 12 });
      setPr({ state: "closed" });
      const raised = vi.spyOn(store, "raiseNote");
      for (let i = 0; i < 3; i++) await h.engine.tick();
      expect(raised).not.toHaveBeenCalled();
      expect(noteKeys()).toEqual([]);
    });
  });
});

describe("what the operator sees", () => {
  it("writes Activity rows for the loop's steps", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    const rows = activity(config, store, clock).filter((e) => e.kind === "loop");
    expect(rows.map((r) => r.text)).toEqual(
      expect.arrayContaining(["reported; pushing", `pushed ${SHA.slice(0, 7)}`, "PR #12 opened"]),
    );
    expect(rows.every((r) => r.who === SEAT && r.ref === `${REPO}#7`)).toBe(true);
  });

  it("raises Needs-you items from the notes, and drops them when the notes clear", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    const items = () =>
      attentionItems(config, store, clock).filter((i) => i.key.startsWith("note:"));
    expect(items().map((i) => i.kind)).toEqual(["review"]);
    expect(items()[0]?.text).toContain("is ready for review");
    // merged: the review note clears with the run
    setPr({ state: "merged", ci: "passing", mergedAt: clock });
    await h.engine.reconcileRun(RUN);
    expect(items()).toEqual([]);
  });

  it("a parked run is a Blocked item", async () => {
    report();
    setLoop({
      phase: "parked",
      hold: { kind: "ruling", reason: "Push refused.", ended: false, worktree: null, wake: false },
    });
    store.raiseNote({
      key: `blocked:${RUN}:0`,
      kind: "blocked",
      runId: RUN,
      seatId: store.run(RUN)?.agentId ?? null,
      repoId: REPO,
      text: "Push refused.",
      at: clock,
    });
    const blocked = attentionItems(config, store, clock).filter((i) => i.kind === "blocked");
    expect(blocked.map((i) => i.text)).toEqual([expect.stringContaining("Push refused.")]);
  });
});

describe("the engine runs reviews", () => {
  const CALL = "RETRO-1";
  const RUN2 = "guido-2:20261021T100000Z";
  const BRANCH2 = "feature/8-other";
  const SHA_C = "c".repeat(40);
  const retroSeat = (): CrewSeatConfig => ({
    id: RETRO,
    role: "RETRO",
    mode: "scratch",
    accountId: "claude-main",
    model: "opus",
    area: [],
  });
  const seats = (): CrewSeatConfig[] => config.crew?.sessions[0]?.seats ?? [];
  /** The repo is a draft workspace: a clean review raises the ready note and the operator merges. */
  const draftWorkspace = (): void => {
    const repo = config.repos[0];
    if (repo !== undefined) repo.autonomy = "draft";
  };

  beforeEach(() => {
    seats().push(retroSeat());
  });

  const need = <T>(v: T | null | undefined): T => {
    if (v === null || v === undefined) throw new Error("missing");
    return v;
  };
  const emit = (e: SupervisorEvent) => {
    for (const l of h.listeners) l(e);
  };
  const reviewRows = () => store.reviewsOfRun(RUN);
  const first = () => need(reviewRows()[0]);
  const finding = (severity: ReviewFinding["severity"]): ReviewFinding => ({
    severity,
    file: "apps/a.ts",
    line: 3,
    summary: `a ${severity} thing`,
    scenario: "it breaks",
    fix: "change it",
  });
  /** The review run reports `findings`, and the event reaches the engine. */
  function reported(id: number, findings: ReviewFinding[], checked?: ReviewCheck[]): void {
    const rv = need(store.review(id));
    const ok = store.recordFindings(id, need(rv.runId), {
      verdict: { spec: "pass", quality: "pass" },
      summary: "done",
      findings,
      ...(checked ? { checked } : {}),
      at: clock,
    });
    expect(ok).toBe(true);
    emit({ kind: "findings", seatId: RETRO, runId: need(rv.runId) });
  }
  /** The review run dies: its row, its seat, the event. */
  function crash(runId: string): void {
    store.setRunEnded(runId, clock, "failed", "exit");
    seatIdle(null, RETRO);
    emit({ kind: "run-ended", seatId: RETRO, runId, endedBy: "exit" });
  }
  async function toReview(): Promise<void> {
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
  }
  it("wakes an author idle after a failed review with the findings' text, not a bare notice", async () => {
    await toReview();
    await h.engine.tick();
    store.setSeatTurnStarted(SEAT, clock);
    clock += MIN;
    const id = first().id;
    expect(
      store.recordFindings(id, need(store.review(id)?.runId), {
        verdict: { spec: "pass", quality: "fail" },
        summary: "broken",
        findings: [finding("Important")],
        at: clock,
      }),
    ).toBe(true);
    emit({ kind: "idle", seatId: SEAT, runId: RUN, resumed: false });
    await h.engine.reconcileRun(RUN);
    expect(h.sent.filter((x) => x.key.startsWith(`wake:${RUN}:`))).toEqual([]);
    expect(h.sent[0]?.key).toMatch(/^fix:/);
    expect(h.sent[0]?.text).toContain("a Important thing");
  });

  it("files the findings' Comms row for its own run, so the seat's next run on another ticket never reads it", async () => {
    await toReview();
    await h.engine.tick();
    store.setSeatTurnStarted(SEAT, clock);
    clock += MIN;
    const id = first().id;
    store.recordFindings(id, need(store.review(id)?.runId), {
      verdict: { spec: "pass", quality: "fail" },
      summary: "broken",
      findings: [finding("Important")],
      at: clock,
    });
    emit({ kind: "idle", seatId: SEAT, runId: RUN, resumed: false });
    await h.engine.reconcileRun(RUN);
    expect(h.sent[0]?.key).toMatch(/^fix:/);
    const fromRetro = (rows: { from: string; to: string }[]) =>
      rows.filter((m) => m.from === RETRO && m.to === SEAT);
    expect(fromRetro(store.commsInboxRun(SEAT, RUN)).length).toBeGreaterThan(0);
    // the author crashes during the rework round, and the seat starts another ticket
    clock += MIN;
    store.setRunEnded(RUN, clock, "failed", "exit");
    seatIdle(null);
    emit({ kind: "run-ended", seatId: SEAT, runId: RUN, endedBy: "exit" });
    await h.engine.reconcileRun(RUN);
    const crashed = need(store.run(RUN));
    const sentBefore = h.sent.length;
    store.upsertRun({
      ...crashed,
      id: "another-run",
      seq: crashed.seq + 1,
      ticket: "shop-app#99",
      ticketTitle: "Board chips",
      branch: "feature/99-board-chips",
      endedAt: null,
      status: "running",
      loop: NEW_LOOP,
      startedAt: clock,
    });
    seatIdle("another-run");
    // the new run is not handed the first run's findings, and is not woken for them
    expect(fromRetro(store.commsInboxRun(SEAT, "another-run"))).toEqual([]);
    expect(fromRetro(store.commsInboxRun(SEAT, RUN)).length).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) {
      clock += MIN;
      await h.engine.tick();
      await h.engine.reconcileRun("another-run");
    }
    expect(h.sent.slice(sentBefore).filter((x) => x.key.includes("another-run"))).toEqual([]);
    expect(wakeDueAsideRun(store, SEAT)).toBeUndefined();
  });

  /** A blocking review reported on the pushed head, then the author's passes. */
  async function toRework(): Promise<void> {
    await toReview();
    await h.engine.tick();
    store.recordFindings(first().id, need(store.review(first().id)?.runId), {
      verdict: { spec: "pass", quality: "fail" },
      summary: "broken",
      findings: [finding("Important")],
      at: clock,
    });
  }

  it("moves the card to In progress once for a blocking review, and marks it rework", async () => {
    await toRework();
    h.moves.length = 0;
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(h.moves.map((m) => m.column)).toEqual(["In progress"]);
    expect(loopOf().cardFor).toBe("rework:0");
  });

  it("a rework run that ends sends its card to Ready and leaves no open blocked note", async () => {
    h.recordMoves = true;
    await toRework();
    await h.engine.reconcileRun(RUN);
    h.moves.length = 0;
    store.setRunEnded(RUN, clock, "ok", "operator");
    seatIdle(null);
    await h.engine.tick();
    await h.engine.tick();
    expect(h.moves.map((m) => m.column)).toEqual(["Ready"]);
    expect(noteKeys().filter((k) => k.startsWith("blocked:"))).toEqual([]);
  });

  it("does not make a HUD design check a readiness gate", async () => {
    h.gate = { ...need(h.gate), webChanged: true };
    await toReview();
    reported(first().id, []);
    await h.engine.reconcileRun(RUN);
    expect(h.steps).toContain("ready");
  });

  describe("screenshot evidence for a web PR", () => {
    const WEB_FILES = [{ path: "apps/web/src/board/Card.tsx", changeType: "MODIFIED" }];
    /** A stand-in for PrEvidence: pairs exist for the heads in `have`. */
    const evidence = (have: Set<string>, failure = "") => {
      const ensured: { pr: number; sha: string; paths: readonly string[] }[] = [];
      return {
        ensured,
        deps: {
          async stop() {},
          baseUrl: "http://127.0.0.1:7421",
          async ensure(t: { pr: number; sha: string; paths: readonly string[] }) {
            ensured.push({ pr: t.pr, sha: t.sha, paths: t.paths });
          },
          async pages() {
            return [];
          },
          gate(t: { sha: string; paths: readonly string[] }) {
            const web = t.paths.some((p) => p.startsWith("apps/web/") && !p.includes("test"));
            return !web || have.has(t.sha)
              ? null
              : `kept in draft until its screenshot evidence exists; missing pages: board${failure === "" ? "" : `; ${failure}`}`;
          },
        },
      };
    };
    const withEvidence = async (ev: ReturnType<typeof evidence>) => {
      h.engine.stop();
      h.engine = h.make({ evidence: ev.deps });
      h.engine.start();
      await h.engine.tick();
    };
    /** The run reaches review with the PR's files known from the first pass. */
    async function toReviewed(files: typeof WEB_FILES | [], over: Partial<PullRequestView> = {}) {
      report();
      setPr({ files: [...files], changedFiles: files.length, ...over });
      await h.engine.reconcileRun(RUN);
      setPr({ ci: "passing", files: [...files], changedFiles: files.length, ...over });
      await h.engine.reconcileRun(RUN);
    }
    async function reportClean(): Promise<void> {
      reported(first().id, []);
      await h.engine.reconcileRun(RUN);
    }

    it("holds the review while a web PR's head has no pairs, and requests it once they exist", async () => {
      const have = new Set<string>();
      const ev = evidence(have);
      await withEvidence(ev);
      await toReviewed(WEB_FILES);
      expect(reviewRows()).toHaveLength(0);
      expect(ev.ensured.at(-1)).toMatchObject({ pr: 12, sha: SHA });
      have.add(SHA);
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(reviewRows()).toHaveLength(1);
    });

    it("holds review when capture fails instead of reviewing without the pairs", async () => {
      const ev = evidence(new Set(), "capture failed: no Chrome");
      await withEvidence(ev);
      await toReviewed(WEB_FILES);
      expect(reviewRows()).toHaveLength(0);
      expect(h.steps).not.toContain("ready");
    });

    it("captures the whole HUD when a legacy diff omits files beyond the first hundred", async () => {
      const ev = evidence(new Set());
      await withEvidence(ev);
      await toReviewed([], {
        changedFiles: 101,
        files: Array.from({ length: 100 }, (_, i) => ({
          path: `apps/server/src/file${i}.ts`,
          changeType: "MODIFIED",
        })),
      });
      expect(reviewRows()).toHaveLength(0);
      expect(ev.ensured.at(-1)?.paths).toEqual(["apps/web/src/hud.css"]);
    });

    it("holds mark-ready while a web PR's head has no pairs, names the missing pages, releases once they exist", async () => {
      const have = new Set([SHA]);
      const ev = evidence(have);
      await withEvidence(ev);
      await toReviewed(WEB_FILES);
      have.delete(SHA);
      await reportClean();
      expect(h.steps).not.toContain("ready");
      expect(h.steps).not.toContain("merge");
      expect(loopOf().phase).not.toBe("parked");
      expect(
        store
          .loopEventsOfRun(RUN)
          .some((e) => e.text.includes("kept in draft") && e.text.includes("board")),
      ).toBe(true);
      have.add(SHA);
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toContain("ready");
    });

    it("holds the merge of a PR already out of draft, and releases it once the pairs exist", async () => {
      const have = new Set([SHA]);
      await withEvidence(evidence(have));
      await toReviewed(WEB_FILES, { isDraft: false });
      have.delete(SHA);
      await reportClean();
      expect(h.steps).not.toContain("merge");
      have.add(SHA);
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toContain("merge");
    });

    it("does not hold a PR that changes no HUD page", async () => {
      await withEvidence(evidence(new Set()));
      await toReviewed([]);
      await reportClean();
      expect(h.steps).toContain("ready");
    });

    it("does not let the pairs of an older head release a new one", async () => {
      const have = new Set(["f".repeat(40)]);
      await withEvidence(evidence(have));
      await toReviewed(WEB_FILES);
      expect(reviewRows()).toHaveLength(0);
      expect(h.steps).not.toContain("ready");
    });
  });

  it("stores RETRO screenshot-pair evidence for the QA board", async () => {
    h.gate = { ...need(h.gate), webChanged: true };
    await toReview();
    const review = need(store.review(first().id));
    expect(
      store.recordFindings(review.id, need(review.runId), {
        verdict: { spec: "pass", quality: "pass" },
        summary: "design checked",
        findings: [],
        checked: [
          {
            check: "design",
            result: "pass",
            note: "hud-shot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa hud-shot:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          },
        ],
        at: clock,
      }),
    ).toBe(true);
    emit({ kind: "findings", seatId: RETRO, runId: need(review.runId) });
    await h.engine.reconcileRun(RUN);
    expect(store.reviewChecks(review.id)).toContainEqual({
      check: "design",
      result: "pass",
      note: "hud-shot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa hud-shot:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    expect(h.steps).toContain("ready");
  });

  it("a paused reviewer keeps its queued review until unpaused", async () => {
    store.setSetting(
      "crew.paused",
      JSON.stringify({ seats: [RETRO], reason: "Save tokens", at: clock, by: "operator" }),
    );
    await toReview();
    await h.engine.tick();
    expect(first().state).toBe("queued");
    expect(first().runId).toBeNull();
    store.setSetting("crew.paused", "null");
    await h.engine.tick();
    expect(first().state).toBe("running");
  });

  it("suspends running review supervision and its deadline across an engine restart", async () => {
    await toReview();
    await h.engine.tick();
    store.setSetting(
      "crew.paused",
      JSON.stringify({
        seats: [RETRO],
        reason: "Save tokens",
        at: clock,
        by: "operator",
      }),
    );
    await h.engine.tick();
    clock += 90 * MIN;
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    await h.engine.tick();
    expect(first().state).toBe("running");
    store.setSetting("crew.paused", "null");
    await h.engine.tick();
    expect(first().state).toBe("running");
    clock += 61 * MIN;
    await h.engine.tick();
    expect(first().state).toBe("failed");
  });

  it("a paused author starts no rework; unpausing resumes the pending findings", async () => {
    await toReview();
    await h.engine.tick();
    store.setSetting(
      "crew.paused",
      JSON.stringify({ seats: [SEAT], reason: "Save tokens", at: clock, by: "operator" }),
    );
    reported(first().id, [finding("Important")]);
    await h.engine.tick();
    expect(h.sent.filter((s) => s.key.startsWith("fix:"))).toEqual([]);
    store.setSetting("crew.paused", "null");
    await h.engine.tick();
    expect(h.sent.some((s) => s.key.startsWith("fix:"))).toBe(true);
  });

  /** Another author run in review on its own PR 13, not yet reviewed. */
  async function secondAuthor(): Promise<void> {
    seats().push({
      id: "guido-2",
      role: "GUIDO",
      accountId: "claude-main",
      model: "haiku",
      area: ["apps/**"],
    });
    store.replaceBoard(REPO, [item(), item({ issueNumber: 8, itemId: "PVTI_2" })]);
    store.upsertRun(
      run({
        id: RUN2,
        agentId: "guido-2",
        branch: BRANCH2,
        ticket: `${REPO}#8`,
        ticketTitle: "Other",
      }),
    );
    seatIdle(RUN2, "guido-2");
    store.addRunCommit({ runId: RUN2, repoId: REPO, branch: BRANCH2, sha: SHA_B, at: clock });
    store.setRunPush({ runId: RUN2, sha: SHA_B, at: clock });
    store.addEvidence(RUN2, "done", clock);
    store.upsertPullRequests(
      REPO,
      [
        prRow({ ci: "passing" }),
        prRow({
          number: 13,
          branch: BRANCH2,
          ticket: `${REPO}#8`,
          headSha: SHA_B,
          ci: "passing",
        }),
      ],
      clock,
    );
    store.setRunLoop(RUN2, {
      ...NEW_LOOP,
      phase: "ci",
      prNumber: 13,
      reportedEvidenceId: 1,
      pushFor: SHA_B,
      pushStartedAt: clock,
    });
    await h.engine.reconcileRun(RUN2);
  }

  it("keeps a long review-start failure in the review row and loop event", async () => {
    const failure = "x".repeat(1000);
    h.startError = new Error(failure);
    await toReview();
    expect(first()).toMatchObject({ state: "failed", failure });
    expect(loopTexts().some((line) => line.includes(failure))).toBe(true);
  });

  it("a review that cannot start yet stays queued and the seat starts its next one", async () => {
    const notReady = new SupervisorError(
      409,
      "screenshot evidence is not ready for this review head",
    );
    h.startErrorFor = (id) => (id === need(reviewRows()[0]).id ? notReady : null);
    await toReview();
    expect(first().state).toBe("queued");
    await secondAuthor();
    const older = first();
    const newer = need(store.reviewsOfRun(RUN2)[0]);
    expect(older.state).toBe("queued");
    expect(newer.state).toBe("running");
    expect(h.starts.at(-1)).toEqual({ seat: RETRO, id: newer.id });
    // its evidence now exists: the older review starts
    h.startErrorFor = null;
    store.setReviewState(newer.id, ["running"], "reported", { at: clock });
    await h.engine.tick();
    expect(first().state).toBe("running");
  });

  it("queues and starts one review", async () => {
    await toReview();
    const rv = first();
    expect(h.starts).toEqual([{ seat: RETRO, id: rv.id }]);
    expect(rv).toMatchObject({
      state: "running",
      runId: `${RETRO}:${rv.id}`,
      round: 1,
      attempt: 1,
      sha: SHA,
      prNumber: 12,
    });
    expect(loopTexts()).toEqual(
      expect.arrayContaining([reviewQueuedText(SHA, CALL), reviewStartedText(CALL, SHA)]),
    );
    expect(noteKeys().filter((k) => k.startsWith("review:"))).toEqual([]);
  });

  it("holds a queued review on constrained capacity", async () => {
    store.addMachineSample({
      at: clock,
      cpuPct: null,
      cores: 8,
      memUsedBytes: 1,
      memTotalBytes: 2,
      diskFreeBytes: 14 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      agents: null,
    });
    await toReview();
    expect(first()).toMatchObject({ state: "queued", runId: null });
    expect(h.starts).toEqual([]);
    expect(store.run(RUN)?.endedAt).toBeNull();
  });

  it("leaves an already-running review alone when capacity becomes constrained", async () => {
    await toReview();
    const before = first();
    store.addMachineSample({
      at: clock,
      cpuPct: null,
      cores: 8,
      memUsedBytes: 1,
      memTotalBytes: 2,
      diskFreeBytes: 14 * 1024 ** 3,
      diskTotalBytes: 100 * 1024 ** 3,
      agents: null,
    });
    await h.engine.tick();
    expect(first()).toMatchObject({ state: "running", runId: before.runId });
    expect(h.starts).toHaveLength(1);
  });

  it("no scratch seat: 7a unchanged", async () => {
    seats().splice(
      seats().findIndex((s) => s.id === RETRO),
      1,
    );
    await toReview();
    expect(noteKeys()).toContain(`review:${RUN}:${SHA}`);
    expect(reviewRows()).toEqual([]);
    expect(h.starts).toEqual([]);
  });

  it("reviewerOf skips a retiring seat", () => {
    seats().push({ ...retroSeat(), id: "retro-2" });
    expect(reviewerOf(config, "guido-1")?.id).toBe(RETRO);
    const first = need(seats().find((s) => s.id === RETRO));
    first.retiring = true;
    expect(reviewerOf(config, "guido-1")?.id).toBe("retro-2");
    need(seats().find((s) => s.id === "retro-2")).retiring = true;
    expect(reviewerOf(config, "guido-1")).toBeNull();
  });

  it("requests the review from the seat with the run's profile reviewer role", async () => {
    seats().push({ ...retroSeat(), id: "other-1", role: "AUDIT", def: seatDef(retroSeat()) });
    giveProfile({ reviewer: { role: "AUDIT", depth: "light" } });
    await toReview();
    expect(reviewRows().map((r) => r.seatId)).toEqual(["other-1"]);
  });

  it("uses an approved repository bot instead of starting a crew review", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "passing",
          kind: "check",
          conclusion: "success",
          attempt: 1,
          url: null,
        },
        {
          name: "mc/review",
          state: "passing",
          kind: "status",
          conclusion: "success",
          attempt: null,
          url: null,
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 0 }]);
    expect(h.starts).toEqual([]);
    await h.engine.reconcileRun(RUN);
    expect(h.steps).toContain("merge");
  });

  it("waits for a skipped repository bot check, then sends its failure for rework", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "passing",
          kind: "check",
          conclusion: "SKIPPED",
          attempt: 1,
          url: null,
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toEqual([]);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "failing",
          kind: "check",
          conclusion: "FAILURE",
          attempt: 2,
          url: null,
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 1 }]);
    expect(h.sent[0]?.text).toContain("review bot did not approve this head");
  });

  it("raises no second bot round when the check re-runs on a head that already has one", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    const failing = (attempt: number) => ({
      ci: "passing" as const,
      checks: [
        {
          name: "review",
          state: "failing" as const,
          kind: "check" as const,
          conclusion: "failure",
          attempt,
          url: null,
        },
      ],
    });
    setPr(failing(1));
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toHaveLength(1);
    setPr(failing(2));
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toHaveLength(1);
  });

  it("sends a reply to a blocking bot round on the same head back as the next round", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr(botCheck("failure", "failing", 1));
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toHaveLength(1);
    clock += 1000;
    store.addEvidence(RUN, "Ruling: the bot is wrong.", clock);
    for (let i = 0; i < 4; i++) await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([
      { state: "reported", blocking: 1 },
      { state: "reported", blocking: 1, attempt: 2 },
    ]);
  });

  it("raises the last round when a bot check flips fail, pass, fail on one head", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    for (const [conclusion, state, attempt] of [
      ["failure", "failing", 1],
      ["success", "passing", 2],
      ["failure", "failing", 3],
    ] as const) {
      setPr(botCheck(conclusion, state, attempt));
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
    }
    expect(reviewRows().filter((r) => r.state === "reported")).toMatchObject([{ blocking: 1 }]);
  });

  it("raises no bot round from a failing check when the bot's own comment on the head approves", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ...{
        ci: "passing" as const,
        checks: [
          {
            name: "review",
            state: "failing" as const,
            kind: "check" as const,
            conclusion: "failure",
            attempt: 1,
            url: null,
          },
        ],
      },
      repoBotReview: { actor: "github-actions", sha: SHA, verdict: "approved", findings: [] },
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toEqual([]);
  });

  it("sends a neutral output-verdict check that requested changes for rework", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "output" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "passing",
          kind: "check",
          conclusion: "NEUTRAL",
          title: "Changes requested",
          attempt: 1,
          url: "https://github.com/octo-org/shop-app/runs/1",
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 1 }]);
    expect(h.sent[0]?.text).toContain("review bot did not approve this head");
    expect(h.sent[0]?.text).toContain("asked for changes");
  });

  it.each(["Review not approved", "Approved: rejected", "Approved: not approved"])(
    "records no review for a neutral output-verdict check titled '%s'",
    async (title) => {
      const repo = config.repos[0];
      if (repo === undefined) throw new Error("missing test repository");
      repo.review = { kind: "repo-bot", check: "review", verdict: "output" };
      report();
      await h.engine.reconcileRun(RUN);
      setPr({
        ci: "passing",
        checks: [
          {
            name: "review",
            state: "passing",
            kind: "check",
            conclusion: "NEUTRAL",
            title,
            attempt: 1,
            url: null,
          },
        ],
      });
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
      expect(reviewRows()).toEqual([]);
      expect(h.steps).not.toContain("merge");
      setPr({
        ci: "passing",
        checks: [
          {
            name: "review",
            state: "passing",
            kind: "check",
            conclusion: "NEUTRAL",
            title: "Approved",
            attempt: 2,
            url: null,
          },
        ],
      });
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
      expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 0 }]);
    },
  );

  it("supersedes a repository bot approval when its rerun fails on the same head", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "passing",
          kind: "check",
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 0 }]);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "failing",
          kind: "check",
          conclusion: "FAILURE",
          attempt: 2,
          url: null,
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([
      { seatId: "repo-bot", state: "superseded", blocking: 0 },
      { seatId: "repo-bot", state: "reported", blocking: 1 },
    ]);
    expect(h.sent[0]?.text).toContain("review bot did not approve this head");
  });

  it("sends a repository bot change request to the author as a finding", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "failing",
          kind: "check",
          conclusion: "failure",
          attempt: 1,
          url: null,
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 1 }]);
    expect(h.sent[0]?.text).toContain("review bot did not approve this head");
  });

  it("sends a NEEDS DISCUSSION bot review to the author even when the review check passed", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "passing",
          kind: "check",
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
      ],
      repoBotReview: {
        actor: "github-actions",
        sha: SHA,
        verdict: "changes",
        blocks: true,
        findings: [
          {
            file: ".github/pull-request",
            line: 0,
            summary: "The repository bot requested changes.",
            scenario: "Verdict: NEEDS DISCUSSION\n[BLOCKING] The retry loop never ends.",
            fix: "Verdict: NEEDS DISCUSSION\n[BLOCKING] The retry loop never ends.",
          },
        ],
      },
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 1 }]);
    expect(h.sent[0]?.text).toContain("The retry loop never ends.");
  });

  it("records a bot round about the code as a quality failure, not a spec failure", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    const botPr = (summary: string) => ({
      ci: "passing" as const,
      checks: [
        {
          name: "review",
          state: "passing" as const,
          kind: "check" as const,
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
      ],
      repoBotReview: {
        actor: "github-actions",
        sha: SHA,
        verdict: "changes" as const,
        blocks: true as const,
        findings: [{ file: "apps/a.ts", line: 3, summary, scenario: "it breaks", fix: "fix it" }],
      },
    });
    setPr(botPr("[BLOCKING] The retry loop never ends."));
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(first().verdict).toEqual({ spec: "pass", quality: "fail" });
    expect(store.findingsOf(first().id).map((x) => x.category)).toEqual(["correctness"]);
  });

  it("records an eBull whole-comment bot round with a code bug as a quality failure", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    const body =
      "This PR implements the ticket.\n- [BLOCKING] The retry loop never ends.\n- Nit (out of scope): rename x.\n### Verdict\n**REQUEST CHANGES**";
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "passing",
          kind: "check",
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
      ],
      repoBotReview: {
        actor: "github-actions",
        sha: SHA,
        verdict: "changes",
        blocks: true,
        findings: [
          {
            file: ".github/pull-request",
            line: 0,
            summary: "The repository bot requested changes.",
            scenario: body,
            fix: body,
          },
        ],
      },
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(first().verdict).toEqual({ spec: "pass", quality: "fail" });
    expect(store.findingsOf(first().id).map((x) => x.category)).toEqual(["correctness"]);
  });

  it("records a bot round that names the ticket as a spec failure", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "review",
          state: "passing",
          kind: "check",
          conclusion: "SUCCESS",
          attempt: 1,
          url: null,
        },
      ],
      repoBotReview: {
        actor: "github-actions",
        sha: SHA,
        verdict: "changes",
        blocks: true,
        findings: [
          {
            file: "apps/a.ts",
            line: 3,
            summary: "The ticket's done-when line 2 is not delivered.",
            scenario: "nothing does it",
            fix: "do it",
          },
        ],
      },
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(first().verdict).toEqual({ spec: "fail", quality: "pass" });
  });

  it("parks the run when the configured bot check never appears on the PR", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "Claude Code Review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    const check = (name: string) => ({
      name,
      state: "passing" as const,
      kind: "check" as const,
      conclusion: "success",
      attempt: 1,
      url: null,
      startedAt: clock,
      completedAt: clock + MIN,
    });
    setPr({ ci: "passing", checks: [check("review"), check("lint")] });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).not.toBe("parked");
    clock += REPO_BOT_CHECK_MISSING_MS + 1000;
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("parked");
    const text =
      "The review check 'Claude Code Review' is not on this PR. Its checks are: review, lint.";
    expect(loopOf().hold?.reason).toBe(text);
    expect(store.notes().find((n) => n.kind === "blocked")?.text).toContain(text);
    expect(reviewRows()).toEqual([]);
  });

  it("ages a status-only PR from when its first status appears, not from its push", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "Claude Code Review", verdict: "check" };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing", checks: [] });
    for (let n = 0; n < 4; n++) {
      clock += 10 * MIN;
      await h.engine.reconcileRun(RUN);
    }
    expect(loopOf().phase).not.toBe("parked");
    setPr({
      ci: "passing",
      checks: [
        {
          name: "lint",
          state: "passing",
          kind: "status",
          conclusion: "success",
          attempt: null,
          url: null,
        },
      ],
    });
    await h.engine.reconcileRun(RUN);
    for (let n = 0; n < 2; n++) {
      clock += 10 * MIN;
      await h.engine.reconcileRun(RUN);
    }
    expect(loopOf().phase).not.toBe("parked");
    clock += 10 * MIN;
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("parked");
    expect(loopOf().hold?.reason).toBe(
      "The review check 'Claude Code Review' is not on this PR. Its checks are: lint.",
    );
  });

  it("gives a new head its own status-only CI clock", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = { kind: "repo-bot", check: "Claude Code Review", verdict: "check" };
    const lint = {
      name: "lint",
      state: "passing" as const,
      kind: "status" as const,
      conclusion: "success",
      attempt: null,
      url: null,
    };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing", checks: [lint] });
    await h.engine.reconcileRun(RUN);
    expect(loopOf().ciSeen?.sha).toBe(SHA);
    clock += 20 * MIN;
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).not.toBe("parked");
    report("Changed it again", SHA_B);
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing", headSha: SHA_B, checks: [lint] });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(loopOf().ciSeen?.sha).toBe(SHA_B);
    for (let n = 0; n < 2; n++) {
      clock += 10 * MIN;
      await h.engine.reconcileRun(RUN);
    }
    expect(loopOf().phase).not.toBe("parked");
    clock += 10 * MIN;
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(loopOf().phase).toBe("parked");
    expect(loopOf().hold?.reason).toBe(
      "The review check 'Claude Code Review' is not on this PR. Its checks are: lint.",
    );
  });

  it("passes the configured bot's actionable findings to the author", async () => {
    const repo = config.repos[0];
    if (repo === undefined) throw new Error("missing test repository");
    repo.review = {
      kind: "repo-bot",
      check: "Claude Code Review",
      verdict: "comment",
      actor: "claude[bot]",
    };
    report();
    await h.engine.reconcileRun(RUN);
    setPr({
      ci: "passing",
      checks: [
        {
          name: "Claude Code Review",
          state: "passing",
          kind: "check",
          conclusion: "success",
          attempt: 1,
          url: "https://ci.example/review",
        },
      ],
      repoBotReview: {
        actor: "claude[bot]",
        sha: SHA,
        verdict: "changes",
        findings: [
          {
            file: "apps/server/src/example.ts",
            line: 4,
            summary: "Reject the empty value.",
            scenario: "The bot found an empty request value.",
            fix: "Reject it at the boundary.",
          },
        ],
      },
    });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(store.findingsOf(first().id)).toMatchObject([
      {
        file: "apps/server/src/example.ts",
        line: 4,
        summary: "Reject the empty value.",
        scenario: "The bot found an empty request value.\nBot check: https://ci.example/review",
        fix: "Reject it at the boundary.",
      },
    ]);
    expect(h.sent[0]?.text).toContain("Reject the empty value.");
    // the check's log stays as a fallback to the bot's own text
    expect(h.sent[0]?.text).toContain("Bot check: https://ci.example/review");
  });

  it("marks a green draft ready on a repo-bot repo with superuser powers, before any verdict", async () => {
    const repo = need(config.repos[0]);
    repo.review = {
      kind: "repo-bot",
      check: "Claude Code Review",
      verdict: "comment",
      actor: "claude[bot]",
    };
    repo.flightPowers = "superuser";
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing", isDraft: true });
    await h.engine.reconcileRun(RUN);
    await vi.waitFor(() => expect(h.steps).toEqual(["ready"]));
    expect(h.steps).not.toContain("merge");
  });

  it("reviewerOf prefers the review seat with the profile's role, else the first", () => {
    seats().push({ ...retroSeat(), id: "other-1", role: "AUDIT", def: seatDef(retroSeat()) });
    expect(reviewerOf(config, "guido-1", "AUDIT")?.id).toBe("other-1");
    expect(reviewerOf(config, "guido-1", "RETRO")?.id).toBe(RETRO);
    expect(reviewerOf(config, "guido-1", "NOBODY")?.id).toBe(RETRO);
    expect(reviewerOf(config, "guido-1")?.id).toBe(RETRO);
  });

  it("sends a Size M review to a free Claude reviewer before a free Codex reviewer", async () => {
    const codexReviewer = (): void => {
      config.accounts.push({ id: "codex-main", vendor: "codex", alertAt: 80, stopAt: 95 });
      seats().splice(
        seats().findIndex((s) => s.id === RETRO),
        0,
        { ...retroSeat(), id: "retro-cx", accountId: "codex-main" },
      );
    };
    codexReviewer();
    store.replaceBoard(REPO, [item({ size: "M" })]);

    await toReview();

    expect(first()).toMatchObject({ seatId: RETRO });
  });

  it("waits for a Claude reviewer on a Size M review when it becomes free within the limit", async () => {
    config.accounts.push({ id: "codex-main", vendor: "codex", alertAt: 80, stopAt: 95 });
    seats().splice(
      seats().findIndex((s) => s.id === RETRO),
      0,
      { ...retroSeat(), id: "retro-cx", accountId: "codex-main" },
    );
    store.replaceBoard(REPO, [item({ size: "M" })]);
    const busyReview = need(
      store.requestReview({
        authorRunId: "other-run",
        repoId: REPO,
        seatId: RETRO,
        prNumber: 99,
        sha: SHA_B,
        epoch: 1,
        attempt: 1,
        round: 1,
        at: clock,
      }),
    );
    expect(
      store.setReviewState(busyReview, ["queued"], "running", { at: clock, runId: "other" }),
    ).toBe(true);
    h.busyList = [{ seatId: RETRO, state: "running" }];

    await toReview();
    expect(first()).toMatchObject({ seatId: RETRO, state: "queued" });

    expect(store.setReviewState(busyReview, ["running"], "reported", { at: clock })).toBe(true);
    h.busyList = [];
    await h.engine.tick();

    await vi.waitFor(() => expect(h.starts).toEqual([{ seat: RETRO, id: first().id }]));
  });

  it("falls back after the Claude wait limit even when the Claude reviewer becomes free", async () => {
    config.accounts.push({ id: "codex-main", vendor: "codex", alertAt: 80, stopAt: 95 });
    seats().splice(
      seats().findIndex((s) => s.id === RETRO),
      0,
      { ...retroSeat(), id: "retro-cx", accountId: "codex-main" },
    );
    store.replaceBoard(REPO, [item({ size: "M" })]);
    const busyReview = need(
      store.requestReview({
        authorRunId: "other-run",
        repoId: REPO,
        seatId: RETRO,
        prNumber: 99,
        sha: SHA_B,
        epoch: 1,
        attempt: 1,
        round: 1,
        at: clock,
      }),
    );
    expect(
      store.setReviewState(busyReview, ["queued"], "running", { at: clock, runId: "other" }),
    ).toBe(true);
    h.busyList = [{ seatId: RETRO, state: "running" }];

    await toReview();
    clock += CLAUDE_REVIEWER_WAIT_MS;
    expect(store.setReviewState(busyReview, ["running"], "reported", { at: clock })).toBe(true);
    h.busyList = [];
    await h.engine.tick();
    await h.engine.tick();

    expect(reviewRows()).toMatchObject([
      { seatId: RETRO, state: "superseded" },
      { seatId: "retro-cx" },
    ]);
  });

  it("sends a Size S review to whichever reviewer is free", async () => {
    config.accounts.push({ id: "codex-main", vendor: "codex", alertAt: 80, stopAt: 95 });
    seats().splice(
      seats().findIndex((s) => s.id === RETRO),
      0,
      { ...retroSeat(), id: "retro-cx", accountId: "codex-main" },
    );
    store.replaceBoard(REPO, [item({ size: "S" })]);
    const busyReview = need(
      store.requestReview({
        authorRunId: "other-run",
        repoId: REPO,
        seatId: RETRO,
        prNumber: 99,
        sha: SHA_B,
        epoch: 1,
        attempt: 1,
        round: 1,
        at: clock,
      }),
    );
    expect(
      store.setReviewState(busyReview, ["queued"], "running", { at: clock, runId: "other" }),
    ).toBe(true);

    await toReview();

    expect(first()).toMatchObject({ seatId: "retro-cx" });
  });

  describe("a review seat whose account is at its stop", () => {
    const stopAccount = (accountId: string): void => {
      store.addUsage({
        accountId,
        window: "7d",
        at: clock,
        pct: 100,
        resetAt: clock + 60 * MIN,
        source: "test",
      });
    };
    const addCodexReviewer = (): void => {
      config.accounts.push({ id: "codex-main", vendor: "codex", alertAt: 80, stopAt: 95 });
      seats().splice(
        seats().findIndex((s) => s.id === RETRO),
        0,
        { ...retroSeat(), id: "retro-cx", accountId: "codex-main" },
      );
    };

    it("reviewerOf gives the next reviewer when the first one's account is at its stop", () => {
      addCodexReviewer();
      const at = { store, now: clock };
      expect(reviewerOf(config, "guido-1", undefined, at)?.id).toBe("retro-cx");
      stopAccount("codex-main");
      expect(reviewerOf(config, "guido-1", undefined, at)?.id).toBe(RETRO);
    });

    it("reviewerOf keeps the first reviewer when every account is at its stop", () => {
      addCodexReviewer();
      stopAccount("codex-main");
      stopAccount("claude-main");
      expect(reviewerOf(config, "guido-1", undefined, { store, now: clock })?.id).toBe("retro-cx");
    });

    /** Weekly readings that project past 100% by the reset a day on (195% in the ticket's replay). */
    const overPace = (accountId: string): void => {
      for (const [at, pct] of [
        [clock - 6 * 60 * MIN, 40],
        [clock, 60],
      ] as const)
        store.addUsage({
          accountId,
          window: "7d",
          at,
          pct,
          resetAt: clock + 24 * 60 * MIN,
          source: "test",
        });
    };

    it("reviewerOf keeps the first reviewer while its account's projection passes 100%", () => {
      addCodexReviewer();
      overPace("codex-main");
      expect(reviewerOf(config, "guido-1", undefined, { store, now: clock })?.id).toBe("retro-cx");
    });

    it("a queued review starts although its reviewer's account is on a pace past 100%", async () => {
      overPace("claude-main");
      await toReview();
      await h.engine.tick();
      await vi.waitFor(() => expect(h.starts).toEqual([{ seat: RETRO, id: expect.any(Number) }]));
    });

    it("a queued review moves to an available reviewer when its seat's account stops", async () => {
      addCodexReviewer();
      h.busyList = [{ seatId: "retro-cx", state: "running" }];
      await toReview();
      const old = first();
      expect(old).toMatchObject({ state: "queued", seatId: "retro-cx" });
      stopAccount("codex-main");
      h.busyList = [];
      await h.engine.tick();
      expect(store.review(old.id)?.state).toBe("superseded");
      await vi.waitFor(() => expect(h.starts).toEqual([{ seat: RETRO, id: expect.any(Number) }]));
      expect(reviewRows()[1]).toMatchObject({ seatId: RETRO, sha: SHA });
    });
  });

  it("a queued review on a working seat moves to an idle reviewer added later", async () => {
    await toReview();
    await secondAuthor();
    const two = need(store.reviewsOfRun(RUN2)[0]);
    expect(two).toMatchObject({ state: "queued", seatId: RETRO });
    seats().push({ ...retroSeat(), id: "retro-2" });
    await h.engine.tick();
    expect(store.review(two.id)?.state).toBe("superseded");
    await vi.waitFor(() =>
      expect(store.reviewsOfRun(RUN2)[1]).toMatchObject({ seatId: "retro-2" }),
    );
  });

  describe("a review's token budget is its account's", () => {
    const addCodexReviewer = (budget?: number): void => {
      config.accounts.push({
        id: "codex-main",
        vendor: "codex",
        alertAt: 80,
        stopAt: 95,
        ...(budget === undefined ? {} : { reviewTokenBudget: budget }),
      });
      seats().splice(
        seats().findIndex((s) => s.id === RETRO),
        0,
        { ...retroSeat(), id: "retro-cx", accountId: "codex-main" },
      );
    };
    const useTokens = (runId: string, total: number): void => {
      store.upsertRun({
        ...need(store.run(runId)),
        tokens: { input: total - 1, output: 1, cacheRead: 0, cacheCreate: 0 },
      });
    };

    it("a Codex review over 120000 and under its account budget passes; over it fails", async () => {
      addCodexReviewer();
      await toReview();
      const rv = first();
      expect(rv).toMatchObject({ seatId: "retro-cx", state: "running" });
      useTokens(need(rv.runId), REVIEW_TOKEN_BUDGET + 1);
      await h.engine.tick();
      expect(first().state).toBe("running");
      useTokens(need(rv.runId), CODEX_REVIEW_TOKEN_BUDGET + 1);
      await h.engine.tick();
      expect(first()).toMatchObject({
        state: "failed",
        failure: reviewBudgetFailure(CODEX_REVIEW_TOKEN_BUDGET),
      });
    });

    it("a Claude review fails over 120000", async () => {
      await toReview();
      const rv = first();
      useTokens(need(rv.runId), REVIEW_TOKEN_BUDGET + 1);
      await h.engine.tick();
      expect(first()).toMatchObject({
        state: "failed",
        failure: reviewBudgetFailure(REVIEW_TOKEN_BUDGET),
      });
    });

    it("an account's review_token_budget replaces the vendor default", async () => {
      addCodexReviewer(130_000);
      await toReview();
      const rv = first();
      useTokens(need(rv.runId), 130_001);
      await h.engine.tick();
      expect(first()).toMatchObject({ state: "failed", failure: reviewBudgetFailure(130_000) });
    });

    it("a budget failure sends the retry to another free reviewer", async () => {
      addCodexReviewer(200_000);
      await toReview();
      const one = first();
      expect(one.seatId).toBe("retro-cx");
      useTokens(need(one.runId), 200_001);
      await h.engine.tick();
      expect(first().state).toBe("failed");
      await vi.waitFor(() => expect(reviewRows()).toHaveLength(2));
      expect(reviewRows()[1]).toMatchObject({ attempt: 2, seatId: RETRO });
      await vi.waitFor(() => expect(h.starts.at(-1)).toMatchObject({ seat: RETRO }));
    });

    it("a budget failure retries on the same seat when it is the only reviewer", async () => {
      await toReview();
      useTokens(need(first().runId), REVIEW_TOKEN_BUDGET + 1);
      await h.engine.tick();
      await vi.waitFor(() => expect(reviewRows()).toHaveLength(2));
      expect(reviewRows()[1]).toMatchObject({ attempt: 2, seatId: RETRO });
    });

    it("a crash retries on the same seat", async () => {
      addCodexReviewer();
      await toReview();
      const runId = need(first().runId);
      store.setRunEnded(runId, clock, "failed", "exit");
      seatIdle(null, "retro-cx");
      emit({ kind: "run-ended", seatId: "retro-cx", runId, endedBy: "exit" });
      await vi.waitFor(() => expect(reviewRows()).toHaveLength(2));
      expect(reviewRows()[1]).toMatchObject({ attempt: 2, seatId: "retro-cx" });
    });
  });

  it("a queued review for a removed reviewer is re-requested for the new one", async () => {
    h.busyList = [{ seatId: RETRO, state: "running" }];
    await toReview();
    const old = first();
    expect(old.state).toBe("queued");
    seats().splice(
      seats().findIndex((s) => s.id === RETRO),
      1,
      { ...retroSeat(), id: "retro-2" },
    );
    h.busyList = [];
    await h.engine.tick();
    expect(store.review(old.id)?.state).toBe("superseded");
    await vi.waitFor(() => expect(h.starts).toEqual([{ seat: "retro-2", id: expect.any(Number) }]));
    const rows = reviewRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ seatId: "retro-2", sha: SHA });
  });

  it("a seat removed while an earlier seat's review starts is skipped, not failed", async () => {
    seats().push({ ...retroSeat(), id: "retro-2" });
    h.busyList = [{ seatId: RETRO, state: "running" }];
    await toReview();
    const one = first();
    let two = 0;
    h.busyList = [];
    // while retro-1's start awaits, retro-2 is given a queued review and then removed
    h.duringStart = () => {
      h.duringStart = null;
      two = need(
        store.requestReview({
          authorRunId: one.authorRunId,
          repoId: one.repoId,
          seatId: "retro-2",
          prNumber: one.prNumber,
          sha: one.sha,
          epoch: one.epoch,
          attempt: one.attempt + 1,
          round: one.round,
          at: clock,
        }),
      );
      seats().splice(
        seats().findIndex((s) => s.id === "retro-2"),
        1,
      );
    };
    await h.engine.tick();
    expect(h.starts).toEqual([{ seat: RETRO, id: one.id }]);
    expect(store.review(two)?.state).toBe("queued");
  });

  describe("boot recovery", () => {
    it("a starting row with no run goes back to queued, then starts once", async () => {
      h.busyList = [{ seatId: RETRO, state: "running" }];
      await toReview();
      const id = first().id;
      expect(first().state).toBe("queued");
      expect(store.setReviewState(id, ["queued"], "starting", { at: clock })).toBe(true);
      h.busyList = [];
      h.engine.stop();
      h.engine = h.make();
      h.engine.start();
      await h.engine.tick();
      expect(h.starts).toEqual([{ seat: RETRO, id }]);
      expect(first().state).toBe("running");
    });

    it("a starting row with a run row becomes running, with no start", async () => {
      h.busyList = [{ seatId: RETRO, state: "running" }];
      await toReview();
      const id = first().id;
      store.setReviewState(id, ["queued"], "starting", { at: clock });
      retroRun(id);
      h.busyList = [];
      h.engine.stop();
      h.engine = h.make();
      h.engine.start();
      await h.engine.tick();
      expect(h.starts).toEqual([]);
      expect(first()).toMatchObject({ state: "running", runId: `${RETRO}:${id}` });
    });
  });

  it("two PRs, one RETRO: the second starts when the first run ends", async () => {
    await toReview();
    await secondAuthor();
    const one = first();
    expect(h.starts).toHaveLength(1);
    const two = need(store.reviewsOfRun(RUN2)[0]);
    expect(two.state).toBe("queued");
    reported(one.id, []);
    await vi.waitFor(() => expect(h.starts).toHaveLength(2));
    expect(h.starts[1]).toEqual({ seat: RETRO, id: two.id });
    expect(h.ended).toContain(`${RETRO}:${one.id}`);
  });

  it("starts two queued reviews on free seats and routes the next one to the first seat freed", async () => {
    const RETRO2 = "retro-2";
    seats().push({ ...retroSeat(), id: RETRO2 });
    await toReview();
    await secondAuthor();
    expect(h.starts.map((start) => start.seat)).toEqual([RETRO, RETRO2]);
    const second = need(store.reviewsOfRun(RUN2)[0]);
    reported(second.id, []);
    expect(reviewerOf(config, SEAT, undefined, { store, now: clock })?.id).toBe(RETRO2);
  });

  it.each(["missing", "lost during send"])(
    "resumes a CLI %s and delivers the fix on a later pass",
    async (when) => {
      await toReview();
      const id = first().id;
      h.noSession = true;
      if (when === "missing") h.facts = null;
      reported(id, [finding("Important")]);
      await h.engine.reconcileRun(RUN);
      await h.engine.tick();
      expect(h.resumes).toEqual([RUN]);
      expect(sentKeys()).toEqual([`fix:${RUN}:0:${id}`]);
      expect(h.sent[0]?.text).toContain("a Important thing");
      await h.engine.tick();
      expect(sentKeys()).toEqual([`fix:${RUN}:0:${id}`]);
    },
  );

  it("a failed resume raises one blocked note across ticks and an engine restart", async () => {
    await toReview();
    const id = first().id;
    h.noSession = true;
    h.facts = null;
    h.resumeFails = true;
    reported(id, [finding("Important")]);
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(h.resumes).toEqual([RUN]);
    expect(h.sent).toEqual([]);
    expect(store.notes()).toHaveLength(1);
    const note = store.notes()[0];
    expect(note).toMatchObject({ kind: "blocked", runId: RUN });
    for (let i = 0; i < 3; i++) {
      clock += MIN;
      await h.engine.tick();
    }
    h.engine.stop();
    h.engine = h.make();
    h.engine.start();
    await h.engine.tick();
    expect(h.resumes).toEqual([RUN]);
    expect(store.notes()).toEqual([note]);
  });

  it("blocking findings go to the author once, and the review run ends", async () => {
    await toReview();
    const id = first().id;
    // a busy seat is offered the line again, and nothing is recorded until it goes through
    h.busy = true;
    reported(id, [finding("Critical"), finding("Important"), finding("Minor")]);
    await vi.waitFor(() => expect(store.review(id)?.state).toBe("reported"));
    await h.engine.tick();
    expect(sentKeys()).toEqual([]);
    expect(store.comms(0)).toEqual([]);
    h.busy = false;
    await h.engine.tick();
    await vi.waitFor(() => expect(sentKeys()).toEqual([`fix:${RUN}:0:${id}`]));
    expect(loopTexts()).toContain(fixSentText(2, "GUIDO-1"));
    expect(h.ended).toContain(`${RETRO}:${id}`);
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(sentKeys()).toEqual([`fix:${RUN}:0:${id}`]);
    // RETRO's findings to the author: recorded once, though the line was offered again
    expect(store.comms(0)).toEqual([
      {
        at: expect.any(Number),
        from: RETRO,
        to: SEAT,
        ticket: `${REPO}#7`,
        text: "RETRO-1 reviewed aaaaaaa: 1 Critical, 1 Important, 1 Minor.\nFindings are in RETRO-1's report_findings record; address Critical and Important findings, then report_evidence.",
      },
    ]);
  });

  // A round-1 blocking review whose seat state went stale before it reported (a turn flag left on,
  // its row naming no run) planned no line: the author sat at its prompt until someone sent it.
  it.each([
    ["a turn flag left on", "turn", SEAT],
    ["its seat row naming no run", "owner", `owner:${SEAT}`],
  ] as const)(
    "%s: a blocking review's rework reaches the author within a minute",
    async (_what, state, put) => {
      await toReview();
      await h.engine.tick();
      const id = first().id;
      store.setSeatTurnStarted(SEAT, clock - MIN);
      if (state === "turn") h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
      else {
        const row = need(store.seatSession(SEAT));
        store.setSeatSession({ ...row, runId: null });
      }
      clock += 1000;
      reported(id, [finding("Important"), finding("Important")]);
      await vi.waitFor(() => expect(store.review(id)?.state).toBe("reported"));
      const reportedAt = clock;
      await h.engine.reconcileRun(RUN);
      expect(sentKeys()).toEqual([]);
      clock += MIN;
      await h.engine.tick();
      expect(clock - reportedAt).toBeLessThanOrEqual(MIN);
      expect(h.staleTurns).toEqual([put]);
      expect(sentKeys()).toEqual([`fix:${RUN}:0:${id}`]);
      expect(h.sent[0]?.text).toContain("a Important thing");
    },
  );

  it("leaves a turn begun after the blocking review alone", async () => {
    await toReview();
    await h.engine.tick();
    const id = first().id;
    h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
    reported(id, [finding("Important")]);
    await vi.waitFor(() => expect(store.review(id)?.state).toBe("reported"));
    store.setSeatTurnStarted(SEAT, clock + 1000);
    clock += 3 * MIN;
    await h.engine.tick();
    expect(h.staleTurns).toEqual([]);
    expect(sentKeys()).toEqual([]);
  });

  it("stores a concise review hand-off without parking the author", async () => {
    await toReview();
    const findings = Array.from({ length: 6 }, () => ({
      ...finding("Important"),
      fix: "x".repeat(FINDING_FIX_MAX),
    }));
    reported(first().id, findings);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const text = need(h.sent[0]).text;
    expect(text.length).toBeLessThanOrEqual(FIX_TEXT_MAX);
    expect(text).toContain("a Important thing");
    expect(Array.from(store.comms(0)[0]?.text ?? "").length).toBeLessThanOrEqual(COMMS_MESSAGE_MAX);
    expect(store.comms(0)[0]?.text).toContain("6 Important");
    expect(loopOf().hold?.kind ?? null).toBeNull();
  });

  it("a fix round: the new push is reviewed as round 2", async () => {
    await toReview();
    reported(first().id, [finding("Important")]);
    await vi.waitFor(() => expect(sentKeys()).toHaveLength(1));
    report("Fixed it", SHA_B);
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing", headSha: SHA_B });
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(reviewRows()).toHaveLength(2);
    expect(reviewRows()[1]).toMatchObject({ round: 2, sha: SHA_B, state: "running" });
    expect(h.starts).toHaveLength(2);
  });

  it("names the seat that reviewed in the minor list, not the review seat chosen now", async () => {
    draftWorkspace();
    await toReview();
    const id = first().id;
    seats().push({ ...retroSeat(), id: "retro-2" });
    need(seats().find((s) => s.id === first().seatId)).retiring = true;
    reported(id, [finding("Minor")]);
    await vi.waitFor(() => expect(h.minorCalls).toHaveLength(1));
    expect(h.minorCalls[0]).toEqual({ id, sha: SHA, retro: CALL });
  });

  it("a clean review raises the ready note and lists the minor findings once", async () => {
    draftWorkspace();
    await toReview();
    const id = first().id;
    reported(id, [finding("Minor")]);
    await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
    await vi.waitFor(() => expect(h.minorCalls).toHaveLength(1));
    expect(h.minorCalls[0]).toEqual({ id, sha: SHA, retro: CALL });
    expect(store.notes().find((n) => n.key === `ready:${RUN}:${SHA}`)?.text).toBe(
      readyText(`${REPO}#7`, 12, CALL, SHA, 1),
    );
    expect(loopOf().prBody).toEqual({ reviewId: id, minor: 1 });
    expect(loopTexts()).toContain(MINOR_POSTED);
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    expect(h.minorCalls).toHaveLength(1);
    const ready = attentionItems(config, store, clock).filter((i) => i.key.startsWith("note:"));
    expect(ready.map((i) => i.kind)).toEqual(["ready"]);
  });

  it("a clean review after a ruling on the CI failure does not say CI passed", async () => {
    await toReview();
    // the review start queued a pass of its own: let it finish before the loop is written here
    await h.engine.reconcileRun(RUN);
    // a ruling stands while CI is red; a green head would clear the failure instead
    setPr({ ci: "failing" });
    setLoop({ ciFailedSha: SHA });
    reported(first().id, []);
    await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
    expect(store.notes().find((n) => n.key === `ready:${RUN}:${SHA}`)?.text).toBe(
      readyRuledText(`${REPO}#7`, 12, CALL, SHA),
    );
  });

  describe("the merge", () => {
    const ALL = ["ready", "merge", "close", "file-minor", "delete-remote", "delete-local"];
    const authorEnded = () => h.ended.filter((id) => id === RUN);
    it("puts the filed issue in Backlog once and completes the step", async () => {
      setLoop({ minorIssueNumber: 81 });
      await gateOpen();
      await vi.waitFor(() => expect(authorEnded()).toHaveLength(1));
      expect(h.moves).toContainEqual({ runId: RUN, repoId: REPO, issue: 81, column: "Backlog" });
      await h.engine.reconcileRun(RUN);
      expect(h.steps.filter((s) => s === "file-minor")).toHaveLength(1);
      expect(loopOf().merging?.done).toContain("file-minor");
    });
    it("passes the repo's rolling tech-debt issue to the publisher", async () => {
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, techDebtIssue: 656 });
      await gateOpen();
      await vi.waitFor(() => expect(authorEnded()).toHaveLength(1));
      expect(h.minorIssueCalls).toEqual([656]);
    });
    it("flags a failed minor issue create naming the PR and still ends the run", async () => {
      h.stepResults["file-minor"] = [{ ok: false, text: "create denied", transient: true }];
      await gateOpen();
      await vi.waitFor(() => expect(authorEnded()).toHaveLength(1));
      expect(store.notes()).toContainEqual(
        expect.objectContaining({
          kind: "flag",
          text: expect.stringMatching(/PR #12.*create denied/),
        }),
      );
      expect(loopOf().merging?.done).toContain("file-minor");
      await h.engine.reconcileRun(RUN);
      expect(h.steps.filter((s) => s === "file-minor")).toHaveLength(1);
      await h.engine.tick();
      expect(store.notes().some((n) => n.key === `${RUN}:file-minor`)).toBe(true);
      h.engine.stop();
      h.engine = h.make();
      h.engine.start();
      await h.engine.tick();
      expect(store.notes().some((n) => n.key === `${RUN}:file-minor`)).toBe(true);
      store.clearNote(`${RUN}:file-minor`, clock);
      await h.engine.tick();
      expect(store.notes().some((n) => n.key === `${RUN}:file-minor`)).toBe(false);
    });

    /** A clean review of the pushed sha, with CI passing: the gate is open. */
    async function gateOpen(): Promise<void> {
      await toReview();
      await h.engine.reconcileRun(RUN);
      reported(first().id, []);
    }

    describe("FLIGHT adopts a head from outside the run", () => {
      it("the controller adopts an inactive working run's published head at the author account stop", async () => {
        need(config.repos[0]).flightPowers = "superuser";
        await toReview();
        await h.engine.reconcileRun(RUN);
        seatIdle(null);
        setLoop({
          phase: "working",
          hold: {
            kind: null,
            reason: null,
            ended: false,
            worktree: "/tmp/preserved-work",
            wake: false,
          },
          flightClearedSha: SHA,
          reviewWaivedSha: SHA,
          carry: { from: SHA, to: SHA },
        });
        setPr({ ci: "pending", headSha: SHA_B });
        store.addUsage({
          accountId: "claude-main",
          window: "7d",
          at: clock,
          pct: 96,
          resetAt: clock + 60 * MIN,
          source: "test",
        });
        expect(await h.engine.adoptPrHead(RUN, SHA_B, "Controller")).toBe(true);
        expect(store.runPush(RUN)?.sha).toBe(SHA_B);
        expect(loopOf()).toMatchObject({
          phase: "ci",
          adopted: true,
          reviewWaivedSha: null,
          flightClearedSha: null,
          carry: null,
        });
        expect(h.wakes).toEqual([]);
        expect(store.qaCheckReceipts(RUN, SHA_B)).toEqual([]);
        expect(h.steps).not.toContain("merge");
        setPr({ ci: "passing", headSha: SHA_B });
        await h.engine.reconcileRun(RUN);
        expect(store.reviewsOfRun(RUN)).toContainEqual(
          expect.objectContaining({ sha: SHA_B, state: "queued" }),
        );
        expect(h.steps).not.toContain("merge");
      });

      it.each(["active", "dirty", "unreadable", "stopped", "parked", "merge hold"])(
        "controller adoption preserves an %s author's work or hold",
        async (reason) => {
          need(config.repos[0]).flightPowers = "superuser";
          await toReview();
          await h.engine.reconcileRun(RUN);
          if (reason !== "active") seatIdle(null);
          else h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
          setLoop({
            phase: "working",
            hold: {
              kind: null,
              reason: null,
              ended: false,
              worktree: "/tmp/preserved-work",
              wake: false,
            },
          });
          setPr({ ci: "pending", headSha: SHA_B });
          if (reason === "dirty") h.changes = ["unsaved.ts"];
          if (reason === "unreadable")
            h.changes = { ok: false, text: "unreadable", transient: false };
          if (reason === "stopped") {
            const row = need(store.seatSession(SEAT));
            store.setSeatSession({ ...row, state: "stopped", reason: "operator stop" });
          }
          if (reason === "parked")
            setLoop({
              hold: {
                kind: "budget",
                reason: "budget stop",
                ended: false,
                worktree: null,
                wake: false,
              },
            });
          if (reason === "merge hold")
            setLoop({ mergeHold: { by: "CAPCOM", reason: "operator hold", at: clock } });
          expect(await h.engine.adoptPrHead(RUN, SHA_B, "Controller")).toBe(false);
          expect(store.runPush(RUN)?.sha).toBe(SHA);
          expect(h.wakes).toEqual([]);
        },
      );

      it("adoptPrHead moves the run to ci on the new head, and refuses a working run", async () => {
        need(config.repos[0]).flightPowers = "superuser";
        await toReview();
        await h.engine.reconcileRun(RUN);
        expect(loopOf().phase).toBe("review");
        setLoop({
          gate: { ...need(h.gate), sha: SHA },
          touches: { sha: SHA, paths: ["docs/x.md"] },
          flightClearedSha: SHA,
          reviewWaivedSha: SHA,
          carry: { from: SHA, to: SHA },
        });
        // nothing to adopt while the head is the run's own push
        expect(await h.engine.adoptPrHead(RUN, SHA)).toBe(false);
        // the PR's head moved to a commit the run did not make; CI has not run on it
        setPr({ ci: "pending", headSha: SHA_B });
        expect(await h.engine.adoptPrHead(RUN, SHA)).toBe(false);
        clock += 1000;
        expect(await h.engine.adoptPrHead(RUN, SHA_B)).toBe(true);
        expect(store.runPush(RUN)?.sha).toBe(SHA_B);
        expect(store.newestRunCommit(RUN)?.sha).toBe(SHA_B);
        expect(loopOf()).toMatchObject({
          phase: "ci",
          pushFor: SHA_B,
          gate: null,
          flightClearedSha: null,
          awaitingFlight: null,
          adopted: true,
        });
        // the old head's reads are gone; the pass has read the new head afresh
        expect(loopOf().touches).toMatchObject({ sha: SHA_B, paths: [] });
        // a waiver of the old head's review does not carry over to the adopted one
        expect(loopOf().reviewWaivedSha ?? null).toBeNull();
        expect(loopOf().carry ?? null).toBeNull();
        expect(loopTexts().some((t) => t.includes("adopted head"))).toBe(true);
        // a run that is working is refused
        setLoop({ phase: "working" });
        setPr({ ci: "passing", headSha: SHA });
        expect(await h.engine.adoptPrHead(RUN, SHA)).toBe(false);
        expect(store.runPush(RUN)?.sha).toBe(SHA_B);
      });

      it("adoptPrHead is for superuser repos only", async () => {
        await toReview();
        await h.engine.reconcileRun(RUN);
        setPr({ ci: "pending", headSha: SHA_B });
        expect(await h.engine.adoptPrHead(RUN, SHA_B)).toBe(false);
        expect(store.runPush(RUN)?.sha).toBe(SHA);
      });
    });

    describe("a hold on the merge", () => {
      it("is ok once stored, even when the pass after it throws", async () => {
        await toReview();
        await h.engine.reconcileRun(RUN);
        const run = store.run.bind(store);
        // once the hold is stored, the pass that follows it fails
        const spy = vi.spyOn(store, "run").mockImplementation((id) => {
          const row = run(id);
          if (row?.loop?.mergeHold) throw new Error("db gone");
          return row;
        });
        try {
          expect(await h.engine.holdMerge(RUN, "FLIGHT", "wait")).toEqual({ ok: true });
        } finally {
          spy.mockRestore();
        }
        expect(loopOf().mergeHold).toMatchObject({ by: "FLIGHT", reason: "wait" });
        expect(h.logs.some((l) => l.includes("db gone"))).toBe(true);
      });

      it("parks a clean, green run instead of merging, and merges once released", async () => {
        await toReview();
        expect(await h.engine.holdMerge(RUN, "FLIGHT", "design not approved")).toEqual({
          ok: true,
        });
        expect(loopOf().mergeHold).toMatchObject({
          by: "FLIGHT",
          reason: "design not approved",
          sha: SHA,
        });
        await h.engine.reconcileRun(RUN);
        reported(first().id, []);
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(MERGE_HOLD_PARK));
        expect(loopOf().hold?.reason).toContain("design not approved");
        expect(h.steps).not.toContain("merge");
        await h.engine.reconcileRun(RUN);
        await h.engine.tick();
        expect(h.steps).not.toContain("merge");
        expect(await h.engine.releaseMergeHold(RUN, "FLIGHT")).toEqual({ ok: true });
        expect(loopOf().mergeHold ?? null).toBeNull();
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
      });

      it("a run held while parked on the hold is not lifted by a resume", async () => {
        await h.engine.holdMerge(RUN, "CAPCOM", "wait");
        await gateOpen();
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(MERGE_HOLD_PARK));
        expect(await h.engine.onOperatorMessage(RUN, "CAPCOM")).toEqual({
          lifted: false,
          reason: "use-merge-hold",
        });
        expect(await h.engine.onOperatorMessage(RUN, "FLIGHT")).toEqual({
          lifted: false,
          reason: "use-merge-hold",
        });
        expect(h.steps).not.toContain("merge");
      });

      it("FLIGHT sends a held run back for rework; the hold stays and the run parks at it again", async () => {
        need(config.repos[0]).flightPowers = "superuser";
        await h.engine.holdMerge(RUN, "CAPCOM", "reproduced bug");
        await gateOpen();
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(MERGE_HOLD_PARK));
        // a plain resume and other settles are still refused
        expect(await h.engine.onOperatorMessage(RUN, "FLIGHT")).toEqual({
          lifted: false,
          reason: "use-merge-hold",
        });
        expect(
          await h.engine.onOperatorMessage(RUN, "FLIGHT", {
            kinds: [MERGE_HOLD_PARK],
            action: "rereview",
          }),
        ).toEqual({ lifted: false, reason: "use-merge-hold" });
        expect(
          await h.engine.onOperatorMessage(RUN, "FLIGHT", {
            kinds: [MERGE_HOLD_PARK],
            action: "accept",
          }),
        ).toEqual({ lifted: false, reason: "use-merge-hold" });
        expect(
          await h.engine.onOperatorMessage(RUN, "FLIGHT", {
            kinds: [MERGE_HOLD_PARK],
            action: "rework",
            note: "Handle the overlapping check runs.",
          }),
        ).toEqual({ lifted: true });
        expect(loopOf()).toMatchObject({ phase: "working", hold: null });
        expect(loopOf().mergeHold).toMatchObject({ by: "CAPCOM", reason: "reproduced bug" });
        expect(h.sent.at(-1)?.text).toContain("Handle the overlapping check runs.");
        // FLIGHT still cannot release the operator's hold
        expect((await h.engine.releaseMergeHold(RUN, "FLIGHT")).ok).toBe(false);
        expect(loopOf().mergeHold?.by).toBe("CAPCOM");
        // the builder fixes it; CI is green and the review is clean on the new head
        report("Fixed the overlap", SHA_B);
        await h.engine.reconcileRun(RUN);
        setPr({ ci: "passing", headSha: SHA_B });
        await h.engine.reconcileRun(RUN);
        await h.engine.reconcileRun(RUN);
        const review = need(reviewRows().find((r) => r.sha === SHA_B));
        reported(review.id, []);
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(MERGE_HOLD_PARK));
        expect(loopOf().mergeHold).toMatchObject({ by: "CAPCOM", reason: "reproduced bug" });
        expect(h.steps).not.toContain("merge");
        expect(await h.engine.releaseMergeHold(RUN, "CAPCOM")).toEqual({ ok: true });
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
      });

      it("FLIGHT cannot release a hold the operator set; the operator can", async () => {
        await toReview();
        await h.engine.holdMerge(RUN, "CAPCOM", "veto");
        const refused = await h.engine.releaseMergeHold(RUN, "FLIGHT");
        expect(refused.ok).toBe(false);
        expect(loopOf().mergeHold).toMatchObject({ by: "CAPCOM", reason: "veto" });
        expect(await h.engine.releaseMergeHold(RUN, "CAPCOM")).toEqual({ ok: true });
        expect(loopOf().mergeHold ?? null).toBeNull();
      });

      it("FLIGHT cannot replace the controller's hold, the controller can replace FLIGHT's", async () => {
        await toReview();
        await h.engine.holdMerge(RUN, "CAPCOM", "veto");
        expect((await h.engine.holdMerge(RUN, "FLIGHT", "mine")).ok).toBe(false);
        expect(loopOf().mergeHold?.by).toBe("CAPCOM");
        await h.engine.releaseMergeHold(RUN, "CAPCOM");
        await h.engine.holdMerge(RUN, "FLIGHT", "mine");
        expect(await h.engine.holdMerge(RUN, "CAPCOM", "theirs")).toEqual({ ok: true });
        expect(loopOf().mergeHold).toMatchObject({ by: "CAPCOM", reason: "theirs" });
      });

      it("a hold replaced while parked names the new holder and releases to the phase it left", async () => {
        await h.engine.holdMerge(RUN, "FLIGHT", "mine");
        await gateOpen();
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(MERGE_HOLD_PARK));
        expect(loopOf().mergeHold?.from).toBe("review");
        expect(await h.engine.holdMerge(RUN, "CAPCOM", "theirs")).toEqual({ ok: true });
        expect(loopOf().hold?.reason).toBe("merge held by CAPCOM: theirs");
        expect(loopOf().mergeHold).toMatchObject({
          by: "CAPCOM",
          reason: "theirs",
          from: "review",
        });
        await h.engine.reconcileRun(RUN);
        expect(loopOf().hold?.reason).toBe("merge held by CAPCOM: theirs");
        expect(h.steps).not.toContain("merge");
        expect(await h.engine.releaseMergeHold(RUN, "CAPCOM")).toEqual({ ok: true });
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
      });

      it("refuses to hold or release when there is nothing to do", async () => {
        expect((await h.engine.releaseMergeHold(RUN, "CAPCOM")).ok).toBe(false);
        expect((await h.engine.holdMerge("nope", "CAPCOM", "x")).ok).toBe(false);
      });
    });

    describe("the repo's uat rule", () => {
      const uatRules = (uat: { labels: string[]; paths: string[] }) => {
        h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, uat });
      };
      const featureCard = () => store.replaceBoard(REPO, [item({ labels: ["type:feature"] })]);
      const waiting = async () => {
        await gateOpen();
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(UAT_PARK));
      };

      it("a passing feature PR does not merge until Accept", async () => {
        uatRules({ labels: ["type:feature"], paths: [] });
        featureCard();
        await waiting();
        expect(h.steps).not.toContain("merge");
        expect(loopOf().hold?.reason).toBe(uatParkText(SHA, "ticket label type:feature"));
        expect(loopOf().uat).toEqual({ sha: SHA, from: "review", accepted: false });
        await h.engine.reconcileRun(RUN);
        expect(h.steps).not.toContain("merge");
        expect(await h.engine.uat(RUN, "accept", SHA.slice(0, 7))).toEqual({ lifted: true });
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
      });

      it("a diff that touches a uat path waits too", async () => {
        uatRules({ labels: [], paths: ["ui/**"] });
        h.touches = ["ui/page.ts"];
        await waiting();
        expect(loopOf().hold?.reason).toBe(uatParkText(SHA, "it changes ui/page.ts"));
        expect(h.steps).not.toContain("merge");
      });

      it("Accept on a moved head or another sha is refused", async () => {
        uatRules({ labels: ["type:feature"], paths: [] });
        featureCard();
        await waiting();
        expect(await h.engine.uat(RUN, "accept", SHA_B.slice(0, 7))).toEqual({
          lifted: false,
          reason: "head-moved",
        });
        setPr({ headSha: "f".repeat(40) });
        expect(await h.engine.uat(RUN, "accept", SHA)).toEqual({
          lifted: false,
          reason: "head-moved",
        });
        expect(loopOf().hold?.kind).toBe(UAT_PARK);
        expect(h.steps).not.toContain("merge");
      });

      it("Send back gives the seat its note and a new round, and the PR waits again after the next pass", async () => {
        uatRules({ labels: ["type:feature"], paths: [] });
        featureCard();
        await waiting();
        const epoch = loopOf().epoch;
        expect(await h.engine.uat(RUN, "send_back", SHA, "the swatches are unreadable")).toEqual({
          lifted: true,
        });
        expect(h.sent.at(-1)?.text).toBe(uatSendBackText(SHA, "the swatches are unreadable"));
        expect(loopOf().phase).toBe("working");
        expect(loopOf().epoch).toBe(epoch + 1);
        expect(loopOf().uat).toBeNull();
        expect(h.steps).not.toContain("merge");
        // the seat fixes it: the next head passes CI and review and waits again
        report("Fixed the swatches", SHA_B);
        await h.engine.reconcileRun(RUN);
        setPr({ ci: "passing", headSha: SHA_B });
        await h.engine.reconcileRun(RUN);
        const second = need(reviewRows().find((r) => r.sha === SHA_B));
        reported(second.id, []);
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(UAT_PARK));
        expect(loopOf().uat).toEqual({ sha: SHA_B, from: "review", accepted: false });
        expect(h.steps).not.toContain("merge");
      });

      it("Send back works after the head moved during the wait; Accept does not", async () => {
        uatRules({ labels: ["type:feature"], paths: [] });
        featureCard();
        await waiting();
        report("pushed again", SHA_B);
        setPr({ ci: "passing", headSha: SHA_B });
        await h.engine.reconcileRun(RUN);
        expect(await h.engine.uat(RUN, "accept", SHA)).toEqual({
          lifted: false,
          reason: "head-moved",
        });
        expect(await h.engine.uat(RUN, "send_back", SHA, "n")).toEqual({ lifted: true });
        expect(loopOf().hold?.kind).not.toBe(UAT_PARK);
      });

      it("waits when the ticket's labels cannot be read", async () => {
        uatRules({ labels: ["type:feature"], paths: [] });
        store.replaceBoard(REPO, []);
        await waiting();
        expect(loopOf().hold?.reason).toBe(
          uatParkText(SHA, "its ticket's labels could not be read"),
        );
        expect(h.steps).not.toContain("merge");
      });

      it("no uat rule leaves the merge path as before", async () => {
        h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true });
        featureCard();
        await gateOpen();
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
        expect(loopOf().hold?.kind ?? null).toBeNull();
        expect(loopOf().uat).toBeUndefined();
      });

      it.each(["FLIGHT", "CAPCOM"] as const)("%s cannot lift it with a resume", async (by) => {
        need(config.repos[0]).flightPowers = "superuser";
        uatRules({ labels: ["type:feature"], paths: [] });
        featureCard();
        await waiting();
        expect(await h.engine.onOperatorMessage(RUN, by)).toEqual({
          lifted: false,
          reason: "use-uat",
        });
        expect(loopOf().hold?.kind).toBe(UAT_PARK);
      });

      it("a verdict on a run that is not waiting is refused", async () => {
        await gateOpen();
        expect(await h.engine.uat(RUN, "accept", SHA)).toMatchObject({ lifted: false });
      });
    });

    describe("a ticket's controller check", () => {
      const CHECK = "Open the swatches in a browser, light and dark.";
      const withTicket = (text: string) => {
        h.engine.stop();
        h.engine = h.make({ fetchTicket: async () => ticketView(text) });
        h.engine.start();
      };
      const parkedOnCheck = async () => {
        withTicket(`## Done when\n- x\n\n${CONTROLLER_CHECK_HEADING}\n${CHECK}\n\n## Other\ny`);
        await gateOpen();
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK));
      };

      it("parks the merge with the section's text", async () => {
        await parkedOnCheck();
        expect(h.steps).not.toContain("merge");
        expect(loopOf().hold?.reason).toBe(controllerCheckParkText(SHA, CHECK));
        expect(loopOf().controllerCheck).toEqual({ sha: SHA, from: "review", pass: false });
        expect(loopOf().controllerCheckRequired).toBe(true);
        await h.engine.reconcileRun(RUN);
        expect(h.steps).not.toContain("merge");
      });

      it("a pass merges", async () => {
        await parkedOnCheck();
        expect(await h.engine.controllerCheck(RUN, "pass", SHA.slice(0, 7))).toEqual({
          lifted: true,
        });
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
      });

      it("a pass on a moved head or another sha is refused", async () => {
        await parkedOnCheck();
        expect(await h.engine.controllerCheck(RUN, "pass", SHA_B.slice(0, 7))).toEqual({
          lifted: false,
          reason: "head-moved",
        });
        setPr({ headSha: "f".repeat(40) });
        expect(await h.engine.controllerCheck(RUN, "pass", SHA)).toEqual({
          lifted: false,
          reason: "head-moved",
        });
        expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK);
        expect(h.steps).not.toContain("merge");
      });

      it("a pass on another head does not release this one", async () => {
        await parkedOnCheck();
        setLoop({
          phase: "review",
          hold: null,
          controllerCheck: { sha: SHA_B, from: "review", pass: true },
        });
        await h.engine.reconcileRun(RUN);
        expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK);
        expect(h.steps).not.toContain("merge");
      });

      it("a fail sends the note to the seat as rework and ends the park", async () => {
        await parkedOnCheck();
        expect(await h.engine.controllerCheck(RUN, "fail", SHA, "swatch 3 is unreadable")).toEqual({
          lifted: true,
        });
        expect(h.sent.at(-1)?.text).toBe(controllerCheckFailText(SHA, "swatch 3 is unreadable"));
        expect(loopOf().phase).toBe("working");
        expect(h.steps).not.toContain("merge");
      });

      it("a fail is recorded for a paused seat", async () => {
        await parkedOnCheck();
        h.noSession = true;
        writeCrewPause(store, { seats: "all", reason: "x", at: clock, by: "operator" }, clock);
        expect(await h.engine.controllerCheck(RUN, "fail", SHA, "bad")).toEqual({ lifted: true });
        expect(loopOf().phase).toBe("working");
      });

      it("a verdict on a run that is not parked on a check is refused", async () => {
        await gateOpen();
        expect(await h.engine.controllerCheck(RUN, "pass", SHA)).toMatchObject({ lifted: false });
      });

      it.each(["FLIGHT", "CAPCOM"] as const)("%s cannot lift it with a resume", async (by) => {
        need(config.repos[0]).flightPowers = "superuser";
        await parkedOnCheck();
        expect(await h.engine.onOperatorMessage(RUN, by)).toEqual({
          lifted: false,
          reason: "use-controller-check",
        });
        expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK);
      });

      it("a ticket without a heading merges as before", async () => {
        withTicket("## Done when\n- x\n\nsome Controller check text");
        await gateOpen();
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
        expect(loopOf().hold?.kind ?? null).toBeNull();
      });

      it.each(["### Controller check", "## Controller checks", "## Controller check (browser)"])(
        "the variant %s holds the merge",
        async (heading) => {
          withTicket(`${heading}\n${CHECK}`);
          await gateOpen();
          await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK));
          expect(h.steps).not.toContain("merge");
        },
      );

      it("a heading that went from the ticket still needs a pass", async () => {
        await parkedOnCheck();
        withTicket("## Done when\n- x");
        await h.engine.reconcileRun(RUN);
        setLoop({ phase: "review", hold: null });
        await h.engine.reconcileRun(RUN);
        expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK);
        expect(h.steps).not.toContain("merge");
      });

      it("a ticket the reader marks as having a check (past the cut) holds", async () => {
        h.engine.stop();
        h.engine = h.make({
          fetchTicket: async () => ({
            ...ticketView("short"),
            bodyTruncated: true,
            controllerCheck: CHECK,
          }),
        });
        h.engine.start();
        await gateOpen();
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK));
      });

      it("a cut body the reader could not read holds", async () => {
        h.engine.stop();
        h.engine = h.make({
          fetchTicket: async () => ({ ...ticketView("short"), bodyTruncated: true }),
        });
        h.engine.start();
        await gateOpen();
        await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK));
      });

      it("a reader that throws or finds no ticket never merges; the operator can pass it", async () => {
        h.engine.stop();
        h.engine = h.make({
          fetchTicket: async () => {
            throw new Error("gh is down");
          },
        });
        h.engine.start();
        await gateOpen();
        await h.engine.reconcileRun(RUN);
        expect(h.steps).not.toContain("merge");
        expect(loopOf().lastRefusal).toBe("ticket could not be read: gh is down");
        for (let i = 0; i < 4 && (loopOf().hold?.kind ?? null) === null; i++) {
          clock += ENGINE_TICK_MS;
          await h.engine.reconcileRun(RUN);
        }
        expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK);
        expect(loopOf().hold?.reason).toContain("ticket could not be read: gh is down");
        expect(h.steps).not.toContain("merge");
        expect(await h.engine.controllerCheck(RUN, "pass", SHA)).toEqual({ lifted: true });
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
      });

      it("a ticket that is not found holds", async () => {
        h.engine.stop();
        h.engine = h.make({ fetchTicket: async () => null });
        h.engine.start();
        await gateOpen();
        await h.engine.reconcileRun(RUN);
        expect(h.steps).not.toContain("merge");
      });
    });

    it.each([false, true])(
      "away never merges a ready PR; off or expiry restores merging (%s)",
      async (expired) => {
        store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
        await gateOpen();
        setPr({ isDraft: false, ci: "passing" });
        await h.engine.reconcileRun(RUN);
        expect(h.steps).not.toContain("merge");
        expect(loopOf().phase).toBe("review");
        store.setSetting(
          AWAY_SETTING,
          JSON.stringify({ ...DEFAULT_AWAY, on: expired, until: expired ? "2026-10-20" : "" }),
        );
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toContain("merge");
      },
    );

    it.each(["draft", "merge"] as const)(
      "away respects %s repo autonomy when a PR is safe",
      async (autonomy) => {
        need(config.repos[0]).autonomy = autonomy;
        store.replaceBoard(REPO, [item({ labels: ["docs"], size: "S" })]);
        store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
        await gateOpen();
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual(autonomy === "merge" ? ["ready"] : []);
      },
    );

    it.each(["metadata", "toggle", "diff", "unreadable", "minor", "unset", "pickUp", "area"])(
      "away holds a PR with unsafe %s",
      async (reason) => {
        store.replaceBoard(REPO, [
          item({ labels: ["docs"], size: reason === "metadata" ? "M" : "S" }),
        ]);
        store.setSetting(
          AWAY_SETTING,
          JSON.stringify({
            ...DEFAULT_AWAY,
            on: true,
            may: { ...DEFAULT_AWAY.may, safePr: reason !== "toggle", pickUp: reason !== "pickUp" },
          }),
        );
        if (reason === "unset") h.rules = async () => DEFAULT_REPO_RULES;
        if (reason === "area")
          h.awayDiff = { base: SHA_B, changes: [{ path: "docs/outside.md", status: "A" }] };
        if (reason === "diff")
          h.awayDiff = { base: SHA_B, changes: [{ path: "src/main.ts", status: "M" }] };
        if (reason === "unreadable") h.awayDiff = null;
        await toReview();
        await h.engine.reconcileRun(RUN);
        reported(first().id, reason === "minor" ? [finding("Minor")] : []);
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual([]);
      },
    );

    it.each(["sha", "test"])(
      "away requires a bug decision for the current base and head with %s evidence",
      async (evidence) => {
        store.replaceBoard(REPO, [item({ labels: ["bug"], size: "S" })]);
        h.awayDiff = {
          base: SHA_B,
          changes: [{ path: "apps/server/test/reproduce.test.ts", status: "A" }],
        };
        store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
        await gateOpen();
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual([]);
        const decision = {
          at: clock,
          kind: "note" as const,
          seatId: null,
          targetRunId: null,
          ref: null,
          questionId: null,
          decision: AWAY_BUG_VERIFIED,
          basis:
            evidence === "sha"
              ? `${SHA}: fails on base, passes on branch`
              : "apps/server/test/reproduce.test.ts fails on base, passes on branch",
        };
        store.addFlightDecision({
          ...decision,
          about: awayBugDecisionAbout(`${REPO}#7`, SHA, SHA),
        });
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual([]);
        expect(loopOf().awayBugDecision?.about).toBe(awayBugDecisionAbout(`${REPO}#7`, SHA_B, SHA));
        store.addFlightDecision({
          ...decision,
          basis: "generic assertions",
          about: awayBugDecisionAbout(`${REPO}#7`, SHA_B, SHA),
        });
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual([]);
        store.addFlightDecision({
          ...decision,
          about: awayBugDecisionAbout(`${REPO}#7`, SHA_B, SHA),
        });
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual(evidence === "test" ? ["ready"] : []);
      },
    );

    it.each([
      ["apps/server/src/feature.ts", "M"],
      ["apps/server/test/helpers.ts", "A"],
      ["apps/server/test/fixtures/reproduce.ts", "A"],
      ["apps/server/test/fixtures/reproduce.test.ts", "A"],
      ["apps/server/test/reproduce.test.md", "A"],
      ["apps/server/test/reproduce.test.ts", "M"],
      ["apps/server/test/reproduce.test.ts", "D"],
    ])("a bug without an added reproducing test stays draft: %s %s", async (path, status) => {
      store.replaceBoard(REPO, [item({ labels: ["bug"], size: "S" })]);
      h.awayDiff = { base: SHA_B, changes: [{ path, status }] };
      store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
      store.addFlightDecision({
        at: clock,
        kind: "note",
        seatId: null,
        targetRunId: null,
        ref: null,
        questionId: null,
        about: awayBugDecisionAbout(`${REPO}#7`, SHA_B, SHA),
        decision: AWAY_BUG_VERIFIED,
        basis: `${path} at ${SHA}: fails on base, passes on branch`,
      });
      await gateOpen();
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toEqual([]);
      expect(loopOf().awayBugDecision?.testPaths ?? []).toEqual([]);
    });

    it.each([false, true])(
      "retries a failed ready rollback with a stale PR cache: %s",
      async (moved) => {
        store.replaceBoard(REPO, [item({ labels: ["docs"], size: "S" })]);
        store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
        h.stepResults.ready = [{ ok: false, transient: true, text: READY_UNDO_FAILED }];
        // Reporting the review also queues passes: keep rollback failing through those.
        h.stepResults.draft = Array.from({ length: 10 }, () => ({
          ok: false,
          transient: true,
          text: "GitHub unavailable",
        }));
        await gateOpen();
        await h.engine.reconcileRun(RUN);
        expect(loopOf().merging).toEqual({ sha: SHA, done: ["ready"] });
        expect(loopOf().lastRefusal).toBe(READY_UNDO_FAILED);
        expect(h.steps.filter((step) => step === "ready")).toHaveLength(1);
        h.steps.length = 0;
        // The poll may still have the original draft and head, or the new ready head.
        setPr({ isDraft: !moved, headSha: moved ? SHA_B : SHA, ci: "passing" });
        h.stepResults.draft = [{ ok: false, transient: true, text: "GitHub unavailable" }];
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual(["draft"]);
        expect(loopOf().merging).toEqual({ sha: SHA, done: ["ready"] });
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toEqual(["draft", "draft"]);
        expect(loopOf().merging).toBeNull();
        expect(loopOf().lastRefusal).toBeNull();
      },
    );

    it("restores draft on the next pass when an away-ready head moves", async () => {
      store.replaceBoard(REPO, [item({ labels: ["docs"], size: "S" })]);
      store.setSetting(AWAY_SETTING, JSON.stringify({ ...DEFAULT_AWAY, on: true }));
      await gateOpen();
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toEqual(["ready"]);
      setPr({ isDraft: false, headSha: SHA_B, ci: "passing" });
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toEqual(["ready", "draft"]);
      expect(loopOf().merging).toBeNull();
    });

    it("a merge workspace merges, then closes, deletes and takes the next ticket", async () => {
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(authorEnded()).toEqual([RUN]);
      expect(h.taken).toEqual([SEAT]);
      expect(h.stepEnded["delete-remote"]).toEqual([]);
      expect(h.stepEnded["delete-local"]).toEqual([RUN]);
      expect(h.polls).toBeGreaterThan(0);
      expect(loopOf().phase).toBe("done");
      expect(loopOf().merging).toEqual({
        sha: SHA,
        done: ["ready", "merge", "close", "file-minor", "delete-remote", "delete-local"],
      });
      const texts = loopTexts();
      for (const t of [
        readyMarkedText(12),
        mergedText(12),
        closedIssueText(7),
        deletedRemoteText(BRANCH),
        deletedLocalText(BRANCH),
      ]) {
        expect(texts.filter((x) => x === t)).toHaveLength(1);
      }
      expect(noteKeys().filter((k) => k.startsWith("ready:"))).toEqual([]);
      // nothing is done twice
      await h.engine.tick();
      await h.engine.tick();
      expect(h.steps).toEqual(ALL);
    });

    it("leaves the ticket open, off Done, when the PR is only part of it", async () => {
      h.stepResults.close = [{ ok: true, left: true }];
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(h.moves).toContainEqual({ runId: RUN, repoId: REPO, issue: 7, column: "Backlog" });
      expect(h.moves.map((m) => m.column)).not.toContain("Done");
      expect(loopOf().merging?.done).toContain("close");
      const texts = loopTexts();
      expect(texts).toContain(leftOpenText(7));
      expect(texts).not.toContain(closedIssueText(7));
      expect(h.continued).toEqual([{ seatId: SEAT, repoId: REPO, issue: 7 }]);
      expect(h.taken).toEqual([]);
      expect(h.idleFlightWakes).toEqual([]);
    });
    it("a ticket another run has open goes back to In progress", async () => {
      h.stepResults.close = [{ ok: true, left: true }];
      store.upsertRun(
        run({ id: "guido-2:other", agentId: "guido-2", branch: "other", startedAt: clock + 1 }),
      );
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(h.moves).toContainEqual({ runId: RUN, repoId: REPO, issue: 7, column: "In progress" });
      expect(h.moves.map((m) => m.column)).not.toContain("Done");
    });
    it("a PR that closes the ticket moves its card to Done", async () => {
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(h.moves).toContainEqual({ runId: RUN, repoId: REPO, issue: 7, column: "Done" });
      expect(loopTexts()).toContain(closedIssueText(7));
      expect(loopTexts()).not.toContain(leftOpenText(7));
      expect(h.idleFlightWakes).toEqual([{ seatId: SEAT, repoId: REPO, issue: 7 }]);
    });
    it("wakes FLIGHT once when Ready has cards but the freed seat takes none", async () => {
      store.replaceBoard(REPO, [
        item(),
        item({ issueNumber: 8, itemId: "PVTI_2", status: "Ready", state: "planned" }),
      ]);
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(h.taken).toEqual([SEAT]);
      expect(h.idleFlightWakes).toEqual([]);
      await h.engine.tick();
      await h.engine.tick();
      expect(h.nothingFitsWakes).toEqual([{ seatId: SEAT, repoId: REPO, issue: 7 }]);
    });
    it("does not wake FLIGHT when the freed seat starts a Ready card", async () => {
      store.replaceBoard(REPO, [
        item(),
        item({ issueNumber: 8, itemId: "PVTI_2", status: "Ready", state: "planned" }),
      ]);
      h.engine.stop();
      h.engine = h.make({
        takeNext: async (seatId) => {
          h.taken.push(seatId);
          store.upsertRun(run({ id: "next-run", seq: 2, branch: "feature/8-x", startedAt: clock }));
          seatIdle("next-run");
        },
      });
      h.engine.start();
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(h.taken).toEqual([SEAT]);
      expect(h.nothingFitsWakes).toEqual([]);
    });
    it("merges without resuming the author's missing CLI", async () => {
      await toReview();
      await h.engine.reconcileRun(RUN);
      h.facts = null;
      h.noSession = true;
      reported(first().id, []);
      await h.engine.reconcileRun(RUN);
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(authorEnded()).toEqual([RUN]);
      expect(h.resumes).toEqual([]);
    });

    it("does not merge while the rules leave hard_rules unset, and says which key to add", async () => {
      h.rules = async () => parseRepoRules(null);
      await gateOpen();
      await vi.waitFor(() => expect(noteKeys()).toContain(hardRulesUnsetNoteKey(REPO)));
      await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
      expect(h.steps).toEqual([]);
      const unset = store.notes().filter((n) => n.key === hardRulesUnsetNoteKey(REPO));
      expect(unset.map((n) => n.text)).toEqual([hardRulesUnsetText(REPO)]);
      expect(unset[0]?.text).toContain("~/.config/mission-control/config.yaml");
      expect(unset[0]?.text).toContain("repos[].rules.hard_rules");
      // user config alone enables the merge and clears the note
      h.rules = async () => parseRepoRules(null, resolveRepoRules({ hard_rules: [] }));
      await h.engine.tick();
      await h.engine.reconcileRun(RUN);
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(noteKeys()).not.toContain(hardRulesUnsetNoteKey(REPO));
    });

    it("with hard_rules unset, a PR the operator merged still gets its close and deletes", async () => {
      h.rules = async () => DEFAULT_REPO_RULES;
      await gateOpen();
      await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
      setPr({ state: "merged", ci: "passing", mergedAt: clock });
      await h.engine.reconcileRun(RUN);
      await vi.waitFor(() =>
        expect(h.steps).toEqual(["close", "file-minor", "delete-remote", "delete-local"]),
      );
      expect(h.steps).not.toContain("merge");
    });

    it("a draft repo with hard_rules unset gets no note", async () => {
      draftWorkspace();
      h.rules = async () => DEFAULT_REPO_RULES;
      await toReview();
      reported(first().id, []);
      await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
      await h.engine.tick();
      expect(noteKeys()).not.toContain(hardRulesUnsetNoteKey(REPO));
    });

    it("a branch that is only behind main merges without updating or a hold note", async () => {
      h.gate = { ...need(h.gate), containsMain: false };
      await gateOpen();
      await h.engine.reconcileRun(RUN);
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(h.updates).toEqual([]);
      expect(noteKeys().some((k) => k.startsWith("behind:"))).toBe(false);
    });

    it("mc/review not passing on GitHub is not merged", async () => {
      report();
      await h.engine.reconcileRun(RUN);
      setPr({
        ci: "passing",
        checks: [
          {
            name: "mc/review",
            kind: "status",
            state: "pending",
            conclusion: "PENDING",
            attempt: null,
            url: null,
          },
        ],
      });
      await h.engine.reconcileRun(RUN);
      reported(first().id, []);
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toEqual([]);
    });

    describe("main moves", () => {
      const MAIN = "d".repeat(40);
      const behindMain = () => {
        h.gate = { ...need(h.gate), mainSha: MAIN, containsMain: false };
      };

      async function conflictingReview(): Promise<void> {
        await toReview();
        await h.engine.reconcileRun(RUN);
        setPr({ ci: "passing", mergeable: "CONFLICTING" });
        reported(first().id, []);
      }

      it.each([true, false])(
        "carries FLIGHT clearance only for an unchanged main-merge diff (%s)",
        async (prSame) => {
          need(config.repos[0]).flightPowers = "superuser";
          h.touches = ["apps/server/src/flight/tools.ts"];
          h.gate = { ...need(h.gate), strays: h.touches };
          behindMain();
          h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame }];
          await toReview();
          await h.engine.reconcileRun(RUN);
          setLoop({ flightClearedSha: SHA });
          setPr({ ci: "passing", mergeable: "CONFLICTING" });
          reported(first().id, []);
          await vi.waitFor(() => expect(store.runPush(RUN)?.sha).toBe(SHA_B));
          await h.engine.reconcileRun(RUN);
          expect(loopOf().flightClearedSha).toBe(prSame ? SHA : null);
        },
      );

      it.each([true, false])(
        "carries an accepted review ruling only across an unchanged diff (%s)",
        async (prSame) => {
          await toReview();
          await h.engine.reconcileRun(RUN);
          setLoop({ phase: "review", reviewWaivedSha: SHA });
          behindMain();
          h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame }];
          setPr({ ci: "passing", mergeable: "CONFLICTING" });
          await h.engine.reconcileRun(RUN);
          expect(store.runPush(RUN)?.sha).toBe(SHA_B);
          expect(loopOf().reviewWaivedSha).toBe(prSame ? SHA_B : SHA);
        },
      );

      it("a clean update moves the run to ci, pushes the merge, and reviews the new sha", async () => {
        behindMain();
        h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame: false }];
        await conflictingReview();
        await vi.waitFor(() => expect(h.pushes.length).toBeGreaterThanOrEqual(2));
        expect(h.updates).toEqual([{ mainSha: MAIN, worktree: join(dir, "wt") }]);
        expect(loopOf()).toMatchObject({ phase: "ci", pushFor: SHA_B });
        expect(loopOf().mainMerge ?? null).toBeNull();
        expect(store.runPush(RUN)?.sha).toBe(SHA_B);
        expect(loopTexts()).toContain(`merged main ${MAIN.slice(0, 7)} into the branch`);
        // the branch now has main: CI passes on the new sha, and it is reviewed
        h.gate = { ...need(h.gate), containsMain: true };
        setPr({ ci: "passing", headSha: SHA_B });
        await h.engine.reconcileRun(RUN);
        await h.engine.reconcileRun(RUN);
        expect(reviewRows().map((r) => r.sha)).toContain(SHA_B);
        // nothing is merged into the branch twice
        expect(h.updates).toHaveLength(1);
      });

      describe("FLIGHT asks for it", () => {
        const inReview = async () => {
          await toReview();
          await h.engine.reconcileRun(RUN);
        };

        it("syncMain merges main with the engine's own merge", async () => {
          behindMain();
          h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame: false }];
          await inReview();
          expect(await h.engine.syncMain(RUN)).toEqual({
            kind: "merged",
            sha: SHA_B,
            mainSha: MAIN,
          });
          expect(h.updates).toEqual([{ mainSha: MAIN, worktree: join(dir, "wt") }]);
          expect(store.branchCommits(REPO, BRANCH).has(SHA_B)).toBe(true);
          expect(loopTexts()).toContain(`merged main ${MAIN.slice(0, 7)} into the branch`);
        });

        it("a conflicting merge goes back to the author", async () => {
          behindMain();
          h.updateResults = [{ ok: true, kind: "conflict", files: ["apps/a.ts"] }];
          await inReview();
          expect(await h.engine.syncMain(RUN)).toEqual({ kind: "conflict", files: ["apps/a.ts"] });
          expect(loopOf()).toMatchObject({
            phase: "working",
            mainMerge: { mainSha: MAIN, files: ["apps/a.ts"] },
          });
        });

        it("a branch that has main already is current, and nothing is merged", async () => {
          await inReview();
          expect(await h.engine.syncMain(RUN)).toEqual({ kind: "current", mainSha: MAIN });
          expect(h.updates).toEqual([]);
        });

        it("a run in review that is behind is merged without a park", async () => {
          behindMain();
          h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame: true }];
          await inReview();
          const before = loopOf().epoch;
          expect(await h.engine.syncMain(RUN)).toMatchObject({ kind: "merged" });
          expect(loopOf().epoch).toBe(before);
        });

        it("refuses a seat in a turn, a worktree with changes, a run in the wrong place", async () => {
          behindMain();
          await inReview();
          h.facts = { inTurn: true, resumedAt: null, rateLimitedUntil: null };
          expect(await h.engine.syncMain(RUN)).toEqual({
            kind: "refused",
            text: "its seat is in a turn",
          });
          h.facts = { inTurn: false, resumedAt: null, rateLimitedUntil: null };
          // updateBranch answers wait (its default): the worktree has changes
          expect(await h.engine.syncMain(RUN)).toEqual({
            kind: "refused",
            text: "the worktree has uncommitted changes",
          });
          setLoop({ phase: "working", hold: null });
          expect(await h.engine.syncMain(RUN)).toEqual({
            kind: "refused",
            text: "the run is not in CI or review",
          });
        });

        it("refuses a branch with unpushed commits, and a draft repo", async () => {
          behindMain();
          await inReview();
          commit("e".repeat(40));
          expect(await h.engine.syncMain(RUN)).toEqual({
            kind: "refused",
            text: "the branch has unpushed commits",
          });
          draftWorkspace();
          expect(await h.engine.syncMain(RUN)).toEqual({
            kind: "refused",
            text: "its repo is a draft workspace",
          });
          expect(h.updates).toEqual([]);
        });
      });

      it("a clean update that leaves the PR's diff as it was carries the review", async () => {
        behindMain();
        h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame: true }];
        await conflictingReview();
        await vi.waitFor(() => expect(h.pushes.length).toBeGreaterThanOrEqual(2));
        h.gate = { ...need(h.gate), containsMain: true };
        setPr({ ci: "passing", headSha: SHA_B });
        await h.engine.reconcileRun(RUN);
        await h.engine.reconcileRun(RUN);
        expect(reviewRows().map((r) => r.sha)).not.toContain(SHA_B);
        expect(loopOf().carry).toEqual({ from: SHA, to: SHA_B });
        expect(loopTexts()).toContain(reviewCarriedText(SHA, SHA_B));
        expect(h.statusCalls).toContainEqual({
          sha: SHA_B,
          state: "success",
          description: "QA review passed (carried from aaaaaaa, main merged)",
        });
        await vi.waitFor(() => expect(h.steps).toContain("merge"));
      });

      it("a second clean update carries the first review on", async () => {
        const SHA_C = "f".repeat(40);
        behindMain();
        h.updateResults = [
          { ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame: true },
          { ok: true, kind: "merged", sha: SHA_C, parent: SHA_B, prSame: true },
        ];
        await conflictingReview();
        await vi.waitFor(() => expect(store.runPush(RUN)?.sha).toBe(SHA_B));
        setPr({ ci: "passing", headSha: SHA_B, mergeable: "CONFLICTING" });
        // main moves again and conflicts before the first merge is judged
        h.gate = { ...need(h.gate), mainSha: "9".repeat(40), containsMain: false };
        await vi.waitFor(async () => {
          await h.engine.reconcileRun(RUN);
          expect(h.updates).toHaveLength(2);
          expect(store.runPush(RUN)?.sha).toBe(SHA_C);
        });
        expect(loopOf().carry).toEqual({ from: SHA, to: SHA_C });
        expect(reviewRows().map((r) => r.sha)).not.toContain(SHA_B);
        expect(reviewRows().map((r) => r.sha)).not.toContain(SHA_C);
        expect(loopTexts()).toContain(reviewCarriedText(SHA, SHA_C));
      });

      it("a queued review of the reviewed sha survives a carried update and starts", async () => {
        h.busyList = [{ seatId: RETRO, state: "running" }];
        await toReview();
        await h.engine.reconcileRun(RUN);
        expect(first().sha).toBe(SHA);
        // a PR GitHub calls conflicting is brought up to date while its review waits
        setPr({ ci: "passing", mergeable: "CONFLICTING" });
        behindMain();
        h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame: true }];
        await vi.waitFor(async () => {
          await h.engine.reconcileRun(RUN);
          expect(store.runPush(RUN)?.sha).toBe(SHA_B);
        });
        h.gate = { ...need(h.gate), containsMain: true };
        setPr({ ci: "passing", headSha: SHA_B });
        // the reviewer comes free: the queued review is wanted still, and starts
        h.busyList = [];
        await h.engine.tick();
        expect(first().state).not.toBe("superseded");
        expect(reviewRows().map((r) => r.sha)).not.toContain(SHA_B);
        expect(h.statusCalls).toContainEqual({
          sha: SHA_B,
          state: "pending",
          description: `${REVIEW_STATUS_QUEUED} (carried from aaaaaaa, main merged)`,
        });
      });

      it("a carried blocking review sends its findings count in the fix line", async () => {
        h.busyList = [{ seatId: RETRO, state: "running" }];
        await toReview();
        await h.engine.reconcileRun(RUN);
        setPr({ ci: "passing", mergeable: "CONFLICTING" });
        behindMain();
        h.updateResults = [{ ok: true, kind: "merged", sha: SHA_B, parent: SHA, prSame: true }];
        await vi.waitFor(async () => {
          await h.engine.reconcileRun(RUN);
          expect(store.runPush(RUN)?.sha).toBe(SHA_B);
        });
        h.gate = { ...need(h.gate), containsMain: true };
        setPr({ ci: "passing", headSha: SHA_B });
        h.busyList = [];
        await h.engine.tick();
        reported(first().id, [finding("Important")]);
        await h.engine.reconcileRun(RUN);
        expect(reviewRows().map((r) => r.sha)).not.toContain(SHA_B);
        expect(h.steps).not.toContain("merge");
        await vi.waitFor(() =>
          expect(h.sent.some((s) => s.text.includes("a Important thing"))).toBe(true),
        );
      });

      it("a conflict is left for the seat, and the line goes once", async () => {
        const files = Array.from({ length: 60 }, (_, i) => `apps/${"x".repeat(40)}-${i}.ts`);
        behindMain();
        h.updateResults = [{ ok: true, kind: "conflict", files }];
        // a busy seat is offered the line again, and nothing is recorded until it goes through
        h.busy = true;
        await conflictingReview();
        await vi.waitFor(() => expect(loopOf()?.mainMerge).toBeTruthy());
        await h.engine.tick();
        expect(sentKeys()).toEqual([]);
        expect(store.comms(0)).toEqual([]);
        h.busy = false;
        await h.engine.tick();
        await vi.waitFor(() => expect(sentKeys()).toContain(`conflict:${RUN}:${MAIN}`));
        expect(loopOf()).toMatchObject({
          phase: "working",
          mainMerge: { mainSha: MAIN, files },
        });
        expect(loopTexts()).toContain(`merging main ${MAIN.slice(0, 7)} conflicted in 60 files`);
        expect(h.sent.find((s) => s.key.startsWith("conflict:"))?.text).toContain(
          `conflicted in: ${files.join(", ")}`,
        );
        await h.engine.tick();
        expect(sentKeys().filter((k) => k.startsWith("conflict:"))).toHaveLength(1);
        expect(h.updates).toHaveLength(1);
        expect(store.comms(0)).toEqual([
          {
            at: expect.any(Number),
            from: "MC",
            to: SEAT,
            ticket: `${REPO}#7`,
            text: "Merging main conflicted in 60 files; the list was sent to the seat.",
          },
        ]);
        expect(store.comms(0).every((c) => Array.from(c.text).length <= COMMS_MESSAGE_MAX)).toBe(
          true,
        );
      });

      it("a conflicting PR in ci is merged with main", async () => {
        report();
        await h.engine.reconcileRun(RUN);
        h.gate = { ...need(h.gate), mainSha: MAIN, containsMain: false };
        setPr({ mergeable: "CONFLICTING", ci: null });
        h.updateResults = [{ ok: true, kind: "conflict", files: ["apps/a.ts"] }];
        await h.engine.reconcileRun(RUN);
        expect(h.updates).toEqual([{ mainSha: MAIN, worktree: join(dir, "wt") }]);
        expect(loopOf()).toMatchObject({
          phase: "working",
          mainMerge: { mainSha: MAIN, files: ["apps/a.ts"] },
        });
        expect(loopOf().hold?.kind ?? null).toBeNull();
      });

      it("with hard_rules unset, a conflicting PR in ci is still merged with main", async () => {
        h.rules = async () => DEFAULT_REPO_RULES;
        report();
        await h.engine.reconcileRun(RUN);
        h.gate = { ...need(h.gate), mainSha: MAIN, containsMain: false };
        setPr({ mergeable: "CONFLICTING", ci: null });
        h.updateResults = [{ ok: true, kind: "conflict", files: ["apps/a.ts"] }];
        await h.engine.reconcileRun(RUN);
        expect(h.updates).toEqual([{ mainSha: MAIN, worktree: join(dir, "wt") }]);
        expect(loopOf().hold?.kind ?? null).toBeNull();
      });

      it("waits while the worktree has changes, and asks again on the next pass", async () => {
        behindMain();
        await conflictingReview();
        await vi.waitFor(() => expect(h.updates).toHaveLength(1));
        expect(loopOf().phase).toBe("review");
        await h.engine.tick();
        expect(h.updates.length).toBeGreaterThanOrEqual(2);
        expect(loopOf().phase).toBe("review");
      });

      it("a final refusal parks the run", async () => {
        behindMain();
        h.updateResults = [
          { ok: false, text: "merging main into the branch failed", transient: false },
        ];
        await conflictingReview();
        await vi.waitFor(() => expect(loopOf().phase).toBe("parked"));
        expect(loopOf().hold).toMatchObject({
          kind: "refused",
          reason: "merging main into the branch failed",
        });
      });
    });

    /** Adds `n` more runs to RUN's, each in review on its own PR. */
    const manyInReview = async (n: number): Promise<string[]> => {
      const ids = [RUN];
      for (let i = 0; i < n - 1; i++) {
        const id = `guido-1:extra-${i}`;
        const branch = `feature/${100 + i}-extra`;
        const ticket = `${REPO}#${100 + i}`;
        const sha = (i + 1).toString(16).padStart(40, "a");
        const pr = (ci: "pending" | "passing") =>
          store.upsertPullRequests(
            REPO,
            [prRow({ number: 100 + i, branch, ticket, headSha: sha, ci })],
            clock,
          );
        store.upsertRun(run({ id, seq: 10 + i, ticket, branch }));
        store.addRunCommit({ runId: id, repoId: REPO, branch, sha, at: clock });
        store.setRunPush({ runId: id, sha, at: clock });
        store.addEvidence(id, "Changed the thing", clock);
        pr("pending");
        await h.engine.reconcileRun(id);
        pr("passing");
        await h.engine.reconcileRun(id);
        ids.push(id);
      }
      h.gateReads.length = 0;
      h.gateTips.length = 0;
      h.tipReads = 0;
      return ids;
    };

    it("reads origin's tip once for a tick with many runs in review", async () => {
      await toReview();
      await manyInReview(12);
      await h.engine.tick();
      // every run was gated; none read origin itself
      expect(h.gateReads.length).toBeGreaterThanOrEqual(12);
      expect(h.tipReads).toBe(1);
      expect(h.gateTips.filter((t) => t !== undefined).length).toBeGreaterThanOrEqual(12);
    });

    it("finishes a tick with 12 runs in review inside the interval when each origin read takes 5s", async () => {
      await toReview();
      await manyInReview(12);
      // 12 serial reads would take a minute; one shared read takes 5s
      h.originLatencyMs = 5000;
      await h.engine.tick();
      const tick = tickLogOf(store).recent().at(-1);
      expect(tick?.durationMs).toBeLessThan(ENGINE_TICK_MS);
      expect(tick?.overranOn).toBeNull();
    });

    it("shares one failed origin read across 12 runs in review and drops their old gates", async () => {
      await toReview();
      const ids = await manyInReview(12);
      await h.engine.tick();
      expect(ids.every((id) => store.run(id)?.loop?.gate != null)).toBe(true);
      h.gateReads.length = 0;
      h.tipReads = 0;
      h.tipError = "git failed: origin is down";
      h.originLatencyMs = 5000;
      const before = clock;
      await h.engine.tick();
      expect(h.tipReads).toBe(1);
      expect(h.gateReads).toEqual([]);
      expect(clock - before).toBeLessThan(ENGINE_TICK_MS);
      expect(ids.filter((id) => store.run(id)?.loop?.gate != null)).toEqual([]);
    });

    it("reads origin's tip every pass but reuses the rest while sha and tip are unchanged", async () => {
      await toReview();
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
      expect(h.gateReads.length).toBeGreaterThanOrEqual(2);
      expect(h.gateReads[0]?.known).toBe(false);
      expect(h.gateReads.slice(1).every((g) => g.known)).toBe(true);
    });

    const flightSeatConfig = () => {
      need(config.repos[0]).flightPowers = "superuser";
      need(config.crew?.sessions[0]).seats.push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
    };
    const mergeLines = () =>
      store.commsOnTicket("mc#7", "#7", ["PR 12"], 20).filter((m) => m.to === "CAPCOM");

    it.each([
      "apps/server/src/flight/tools.ts",
      "apps/server/src/api.ts",
      "packages/core/src/flight-access.ts",
    ])("FLIGHT clears %s with no controller check, and the engine merges it", async (path) => {
      flightSeatConfig();
      h.touches = [path];
      h.gate = { ...need(h.gate), strays: [] };
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().awaitingFlight).toBe(SHA));
      expect(h.steps).toEqual([]);
      expect(loopOf().controllerCheck ?? null).toBeNull();
      expect(await h.engine.clearFlight(RUN, SHA)).toBe(true);
      expect(h.steps).toContain("merge");
    });

    it("a merge hold on a run waiting on FLIGHT's clearance parks it, so FLIGHT's rework applies", async () => {
      flightSeatConfig();
      h.touches = ["apps/server/src/api.ts"];
      h.gate = { ...need(h.gate), strays: [] };
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().awaitingFlight).toBe(SHA));
      expect(await h.engine.holdMerge(RUN, "FLIGHT", "design not approved")).toEqual({ ok: true });
      expect(loopOf()).toMatchObject({
        phase: "parked",
        hold: { kind: MERGE_HOLD_PARK },
        mergeHold: { by: "FLIGHT", from: "review" },
      });
      expect(loopOf().awaitingFlight ?? null).toBeNull();
      const sentBefore = h.sent.length;
      expect(await operate(RUN, "FLIGHT", { kinds: [MERGE_HOLD_PARK], action: "rework" })).toBe(
        true,
      );
      expect(loopOf().phase).toBe("working");
      // the fix message reached the seat, and the hold still stands for its holder to release
      expect(h.sent).toHaveLength(sentBefore + 1);
      expect(h.sent.at(-1)?.text).toContain("design not approved");
      expect(loopOf().mergeHold).toMatchObject({ by: "FLIGHT" });
      expect(await h.engine.releaseMergeHold(RUN, "FLIGHT")).toEqual({ ok: true });
      expect(loopOf().mergeHold ?? null).toBeNull();
    });

    it("a run that already waits on FLIGHT when it is held parks on the hold, and a release returns it to review", async () => {
      flightSeatConfig();
      h.touches = ["apps/server/src/api.ts"];
      h.gate = { ...need(h.gate), strays: [] };
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().awaitingFlight).toBe(SHA));
      // the hold is already on the loop (inherited at a handoff, or set in ci) when the pass runs
      setLoop({ mergeHold: { by: "FLIGHT", reason: "design not approved", at: clock } });
      await h.engine.reconcileRun(RUN);
      expect(loopOf()).toMatchObject({
        phase: "parked",
        hold: { kind: MERGE_HOLD_PARK },
        mergeHold: { by: "FLIGHT", from: "review" },
      });
      expect(loopTexts().some((t) => t.includes("design not approved"))).toBe(true);
      expect(await h.engine.releaseMergeHold(RUN, "FLIGHT")).toEqual({ ok: true });
      expect(loopOf().mergeHold ?? null).toBeNull();
      expect(loopOf().phase).toBe("review");
    });

    it("a stored pending controller check on the head is passed by FLIGHT's clearance", async () => {
      flightSeatConfig();
      h.touches = ["apps/server/src/api.ts"];
      h.gate = { ...need(h.gate), strays: [] };
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().awaitingFlight).toBe(SHA));
      setLoop({ controllerCheck: { sha: SHA, from: "review", pass: false } });
      expect(await h.engine.clearFlight(RUN, SHA)).toBe(true);
      expect(loopOf().controllerCheck).toMatchObject({ sha: SHA, pass: true });
    });

    it("clears a reviewed hard-rule PR at the author's account stop without waking the author", async () => {
      flightSeatConfig();
      h.touches = ["apps/server/src/api.ts"];
      h.gate = { ...need(h.gate), strays: [] };
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().awaitingFlight).toBe(SHA));
      await h.engine.reconcileRun(RUN);
      seatIdle(null);
      setLoop({
        hold: {
          kind: null,
          reason: null,
          ended: false,
          worktree: "/tmp/preserved-reviewed-work",
          wake: false,
        },
      });
      store.addUsage({
        accountId: "claude-main",
        window: "7d",
        at: clock,
        pct: 96,
        resetAt: clock + 60 * MIN,
        source: "test",
      });
      expect(await h.engine.clearFlight(RUN, SHA)).toBe(true);
      expect(h.steps).toContain("merge");
      expect(h.wakes).toEqual([]);
    });

    it("a commit from outside the run and stray files wait for FLIGHT, then merge", async () => {
      flightSeatConfig();
      h.touches = [];
      h.gate = { ...need(h.gate), hubOnly: false, strays: ["docs/outside.md"] };
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().awaitingFlight).toBe(SHA));
      expect(loopOf().hold?.kind ?? null).toBeNull();
      expect(await h.engine.clearFlight(RUN, SHA)).toBe(true);
      expect(h.steps).toContain("merge");
    });

    it("a merge FLIGHT cleared sends the operator no Comms line; its reasons stay in the FLIGHT log", async () => {
      flightSeatConfig();
      h.touches = ["apps/server/src/guard/x.ts", ".github/workflows/ci.yml"];
      h.gate = { ...need(h.gate), hubOnly: false, strays: ["docs/outside.md"] };
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().awaitingFlight).toBe(SHA));
      expect(await h.engine.clearFlight(RUN, SHA)).toBe(true);
      expect(h.steps).toContain("merge");
      expect(mergeLines()).toEqual([]);
    });

    it.each([
      "apps/web/src/x.ts",
      "apps/server/src/guard/x.ts",
      "apps/server/src/api.ts",
      ".github/workflows/ci.yml",
      "CLAUDE.md",
    ])("accept keeps RETRO independent on %s", async (path) => {
      need(config.repos[0]).flightPowers = "superuser";
      h.touches = [path];
      await toReview();
      await h.engine.reconcileRun(RUN);
      reported(first().id, [finding("Critical")]);
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: {
          kind: "review",
          reason: "Blocked review",
          ended: false,
          worktree: null,
          wake: false,
        },
      });
      const accepted = await operate(RUN, "FLIGHT", {
        kinds: ["review"],
        action: "accept",
      });
      expect(accepted).toBe(path.startsWith("apps/web"));
      if (!accepted)
        expect(
          h.hardRuleLists.some((rules) =>
            rules.some((pattern) => globMatches(pattern, path, true)),
          ),
        ).toBe(true);
      if (accepted) {
        expect(loopOf().reviewWaivedSha).toBe(SHA);
        expect(h.statusCalls.at(-1)).toMatchObject({
          state: "success",
          description: REVIEW_STATUS_WAIVED,
        });
        setPr({
          ci: "passing",
          checks: [
            {
              name: "mc/review",
              kind: "status",
              conclusion: "SUCCESS",
              state: "passing",
              attempt: null,
              url: null,
            },
          ],
        });
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toContain("merge");
      } else expect(loopOf().phase).toBe("parked");
    });

    it.each(["review", "review-ruling", "ruling", "review-failed"])(
      "accept requires a reported floor review (%s)",
      async (kind) => {
        need(config.repos[0]).flightPowers = "superuser";
        h.touches = ["apps/server/src/guard/x.ts"];
        await toReview();
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind, reason: "held", ended: false, worktree: null, wake: false },
        });
        expect(await operate(RUN, "FLIGHT", { kinds: [kind], action: "accept" })).toBe(false);
      },
    );
    it.each(["ruling", "review-failed"])(
      "accept refuses %s even with a passing RETRO review",
      async (kind) => {
        need(config.repos[0]).flightPowers = "superuser";
        h.touches = ["apps/server/src/guard/x.ts"];
        await toReview();
        await h.engine.reconcileRun(RUN);
        reported(first().id, []);
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind, reason: "held", ended: false, worktree: null, wake: false },
        });
        expect(await operate(RUN, "FLIGHT", { kinds: [kind], action: "accept" })).toBe(false);
      },
    );
    it("accept permits floor code after a reported unblocked RETRO review", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      h.touches = ["apps/server/src/guard/x.ts"];
      await toReview();
      await h.engine.reconcileRun(RUN);
      reported(first().id, []);
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: { kind: "review", reason: "held", ended: false, worktree: null, wake: false },
      });
      expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "accept" })).toBe(true);
    });

    it("a plain FLIGHT message cannot lift a failed review", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: {
          kind: "review-failed",
          reason: "failed",
          ended: false,
          worktree: null,
          wake: false,
        },
      });
      expect(await operate(RUN, "FLIGHT")).toBe(false);
    });

    it("grants fresh RETRO requests on one head without a limit", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      for (let i = 0; i < 3; i++) {
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: {
            kind: "review-failed",
            reason: "failed",
            ended: false,
            worktree: null,
            wake: false,
          },
        });
        const result = await operate(RUN, "FLIGHT", {
          kinds: ["review-failed"],
          action: "rereview",
        });
        expect(result).toBe(true);
      }
    });
    it("a refused CI rerun is not counted, and later ones run", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      setPr({ ci: "failing" });
      h.rerunResults = [{ ok: false, text: "no failed jobs", transient: false }];
      expect((await h.engine.rerunCi(RUN)).ok).toBe(false);
      expect((await h.engine.rerunCi(RUN)).ok).toBe(true);
      expect((await h.engine.rerunCi(RUN)).ok).toBe(true);
      expect((await h.engine.rerunCi(RUN)).ok).toBe(true);
    });

    it("a CI rerun goes through while the rollup is pending but one check has failed", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      const check = (name: string, state: PrCheck["state"]): PrCheck => ({
        name,
        kind: "check",
        conclusion: state === "failing" ? "FAILURE" : "IN_PROGRESS",
        state,
        attempt: 1,
        url: null,
      });
      setPr({ ci: "pending", checks: [check("web-core", "failing"), check("review", "pending")] });
      expect((await h.engine.rerunCi(RUN)).ok).toBe(true);
    });
    it("a CI rerun refusal names the condition that stopped it", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      setPr({ ci: "pending", checks: [] });
      expect((await h.engine.rerunCi(RUN)).text).toMatch(/no failed check/i);
      setPr({
        ci: "passing",
        checks: [
          {
            name: "mc/review",
            kind: "status",
            conclusion: "FAILURE",
            state: "failing",
            attempt: null,
            url: null,
          },
        ],
      });
      const review = await h.engine.rerunCi(RUN);
      expect(h.rulingReruns).toEqual([]);
      expect(review.text).toMatch(/no failed check/i);
      setPr({ ci: "failing", headSha: "f".repeat(40) });
      expect((await h.engine.rerunCi(RUN)).text).toMatch(
        /fffffff differs from the run's last push [0-9a-f]{7}/,
      );
      setPr({ headSha: null });
      expect((await h.engine.rerunCi(RUN)).text).toMatch(/no known head/i);
      setPr({ state: "closed" });
      expect((await h.engine.rerunCi(RUN)).text).toMatch(/not open/i);
    });
    it("an accepted head waits until the waived status has been written", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: { kind: "review", reason: "Findings", ended: false, worktree: null, wake: false },
      });
      setPr({
        ci: "passing",
        checks: [
          {
            name: "mc/review",
            kind: "status",
            conclusion: "SUCCESS",
            state: "passing",
            attempt: null,
            url: null,
          },
        ],
      });
      h.statusThrows = new Error("GitHub unavailable");
      expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "accept" })).toBe(true);
      expect(h.steps).not.toContain("merge");
      h.statusThrows = null;
      await h.engine.reconcileRun(RUN);
      expect(h.statusCalls.at(-1)).toMatchObject({
        state: "success",
        description: REVIEW_STATUS_WAIVED,
      });
      expect(h.steps).toContain("merge");
    });

    it.each(["rereview", "rework"] as const)(
      "settle %s uses the existing review and seat paths",
      async (action) => {
        need(config.repos[0]).flightPowers = "superuser";
        await toReview();
        await h.engine.reconcileRun(RUN);
        reported(first().id, [finding("Important")]);
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Findings", ended: false, worktree: null, wake: false },
        });
        expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action })).toBe(true);
        expect(loopOf().reviewWaivedSha).toBeNull();
        if (action === "rereview") expect(reviewRows().some((r) => r.epoch === 1)).toBe(true);
        else
          expect(
            h.sent.some(
              (line) => line.key.includes("flight-rework") && line.text.includes("Important"),
            ),
          ).toBe(true);
      },
    );

    describe("second_review settles a blocking floor review", () => {
      const SECOND = "retro-2";
      const FLOOR = "apps/server/src/guard/x.ts";
      /** A reviewer on another account, so a second review has somewhere to go. */
      const addSecondReviewer = (): void => {
        config.accounts.push({ id: "claude-2", vendor: "claude", alertAt: 80, stopAt: 95 });
        seats().push({ ...retroSeat(), id: SECOND, accountId: "claude-2" });
      };
      const parkOnBlocking = async (): Promise<void> => {
        need(config.repos[0]).flightPowers = "superuser";
        h.touches = [FLOOR];
        await toReview();
        await h.engine.reconcileRun(RUN);
        reported(first().id, [finding("Critical")]);
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Blocked", ended: false, worktree: null, wake: false },
        });
      };
      const second = () =>
        operate(RUN, "FLIGHT", {
          kinds: ["review"],
          action: "second_review",
          note: "the floor review looks wrong",
        });
      const secondReview = () => need(reviewRows().find((r) => r.epoch === loopOf().epoch));

      it("starts a fresh review on another account, and a pass lets the merge follow", async () => {
        addSecondReviewer();
        await parkOnBlocking();
        expect(await second()).toBe(true);
        await vi.waitFor(() => expect(secondReview().seatId).toBe(SECOND));
        expect(loopOf().flightSecondReview?.[SHA]).toMatchObject({
          epoch: loopOf().epoch,
          reason: "the floor review looks wrong",
        });
        await h.engine.tick();
        reported(secondReview().id, []);
        setPr({
          ci: "passing",
          checks: [
            {
              name: "mc/review",
              kind: "status",
              conclusion: "SUCCESS",
              state: "passing",
              attempt: null,
              url: null,
            },
          ],
        });
        await h.engine.reconcileRun(RUN);
        expect(loopOf().hold?.kind ?? null).toBeNull();
        expect(h.sent.some((l) => l.key.includes("flight-rework"))).toBe(false);
        expect(await h.engine.clearFlight(RUN, SHA)).toBe(true);
        await h.engine.reconcileRun(RUN);
        expect(h.steps).toContain("merge");
      });

      it("a holding second review sends its findings to the seat", async () => {
        addSecondReviewer();
        await parkOnBlocking();
        expect(await second()).toBe(true);
        await vi.waitFor(() => expect(secondReview().seatId).toBe(SECOND));
        await h.engine.tick();
        reported(secondReview().id, [finding("Important")]);
        await h.engine.reconcileRun(RUN);
        expect(h.steps).not.toContain("merge");
        expect(h.sent.some((l) => l.text.includes("a Important thing"))).toBe(true);
        expect(store.flightDecisions(0, 10)).toEqual([
          expect.objectContaining({
            kind: "settle",
            targetRunId: RUN,
            basis: "the floor review looks wrong",
            decision: expect.stringMatching(/Second review holds .*the first held/),
          }),
        ]);
      });

      it("a holding second review still sends its findings after a granted rework", async () => {
        addSecondReviewer();
        await parkOnBlocking();
        setLoop({ flightReworks: { [SHA]: 1 } });
        expect(await second()).toBe(true);
        await vi.waitFor(() => expect(secondReview().seatId).toBe(SECOND));
        await h.engine.tick();
        reported(secondReview().id, [finding("Important")]);
        await h.engine.reconcileRun(RUN);
        expect(loopOf().hold?.kind ?? null).toBeNull();
        expect(h.sent.some((l) => l.text.includes("a Important thing"))).toBe(true);
      });

      it("refuses a second one on the same head", async () => {
        addSecondReviewer();
        await parkOnBlocking();
        expect(await second()).toBe(true);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Blocked", ended: false, worktree: null, wake: false },
        });
        const again = await h.engine.onOperatorMessage(RUN, "FLIGHT", {
          kinds: ["review"],
          action: "second_review",
          note: "again",
        });
        expect(again).toEqual({ lifted: false, reason: "second-review-done" });
      });

      it("a rereview after the second review failed keeps it on another account", async () => {
        addSecondReviewer();
        await parkOnBlocking();
        expect(await second()).toBe(true);
        await vi.waitFor(() => expect(secondReview().seatId).toBe(SECOND));
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review-failed", reason: "x", ended: false, worktree: null, wake: false },
        });
        expect(
          await h.engine.onOperatorMessage(RUN, "FLIGHT", {
            kinds: ["review-failed"],
            action: "rereview",
          }),
        ).toEqual({ lifted: true });
        expect(loopOf().flightSecondReview?.[SHA]?.epoch).toBe(loopOf().epoch);
      });

      it("refuses when the first review's seat is gone from the config", async () => {
        addSecondReviewer();
        await parkOnBlocking();
        const gone = first().seatId;
        seats().splice(
          seats().findIndex((s) => s.id === gone),
          1,
        );
        const r = await h.engine.onOperatorMessage(RUN, "FLIGHT", {
          kinds: ["review"],
          action: "second_review",
          note: "x",
        });
        expect(r).toEqual({ lifted: false, reason: "no-second-reviewer" });
      });

      it("refuses when no reviewer on another account is left", async () => {
        await parkOnBlocking();
        const r = await h.engine.onOperatorMessage(RUN, "FLIGHT", {
          kinds: ["review"],
          action: "second_review",
          note: "x",
        });
        expect(r).toEqual({ lifted: false, reason: "no-second-reviewer" });
        expect(loopOf().hold?.kind).toBeTruthy();
      });

      it("refuses off the floor paths", async () => {
        addSecondReviewer();
        await parkOnBlocking();
        h.touches = ["apps/web/x.ts"];
        const off = await h.engine.onOperatorMessage(RUN, "FLIGHT", {
          kinds: ["review"],
          action: "second_review",
          note: "x",
        });
        expect(off).toEqual({ lifted: false, reason: "wrong-action" });
      });

      it("refuses on the floor paths when the review is not blocking", async () => {
        addSecondReviewer();
        need(config.repos[0]).flightPowers = "superuser";
        h.touches = [FLOOR];
        await toReview();
        await h.engine.reconcileRun(RUN);
        reported(first().id, [finding("Minor")]);
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Blocked", ended: false, worktree: null, wake: false },
        });
        const before = reviewRows().length;
        const r = await h.engine.onOperatorMessage(RUN, "FLIGHT", {
          kinds: ["review"],
          action: "second_review",
          note: "x",
        });
        expect(r).toEqual({ lifted: false, reason: "wrong-action" });
        expect(reviewRows()).toHaveLength(before);
      });
    });

    it("sends FLIGHT's own reason when the review holds no blocking finding text", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      draftWorkspace();
      await toReview();
      await h.engine.reconcileRun(RUN);
      reported(first().id, [finding("Minor")]);
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: {
          kind: "review",
          reason: "review round cap",
          ended: false,
          worktree: null,
          wake: false,
        },
      });
      expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "rework" })).toBe(true);
      expect(h.sent.at(-1)?.text).toBe("FLIGHT requests rework: review round cap");
      expect(h.sent.at(-1)?.text).not.toContain("found 0");
    });

    it("FLIGHT's rework carries the class step, and the bot self-review only on a repo-bot repo", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      reported(first().id, [finding("Important")]);
      await h.engine.reconcileRun(RUN);
      const park = () =>
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "cap", ended: false, worktree: null, wake: false },
        });
      park();
      expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "rework" })).toBe(true);
      expect(h.sent.at(-1)?.text).toContain("whole class of each finding");
      expect(h.sent.at(-1)?.text).not.toContain("BLOCKING or WARNING");
      need(config.repos[0]).review = { kind: "repo-bot", check: "claude-review", verdict: "check" };
      park();
      expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "rework" })).toBe(true);
      expect(h.sent.at(-1)?.text).toContain("whole class of each finding");
      expect(h.sent.at(-1)?.text).toContain("BLOCKING or WARNING");
    });

    it("grants reworks on one head without a limit, and appends FLIGHT's fix list", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      reported(first().id, [finding("Important")]);
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: {
          kind: "review",
          reason: "review round cap",
          ended: false,
          worktree: null,
          wake: false,
        },
      });

      expect(
        await operate(RUN, "FLIGHT", {
          kinds: ["review"],
          action: "rework",
          note: "Exercise the invalid input branch before reporting again.",
        }),
      ).toBe(true);
      expect(loopOf()).toMatchObject({
        phase: "working",
        flightReworks: { [SHA]: 1 },
      });
      expect(h.sent.at(-1)?.text).toContain(
        "FLIGHT fix list: Exercise the invalid input branch before reporting again.",
      );

      // further rounds are granted on the same head, with no limit
      for (let n = 2; n <= 5; n++) {
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "again", ended: false, worktree: null, wake: false },
        });
        expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "rework" })).toBe(true);
        expect(loopOf().flightReworks).toEqual({ [SHA]: n });
      }
    });

    const parkedForRework = async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      reported(first().id, [finding("Important")]);
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: { kind: "review", reason: "Findings", ended: false, worktree: null, wake: false },
      });
    };

    it("keeps granting rework over many heads of one run", async () => {
      await parkedForRework();
      setLoop({
        phase: "parked",
        hold: { kind: "review", reason: "again", ended: false, worktree: null, wake: false },
        flightReworks: { [SHA_B]: 3, [SHA_C]: 3, [SHA_D]: 3 },
      });
      const result = await h.engine.onOperatorMessage(RUN, "FLIGHT", {
        kinds: ["review"],
        action: "rework",
      });
      expect(result).toEqual({ lifted: true });
    });

    it("lift verifies that the current head descends from the push", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: { kind: "stuck", reason: "stuck", ended: false, worktree: null, wake: false },
      });
      clock += 1000;
      commit(SHA_B);
      expect(await operate(RUN, "FLIGHT", { kinds: ["stuck"], action: "lift" })).toBe(false);
      h.descends = true;
      expect(await operate(RUN, "FLIGHT", { kinds: ["stuck"], action: "lift" })).toBe(true);
    });

    it("lift settles a gate park, and the run is re-judged", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: { kind: "gate", reason: "strays", ended: false, worktree: null, wake: false },
      });
      expect(await operate(RUN, "FLIGHT", { kinds: ["stuck", "gate"], action: "lift" })).toBe(true);
      expect(loopOf().hold?.kind ?? null).toBeNull();
      expect(loopOf().phase).not.toBe("parked");
    });

    it("lift records a push that origin holds when the PR head is the newest commit", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: { kind: "stuck", reason: "stuck", ended: false, worktree: null, wake: false },
      });
      clock += 1000;
      commit(SHA_B);
      // the controller pushed the commit the gate had refused: the PR head is now the newest commit
      setPr({ headSha: SHA_B });
      expect(await operate(RUN, "FLIGHT", { kinds: ["stuck"], action: "lift" })).toBe(true);
      expect(store.runPush(RUN)?.sha).toBe(SHA_B);
    });

    describe("names the check that refused", () => {
      const refusal = async (
        by: "CAPCOM" | "FLIGHT",
        opts: NonNullable<Parameters<typeof h.engine.onOperatorMessage>[2]>,
      ) => {
        const result = await h.engine.onOperatorMessage(RUN, by, opts);
        expect(result.lifted).toBe(false);
        return result.lifted ? null : result.reason;
      };
      const parkedReview = async () => {
        need(config.repos[0]).flightPowers = "superuser";
        await toReview();
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Findings", ended: false, worktree: null, wake: false },
        });
      };

      it("not parked", async () => {
        need(config.repos[0]).flightPowers = "superuser";
        await toReview();
        expect(await refusal("FLIGHT", { action: "rework" })).toBe("not-parked");
      });

      it("PR closed", async () => {
        await parkedReview();
        setLoop({
          phase: "parked",
          hold: { kind: "pr-closed", reason: "closed", ended: false, worktree: null, wake: false },
        });
        expect(await refusal("CAPCOM", { action: "accept" })).toBe("pr-closed");
      });

      it("held by a stopped seat", async () => {
        await parkedReview();
        store.setSeatSession({ ...(store.seatSession(SEAT) as SeatSessionRow), state: "stopped" });
        expect(await refusal("FLIGHT", { kinds: ["review"], action: "rework" })).toBe("held");
      });

      it("a budget park is never FLIGHT's", async () => {
        await parkedReview();
        setLoop({
          phase: "parked",
          hold: { kind: "budget", reason: "budget", ended: false, worktree: null, wake: false },
        });
        expect(await refusal("FLIGHT", { action: "rework" })).toBe("held");
      });

      it("an action that does not fit the park", async () => {
        await parkedReview();
        expect(await refusal("FLIGHT", { kinds: ["stuck"], action: "lift" })).toBe("wrong-action");
        setLoop({
          phase: "parked",
          hold: { kind: "review-failed", reason: "x", ended: false, worktree: null, wake: false },
        });
        expect(await refusal("FLIGHT", {})).toBe("wrong-action");
      });

      it("an action CAPCOM may not take", async () => {
        await parkedReview();
        expect(await refusal("CAPCOM", { action: "rework" })).toBe("not-permitted");
      });

      it("head moved", async () => {
        await parkedReview();
        setPr({ headSha: SHA_B });
        expect(await refusal("CAPCOM", { action: "accept" })).toBe("head-moved");
      });

      it("a lift whose head does not descend from the push", async () => {
        need(config.repos[0]).flightPowers = "superuser";
        await toReview();
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "stuck", reason: "stuck", ended: false, worktree: null, wake: false },
        });
        clock += 1000;
        commit(SHA_B);
        expect(await refusal("FLIGHT", { kinds: ["stuck"], action: "lift" })).toBe("head-moved");
      });

      it("PR not open", async () => {
        await parkedReview();
        setPr({ state: "closed" });
        expect(await refusal("CAPCOM", { action: "accept" })).toBe("pr-not-open");
      });

      it("a blocking review on floor-enforcing paths", async () => {
        need(config.repos[0]).flightPowers = "superuser";
        h.touches = ["apps/server/src/guard/x.ts"];
        await toReview();
        await h.engine.reconcileRun(RUN);
        reported(first().id, [finding("Critical")]);
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Blocked", ended: false, worktree: null, wake: false },
        });
        expect(await refusal("FLIGHT", { kinds: ["review"], action: "accept" })).toBe(
          "floor-enforced",
        );
      });

      it("a review that failed the design, for FLIGHT only", async () => {
        await parkedReview();
        reported(first().id, [finding("Important")], [{ check: "design", result: "fail" }]);
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Blocked", ended: false, worktree: null, wake: false },
        });
        expect(await refusal("FLIGHT", { kinds: ["review"], action: "accept" })).toBe(
          "design-failed",
        );
        expect(await operate(RUN, "CAPCOM", { action: "accept" })).toBe(true);
      });

      it.each([
        ["only missing pictures", "evidence", true],
        ["a page that looks wrong", "correctness", false],
      ] as const)("a failed design with blocking findings of %s", async (_n, category, ok) => {
        await parkedReview();
        reported(
          first().id,
          [{ ...finding("Important"), category }],
          [{ check: "design", result: "fail" }],
        );
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Blocked", ended: false, worktree: null, wake: false },
        });
        if (ok)
          expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "accept" })).toBe(true);
        else
          expect(await refusal("FLIGHT", { kinds: ["review"], action: "accept" })).toBe(
            "design-failed",
          );
      });

      it("a passed design does not refuse FLIGHT's accept", async () => {
        await parkedReview();
        reported(first().id, [finding("Important")], [{ check: "design", result: "pass" }]);
        await h.engine.reconcileRun(RUN);
        setLoop({
          phase: "parked",
          hold: { kind: "review", reason: "Blocked", ended: false, worktree: null, wake: false },
        });
        expect(await operate(RUN, "FLIGHT", { kinds: ["review"], action: "accept" })).toBe(true);
      });

      it("the operator's message could not be stored", async () => {
        await parkedReview();
        expect(await refusal("CAPCOM", { beforeLift: async () => false })).toBe("before-lift");
      });

      it("the rework could not be delivered, and the run stays parked", async () => {
        await parkedReview();
        h.busy = true;
        expect(await refusal("FLIGHT", { kinds: ["review"], action: "rework" })).toBe(
          "rework-undelivered",
        );
        expect(loopOf().hold?.kind).toBeTruthy();
      });

      it("the engine failed while lifting", async () => {
        await parkedReview();
        const spy = vi.spyOn(store, "setRunLoop").mockImplementationOnce(() => {
          throw new Error("disk full");
        });
        expect(await refusal("CAPCOM", {})).toBe("engine-error");
        spy.mockRestore();
      });

      it("the engine is off", async () => {
        await parkedReview();
        h.engine.stop();
        expect(await refusal("CAPCOM", {})).toBe("engine-off");
      });
    });

    it("FLIGHT's CI reruns have no per-head limit", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      await toReview();
      setPr({ ci: "failing" });
      for (let i = 0; i < 4; i++) expect((await h.engine.rerunCi(RUN)).ok).toBe(true);
    });

    it("a run that touches a hard-rule file is not marked ready or merged", async () => {
      h.touches = [".github/ci.yml"];
      h.gate = { ...need(h.gate), strays: [".github/ci.yml"] };
      await gateOpen();
      await vi.waitFor(() => expect(noteKeys()).toContain(readyHardRuleNoteKey(RUN, SHA)));
      expect(h.steps).toEqual([]);
      expect(store.notes().find((n) => n.key === readyHardRuleNoteKey(RUN, SHA))?.text).toBe(
        readyHardRuleText(`${REPO}#7`, 12, [".github/ci.yml"]),
      );
    });

    it("a superuser repo cannot omit the rules and CI from its merge floor", async () => {
      for (const repo of config.repos) repo.flightPowers = "superuser";
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: ["x/**"] });
      h.touches = ["CLAUDE.md", ".github/workflows/ci.yml"];
      await gateOpen();
      await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
      expect(h.hardRuleLists).toEqual([
        expect.arrayContaining(["x/**", "CLAUDE.md", ".github/**"]),
      ]);
      expect(
        attentionItems(config, store, clock).find((i) => i.key === `note:ready:${RUN}:${SHA}`)
          ?.owner,
      ).toBe("flight");
      expect(loopOf().touches).toEqual({
        sha: SHA,
        paths: h.touches,
        flightPowers: "superuser",
        hardRulesHash: createHash("sha256")
          .update(JSON.stringify(["x/**"]))
          .digest("hex"),
      });
      expect(h.steps).toEqual([]);
      expect(store.notes().find((n) => n.key === `ready:${RUN}:${SHA}`)?.text).toBe(
        `${REPO}#7: PR #12 awaiting-flight on ${SHA}`,
      );
    });

    it("a superuser repo's PR that changes only .github/** waits for FLIGHT, not merged", async () => {
      for (const repo of config.repos) repo.flightPowers = "superuser";
      h.touches = [".github/workflows/ci.yml"];
      await gateOpen();
      await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
      expect(h.steps).toEqual([]);
      expect(store.notes().find((n) => n.key === `ready:${RUN}:${SHA}`)?.text).toBe(
        `${REPO}#7: PR #12 awaiting-flight on ${SHA}`,
      );
    });

    it("rechecks floor 7 when a repo is raised during review of the same sha", async () => {
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: ["x/**"] });
      h.touches = ["claude.md", ".github/workflows/ci.yml"];
      await toReview();
      await h.engine.reconcileRun(RUN);
      expect(loopOf().touches?.paths).toEqual([]);
      for (const repo of config.repos) repo.flightPowers = "superuser";
      reported(first().id, []);
      await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
      expect(loopOf().touches).toEqual({
        sha: SHA,
        paths: h.touches,
        flightPowers: "superuser",
        hardRulesHash: createHash("sha256")
          .update(JSON.stringify(["x/**"]))
          .digest("hex"),
      });
      expect(h.steps).toEqual([]);
      expect(store.notes().find((n) => n.key === `ready:${RUN}:${SHA}`)?.text).toBe(
        `${REPO}#7: PR #12 awaiting-flight on ${SHA}`,
      );
    });

    it("a standard repo uses only its own hard-rule list at the merge step", async () => {
      for (const repo of config.repos) repo.flightPowers = "standard";
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: ["x/**"] });
      h.touches = ["CLAUDE.md", ".github/workflows/ci.yml"];
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      expect(h.hardRuleLists).toEqual([["x/**"]]);
      expect(loopOf().touches).toEqual({
        sha: SHA,
        paths: [],
        flightPowers: "standard",
        hardRulesHash: createHash("sha256")
          .update(JSON.stringify(["x/**"]))
          .digest("hex"),
      });
    });

    it("re-reads touches when hard rules change for the same sha", async () => {
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: ["x/**"] });
      h.touches = ["docs/new.md"];
      await toReview();
      await h.engine.reconcileRun(RUN);
      const reads = h.hardRuleLists.length;
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: ["docs/**"] });
      await h.engine.reconcileRun(RUN);
      expect(h.hardRuleLists).toHaveLength(reads + 1);
      expect(loopOf().touches?.paths).toEqual(["docs/new.md"]);
    });

    it("re-reads touches when fetching main introduces a matching hard rule", async () => {
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: [] });
      h.touches = ["docs/new.md"];
      await toReview();
      await h.engine.reconcileRun(RUN);
      expect(loopOf().touches?.paths).toEqual([]);
      const mainSha = need(h.gate).mainSha;
      const reads = h.hardRuleLists.length;
      const pinnedReads: (string | undefined)[] = [];
      h.duringGate = () => {
        h.rules = async (_repoId, sha) => {
          pinnedReads.push(sha);
          return { ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: ["docs/**"] };
        };
      };
      reported(first().id, []);
      await h.engine.reconcileRun(RUN);
      expect(h.steps).not.toContain("merge");
      expect(pinnedReads).toContain(mainSha);
      expect(h.hardRuleLists.length).toBeGreaterThan(reads);
      expect(loopOf().touches?.paths).toEqual(["docs/new.md"]);
    });

    it("does not merge when fetching introduces a hard rule and the gate read fails", async () => {
      h.rules = async () => ({ ...DEFAULT_REPO_RULES, hardRulesSet: true, hardRules: [] });
      h.touches = ["docs/new.md"];
      await toReview();
      await h.engine.reconcileRun(RUN);
      expect(loopOf().touches?.paths).toEqual([]);
      expect(loopOf().gate).not.toBeNull();
      h.duringGate = () => {
        h.rules = async () => ({
          ...DEFAULT_REPO_RULES,
          hardRulesSet: true,
          hardRules: ["docs/**"],
        });
        h.gate = null;
      };
      reported(first().id, []);
      await h.engine.reconcileRun(RUN);
      expect(h.steps).not.toContain("merge");
      expect(loopOf().gate).toBeNull();
    });

    it("re-reads strays when the seat area changes for the same sha and main tip", async () => {
      await toReview();
      await h.engine.reconcileRun(RUN);
      expect(h.gateReads.at(-1)?.known).toBe(true);
      const seat = need(config.crew?.sessions.flatMap((s) => s.seats).find((s) => s.id === SEAT));
      seat.area = ["docs/**"];
      await h.engine.reconcileRun(RUN);
      expect(h.gateReads.at(-1)?.known).toBe(false);
    });

    it("discards cached strays if the new area cannot be read", async () => {
      await toReview();
      await h.engine.reconcileRun(RUN);
      const seat = need(config.crew?.sessions.flatMap((s) => s.seats).find((s) => s.id === SEAT));
      seat.area = ["docs/**"];
      h.gate = null;
      await h.engine.reconcileRun(RUN);
      expect(loopOf().gate).toBeNull();
      expect(h.steps).toEqual([]);
    });

    it.each(["close", "delete-remote"])(
      "retries transient %s failures past three ticks",
      async (step) => {
        const down = { ok: false, text: "gh is down", transient: true } as const;
        h.stepResults[step] = [down, down, down, down];
        await gateOpen();
        await vi.waitFor(() => expect(h.steps).toContain(step));
        for (let n = 0; n < 3; n++) {
          clock += ENGINE_TICK_MS;
          await h.engine.reconcileRun(RUN);
          expect(loopOf().hold?.kind ?? null).toBeNull();
        }
        clock += ENGINE_TICK_MS;
        await h.engine.reconcileRun(RUN);
        expect(loopOf().phase).toBe("done");
        expect(h.steps.filter((s) => s === "merge")).toHaveLength(1);
      },
    );

    it("a merge refused finally parks the run as merge-step and runs no later step", async () => {
      h.stepResults.merge = [{ ok: false, text: "the head moved", transient: false }];
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().phase).toBe("parked"));
      const reason = mergeStepFailedText("merge", "the head moved");
      expect(reason).toBe("merge failed: the head moved");
      expect(loopOf().hold).toMatchObject({ kind: "merge-step", reason, ended: false });
      expect(h.steps).toEqual(["ready", "merge"]);
      expect(loopTexts()).toContain(parkedEventText(reason));
      await h.engine.tick();
      expect(h.steps).toEqual(["ready", "merge"]);
      expect(authorEnded()).toEqual([]);
    });

    it("a failed step after the merge parks the run naming the step", async () => {
      h.stepResults["delete-remote"] = [{ ok: false, text: "the branch moved", transient: false }];
      await gateOpen();
      await vi.waitFor(() => expect(loopOf().hold?.kind).toBe("merge-step"));
      expect(loopOf().hold?.reason).toBe(
        mergeStepFailedText("delete the remote branch", "the branch moved"),
      );
      expect(h.steps).toEqual(["ready", "merge", "close", "file-minor", "delete-remote"]);
      expect(authorEnded()).toEqual([]);
    });

    it("a transient refusal on three ticks in a row parks it", async () => {
      const down = { ok: false, text: "gh is down", transient: true } as const;
      h.stepResults.merge = [down, down, down];
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(["ready", "merge"]));
      expect(loopOf().phase).toBe("review");
      for (const n of [2, 3]) {
        clock += ENGINE_TICK_MS;
        await h.engine.reconcileRun(RUN);
        expect(h.steps.filter((s) => s === "merge")).toHaveLength(n);
      }
      expect(loopOf().hold).toMatchObject({
        kind: "merge-step",
        reason: mergeStepFailedText("merge", "gh is down"),
        ended: false,
      });
    });

    it("parks post-merge housekeeping on the tenth transient tick", async () => {
      const down = { ok: false, text: "gh is down", transient: true } as const;
      h.stepResults.close = Array.from({ length: 10 }, () => down);
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toContain("close"));
      for (let n = 2; n <= 10; n++) {
        clock += ENGINE_TICK_MS;
        await h.engine.reconcileRun(RUN);
        expect(h.steps.filter((s) => s === "close")).toHaveLength(n);
        if (n < 10) expect(loopOf().hold?.kind ?? null).toBeNull();
      }
      expect(loopOf().hold).toMatchObject({
        kind: "merge-step",
        reason: mergeStepFailedText("close the issue", "gh is down"),
        ended: false,
      });
      expect(h.steps).not.toContain("delete-remote");
    });

    it.each([
      [0, "ready"],
      [ENGINE_TICK_MS, "ready"],
      [0, "merge"],
      [ENGINE_TICK_MS, "merge"],
    ] as const)(
      "gives housekeeping ten fresh transient ticks after an operator merge delayed by %s ms following %s failures",
      async (delay, failedStep) => {
        const mergeDown = { ok: false, text: "gh is down", transient: true } as const;
        h.stepResults[failedStep] = [mergeDown, mergeDown];
        if (failedStep === "ready") setLoop({ merging: null });
        await gateOpen();
        await vi.waitFor(() =>
          expect(h.steps).toEqual(failedStep === "ready" ? ["ready"] : ["ready", "merge"]),
        );
        expect(loopOf().merging).toEqual(
          failedStep === "ready" ? null : { sha: SHA, done: ["ready"] },
        );
        clock += ENGINE_TICK_MS;
        await h.engine.reconcileRun(RUN);
        expect(loopOf().transient).toBe(2);
        clock += delay;
        const down = { ok: false, text: "gh is down", transient: true } as const;
        h.stepResults.close = Array.from({ length: 10 }, () => down);
        setPr({ state: "merged", isDraft: false, ci: "passing", mergedAt: clock });
        await h.engine.reconcileRun(RUN);
        expect(loopOf().merging).toEqual({
          sha: SHA,
          done: failedStep === "ready" ? ["merge"] : ["ready", "merge"],
        });
        expect(loopOf().transient).toBe(1);
        expect(loopOf().hold?.kind ?? null).toBeNull();
        for (let n = 2; n <= 10; n++) {
          clock += ENGINE_TICK_MS;
          await h.engine.reconcileRun(RUN);
          expect(h.steps.filter((s) => s === "close")).toHaveLength(n);
          if (n < 10) expect(loopOf().hold?.kind ?? null).toBeNull();
        }
        expect(loopOf().hold).toMatchObject({
          kind: "merge-step",
          reason: mergeStepFailedText("close the issue", "gh is down"),
          ended: false,
        });
        expect(h.steps.filter((s) => s === "merge")).toHaveLength(failedStep === "ready" ? 0 : 2);
        expect(h.steps).not.toContain("delete-remote");
      },
    );

    it("a local branch that cannot be deleted raises a note and does not park the run", async () => {
      h.stepResults["delete-local"] = [{ ok: false, text: "not merged", transient: false }];
      await gateOpen();
      await vi.waitFor(() => expect(noteKeys()).toContain(cleanupBranchNoteKey(RUN)));
      const note = store.notes().find((n) => n.key === cleanupBranchNoteKey(RUN));
      expect(note?.kind).toBe("blocked");
      expect(note?.text).toContain(BRANCH);
      expect(loopTexts()).toContain(localNotDeletedText(BRANCH, "not merged"));
      expect(loopOf().phase).toBe("done");
      expect(h.taken).toEqual([SEAT]);
      // a later pass of the done run keeps it
      await h.engine.reconcileRun(RUN);
      expect(noteKeys()).toContain(cleanupBranchNoteKey(RUN));
      // the sweep keeps it while the branch is there, though the PR is done
      setPr({ state: "merged", ci: "passing", mergedAt: clock });
      await h.engine.tick();
      expect(noteKeys()).toContain(cleanupBranchNoteKey(RUN));
      // and clears it once the branch is gone
      h.branchGone = true;
      await h.engine.tick();
      expect(noteKeys()).not.toContain(cleanupBranchNoteKey(RUN));
    });

    it("a transient refusal to delete the local branch is retried, and raises a note after 3 tries", async () => {
      const gone = { ok: false as const, text: "git failed: fetch", transient: true };
      h.stepResults["delete-local"] = [gone, gone, gone, gone, gone];
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toContain("delete-local"));
      expect(noteKeys()).not.toContain(cleanupBranchNoteKey(RUN));
      expect(loopOf().merging?.done ?? []).not.toContain("delete-local");
      // reconciles within the same tick count no further
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
      expect(noteKeys()).not.toContain(cleanupBranchNoteKey(RUN));
      clock += ENGINE_TICK_MS;
      await h.engine.reconcileRun(RUN);
      expect(noteKeys()).not.toContain(cleanupBranchNoteKey(RUN));
      expect(loopOf().merging?.done ?? []).not.toContain("delete-local");
      clock += ENGINE_TICK_MS;
      await h.engine.reconcileRun(RUN);
      expect(noteKeys()).toContain(cleanupBranchNoteKey(RUN));
      expect(loopOf().merging?.done).toContain("delete-local");
    });

    it("a transient refusal of a step stops the pass, and the step is retried next tick", async () => {
      h.stepResults.close = [{ ok: false, text: "gh is down", transient: true }];
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(["ready", "merge", "close"]));
      expect(h.steps).toEqual(["ready", "merge", "close"]);
      expect(authorEnded()).toEqual([]);
      expect(h.taken).toEqual([]);
      clock += ENGINE_TICK_MS;
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toEqual(ALL.slice(0, 3).concat(ALL.slice(2)));
      expect(authorEnded()).toEqual([RUN]);
      expect(h.taken).toEqual([SEAT]);
    });

    it("a transient refusal to mark ready sends no merge in that pass", async () => {
      h.stepResults.ready = [{ ok: false, text: "gh is down", transient: true }];
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(["ready"]));
      expect(h.steps).not.toContain("merge");
    });

    it("a PR head that moved since the gate parks nothing and clears the gate's facts", async () => {
      h.stepResults.merge = [{ ok: false, text: MERGE_HEAD_MOVED, transient: false }];
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(["ready", "merge"]));
      await vi.waitFor(() => expect(h.polls).toBeGreaterThan(0));
      expect(loopOf().hold?.kind ?? null).toBeNull();
      expect(loopOf().phase).toBe("review");
      expect(loopOf().lastRefusal ?? null).toBeNull();
      expect(loopOf().gate ?? null).toBeNull();
      expect(loopOf().touches ?? null).toBeNull();
      expect(loopTexts().some((t) => t.includes(MERGE_HEAD_MOVED))).toBe(false);
    });

    it.each(["MERGEABLE", "UNKNOWN"] as const)(
      "refreshes a stale %s PR after a merge conflict without counting refusals",
      async (mergeable) => {
        const refusal = { ok: false, text: MERGE_CONFLICTING, transient: true } as const;
        h.stepResults.merge = Array(4).fill(refusal);
        await toReview();
        await h.engine.reconcileRun(RUN);
        setPr({ ci: "passing", mergeable });
        reported(first().id, []);
        await vi.waitFor(() => expect(h.steps).toEqual(["ready", "merge"]));
        for (const n of [1, 2, 3, 4]) {
          if (n > 1) {
            clock += ENGINE_TICK_MS;
            await h.engine.reconcileRun(RUN);
          }
          expect(h.steps.filter((s) => s === "merge")).toHaveLength(n);
          expect(h.polls).toBe(n);
          expect(loopOf()).toMatchObject({
            phase: "review",
            hold: null,
            gate: null,
            transient: 0,
            lastRefusal: null,
          });
        }
        expect(authorEnded()).toEqual([]);
        expect(h.steps).not.toContain("close");
        // The refreshed GitHub and gate facts route the next pass to an update.
        setPr({ ci: "passing", mergeable: "CONFLICTING" });
        h.gate = { ...need(h.gate), containsMain: false };
        await h.engine.reconcileRun(RUN);
        expect(h.gateReads.at(-1)?.known).toBe(false);
        expect(h.updates).toEqual([{ mainSha: need(h.gate).mainSha, worktree: join(dir, "wt") }]);
        expect(h.steps.filter((s) => s === "merge")).toHaveLength(4);
      },
    );

    it("counts a merge refused for another reason (a branch policy), as before", async () => {
      const refusal = {
        ok: false,
        text: "gh pr merge: Pull request is not mergeable: the base branch policy prohibits the merge.",
        transient: true,
      } as const;
      h.stepResults.merge = Array(4).fill(refusal);
      await toReview();
      await h.engine.reconcileRun(RUN);
      setPr({ ci: "passing", mergeable: "MERGEABLE" });
      reported(first().id, []);
      await vi.waitFor(() => expect(h.steps).toEqual(["ready", "merge"]));
      expect(loopOf().transient).toBe(1);
      expect(loopOf().lastRefusal).not.toBeNull();
      for (let n = 1; n < REFUSAL_TRIES; n++) {
        clock += ENGINE_TICK_MS;
        await h.engine.reconcileRun(RUN);
      }
      expect(loopOf().phase).toBe("parked");
      expect(loopOf().hold?.kind).toBe("merge-step");
      expect(loopTexts()).not.toContain(MERGE_WAITS_ON_MAIN);
    });

    it("leaves one Activity line while a merge waits on a conflict", async () => {
      h.stepResults.merge = Array(3).fill({ ok: false, text: MERGE_CONFLICTING, transient: true });
      await toReview();
      await h.engine.reconcileRun(RUN);
      setPr({ ci: "passing", mergeable: "MERGEABLE" });
      reported(first().id, []);
      await vi.waitFor(() => expect(h.steps).toEqual(["ready", "merge"]));
      clock += ENGINE_TICK_MS;
      await h.engine.reconcileRun(RUN);
      clock += ENGINE_TICK_MS;
      await h.engine.reconcileRun(RUN);
      expect(loopTexts().filter((t) => t === MERGE_WAITS_ON_MAIN)).toHaveLength(1);
    });

    it("a repo that is not a merge workspace takes no merge step, whatever was planned", async () => {
      await toReview();
      await h.engine.reconcileRun(RUN);
      // the loop plans from the repo as it reads it for the snapshot; `act` reads it again
      const repo = need(config.repos[0]);
      let reads = 0;
      Object.defineProperty(repo, "autonomy", {
        configurable: true,
        get: () => (++reads <= 2 ? "merge" : "draft"),
      });
      reported(first().id, []);
      await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(3));
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toEqual([]);
    });

    it("a merged run that crashed before deleting its local branch still finishes it", async () => {
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      setLoop({
        merging: { sha: SHA, done: ["ready", "merge", "close", "file-minor", "delete-remote"] },
      });
      h.steps.length = 0;
      await h.engine.tick();
      await vi.waitFor(() => expect(h.steps).toEqual(["delete-local"]));
      expect(loopOf().merging?.done).toContain("delete-local");
    });

    it("the local branch is not deleted, nor the step recorded, while the run has not ended", async () => {
      h.endBlocked = true;
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toContain("delete-remote"));
      await h.engine.reconcileRun(RUN);
      expect(h.steps).not.toContain("delete-local");
      expect(loopOf().merging?.done ?? []).not.toContain("delete-local");
      h.endBlocked = false;
      await h.engine.reconcileRun(RUN);
      await vi.waitFor(() => expect(h.steps).toContain("delete-local"));
      expect(loopOf().merging?.done).toContain("delete-local");
    });

    it("the sweep leaves a merged run's cleanup note", async () => {
      await gateOpen();
      await vi.waitFor(() => expect(h.steps).toEqual(ALL));
      store.raiseNote({
        key: `cleanup:${RUN}`,
        kind: "blocked",
        runId: RUN,
        seatId: SEAT,
        repoId: REPO,
        text: "worktree left behind",
        at: clock,
      });
      setPr({ state: "merged", ci: "passing", mergedAt: clock });
      await h.engine.tick();
      expect(noteKeys()).toContain(`cleanup:${RUN}`);
    });

    it("a draft workspace makes no ready, merge, close or delete call", async () => {
      draftWorkspace();
      await gateOpen();
      await vi.waitFor(() => expect(noteKeys()).toContain(`ready:${RUN}:${SHA}`));
      setPr({ state: "merged", ci: "passing", mergedAt: clock });
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toEqual([]);
      expect(h.gateReads).toEqual([]);
      expect(authorEnded()).toEqual([RUN]);
      expect(h.taken).toEqual([SEAT]);
    });
  });

  it("a transient PR-body failure is tried three times, then given up", async () => {
    const down = { ok: false, text: "gh is down", transient: true } as const;
    h.minorResults = [down, down, down];
    draftWorkspace();
    await toReview();
    // Drain the review-start pass before reporting findings.
    await h.engine.reconcileRun(RUN);
    reported(first().id, [finding("Minor")]);
    await vi.waitFor(() => expect(h.minorCalls).toHaveLength(1));
    await h.engine.reconcileRun(RUN);
    await h.engine.reconcileRun(RUN);
    expect(h.minorCalls).toHaveLength(3);
    expect(loopTexts()).toContain(minorNotPostedText("gh is down"));
    await h.engine.reconcileRun(RUN);
    expect(h.minorCalls).toHaveLength(3);
  });

  it("a review run that crashes is retried once, then the author is parked", async () => {
    await toReview();
    const one = first();
    crash(need(one.runId));
    await vi.waitFor(() => expect(h.starts).toHaveLength(2));
    expect(first().state).toBe("failed");
    expect(loopTexts()).toContain(
      reviewFailedText(CALL, SHA, "the review run ended (the process crashed)"),
    );
    const two = need(reviewRows()[1]);
    expect(two).toMatchObject({ attempt: 2, state: "running" });
    crash(need(two.runId));
    await vi.waitFor(() => expect(loopOf().phase).toBe("parked"));
    expect(loopOf().hold?.kind).toBe("review-failed");
    expect(h.moves.at(-1)?.column).toBe("Blocked");
  });

  it("the PR head moving supersedes the review and ends its run", async () => {
    await toReview();
    const rv = first();
    setPr({ ci: "passing", headSha: SHA_B });
    await h.engine.reconcileRun(RUN);
    expect(first().state).toBe("superseded");
    expect(h.ended).toContain(need(rv.runId));
    expect(h.endedReasons[need(rv.runId)]).toBe("superseded");
    expect(loopTexts()).toContain(reviewDroppedText(SHA));
    expect(noteKeys()).toContain(`headmoved:${RUN}:${SHA_B}`);
  });

  it("a review run that ends after the PR head moved is superseded, not failed", async () => {
    await toReview();
    const one = first();
    expect(one.state).toBe("running");
    // let the pass that follows toReview settle, so the run's end is what superviseReviews sees first
    await h.engine.tick();
    await new Promise((r) => setTimeout(r, 20));
    setPr({ ci: "passing", headSha: SHA_B });
    store.setRunEnded(need(one.runId), clock, "failed", "exit");
    seatIdle(null, RETRO);
    emit({ kind: "idle", seatId: RETRO, runId: need(one.runId), resumed: false });
    await vi.waitFor(() => expect(first().state).not.toBe("running"));
    expect(first().state).toBe("superseded");
    expect(loopTexts()).not.toContain(
      reviewFailedText(CALL, SHA, "the review run ended (the process crashed)"),
    );
    expect(loopTexts()).toContain(reviewDroppedText(SHA));
  });

  it("the author's run ending supersedes the review and ends its run", async () => {
    await toReview();
    const rv = first();
    store.setRunEnded(RUN, clock, "ok", "operator");
    emit({ kind: "run-ended", seatId: SEAT, runId: RUN, endedBy: "operator" });
    await vi.waitFor(() => expect(first().state).toBe("superseded"));
    await vi.waitFor(() => expect(h.ended).toContain(need(rv.runId)));
  });

  it.each(["review", "review-ruling"] as const)(
    "The operator's message after a %s park sends the findings back for rework",
    async (kind) => {
      await toReview();
      for (const n of [901, 902]) {
        store.claimLine(`fix:${RUN}:0:${n}`, {
          runId: RUN,
          seatId: SEAT,
          origin: "engine",
          text: "x",
          at: clock,
        });
      }
      reported(first().id, [finding("Critical")]);
      await vi.waitFor(() => expect(loopOf().phase).toBe("parked"));
      setLoop({
        hold: { kind, reason: "Blocked review", ended: false, worktree: null, wake: false },
      });
      await h.engine.onOperatorMessage(RUN);
      expect(loopOf()).toMatchObject({ phase: "working", reviewWaivedSha: null });
      expect(store.notes().find((n) => n.key === `ready:${RUN}:${SHA}`)).toBeUndefined();
    },
  );

  it.each(["review", "review-ruling"] as const)(
    "The explicit accept action after a %s park waives its findings",
    async (kind) => {
      await toReview();
      reported(first().id, [finding("Critical")]);
      setLoop({
        phase: "parked",
        hold: { kind, reason: "Blocked review", ended: false, worktree: null, wake: false },
      });
      await h.engine.onOperatorMessage(RUN, "CAPCOM", { action: "accept" });
      expect(loopOf()).toMatchObject({ phase: "review", reviewWaivedSha: SHA });
    },
  );

  describe("the mc/review commit status", () => {
    const status = (state: string, description: string) => ({ sha: SHA, state, description });

    it("review requested: mc/review is pending", async () => {
      h.busyList = [{ seatId: RETRO, state: "running" }];
      await toReview();
      expect(h.statusCalls).toEqual([status("pending", REVIEW_STATUS_QUEUED)]);
      await h.engine.reconcileRun(RUN);
      expect(h.statusCalls).toHaveLength(1);
    });

    it("a clean review: mc/review is success", async () => {
      await toReview();
      reported(first().id, []);
      await vi.waitFor(() =>
        expect(h.statusCalls.at(-1)).toEqual(status("success", REVIEW_STATUS_PASSED)),
      );
      expect(h.statusCalls).toContainEqual(status("pending", REVIEW_STATUS_RUNNING));
    });

    it("a clean review of a PR that was not installed: mc/review is success, saying so", async () => {
      await toReview();
      store.setReviewInstallNote(first().id, "Reviewed, not installed: package.json changed");
      reported(first().id, []);
      await vi.waitFor(() =>
        expect(h.statusCalls.at(-1)).toEqual(status("success", REVIEW_STATUS_PASSED_NOT_INSTALLED)),
      );
      expect(h.statusCalls.some((c) => c.state === "failure")).toBe(false);
    });

    it("blocking findings: mc/review is failure", async () => {
      await toReview();
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() =>
        expect(h.statusCalls.at(-1)).toEqual(status("failure", REVIEW_STATUS_BLOCKED)),
      );
    });

    it("waived: mc/review is success, waived", async () => {
      await toReview();
      for (const n of [901, 902]) {
        store.claimLine(`fix:${RUN}:0:${n}`, {
          runId: RUN,
          seatId: SEAT,
          origin: "engine",
          text: "x",
          at: clock,
        });
      }
      reported(first().id, [finding("Critical")]);
      await vi.waitFor(() => expect(loopOf().phase).toBe("parked"));
      need(config.repos[0]).flightPowers = "superuser";
      await h.engine.onOperatorMessage(RUN, "FLIGHT", { kinds: ["review"], action: "accept" });
      expect(h.statusCalls.at(-1)).toEqual(status("success", REVIEW_STATUS_WAIVED));
    });

    it("no review seat: no status", async () => {
      await toReview();
      expect(h.statusCalls.length).toBeGreaterThan(0);
      // the review is in the store, and would be a status, were the seat still in the config
      seats().splice(
        seats().findIndex((s) => s.id === RETRO),
        1,
      );
      reported(first().id, []);
      h.statusCalls.length = 0;
      await h.engine.tick();
      await h.engine.reconcileRun(RUN);
      expect(h.statusCalls).toEqual([]);
    });

    it("a PR that is not open: no status", async () => {
      await toReview();
      reported(first().id, []);
      setPr({ ci: "passing", state: "closed" });
      h.statusCalls.length = 0;
      await h.engine.reconcileRun(RUN);
      expect(h.statusCalls).toEqual([]);
    });

    it("a status write that throws is logged and tried again", async () => {
      h.statusThrows = new Error("boom");
      h.busyList = [{ seatId: RETRO, state: "running" }];
      await expect(toReview()).resolves.toBeUndefined();
      expect(h.logs).toContain(`${RUN}: review status not set: boom`);
      await h.engine.tick();
      expect(h.statusCalls.length).toBeGreaterThan(1);
      expect(loopOf().phase).toBe("review");
    });

    it("a lasting failure is logged once, though tried on every pass", async () => {
      h.statusResults = Array.from({ length: 4 }, () => ({
        ok: false as const,
        text: "gh is down",
        transient: true,
      }));
      h.busyList = [{ seatId: RETRO, state: "running" }];
      await toReview();
      await h.engine.tick();
      await h.engine.tick();
      expect(h.statusCalls.length).toBeGreaterThan(2);
      expect(h.logs.filter((l) => l.includes("review status not set"))).toEqual([
        `${RUN}: review status not set: gh is down`,
      ]);
    });

    it("an ended run keeps no status of its own and writes none", async () => {
      await toReview();
      reported(first().id, []);
      await vi.waitFor(() =>
        expect(h.statusCalls.at(-1)).toEqual(status("success", REVIEW_STATUS_PASSED)),
      );
      await h.engine.reconcileRun(RUN);
      const kept = h.statusCalls.length;
      store.setRunEnded(RUN, clock, "ok", "operator");
      await h.engine.reconcileRun(RUN);
      expect(h.statusCalls.length).toBe(kept);
      // its later ended passes write nothing either: the status is final once the run ends
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
      expect(h.statusCalls.length).toBe(kept);
    });

    it("a failed status write is logged and tried again on the next tick", async () => {
      h.statusResults = [{ ok: false, text: "gh is down", transient: true }];
      h.busyList = [{ seatId: RETRO, state: "running" }];
      await expect(toReview()).resolves.toBeUndefined();
      expect(h.logs).toContain(`${RUN}: review status not set: gh is down`);
      expect(h.statusCalls).toHaveLength(1);
      await h.engine.tick();
      expect(h.statusCalls).toEqual([
        status("pending", REVIEW_STATUS_QUEUED),
        status("pending", REVIEW_STATUS_QUEUED),
      ]);
      expect(loopOf().phase).toBe("review");
    });
  });

  describe("keeping RETRO's run going", () => {
    it("a parked seat gets one line after its reset, none before", async () => {
      await toReview();
      const runId = need(first().runId);
      store.setSeatSession({ ...need(store.seatSession(RETRO)), state: "parked" });
      const until = clock + 10 * MIN;
      h.retroFacts = { inTurn: false, resumedAt: null, rateLimitedUntil: until };
      await h.engine.tick();
      expect(sentKeys().filter((k) => k.startsWith("rv-limit:"))).toEqual([]);
      clock += 11 * MIN;
      await h.engine.tick();
      await h.engine.tick();
      expect(sentKeys().filter((k) => k.startsWith("rv-limit:"))).toEqual([
        `rv-limit:${runId}:${until}`,
      ]);
      expect(first().state).toBe("running");
    });

    it("waits for pause-deferred recovery before supervising a running review", async () => {
      await toReview();
      const runId = need(first().runId);
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const recovering = vi.fn(async () => {
        await gate;
        h.retroFacts = { inTurn: false, resumedAt: HUB + 1000, rateLimitedUntil: null };
      });
      h.resumeDeferred = recovering;
      const tick = h.engine.tick();
      try {
        await vi.waitFor(() => expect(recovering).toHaveBeenCalled());
        expect(sentKeys().filter((key) => key.startsWith("rv-resume:"))).toEqual([]);
      } finally {
        release();
        await tick;
      }
      expect(sentKeys().filter((key) => key.startsWith("rv-resume:"))).toEqual([
        `rv-resume:${runId}:${HUB}`,
      ]);
      expect(first().state).toBe("running");
    });

    it("a resumed seat gets one resume line", async () => {
      await toReview();
      const runId = need(first().runId);
      h.retroFacts = { inTurn: false, resumedAt: HUB + 1000, rateLimitedUntil: null };
      await h.engine.tick();
      await h.engine.tick();
      expect(sentKeys().filter((k) => k.startsWith("rv-resume:"))).toEqual([
        `rv-resume:${runId}:${HUB}`,
      ]);
    });

    it("idle twice after a nudge fails the review", async () => {
      await toReview();
      const runId = need(first().runId);
      clock += 1000;
      store.setSeatTurnEnded(RETRO, clock);
      await h.engine.tick();
      expect(sentKeys().filter((k) => k.startsWith("rv-nudge:"))).toEqual([`rv-nudge:${runId}`]);
      clock += 5000;
      store.setSeatTurnEnded(RETRO, clock);
      await h.engine.tick();
      expect(first()).toMatchObject({
        state: "failed",
        failure: "stopped twice without reporting findings",
      });
      expect(h.ended).toContain(runId);
    });
  });

  it("a review superseded while it starts has its run ended", async () => {
    h.duringStart = () => {
      for (const r of store.reviewsIn(["starting"])) {
        store.setReviewState(r.id, ["starting"], "superseded", { at: clock });
      }
    };
    await toReview();
    const rv = first();
    expect(rv.state).toBe("superseded");
    expect(h.ended).toEqual([`${RETRO}:${rv.id}`]);
  });

  it("an account at its stop starts nothing", async () => {
    for (const window of ["5h", "7d"] as const) {
      store.addUsage({
        accountId: "claude-main",
        window,
        at: clock - 1000,
        pct: 96,
        resetAt: clock + 60 * MIN,
        source: "test",
      });
    }
    await toReview();
    expect(first().state).toBe("queued");
    expect(h.starts).toEqual([]);
  });

  describe("a run set aside in review", () => {
    const WT = join("/", "wt-aside");
    const asideRun = () => {
      const hold = loopOf().hold;
      return hold?.worktree
        ? {
            worktree: hold.worktree,
            wake: hold.wake,
            ...(hold.ask !== undefined ? { ask: hold.ask } : {}),
          }
        : null;
    };
    const wakeDue = (id: number) => `fix:${RUN}:0:${id}`;
    /** In review and off its seat. */
    async function setAside(): Promise<void> {
      h.asideOn = true;
      seatIdle(RUN);
      store.setSeatSession({ ...need(store.seatSession(SEAT)), worktree: WT });
      await toReview();
      expect(h.asides).toEqual([RUN]);
      // Drain the review-start pass before changing the seat or findings.
      await h.engine.reconcileRun(RUN);
    }

    it("a seat whose PR is in review takes other work while the run waits in one hold", async () => {
      await setAside();
      expect(loopOf().hold).toEqual({
        kind: null,
        reason: null,
        ended: false,
        worktree: WT,
        wake: false,
      });
      expect("aside" in loopOf()).toBe(false);
      expect("parked" in loopOf()).toBe(false);
      await vi.waitFor(() => expect(h.taken).toContain(SEAT));
      expect(store.offSeatRuns().map((r) => r.id)).toContain(RUN);
    });

    // #2371: the supervisor leaves a post-push Claude exit open on its seat and emits idle.
    it("a post-push Claude exit is set aside, keeps its PR owned, and reaches ready", async () => {
      h.asideOn = true;
      seatIdle(RUN);
      store.setSeatSession({ ...need(store.seatSession(SEAT)), worktree: WT });
      // This is the supervisor/engine boundary: an exit after report and push stays active and idle.
      report();
      emit({ kind: "idle", seatId: SEAT, runId: RUN, resumed: false });
      await h.engine.reconcileRun(RUN);
      setPr({ ci: "passing" });
      await h.engine.reconcileRun(RUN);
      await vi.waitFor(() => expect(h.asides).toEqual([RUN]));
      expect(store.run(RUN)?.endedAt).toBeNull();
      expect(h.ended).toEqual([]);
      expect(store.seatSession(SEAT)?.runId).toBeNull();
      expect(loopOf().hold?.worktree).toBe(WT);
      expect(first().state).toBe("running");
      expect(store.run(RUN)?.endedAt).toBeNull();
      expect(h.ended).toEqual([]);
      reported(first().id, []);
      await h.engine.reconcileRun(RUN);
      expect(h.steps).toContain("ready");
    });

    it("the operator's resume and FLIGHT's settle lift a held run that is off its seat", async () => {
      await setAside();
      const held = () =>
        setLoop({
          phase: "parked",
          hold: parkHold(loopOf().hold, "review", "review findings", false),
        });
      const lifted = { kind: null, reason: null, ended: false, worktree: WT, wake: true };
      // the seat is busy: the run stays off it, flagged to come back first
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      held();
      expect(await h.engine.onOperatorMessage(RUN, "CAPCOM", { action: "accept" })).toEqual({
        lifted: true,
      });
      expect(loopOf().phase).not.toBe("parked");
      expect(loopOf().hold).toEqual(lifted);
      held();
      expect(
        await h.engine.onOperatorMessage(RUN, "FLIGHT", {
          kinds: ["review", "review-ruling"],
          action: "accept",
          basis: "b",
        }),
      ).toEqual({ lifted: true });
      expect(loopOf().phase).not.toBe("parked");
      expect(loopOf().hold).toEqual(lifted);
    });

    it("resumes a parked aside run while its seat holds another run, deferring the wake", async () => {
      await setAside();
      setLoop({
        phase: "parked",
        hold: {
          kind: "review",
          reason: "review findings",
          ended: false,
          worktree: null,
          wake: false,
        },
      });
      const other = "guido-1:other";
      store.upsertRun(run({ id: other, seq: 2 }));
      seatIdle(other);
      // mid-turn: a run between turns would give way to this rework at once
      h.facts = { inTurn: true, resumedAt: clock, rateLimitedUntil: null };
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      await h.engine.onOperatorMessage(RUN);
      await h.engine.reconcileRun(RUN);
      expect(loopOf()).toMatchObject({
        phase: "working",
        reviewWaivedSha: null,
        hold: { kind: null, reason: null, ended: false, worktree: WT, wake: true },
      });
      expect(store.seatSession(SEAT)?.runId).toBe(other);
      expect(h.sent).toEqual([]);
      h.wakeError = null;
      h.asideOn = false;
      store.setRunEnded(other, clock, "ok", "operator");
      store.setSeatSession({ ...need(store.seatSession(SEAT)), runId: null });
      emit({ kind: "run-ended", seatId: SEAT, runId: other, endedBy: "operator" });
      await vi.waitFor(() => expect(loopOf().hold?.worktree ?? null).toBeNull());
      expect(store.seatSession(SEAT)?.runId).toBe(RUN);
    });

    it("a controller check keeps the run aside, and a fail is recorded while the seat is busy", async () => {
      h.engine.stop();
      h.engine = h.make({
        fetchTicket: async () => ticketView("## Controller check\nOpen the page."),
      });
      h.engine.start();
      await setAside();
      reported(first().id, []);
      await vi.waitFor(() => expect(loopOf().hold?.kind).toBe(CONTROLLER_CHECK_PARK));
      // parked on the controller, the run stays off its seat: nothing wakes it
      expect(h.wakes).toEqual([]);
      expect(asideRun()).toEqual({ worktree: WT, wake: false });
      const other = "guido-1:other";
      store.upsertRun(run({ id: other, seq: 2 }));
      seatIdle(other);
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      const detail = "x".repeat(1200);
      expect(await h.engine.controllerCheck(RUN, "fail", SHA, detail)).toEqual({
        lifted: true,
      });
      expect(loopOf()).toMatchObject({
        phase: "working",
        hold: { kind: null, reason: null, ended: false, worktree: WT, wake: true },
      });
      expect(h.sent).toEqual([]);
      const note = store.comms(0, RUN).at(-1);
      expect(note?.text).toBe("Controller check failed; the full note was sent to the seat.");
      expect(store.commsForAgent(SEAT).find((m) => m.text === note?.text)).toMatchObject({
        from: "MC",
        senderKind: "hub",
      });
      expect(Array.from(note?.text ?? "").length).toBeLessThanOrEqual(COMMS_MESSAGE_MAX);
      h.wakeError = null;
      h.asideOn = false;
      store.setRunEnded(other, clock, "ok", "operator");
      store.setSeatSession({ ...need(store.seatSession(SEAT)), runId: null });
      emit({ kind: "run-ended", seatId: SEAT, runId: other, endedBy: "operator" });
      await vi.waitFor(() => expect(loopOf().hold?.worktree ?? null).toBeNull());
      expect(store.seatSession(SEAT)?.runId).toBe(RUN);
      // the woken run is sent the note, once; the inbox does not repeat it
      const text = controllerCheckFailText(SHA, detail);
      await vi.waitFor(() => expect(h.sent.at(-1)?.text).toBe(text));
      await h.engine.reconcileRun(RUN);
      expect(h.sent.filter((m) => m.text === text)).toHaveLength(1);
      expect(loopOf().pendingLine ?? null).toBeNull();
      const noted = store.commsInbox(SEAT).filter((m) => m.text === text);
      expect(noted.every((m) => store.commsInboxRead(SEAT, m.id))).toBe(true);
    });

    it("queues FLIGHT's rework for a run set aside while its seat is on another run", async () => {
      need(config.repos[0]).flightPowers = "superuser";
      seats().push({
        id: "flight-1",
        role: "FLIGHT",
        accountId: "claude-main",
        model: "opus",
        area: [],
      });
      await setAside();
      const other = "guido-1:other";
      store.upsertRun(run({ id: other, seq: 2 }));
      seatIdle(other);
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      reported(first().id, [finding("Important")]);
      await h.engine.reconcileRun(RUN);
      setLoop({
        phase: "parked",
        hold: { kind: "review", reason: "findings", ended: false, worktree: null, wake: false },
      });
      const detail = "x".repeat(2000);
      expect(
        await operate(RUN, "FLIGHT", { kinds: ["review"], action: "rework", note: detail }),
      ).toBe(true);
      // refused before; now queued: it waits in Comms and the aside flag wakes it later
      const rework = () => h.sent.filter((l) => l.key.includes("flight-rework"));
      expect(rework()).toEqual([]);
      expect(loopOf()).toMatchObject({
        phase: "working",
        hold: { kind: null, reason: null, ended: false, worktree: WT, wake: true },
        pendingLine: { text: expect.stringContaining(`FLIGHT fix list: ${detail}`) },
        flightReworks: { [SHA]: 1 },
      });
      expect(store.comms(0, RUN).at(-1)?.text).toBe(
        "FLIGHT requested rework; the full request was sent to the seat.",
      );
      expect(Array.from(store.comms(0, RUN).at(-1)?.text ?? "").length).toBeLessThanOrEqual(
        COMMS_MESSAGE_MAX,
      );
      // filed from FLIGHT's seat, not the controller's
      expect(store.comms(0, RUN).at(-1)?.from).toBe("flight-1");
      // the seat frees: the run is woken and sent the rework, once
      h.wakeError = null;
      h.asideOn = false;
      store.setRunEnded(other, clock, "ok", "operator");
      store.setSeatSession({ ...need(store.seatSession(SEAT)), runId: null });
      emit({ kind: "run-ended", seatId: SEAT, runId: other, endedBy: "operator" });
      await vi.waitFor(() => expect(loopOf().hold?.worktree ?? null).toBeNull());
      await vi.waitFor(() => expect(rework()).toHaveLength(1));
      expect(rework()[0]?.text).toContain(`FLIGHT fix list: ${detail}`);
    });

    it("stores rework before waking a free aside run, and leaves a failed write parked", async () => {
      await setAside();
      setLoop({
        phase: "parked",
        hold: {
          kind: "review",
          reason: "review findings",
          ended: false,
          worktree: null,
          wake: false,
        },
      });
      let storedWhileParked = false;
      expect(
        await operate(RUN, "CAPCOM", {
          kinds: ["review"],
          beforeLift: async () => {
            storedWhileParked = loopOf().phase === "parked";
            store.addComms({
              at: clock,
              from: "CAPCOM",
              to: SEAT,
              ticket: `${REPO}#7`,
              text: "Please rework this.",
              targetRunId: RUN,
            });
            return true;
          },
        }),
      ).toBe(true);
      expect(storedWhileParked).toBe(true);
      expect(loopOf().phase).toBe("working");
      expect(store.comms(0, RUN).map((message) => message.text)).toContain("Please rework this.");
      expect(h.wakes).toContain(RUN);

      setLoop({
        phase: "parked",
        hold: {
          kind: "review",
          reason: "review findings",
          ended: false,
          worktree: null,
          wake: false,
        },
      });
      expect(
        await operate(RUN, "CAPCOM", {
          kinds: ["review"],
          beforeLift: async () => false,
        }),
      ).toBe(false);
      expect(loopOf().phase).toBe("parked");
    });

    it("freed at review", async () => {
      await setAside();
      expect(asideRun()).toEqual({ worktree: WT, wake: false });
      expect(store.seatSession(SEAT)?.runId).toBeNull();
      expect(loopTexts()).toContain(asideEventText("GUIDO-1"));
      expect(store.run(RUN)?.endedAt).toBeNull();
      expect(h.ended).toEqual([]);
      // one open run, nothing sent to a seat that has no process
      await h.engine.reconcileRun(RUN);
      expect(h.asides).toEqual([RUN]);
      expect(h.sent).toEqual([]);
    });

    it("keeps the run on its seat when the supervisor does not set it aside", async () => {
      h.asideOn = false;
      await toReview();
      await h.engine.reconcileRun(RUN);
      expect(h.asides.length).toBeGreaterThan(0);
      expect(asideRun()).toBeNull();
      expect(store.seatSession(SEAT)?.runId).toBe(RUN);
    });

    it("no review seat: nothing changes", async () => {
      seats().splice(
        seats().findIndex((s) => s.id === RETRO),
        1,
      );
      h.asideOn = true;
      await toReview();
      expect(h.asides).toEqual([]);
      expect(store.seatSession(SEAT)?.runId).toBe(RUN);
    });

    it("findings come back first: one wake, then one fix line", async () => {
      await setAside();
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(sentKeys()).toEqual([wakeDue(first().id)]));
      expect(h.wakes).toEqual([RUN]);
      expect(asideRun()).toBeNull();
      expect(store.seatSession(SEAT)?.runId).toBe(RUN);
      expect(loopTexts()).toContain(wokenEventText("GUIDO-1"));
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([RUN]);
      expect(sentKeys()).toEqual([wakeDue(first().id)]);
    });

    it("a repo-bot review split into several findings stays reported and wakes the set-aside run once", async () => {
      const repo = need(config.repos[0]);
      repo.review = {
        kind: "repo-bot",
        check: "Claude Code Review",
        verdict: "comment",
        actor: "claude[bot]",
      };
      h.asideOn = true;
      seatIdle(RUN);
      store.setSeatSession({ ...need(store.seatSession(SEAT)), worktree: WT });
      report();
      await h.engine.reconcileRun(RUN);
      const part = (n: number) => ({
        file: "apps/server/src/example.ts",
        line: n,
        summary: `Part ${n} of 2`,
        scenario: "The bot found a problem.",
        fix: "Fix it.",
      });
      setPr({
        ci: "passing",
        checks: [
          {
            name: "Claude Code Review",
            state: "passing",
            kind: "check",
            conclusion: "success",
            attempt: 1,
            url: null,
          },
        ],
        repoBotReview: {
          actor: "claude[bot]",
          sha: SHA,
          verdict: "changes",
          findings: [part(1), part(2)],
        },
      });
      await h.engine.reconcileRun(RUN);
      expect(h.asides).toEqual([RUN]);
      for (let i = 0; i < 4; i++) await h.engine.reconcileRun(RUN);
      expect(reviewRows()).toMatchObject([{ seatId: "repo-bot", state: "reported", blocking: 2 }]);
      expect(h.wakes).toEqual([RUN]);
      expect(h.sent).toHaveLength(1);
    });

    it("waits for a busy seat, and comes back when the other run ends", async () => {
      await setAside();
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes).toHaveLength(1));
      await h.engine.reconcileRun(RUN);
      expect(asideRun()).toEqual({ worktree: WT, wake: true });
      expect(sentKeys()).toEqual([]);
      h.wakeError = null;
      emit({ kind: "run-ended", seatId: SEAT, runId: "guido-1:other", endedBy: "operator" });
      await vi.waitFor(() => expect(h.wakes.length).toBeGreaterThan(1));
      await vi.waitFor(() => expect(sentKeys()).toEqual([wakeDue(first().id)]));
      expect(asideRun()).toBeNull();
    });

    it("the oldest run waiting on a seat goes back first", async () => {
      await setAside();
      store.upsertRun(
        run({
          id: "guido-1:older",
          startedAt: START - MIN,
          seq: 0,
          ticket: `${REPO}#6`,
          loop: {
            ...NEW_LOOP,
            phase: "review",
            hold: { kind: null, reason: null, ended: false, worktree: "/w/older", wake: true },
          },
        }),
      );
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(asideRun()?.wake).toBe(true));
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([]);
      expect(asideRun()?.wake).toBe(true);
    });

    it("merged while aside: the engine ends the run", async () => {
      await setAside();
      setPr({ state: "merged", ci: "passing" });
      await h.engine.reconcileRun(RUN);
      expect(h.ended).toContain(RUN);
      expect(h.wakes).toEqual([]);
    });

    it("a failed wake is an Activity row, and the ended run is parked ended", async () => {
      await setAside();
      const failure = `could not resume: ${"x".repeat(1000)}`;
      h.wakeError = new SupervisorError(500, failure);
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(loopTexts()).toContain(wakeFailedText(failure)));
      // the supervisor ended the run
      store.setRunEnded(RUN, clock, "failed", "exit");
      await h.engine.reconcileRun(RUN);
      expect(loopOf().hold).toMatchObject({ kind: "ended", ended: true });
    });

    it("a wake that fails the same way twice running is recorded once, for FLIGHT; the retries go on", async () => {
      await setAside();
      const failure = "could not resume: dependencies could not be reinstalled";
      h.wakeError = new SupervisorError(502, failure);
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes.length).toBeGreaterThan(0));
      expect(store.loopEvents(0).filter((e) => e.key === wakeStuckKey(RUN))).toEqual([]);
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
      const stuck = store.loopEvents(0).filter((e) => e.key === wakeStuckKey(RUN));
      expect(stuck.map((e) => e.text)).toEqual([wakeStuckText(failure)]);
      // still aside: the next pass tries again
      expect(asideRun()?.wake).toBe(true);
    });

    it("a 409 between two 502s breaks the streak", async () => {
      await setAside();
      const stuck = () => store.loopEvents(0).filter((e) => e.key === wakeStuckKey(RUN));
      h.wakeError = new SupervisorError(
        502,
        "could not resume: dependencies could not be reinstalled",
      );
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes.length).toBeGreaterThan(0));
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      await h.engine.reconcileRun(RUN);
      h.wakeError = new SupervisorError(
        502,
        "could not resume: dependencies could not be reinstalled",
      );
      await h.engine.reconcileRun(RUN);
      expect(stuck()).toEqual([]);
      await h.engine.reconcileRun(RUN);
      expect(stuck()).toHaveLength(1);
    });

    it("a busy seat's 409 is never reported as a stuck wake", async () => {
      await setAside();
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes.length).toBeGreaterThan(0));
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(RUN);
      expect(store.loopEvents(0).filter((e) => e.key === wakeStuckKey(RUN))).toEqual([]);
    });

    it("a park wakes it", async () => {
      await setAside();
      setPr({ ci: "passing", state: "closed" });
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([RUN]);
      expect(loopOf().phase).toBe("parked");
    });

    it("wakes a transferred run using destination quota", async () => {
      await setAside();
      config.accounts.push({ id: "destination", vendor: "claude", alertAt: 80, stopAt: 95 });
      store.setSetting(
        `account-transfer:${RUN}`,
        JSON.stringify({ source: "claude-main", target: "destination", pending: false }),
      );
      store.addUsage({
        accountId: "claude-main",
        window: "5h",
        at: clock,
        pct: 96,
        resetAt: clock + 60 * MIN,
        source: "test",
      });
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes).toEqual([RUN]));
    });

    it("an account at its stop: no wake", async () => {
      await setAside();
      for (const window of ["5h", "7d"] as const) {
        store.addUsage({
          accountId: "claude-main",
          window,
          at: clock - 1000,
          pct: 96,
          resetAt: clock + 60 * MIN,
          source: "test",
        });
      }
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(asideRun()?.wake).toBe(true));
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([]);
      expect(sentKeys()).toEqual([]);
    });

    it("a restart mid set-aside finds the run on its seat and clears the mark", async () => {
      await setAside();
      seatIdle(RUN);
      await h.engine.reconcileRun(RUN);
      expect(asideRun()).toBeNull();
      expect(h.wakes).toEqual([]);
      // the run is still in review on its seat: the next pass sets it aside again
      expect(h.asides).toEqual([RUN]);
      await h.engine.reconcileRun(RUN);
      expect(h.asides).toEqual([RUN, RUN]);
      expect(asideRun()).toMatchObject({ wake: false });
      expect(store.seatSession(SEAT)?.runId).toBeNull();
    });

    it("the seat's free after B merged (ended by the engine): the waiting run is woken", async () => {
      await setAside();
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes).toHaveLength(1));
      expect(asideRun()).toEqual({ worktree: WT, wake: true });
      h.wakeError = null;
      emit({ kind: "run-ended", seatId: SEAT, runId: "guido-1:b", endedBy: "engine" });
      await vi.waitFor(() => expect(h.wakes.length).toBeGreaterThan(1));
      await vi.waitFor(() => expect(asideRun()).toBeNull());
    });

    it("a stale wake flag on a run the loop cannot read is cleared", async () => {
      await setAside();
      store.upsertRun({ ...need(store.run(RUN)), ticket: null });
      store.setRunLoop(RUN, {
        ...loopOf(),
        hold: { kind: null, reason: null, ended: false, worktree: WT, wake: true },
      });
      await h.engine.reconcileRun(RUN);
      expect(asideRun()).toEqual({ worktree: WT, wake: false });
    });

    /** A second ticket the seat is building (no PR yet), between turns. */
    function building(id: string, issue: number, startedAt = START + MIN): void {
      store.upsertRun(
        run({
          id,
          startedAt,
          seq: 2,
          ticket: `${REPO}#${issue}`,
          branch: `feature/${issue}-new`,
          loop: { ...NEW_LOOP, phase: "working" },
        }),
      );
      seatIdle(id);
      store.setSeatSession({ ...need(store.seatSession(SEAT)), worktree: join(dir, `wt-${id}`) });
    }

    it("paused rework never displaces the only run with a pause exception", async () => {
      await setAside();
      const b = "guido-1:b";
      building(b, 8);
      const pause = pauseWithout(
        { seats: "all", reason: "Hold other work", at: clock, by: "operator" },
        SEAT,
        { runId: b, by: "FLIGHT", at: clock, reason: "Finish B only" },
      );
      writeCrewPause(store, pause, clock);
      reported(first().id, [finding("Important")]);
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(b);
      expect(h.asides).toEqual([RUN]);
      expect(store.seatSession(SEAT)?.runId).toBe(b);
      expect(store.run(b)?.loop?.hold?.worktree ?? null).toBeNull();
      expect(h.wakes).toEqual([]);
      expect(JSON.parse(store.getSetting("crew.paused") ?? "null")).toEqual(pause);
    });

    it("paused older rework does not block waking a younger run with a pause exception", async () => {
      await setAside();
      const b = "guido-1:b";
      building(b, 8);
      store.setRunLoop(b, {
        ...NEW_LOOP,
        phase: "working",
        hold: { kind: null, reason: null, ended: false, worktree: "/w/b", wake: true },
      });
      seatIdle(null);
      const pause = pauseWithout(
        { seats: "all", reason: "Hold other work", at: clock, by: "operator" },
        SEAT,
        { runId: b, by: "FLIGHT", at: clock, reason: "Finish B only" },
      );
      writeCrewPause(store, pause, clock);
      reported(first().id, [finding("Important")]);
      await h.engine.reconcileRun(RUN);
      await h.engine.reconcileRun(b);
      expect(h.wakes).toEqual([b]);
      expect(store.seatSession(SEAT)?.runId).toBe(b);
      expect(store.run(b)?.loop?.hold?.worktree ?? null).toBeNull();
      expect(asideRun()).not.toBeNull();
      expect(JSON.parse(store.getSetting("crew.paused") ?? "null")).toEqual(pause);
    });

    describe("a run stopped on someone else's call", () => {
      const WAIT_AT_LIMIT = { kind: "review", reason: "review limit", ended: false };
      /** A younger run of the seat with findings waiting, set aside in review. */
      const waitingB = "guido-1:b";

      /** A is in review on its seat, then stops at the review-round limit. */
      async function stoppedAtLimit(): Promise<void> {
        seatIdle(RUN);
        store.setSeatSession({ ...need(store.seatSession(SEAT)), worktree: WT });
        await toReview();
        // (the mock records a refused attempt too: only the park's counts)
        h.asides.length = 0;
        h.asideOn = true;
        store.upsertRun(
          run({
            id: waitingB,
            startedAt: START + MIN,
            seq: 3,
            ticket: `${REPO}#8`,
            loop: {
              ...NEW_LOOP,
              phase: "review",
              hold: { kind: null, reason: null, ended: false, worktree: "/w/b", wake: true },
            },
          }),
        );
        setLoop({ phase: "parked", hold: { ...WAIT_AT_LIMIT, worktree: null, wake: false } });
      }

      it("is set aside, and the seat works its other run on the next pass", async () => {
        await stoppedAtLimit();
        await h.engine.reconcileRun(RUN);
        expect(h.asides).toEqual([RUN]);
        expect(asideRun()).toEqual({ worktree: WT, wake: false });
        await vi.waitFor(() => expect(h.wakes).toEqual([waitingB]));
        // the wait is still on: A is not woken
        expect(loopOf().phase).toBe("parked");
      });

      it("rejoins its seat when the wait is settled", async () => {
        await stoppedAtLimit();
        await h.engine.reconcileRun(RUN);
        store.setRunLoop(waitingB, { ...NEW_LOOP, phase: "review" });
        store.setRunEnded(waitingB, clock, "ok", "engine");
        store.setSeatSession({ ...need(store.seatSession(SEAT)), runId: null });
        h.wakes.length = 0;
        expect(await operate(RUN, "CAPCOM", { kinds: ["review"] })).toBe(true);
        await vi.waitFor(() => expect(h.wakes).toEqual([RUN]));
        await vi.waitFor(() => expect(asideRun()).toBeNull());
        expect(store.seatSession(SEAT)?.runId).toBe(RUN);
      });
    });

    it("the ticket being built is not set aside while its turn runs", async () => {
      await setAside();
      const b = "guido-1:b";
      building(b, 7);
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      h.facts = { inTurn: true, resumedAt: clock, rateLimitedUntil: null };
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(asideRun()?.wake).toBe(true));
      await h.engine.reconcileRun(b);
      expect(h.asides).toEqual([RUN]);
      expect(store.seatSession(SEAT)?.runId).toBe(b);
    });

    it("a ticket waiting on the operator's answer leaves its seat for the next ticket, and returns once answered", async () => {
      h.asideOn = true;
      const b = "guido-1:b";
      building(b, 7);
      const id = store.addQuestion({ agentId: SEAT, runId: b, text: "Which provider?", at: clock });
      // asked, but FLIGHT has not passed it to the operator: the seat keeps the ticket
      await h.engine.reconcileRun(b);
      expect(h.asides).toEqual([]);
      // with the operator: the ticket is parked off the seat, which is offered the next ticket
      store.passQuestion(id, clock);
      await h.engine.reconcileRun(b);
      expect(h.asides).toEqual([b]);
      // the freed seat is offered its next ticket
      await vi.waitFor(() => expect(h.taken).toEqual([SEAT]));
      await vi.waitFor(() =>
        expect(store.run(b)?.loop?.hold).toMatchObject({
          worktree: expect.any(String),
          wake: false,
          ask: id,
        }),
      );
      await h.engine.reconcileRun(b);
      expect(h.wakes).toEqual([]);
      // answered: the ticket comes back
      store.answerQuestion(id, clock);
      await h.engine.reconcileRun(b);
      await vi.waitFor(() => expect(h.wakes).toEqual([b]));
      // one line carries the answer to the woken run, and it is not sent twice
      await vi.waitFor(() => expect(h.sent.map((m) => m.text)).toEqual([answeredLineText]));
      await h.engine.reconcileRun(b);
      await h.engine.reconcileRun(b);
      expect(h.sent.map((m) => m.text)).toEqual([answeredLineText]);
      expect(sentKeys()).toEqual([answerLineKey(b, id)]);
    });

    it("a question FLIGHT takes back wakes the run with no false answer line", async () => {
      h.asideOn = true;
      const b = "guido-1:b";
      building(b, 7);
      const id = store.addQuestion({ agentId: SEAT, runId: b, text: "Which provider?", at: clock });
      store.passQuestion(id, clock);
      await h.engine.reconcileRun(b);
      expect(h.asides).toEqual([b]);
      store.unpassQuestion(id);
      await h.engine.reconcileRun(b);
      await vi.waitFor(() => expect(h.wakes).toEqual([b]));
      await h.engine.reconcileRun(b);
      expect(h.sent).toEqual([]);
    });

    it("a review parked on the operator's question does not displace the ticket being built", async () => {
      await setAside();
      const id = store.addQuestion({
        agentId: SEAT,
        runId: RUN,
        text: "Which provider?",
        at: clock,
      });
      store.passQuestion(id, clock);
      setLoop({
        hold: { kind: null, reason: null, ended: false, worktree: WT, wake: false, ask: id },
      });
      const b = "guido-1:b";
      building(b, 7);
      reported(first().id, [finding("Important")]);
      for (const r of [RUN, b, RUN, b]) await h.engine.reconcileRun(r);
      // the findings wait for the answer: the seat keeps building b, and nothing is woken
      expect(h.asides).toEqual([RUN]);
      expect(h.wakes).toEqual([]);
      expect(store.run(b)?.loop?.hold?.worktree ?? null).toBeNull();
      // answered: the parked run is due back, and the findings follow it
      // (the seat is busy with b, so the wake is refused and the mark stays)
      h.wakeError = new SupervisorError(409, "GUIDO-1 already has a run");
      store.answerQuestion(id, clock);
      await h.engine.reconcileRun(RUN);
      expect(asideRun()?.wake).toBe(true);
    });

    it("two set-aside reworks come back oldest first", async () => {
      await setAside();
      const younger = "guido-1:younger";
      store.upsertRun(
        run({
          id: younger,
          startedAt: START + MIN,
          seq: 3,
          ticket: `${REPO}#8`,
          loop: {
            ...NEW_LOOP,
            phase: "review",
            hold: { kind: null, reason: null, ended: false, worktree: "/w/y", wake: true },
          },
        }),
      );
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes).toEqual([RUN]));
      expect(store.run(younger)?.loop?.hold?.wake).toBe(true);
    });

    it("an older run already done does not hold up a younger rework", async () => {
      await setAside();
      store.upsertRun(
        run({
          id: "guido-1:older",
          startedAt: START - MIN,
          seq: 0,
          ticket: `${REPO}#6`,
          loop: {
            ...NEW_LOOP,
            phase: "done",
            hold: { kind: null, reason: null, ended: false, worktree: "/w/older", wake: true },
          },
        }),
      );
      reported(first().id, [finding("Important")]);
      await vi.waitFor(() => expect(h.wakes).toEqual([RUN]));
    });
  });

  describe("a run set aside in CI", () => {
    /** PR open on the pushed sha, CI pending: off its seat. */
    async function inCi(): Promise<void> {
      h.asideOn = true;
      report();
      await h.engine.reconcileRun(RUN);
      setPr({ ci: "pending" });
      await h.engine.reconcileRun(RUN);
    }

    it("a CI failure on a run parked on the operator's question is not due back until it is answered", async () => {
      await inCi();
      const id = store.addQuestion({
        agentId: SEAT,
        runId: RUN,
        text: "Which provider?",
        at: clock,
      });
      store.passQuestion(id, clock);
      setLoop({
        hold: {
          kind: null,
          reason: null,
          ended: false,
          worktree: join(dir, "wt"),
          wake: false,
          ask: id,
        },
        ciFailedSha: SHA,
      });
      setPr({ ci: "failing" });
      expect(asideWakeDue(store, need(store.run(RUN)))).toBe(false);
      setLoop({
        hold: { kind: null, reason: null, ended: false, worktree: join(dir, "wt"), wake: false },
      });
      expect(asideWakeDue(store, need(store.run(RUN)))).toBe(true);
    });

    it("a seat whose PR is in CI takes other work while the run waits in one hold", async () => {
      await inCi();
      expect(h.asides).toEqual([RUN]);
      expect(loopOf().hold).toEqual({
        kind: null,
        reason: null,
        ended: false,
        worktree: join(dir, "wt"),
        wake: false,
      });
      await vi.waitFor(() => expect(h.taken).toContain(SEAT));
      expect(store.offSeatRuns().map((r) => r.id)).toContain(RUN);
    });

    it("a message to a run freed at CI starts it", async () => {
      await inCi();
      expect(h.asides).toEqual([RUN]);
      expect(loopOf().hold?.worktree).toBeTruthy();
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([]);
      const waiting = store.addComms({
        at: clock,
        from: "CAPCOM",
        to: SEAT,
        ticket: `${REPO}#7`,
        ref: `${REPO}#7`,
        text: "lint hangs in the fast-tier pytest step; look at the new test",
        label: "blocker",
        mentions: [],
      });
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([RUN]);
      // back on its seat, it is told to read the message (the line carries the inbox)
      await vi.waitFor(() => expect(sentKeys()).toContain(messageLineKey(RUN, need(waiting).id)));
    });

    it("an ordinary message from another seat about its ticket starts a run freed at CI", async () => {
      await inCi();
      clock += MIN;
      store.addComms({
        at: clock,
        from: "retro-cx",
        to: SEAT,
        ticket: `${REPO}#7`,
        ref: null,
        text: "Findings are in.",
        label: "none",
        mentions: [],
      });
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([RUN]);
    });

    it("a ticketless message sent to the run starts it; one sent to another run does not", async () => {
      await inCi();
      store.upsertRun(
        run({ id: "guido-1:other", startedAt: START - MIN, seq: 0, ticket: `${REPO}#6` }),
      );
      expect(store.run("guido-1:other")).not.toBeNull();
      clock += MIN;
      store.addComms({
        at: clock,
        from: "flight-1",
        to: SEAT,
        ticket: null,
        ref: null,
        text: "Not for this run.",
        label: "none",
        mentions: [],
        targetRunId: "guido-1:other",
      });
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([]);
      store.addComms({
        at: clock,
        from: "flight-1",
        to: SEAT,
        ticket: null,
        ref: null,
        text: "Check the hung step.",
        label: "none",
        mentions: [],
        targetRunId: RUN,
      });
      clock += MIN;
      await h.engine.reconcileRun(RUN);
      expect(h.wakes).toEqual([RUN]);
    });

    it("freed in CI: the seat takes its next ticket", async () => {
      await inCi();
      expect(h.asides).toEqual([RUN]);
      expect(loopOf().phase).toBe("ci");
      expect(loopOf().hold).toMatchObject({ worktree: join(dir, "wt"), wake: false });
      expect(store.seatSession(SEAT)?.runId).toBeNull();
      expect(loopTexts()).toContain(asideInCiEventText("GUIDO-1"));
      await vi.waitFor(() => expect(h.taken).toEqual([SEAT]));
    });

    it("the first CI failure is re-run: the seat is not held", async () => {
      await inCi();
      setPr({ ci: "failing" });
      await h.engine.reconcileRun(RUN);
      expect(loopOf().rerun?.sha).toBe(SHA);
      expect(loopOf().hold?.wake).toBe(false);
      expect(seatMayTake(store, SEAT)).toBe(true);
    });

    it("CI passes while set aside: in review, still set aside", async () => {
      await inCi();
      setPr({ ci: "passing" });
      await h.engine.reconcileRun(RUN);
      expect(loopOf().phase).toBe("review");
      expect(loopOf().hold?.wake).toBe(false);
      expect(h.wakes).toEqual([]);
    });

    it("a CI failure wakes the run first, then its excerpt goes", async () => {
      await inCi();
      // the first failure on a sha is re-run; the seat hears of the failure on a later poll
      setPr({ ci: "failing" });
      await h.engine.reconcileRun(RUN);
      clock += 1000;
      setPr({ ci: "failing" });
      await h.engine.reconcileRun(RUN);
      await vi.waitFor(() => expect(sentKeys()).toEqual([`ci:${RUN}:${SHA}`]));
      expect(h.wakes).toEqual([RUN]);
      expect(loopOf().hold?.worktree ?? null).toBeNull();
      expect(store.seatSession(SEAT)?.runId).toBe(RUN);
      expect(h.taken).toEqual([SEAT]);
    });
  });
});

it("1389 checks a bound choice again after waiting on the real engine run chain", async () => {
  const { withinBriefDispatch } = await import("../src/brief/dispatch-context.ts");
  setLoop({
    phase: "parked",
    hold: { kind: "ci", reason: "Fixture wait", ended: false, worktree: null, wake: false },
  });
  let sourceChanged = false;
  const result = withinBriefDispatch(
    () => {
      if (sourceChanged) throw new Error("Fixture decision source changed");
    },
    () => h.engine.onOperatorMessage(RUN),
  );
  sourceChanged = true;
  expect((await result).lifted).toBe(false);
  expect(loopOf()).toMatchObject({ phase: "parked", hold: { kind: "ci" } });
  expect(loopTexts()).not.toContain("resumed by CAPCOM");
});
it("1389 rechecks a bound source after asynchronous beforeLift without weakening ordinary resume", async () => {
  const { withinBriefDispatch } = await import("../src/brief/dispatch-context.ts");
  setLoop({
    phase: "parked",
    hold: { kind: "ci", reason: "Fixture wait", ended: false, worktree: null, wake: false },
  });
  let sourceChanged = false;
  const result = await withinBriefDispatch(
    () => {
      if (sourceChanged) throw new Error("Fixture decision source changed");
    },
    () =>
      h.engine.onOperatorMessage(RUN, "CAPCOM", {
        beforeLift: async () => {
          await Promise.resolve();
          sourceChanged = true;
          return true;
        },
      }),
  );
  expect(result.lifted).toBe(false);
  expect(loopOf().phase).toBe("parked");
  expect((await h.engine.onOperatorMessage(RUN)).lifted).toBe(true);
});

it.each(["controller", "uat"] as const)(
  "1389 preserves the %s hold if source changes after awaited send-back",
  async (kind) => {
    const { withinBriefDispatch } = await import("../src/brief/dispatch-context.ts");
    setLoop({
      phase: "parked",
      hold: {
        kind: kind === "controller" ? CONTROLLER_CHECK_PARK : UAT_PARK,
        reason: "Bound fixture hold",
        ended: false,
        worktree: null,
        wake: false,
      },
      ...(kind === "controller"
        ? { controllerCheck: { sha: SHA, from: "ci", pass: false } }
        : { uat: { sha: SHA, from: "ci", accepted: false } }),
    });
    h.sent.length = 0;
    let current = true;
    h.duringSend = () => {
      current = false;
    };
    const result = await withinBriefDispatch(
      () => {
        if (!current) throw new Error("Bound source changed after provider delivery");
      },
      () =>
        kind === "controller"
          ? h.engine.controllerCheck(RUN, "fail", SHA, "Fixture failure")
          : h.engine.uat(RUN, "send_back", SHA, "Fixture failure"),
    );
    expect(result.lifted).toBe(false);
    expect(h.sent).toHaveLength(1);
    expect(loopOf()).toMatchObject({
      phase: "parked",
      hold: { kind: kind === "controller" ? CONTROLLER_CHECK_PARK : UAT_PARK },
    });
    expect(store.comms(0).some((line) => line.text.includes("Fixture failure"))).toBe(false);
  },
);
describe("designFailedIn: the head's last design verdict", () => {
  const row = (id: number, sha: string, state: ReviewRow["state"] = "reported"): ReviewRow => ({
    id,
    authorRunId: "run",
    repoId: "mc",
    seatId: "retro-1",
    prNumber: 1,
    sha,
    epoch: 1,
    attempt: 1,
    round: id,
    state,
    runId: null,
    verdict: null,
    summary: null,
    blocking: 1,
    minor: 0,
    failure: null,
    createdAt: id,
    startedAt: null,
    endedAt: null,
  });
  const checks =
    (verdicts: Record<number, "pass" | "fail" | "n-a" | undefined>) =>
    (id: number): ReviewCheck[] => {
      const v = verdicts[id];
      return v === undefined ? [] : [{ check: "design", result: v }];
    };
  it("is a fail when the run's last design verdict failed", () => {
    expect(designFailedIn([row(1, "a")], checks({ 1: "fail" }))).toBe(true);
    expect(designFailedIn([row(1, "a")], checks({ 1: "pass" }))).toBe(false);
    expect(designFailedIn([], checks({}))).toBe(false);
  });

  it("counts the review carried from before a main merge", () => {
    // the carried review is on the old head; the merged head has none of its own yet
    expect(designFailedIn([row(1, "a")], checks({ 1: "fail" }))).toBe(true);
  });

  it("keeps a fail when a later review, on this head or after a rework, gives no verdict or n-a", () => {
    expect(designFailedIn([row(1, "a"), row(2, "a")], checks({ 1: "fail", 2: "n-a" }))).toBe(true);
    expect(designFailedIn([row(1, "a"), row(2, "b")], checks({ 1: "fail" }))).toBe(true);
  });

  it("clears when a later review passes the design, and ignores rows that never reported", () => {
    expect(designFailedIn([row(1, "a"), row(2, "b")], checks({ 1: "fail", 2: "pass" }))).toBe(
      false,
    );
    expect(
      designFailedIn([row(1, "a"), row(2, "b", "failed")], checks({ 1: "pass", 2: "fail" })),
    ).toBe(false);
  });

  const finding = (
    severity: "Critical" | "Important" | "Minor",
    category?: "evidence" | "correctness",
  ) => ({
    pos: 1,
    severity,
    file: "a.ts",
    line: 1,
    summary: "s",
    scenario: "s",
    fix: "f",
    ...(category === undefined ? {} : { category }),
  });
  const withFindings =
    (byReview: Record<number, ReturnType<typeof finding>[]>) =>
    (id: number): ReturnType<typeof finding>[] =>
      byReview[id] ?? [];

  it("does not count a fail whose blocking findings only ask for stored pictures", () => {
    expect(
      designFailedIn(
        [row(1, "a")],
        checks({ 1: "fail" }),
        withFindings({ 1: [finding("Important", "evidence"), finding("Minor", "correctness")] }),
      ),
    ).toBe(false);
  });

  it("still counts a fail when a blocking finding says the page looks wrong", () => {
    expect(
      designFailedIn(
        [row(1, "a")],
        checks({ 1: "fail" }),
        withFindings({
          1: [finding("Important", "evidence"), finding("Important", "correctness")],
        }),
      ),
    ).toBe(true);
    expect(designFailedIn([row(1, "a")], checks({ 1: "fail" }), withFindings({ 1: [] }))).toBe(
      true,
    );
  });

  it("keeps an earlier real fail when a later picture-only fail follows", () => {
    expect(
      designFailedIn(
        [row(1, "a"), row(2, "b")],
        checks({ 1: "fail", 2: "fail" }),
        withFindings({
          1: [finding("Important", "correctness")],
          2: [finding("Important", "evidence")],
        }),
      ),
    ).toBe(true);
  });
});

describe("a crew run in a second repo", () => {
  const SECOND = "ebull";

  beforeEach(async () => {
    // the shared setup built the run in the first repo: build it again in the second
    h.engine.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    REPO = SECOND;
    dir = mkdtempSync(join(tmpdir(), "mc-engine-"));
    store = new Store(join(dir, "mc.sqlite"));
    config = makeConfig();
    config.crew?.sessions[0]?.seats.push({
      id: RETRO,
      role: "RETRO",
      mode: "scratch",
      accountId: "claude-main",
      model: "opus",
      area: [],
    });
    store.replaceBoard(REPO, [item()]);
    store.upsertRun(run());
    seatIdle(RUN);
    h = harness();
    await h.engine.tick();
    h.moves.length = 0;
  });

  afterEach(() => {
    REPO = "mc";
  });

  it("sends the seat the numbered findings of a blocking review", async () => {
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    await h.engine.tick();
    store.setSeatTurnStarted(SEAT, clock);
    clock += MIN;
    const id = defined(store.reviewsOfRun(RUN)[0]).id;
    const reviewRun = defined(store.review(id)?.runId);
    expect(
      store.recordFindings(id, reviewRun, {
        verdict: { spec: "pass", quality: "fail" },
        summary: "broken",
        findings: [
          {
            severity: "Important",
            file: "apps/a.ts",
            line: 3,
            summary: "a Important thing",
            scenario: "it breaks",
            fix: "change it",
          },
        ],
        at: clock,
      }),
    ).toBe(true);
    for (const l of h.listeners) l({ kind: "findings", seatId: RETRO, runId: reviewRun });
    for (const l of h.listeners) l({ kind: "idle", seatId: SEAT, runId: RUN, resumed: false });
    await h.engine.reconcileRun(RUN);
    expect(h.sent[0]?.key).toBe(`fix:${RUN}:0:${id}`);
    expect(h.sent[0]?.text).toContain("1. [Important] apps/a.ts:3 — a Important thing");
  });

  it("wakes a run set aside and sends its seat the findings", async () => {
    h.asideOn = true;
    seatIdle(RUN);
    store.setSeatSession({ ...defined(store.seatSession(SEAT)), worktree: join("/", "wt-aside") });
    report();
    await h.engine.reconcileRun(RUN);
    setPr({ ci: "passing" });
    await h.engine.reconcileRun(RUN);
    await vi.waitFor(() => expect(h.asides).toEqual([RUN]));
    const id = defined(store.reviewsOfRun(RUN)[0]).id;
    const reviewRun = defined(store.review(id)?.runId);
    expect(
      store.recordFindings(id, reviewRun, {
        verdict: { spec: "pass", quality: "fail" },
        summary: "broken",
        findings: [
          {
            severity: "Important",
            file: "apps/a.ts",
            line: 3,
            summary: "a Important thing",
            scenario: "it breaks",
            fix: "change it",
          },
        ],
        at: clock,
      }),
    ).toBe(true);
    for (const l of h.listeners) l({ kind: "findings", seatId: RETRO, runId: reviewRun });
    await vi.waitFor(() => expect(h.sent[0]?.key).toBe(`fix:${RUN}:0:${id}`));
    expect(h.wakes).toEqual([RUN]);
    expect(h.sent[0]?.text).toContain("1. [Important] apps/a.ts:3 — a Important thing");
  });
});
