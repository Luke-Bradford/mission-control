/**
 * The crew supervisor: owns the seats' sessions (spec §5, Agent runtime). It starts a run (a
 * checkout in Mission Control's own clone, then one long-lived `claude -p`), routes Send,
 * Interrupt-and-send and Stop, tracks each seat's state from the session's events, and folds the
 * run's transcript into its `runs` row exactly as the loop collectors do.
 *
 * Every action here is an outward one taken on the operator's click (§4.3); nothing starts a seat on its
 * own. Only one process may run crew: `start()` takes `<crew.worktrees>/.mc-crew.lock`, and a
 * server that cannot (or runs with `enabled: false`) answers every action with a 409.
 *
 * Each seat's `claude` runs under a keeper (`keeper.ts`), a detached process that outlives the hub.
 * On hub shutdown (`stopAll`) the hub only lets go of the keepers' sockets: seats keep working, their
 * runs stay active, and the next start attaches to each keeper and replays the lines it missed
 * (`reattach`). A run whose keeper is gone (a reboot) is resumed with `--resume`; one whose CLI
 * exited meanwhile is recorded as ended; one whose keeper speaks another version is ended, then
 * resumed, so two CLIs never run one session.
 *
 * Each process gets the mc tools (`--mcp-config`) and the guard hook, both keyed to a per-run token
 * issued at its spawn (a resume gets a new one; a hub restart first restores each active run's token and test-lock holds (`restoreRuns`), which an attached run keeps and `start()` drops for every run it does not reattach). The token lives in hub memory and in two 0600
 * files in `{DB dir}/crew/`, which only the hub and the hook (outside the sandbox) read; argv, env
 * and settings carry the files' paths only. When the process exits, for any reason, the token is
 * revoked, the run's test-lock hold freed and both files removed.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  AWAY_QUOTA_REFUSED,
  adviceStepOf,
  auditStartRefusedText,
  BLOCKING_SEVERITIES,
  type BoardItem,
  CANNOT_START,
  CMUX_NEEDS_INPUT_TEXT,
  CODEX_COMMAND,
  CODEX_SEAT_TOKEN_ENV,
  CODEX_SHELL,
  COMMS_MC,
  type ContextUsage,
  CREW_CLI_ENV,
  CREW_DISABLED,
  CREW_GIT_ENV,
  CREW_PNPM_ENV,
  CREW_PNPM_NO_INSTALL_ENV,
  type CrewCliInput,
  type CrewVendor,
  carriedFrom,
  clockHm,
  compactUtc,
  conflictKey,
  conflictText,
  crewCliArgs,
  crewMcpConfig,
  crewProfileOf,
  DEFAULT_CREW_NODE,
  DEFAULT_PROFILES,
  doneWhenItems,
  eligibleToStart,
  errorText as errText,
  type FreshWhy,
  flightShellBreakerWrite,
  flightShellWrite,
  freshEventText,
  GUARD_CHECK_PATH,
  GUARD_HOOK_TIMEOUT_S,
  grantRefusedText,
  grantUngrantableText,
  guardHookCommand,
  HUB_DEFAULT_REASON,
  HUD_STATE_LABEL,
  hasPlanSection,
  inferTicket,
  isHandoverKey,
  isObj,
  isResumeLineKey,
  LOOPBACK_HOST,
  type LoopKind,
  loopOf,
  loopPlanSizes,
  loopStepSetting,
  loopStepSettingRefusedText,
  MC_TMP_DIR_NAME,
  MC_TOOLS_NOT_LOADED,
  MCP_PATH,
  type McToolName,
  type ModelAdvice,
  mainConflictText,
  mergedMainText,
  modeOfSeat,
  NOT_ASIDE,
  notAuditSeatText,
  notOnBoardText,
  notReviewSeatText,
  notWatchSeatText,
  PNPM_STORE_ENV,
  type Profile,
  type ProfileOverride,
  pathGrantProblem,
  pathsNeedingGrant,
  RATE_LIMIT_PARK_PREFIX,
  RELAY_ATTACH_STUCK_MS,
  REVIEW_FULL_MODEL,
  REVIEW_NOT_WANTED,
  type RepoId,
  type RepoRules,
  ROLE_PROMPT_DIR,
  type Run,
  type RunLoop,
  type RunPlan,
  rejoinSeat,
  retiringText,
  reviewDepth,
  reworkFirstText,
  runNotesText,
  SEAT_CONTEXT_ROTATE_TOKENS,
  SEAT_FRESH_MAX,
  SEAT_FRESH_WINDOW_MS,
  type SeatCommands,
  type SeatSessionRow,
  type SeatState,
  START_NO_RULES,
  STDERR_TEXT_MAX,
  STOP_GRACE_MS,
  sandboxReadDenies,
  scratchName,
  scratchStartRefusedText,
  seatBusyText,
  seatCallSign,
  seatDef,
  seatFreshKey,
  seatInstructionBlock,
  signedOffQaPlan,
  type TicketView,
  TOOL_OUTPUT_DIR,
  TRIM_HOOK_TIMEOUT_S,
  ticketControllerCheck,
  ticketHasRunText,
  ticketInReviewText,
  ticketPathGrants,
  trimHookCommand,
  watchCheckoutName,
  watchStartRefusedText,
} from "@mc/core";
import { accountBindingProblem, codexProfile } from "../accounts/bindings.ts";
import { activeAway } from "../away.ts";
import { boundBriefGuard, boundBriefIdentity } from "../brief/dispatch-context.ts";
import type { ChangeBus } from "../bus.ts";
import type { CliHold } from "../cli/update.ts";
import { CLAUDE_COMMAND, probeClaudeVersion } from "../cli/version.ts";
import { applyFacts, type FoldState, foldPath, persistDigest } from "../collectors/common.ts";
import { pausedSeat } from "../config/crew-pause.ts";
import { chooseRunProfile, type ProfilesError, profileHash } from "../config/profiles.ts";
import {
  agentIds,
  applySeatAccount,
  type CcConfig,
  type CrewSeatConfig,
  type CrewSessionConfig,
  crewOwnFolders,
  DEFAULT_TEST_WORKERS,
  defaultSeatCommands,
  fullSuiteProblem,
  gitCommonDir,
  isInside,
  ownsHubFiles,
  realish,
  seatModelProblem,
  seatUnavailable,
} from "../config.ts";
import { offSeatHold, wakeDueAsideRun } from "../engine/aside.ts";
import { accountAtStop, awayQuotaReserve, awayQuotaUnknown } from "../engine/queue.ts";
import { RepoRulesError } from "../engine/rules.ts";
import { flightFloor, flightShellContext } from "../flight/floor.ts";
import { noteFlightWrite } from "../flight/runaway.ts";
import { flightSeat } from "../flight/seat.ts";
import { recordSeatCall } from "../flight/signals.ts";
import type { CheckRecorder } from "../guard/check-runs.ts";
import { HOOK_ENTRY } from "../guard/hook.ts";
import type { TestLock } from "../guard/lock.ts";
import { TRIM_ENTRY } from "../guard/trim.ts";
import { parseJson, rethrowJson } from "../json.ts";
import { assertScratchStorage } from "../mcp/restore.ts";
import type { RunTokens } from "../mcp/tokens.ts";
import { issueOf } from "../mcp/tools.ts";
import { stageReviewMockups } from "../plans/assets.ts";
import type { ReviewEvidenceDeps } from "../pr-evidence/capture.ts";
import { stageReviewEvidence } from "../pr-evidence/review.ts";
import type { ReviewPreviews } from "../preview/review.ts";
import { closedReader, waitReader } from "../queue/dependencies.ts";
import { cleanText } from "../repo/clean.ts";
import {
  approvedPaths,
  claimApprovals,
  runPathGrants,
  setRunPathGrants,
} from "../repo/path-grants.ts";
import { type ExternalReviewSubject, isExternalReview } from "../review/external.ts";
import { openOlderFindings } from "../review/older-findings.ts";
import { SHUTDOWN_TIMEOUT_MS } from "../shutdown.ts";
import {
  CREW_CODEX_DIR,
  CREW_KEEPER_DIR,
  CREW_PR_BODY_FILE,
  CREW_SKILLS_DIR,
  crewCodexDir,
  crewDir,
  crewKeeperDir,
  crewMcpPath,
  crewPromptPath,
  crewSkillsDir,
  crewTokenPath,
  crewTranscriptPath,
} from "../store/crew-paths.ts";
import { ACTIVE_SEAT_STATES, type KeeperCursor, type Store } from "../store.ts";
import { paceStartCheck } from "../telemetry/pace.ts";
import {
  mergeSections,
  type PromptPiece,
  promptSections,
  textBytes,
  ticketPiece,
} from "../telemetry/prompt-cost.ts";
import { sleep } from "../util.ts";
import {
  AGENTS_MD_HEADING,
  auditBrief,
  BRIEF_DECISIONS_MAX,
  CLAUDE_MD_HEADING,
  cutNoteText,
  freshBrief,
  type RepoDocs,
  repoReferenceIndex,
  reviewBrief,
  rolePrompt,
  ticketBrief,
  transferBrief,
  watchBrief,
  withoutHubConfig,
} from "./brief.ts";
import {
  branchWorktree,
  cloneGitDir,
  existingCheckout,
  existingDetached,
  existingFlightCheckout,
  existingReadOnlyCheckout,
  existingScratch,
  installAfterSync,
  prepareCheckout,
  prepareDetachedCheckout,
  preparePlanCheckout,
  prepareReadOnlyCheckout,
  prepareScratch,
  prepareSharedPnpmStore,
  type RepoPeer,
  reinstallTrimmed,
  removeCheckout,
  sharedPnpmStoreDir,
  sweepPnpmStores,
  syncReusedWorktree,
  writeReviewInputs,
} from "./checkouts.ts";
import {
  CLI_CHECK_TIMEOUT_MS,
  type CliCheckResult,
  cliCheckCheckoutName,
  cliCheckRunKey,
  judgeCliCheck,
  writeCliCheckTask,
} from "./cli-check.ts";
import { type Cmux, CmuxError, type CmuxOptions, createCmux } from "./cmux.ts";
import type { CmuxSeatAppLayout } from "./cmux-seat-workspaces.ts";
import { cmuxSeatWorkspaceKey, reconcileCmuxSeatWorkspaces } from "./cmux-seat-workspaces.ts";
import {
  answerCmuxDialog,
  attachCmuxSession,
  CMUX_DIALOG_NOT_WAITING,
  CMUX_DIALOG_REPORT_MS,
  CMUX_NOT_ANSWERING,
  CMUX_RESTORED_WITHOUT_SETTINGS,
  CMUX_STOPPED_BY_HUB,
  CMUX_WORKSPACE_PREFIX,
  type CmuxDialog,
  type CmuxSaved,
  claudeConfigDir,
  claudeShownOnScreen,
  claudeTranscript,
  cmuxDialogReason,
  cmuxHubStopKey,
  cmuxKeeperKey,
  cmuxSourceKey,
  cmuxWorkspaceKey,
  type HubStop,
  launchedClaudeIn,
  startCmuxSession,
  stopSeatClaude,
  withKeeperFallback,
} from "./cmux-session.ts";
import { createCodexApprover } from "./codex-approval.ts";
import { codexCmuxViewKey, endCodexCmuxView, startCodexCmuxView } from "./codex-cmux-view.ts";
import { codexSeatConfig } from "./codex-floor.ts";
import { attachCodexSession, CODEX_OUTBOX_FILE, startCodexSession } from "./codex-session.ts";
import { probeCodexVersion } from "./codex-version.ts";
import { assertSeatGitConfig, assertSeatGitVersion, crewGit, SeatGitError } from "./git.ts";
import { runSeatGrants } from "./grants.ts";
import {
  type DeliveryEnvelope,
  DirectionContextError,
  directionKey,
  instructionEnvelope,
  needsDirectionContext,
  readDirectionContext,
} from "./instruction-context.ts";
import {
  CODEX_DELIVERY,
  endKeeper,
  KEEPER_ENTRY,
  KEEPER_PID_FILE,
  type KeeperHello,
  keeperAlive,
  pidAlive,
  processInfo,
  readKeeperExit,
  readPidFile,
} from "./keeper.ts";
import { recordNoReport } from "./no-report.ts";
import { nodeFirstPath, ZSH_NODE_FIRST_DIR, zprofileNodeFirst } from "./node-first.ts";
import {
  attachSession,
  type CrewSession,
  endsAtResult,
  type KeeperSession,
  SessionControlError,
  type SessionEvent,
  startSession,
} from "./session.ts";
import {
  copySkillsToCodexHome,
  readRepoDocsAndSkills,
  sharedSkillsFor,
  writeSkillPlugin,
} from "./skills.ts";
import { seatToolchainDirs } from "./toolchain.ts";

/** Short spelling for Claude's 44-byte temp-path budget, including its claude-<uid> suffix. */
export function crewTempRoot(dbPath: string, runId: string, uid: number): string {
  const key = createHash("sha256").update(`${dbPath}:${runId}`).digest("hex").slice(0, 12);
  return `/tmp/m${uid.toString(36)}/${key}`;
}

/** The least a session is given when the run's budget is spent: it stops at once, and the hub parks the run. */
const MIN_SESSION_BUDGET_USD = 0.01;

/** In `crew.worktrees`; holds the pid of the one process that runs crew. */
export const CREW_LOCK_FILE = ".mc-crew.lock";
const RUN_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A running seat's transcript is folded at most this often while it writes. */
export const CREW_FOLD_EVERY_MS = 1000;
const NO_BRANCH_YET = "(none yet: a detached copy of origin's default branch)";
/** The only variables a crew process inherits from the hub (no tokens, no `ANTHROPIC_*`). */
const CREW_ENV_KEYS = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "SHELL",
  "TERM",
] as const;
const STDERR_RECENT_MS = 10_000;
const LOCK_REUSE_MARGIN_MS = 60_000;
const LAST_TURN_ERROR = "last turn ended in an error";
const SHUTTING_DOWN = "the server is shutting down";
const RESUMED = "resumed after a restart; send a message to continue";
const RESUME_FAILED = "could not resume the session";
/** A start refused because a Claude in the seat's own workspace would not stop. */
/** A seat's Claude that outlived its run's folder: its run, pid and start time. */
const keeperStreakKey = (seatId: string) => `cmux.keeperStreak:${seatId}`;
const seatClaudeKey = (seatId: string) => `cmux.seatClaude:${seatId}`;
/**
 * A process command that runs Claude: the executable is `claude`, or `node` runs the package's
 * script. A `claude` only in an argument (grep, npm view) is another program.
 */
const CLAUDE_PROCESS =
  /^(?:\S*\/)?claude(?:\s|$)|^(?:\S*\/)?node\s+(?:--?\S+\s+)*\S*\/@anthropic-ai\/claude-code\/\S+(?:\s|$)/;
/** `node <script>` where the script is a `claude` bin link: its real path says whose it is. */
const CLAUDE_NODE_BIN = /^(?:\S*\/)?node\s+(?:--?\S+\s+)*(\S*\/claude)(?:\s|$)/;
export const SEAT_WORKSPACE_BUSY = "a Claude still runs in the seat's workspace and would not stop";
/** How long `stopAll` waits for a Stop's `close` line to reach its keeper's socket. */
const CLOSE_SENT_WAIT_MS = 1000;
/** A seat start slower than this, or one that stalls the event loop for LOOP_STALL_MS, is logged with its steps. */
const START_SLOW_MS = 5000;
/** How long a run is remembered as having listed its `mc` tools. */
const MCP_LISTED_KEEP_MS = 10 * 60_000;
const LOOP_STALL_MS = 1000;
const RESUME_MODE_CHANGED = "could not resume: the seat's mode changed";
/**
 * A resumed process that exits this soon after its spawn failed to resume. The real CLI prints
 * nothing until its first user line, so an early exit is the only early sign.
 */
export const RESUME_WINDOW_MS = 5000;
/** A Claude that exits this soon after both its run's report and push has finished, not crashed. */
export const REPORTED_EXIT_WINDOW_MS = 10 * 60_000;
/** A run's token and MCP files, and the temp names they are written under, in `{DB dir}/crew/`. */
const RUN_SECRET_FILE = /\.(token|mcp\.json)(\.tmp-[0-9a-f-]+)?$/;

/**
 * What a seat of session `sessionId` may not read beyond the credential folders and the data dir,
 * deduped, in order: the hub's checkout, every loop's worktree, state dir and logs dir, every
 * other crew session's checkout and worktree folder (`<crew.worktrees>/<id>`), then `crew.deny_read`. The hub's checkout and each loop's
 * worktree are followed by their git common dir, which lies elsewhere when they are linked
 * worktrees (a loop's worktree of `~/code/shop-app`). A loop's common dir that is `<repo>/.git` is
 * followed by `<repo>` itself, the repo's main working tree (`~/code/shop-app`), unless that folder is
 * or holds one the seat needs (`crewOwnFolders`). Each by its real path (a folder that doesn't
 * exist yet by its deepest existing ancestor's), since the sandbox matches real paths. `extra`
 * (a review seat's session-mates' worktrees) comes last.
 */
export function seatDenyRead(
  config: CcConfig,
  hubRoot: string,
  sessionId: string,
  extra: readonly string[] = [],
): string[] {
  const own = config.crew ? crewOwnFolders(config.crew) : [];
  const withGitDir = (dir: string, mainTree: boolean) => {
    const common = gitCommonDir(dir);
    if (common === null) return [dir];
    const repo = dirname(common);
    const denyRepo =
      mainTree && basename(common) === ".git" && ownFolderIn(own, repo) === undefined;
    return denyRepo ? [dir, common, repo] : [dir, common];
  };
  const paths = [
    ...withGitDir(hubRoot, false),
    ...config.loops.flatMap((l) => [
      ...withGitDir(l.worktree, true),
      l.stateDir,
      ...(l.logsDir ? [l.logsDir] : []),
    ]),
    ...(config.crew?.sessions ?? [])
      .filter((x) => x.id !== sessionId)
      .flatMap((x) => [x.checkout, ...(config.crew ? [join(config.crew.worktrees, x.id)] : [])]),
    ...(config.crew?.denyRead ?? []),
    ...extra,
  ];
  return [...new Set(paths.map(realish))];
}

/** The first of the crew's own folders that `repo` is or holds, if any. */
function ownFolderIn(own: readonly string[], repo: string): string | undefined {
  return own.find((f) => isInside(f, repo));
}

/**
 * The loops whose repo's main working tree `seatDenyRead` leaves readable because it holds one of
 * the crew's own folders, with that folder.
 */
export function keptLoopRepos(
  config: CcConfig,
): { loopId: string; repo: string; folder: string }[] {
  if (!config.crew) return [];
  const own = crewOwnFolders(config.crew);
  return config.loops.flatMap((l) => {
    const common = gitCommonDir(l.worktree);
    if (common === null || basename(common) !== ".git") return [];
    const repo = realish(dirname(common));
    const folder = ownFolderIn(own, repo);
    return folder === undefined ? [] : [{ loopId: l.id, repo, folder }];
  });
}

/** The folders whose git repository a crew clone must not share: the hub's checkout and each loop's worktree. */
export function clonePeers(config: CcConfig, hubRoot: string): RepoPeer[] {
  return [
    { label: "the hub's checkout", dir: hubRoot },
    ...config.loops.map((l) => ({ label: `loop ${l.id} worktree`, dir: l.worktree })),
  ];
}

/**
 * Writes one of a run's private files atomically: a temp name created at 0600 (never an existing
 * file), then renamed into place, so a reader never sees it partly written or more open.
 */
function writePrivate(path: string, text: string): void {
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the start's own failure is the one to report
    }
    throw e;
  }
}

/**
 * Makes `path` a private directory (0700) of the server's own, or refuses it. A folder that is
 * already a real directory owned by `uid` but more open (a `.mc-tmp` something else in the
 * worktree made with the default umask, #2443) is set to 0700. A symlink, a non-directory or
 * another owner's folder is refused. The folder is opened without following a link and changed
 * through that handle, so a swap after the check cannot redirect the chmod.
 */
export function ensurePrivateDir(path: string, uid = process.getuid?.()): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const refuse = () => new Error("crew temp root must be a private directory owned by the server");
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw refuse();
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory() || st.uid !== uid) throw refuse();
    if ((st.mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

/** Keep Codex's worktree-local temp files out of its own `git status`, once per checkout. */
function addMcTmpExclude(gitCommonDir: string): void {
  const path = join(gitCommonDir, "info", "exclude");
  const line = `${MC_TMP_DIR_NAME}/`;
  mkdirSync(dirname(path), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (existing.split("\n").includes(line)) return;
  appendFileSync(path, `${existing === "" || existing.endsWith("\n") ? "" : "\n"}${line}\n`, {
    mode: 0o600,
  });
}

/** What a crew action that failed unexpectedly says to a caller: no path, no git text. */
export const CREW_ACTION_FAILED = "crew action failed";

/** A refused action, with the HTTP status a route answers it with. */
export class SupervisorError extends Error {
  readonly status: number;
  readonly deadSession: boolean;
  constructor(
    status: number,
    message: string,
    options?: { cause?: unknown; deadSession?: boolean },
  ) {
    super(message, options);
    this.name = "SupervisorError";
    this.status = status;
    this.deadSession = options?.deadSession === true;
  }
}

export interface SupervisorDeps {
  config: CcConfig;
  store: Store;
  bus: ChangeBus;
  /** The DB path: transcripts and prompt files live in `{its dir}/crew/`. */
  dbPath: string;
  /** The hub's own secrets, to redact from a recorded Codex refusal. */
  knownSecrets?: () => Promise<readonly string[]>;
  /** A repo's board rules (read at origin/HEAD); an error refuses every start in the repo. */
  rules: (repoId: RepoId) => Promise<RepoRules | RepoRulesError>;
  /** The hub's own `gh` login; null when it could not be read, so any assigned card is another's. */
  login: () => string | null;
  /** The template profiles, read from user config on each call; default `DEFAULT_PROFILES`. */
  profiles?: () => readonly Profile[] | ProfilesError;
  /** A web PR's stored screenshot pairs, which a review of a head that has them reads in its copy, and the pages the capture finds for a head. */
  evidence?: ReviewEvidenceDeps;
  now?: () => number;
  /** Process identity lookup for lock reuse; defaults to processInfo. */
  processStart?: (pid: number) => { startedAt: number; command: string } | null;
  /** Default `"claude"`; tests pass `process.execPath` and the fake CLI in `commandArgs`. */
  command?: string;
  /** Put before the CLI's own arguments. */
  commandArgs?: string[];
  /**
   * The `cmux` command: set, every Claude seat's run is a cmux workspace the operator can see, type
   * into and clear (no keeper). Unset, a Claude run is still a keeper-held `claude -p` (tests).
   */
  cmuxCommand?: string[];
  /** How often a cmux run is polled, and how long it may take to show Claude (default 1 s, 60 s). */
  cmuxPollMs?: number;
  cmuxStartWaitMs?: number;
  /** How long Claude in a seat's own workspace has to quit at `/exit` before it is signalled (default 5 s). */
  cmuxExitGraceMs?: number;
  /** How long a started run's own Claude has to show in cmux or its transcript (default 60 s). */
  cmuxAnswerWaitMs?: number;
  /** How long cmux's `running` record over Claude's idle prompt waits to be taken as a turn ended (default 30 s). */
  cmuxStaleRunningMs?: number;
  /**
   * When this hub process started (default: from process.uptime). A Claude started before it was
   * launched by an earlier hub, so a saved pid with no start time may be trusted with its own.
   */
  hubStartedAt?: number;
  /** How long after a typed line's Enter its prompt is read again (default 3 s). */
  cmuxSubmitCheckMs?: number;
  /** How long `message` waits for a cmux prompt to take its line (default MESSAGE_TYPED_WAIT_MS). */
  messageTypedWaitMs?: number;
  /** How long a cmux dialog stays open before FLIGHT is called about it (default 20 s). */
  cmuxDialogReportMs?: number;
  /** How long an `mc` server may stay pending before its run counts as without tools (default 60 s). */
  mcpPendingMs?: number;
  /** How cmux is started when it is not running (tests give a stand-in and a short wait). */
  cmuxOptions?: CmuxOptions;
  /** The browser surface shown in the Mission Control group anchor. */
  hubUrl?: string;
  /** Live app panes and addresses, read inside cmux reconciliation's serialized tail. */
  appLayout?: () => Readonly<Record<string, CmuxSeatAppLayout>>;
  /** Default "codex"; its version and app-server are run through the same binary. */
  codexCommand?: string;
  /** Defaults to ~/.codex/auth.json; tests supply an isolated fake login. */
  codexAuthPath?: string;
  superuserTools?: readonly McToolName[];
  /** FLIGHT alone inherits controller credentials; kept out of keeper specs and transcripts. */
  flightEnvironment?: () => Promise<Record<string, string>>;
  /** The AUDIT seat's pack of the crew's record, as one JSON line (`audit/pack.ts`). */
  auditPack?: (seatId: string) => string | Promise<string>;
  fetchTicket: (repo: CcConfig["repos"][number], n: number) => Promise<TicketView | null>;
  /** The card as GitHub has it now. A start uses it when the cached board lacks the card (not yet polled). */
  readCard?: (repoId: string, n: number) => Promise<BoardItem | null>;
  /** Fresh same-repository/default-branch provenance, only for a non-crew review subject. */
  externalReviewSubject?: (
    repo: CcConfig["repos"][number],
    review: import("@mc/core").ReviewRow,
  ) => Promise<ExternalReviewSubject | null>;
  /** Assigns the hub's own login to the issue, when a run starts on it (any repo, `merge` or `draft`). */
  claim?: (repo: CcConfig["repos"][number], n: number) => Promise<void>;
  /** false: `MC_NO_CREW=1`, or no `crew` config. */
  enabled: boolean;
  /** Per-run tokens for `/mcp` and the guard: issued at each spawn, revoked at its exit. */
  tokens: RunTokens;
  /** The test lock: a run's hold goes when its call's tool_result comes, its turn ends or it exits. */
  lock: TestLock;
  /** Records the configured checks a seat's shell calls run; absent: none. */
  checks?: CheckRecorder;
  /** The hub's port on loopback: the seats' MCP and guard URLs. */
  hubPort: number;
  /** The hub's own checkout: the roles and the guard hook's entry (`HOOK_ENTRY`). */
  hubRoot: string;
  /** Default `{hub root}/roles`. */
  rolesDir?: string;
  /** Where a failure no caller sees goes (a fold that cannot write). Default: stderr. */
  log?: (msg: string) => void;
  /**
   * While it holds, no run starts or resumes (the CLI failed its smoke test); runs going are left
   * alone if their binding and sandbox policy are safe; held resumes are tried on release.
   */
  cliHold?: CliHold;
  /** The `claude` CLI's version, recorded on each run that starts. Default: `claude --version`, cached. */
  cliVersion?: () => Promise<string | null>;
  /** A build seat's context past this at a turn's end gets a fresh session. Default SEAT_CONTEXT_ROTATE_TOKENS; tests lower it. */
  seatContextRotateTokens?: number;
  /** Default RESUME_WINDOW_MS. */
  resumeWindowMs?: number;
  /** Default CLI_CHECK_TIMEOUT_MS; tests shorten it. */
  cliCheckTimeoutMs?: number;
  /** Tests shorten the session's timeouts. */
  controlTimeoutMs?: number;
  stopGraceMs?: number;
  /** Bounded Comms context appended to each user line that starts a seat turn. */
  inbox?: (seatId: string, runId: string) => InboxContext;
  /** Opens a preview of a web PR's head for its review run and closes it when the run ends. */
  reviewPreviews?: ReviewPreviews;
}

export interface InboxContext {
  text: string;
  messageIds: readonly string[];
}

/** Who ended a run. */
export type EndedBy = NonNullable<Run["endedBy"]>;

/**
 * What the supervisor tells its listeners. `idle`: a seat with an active run left a turn, or was
 * resumed. `run-ended`: after the store has the end, from every end path. `evidence`: the seat
 * reported through `mc report_evidence`. `seat-free`: after exit cleanup releases the process.
 */
export type SupervisorEvent =
  | { kind: "idle"; seatId: string; runId: string; resumed: boolean }
  | { kind: "seat-free"; seatId: string; runId: string }
  | { kind: "run-ended"; seatId: string; runId: string; endedBy: EndedBy }
  | { kind: "evidence"; seatId: string; runId: string }
  | { kind: "findings"; seatId: string; runId: string };

/** What `send` did with a keyed line. */
export type SendResult = "sent" | "busy" | "no-session" | "dup" | "gone";
/** Whether the seat took a message (`Supervisor.message`) or its prompt has yet to. */
export type MessageOutcome = "delivered" | "queued";
/** How long a message waits for a cmux seat's prompt to take it before it is answered "queued". */
export const MESSAGE_TYPED_WAIT_MS = 10_000;

/** What the snapshot reads of a seat's process. */
/** What `recoverRelay` put right: the seat row's run, an unfinished attach, or a stale open turn. */
export type RelayRecovery = "owner" | "attach" | "turn";

export interface SeatFacts {
  inTurn: boolean;
  /** `Date.now()` at the resume that spawned the process; null for a fresh start. */
  resumedAt: number | null;
  /** When the rate limit that parked the seat lifts (ms); null once a line has been written. */
  rateLimitedUntil: number | null;
}

export type AccountTransferResult =
  | { outcome: "resumed" | "fresh" }
  | { outcome: "refused"; reason: string };

interface AccountTransfer {
  source: string;
  target: string;
  pending: boolean;
  continuationId?: string;
  supersededContinuationIds?: string[];
  handoffId?: string;
  handoffSessionId?: string;
  queued?: [string, string][];
}

/** A second `mc` load failure on one ticket within this window is the restart's, not a new first. */
const MCP_PENDING_MS = 60_000;
const MCP_LOAD_RETRY_WINDOW_MS = 10 * 60_000;

export interface StartRunOptions {
  loop?: RunLoop;
  override?: ProfileOverride;
  flight?: boolean;
  operator?: boolean;
  /** The slow pace holds this start even though `operator` is set (FLIGHT calling the operator route). */
  holdPace?: boolean;
  /** Internal synchronous hook after the actual run exists, immediately before its pause gate. */
  beforeLaunch?: (run: Run) => void;
}

export interface Supervisor {
  /** Creates and reconciles the durable cmux group and configured-seat workspaces. */
  reconcileCmuxWorkspaces?(): Promise<void>;
  /** Excludes process launches and recovery until account config is committed. */
  withAccountUpdate<T>(fn: () => Promise<T>): Promise<T>;
  transferAccount(seatId: string, accountId: string): Promise<AccountTransferResult>;
  /** Calls `fn` for each event from now on; returns the unsubscribe. A throwing `fn` is logged. */
  on(fn: (e: SupervisorEvent) => void): () => void;
  /** Tells listeners a seat's run got evidence (`mc report_evidence` calls this after recording). */
  emitEvidence(seatId: string, runId: string): void;
  /** Tells listeners a review run reported its findings (`mc report_findings` calls this). */
  emitFindings(seatId: string, runId: string): void;
  /**
   * Writes the hub's keyed line to the seat, only between turns. `gone`: the run ended or is not
   * its seat's current run; `no-session`: the CLI is gone; `busy`: a start, resume, turn or end is
   * on, or this server does not run crew (disabled, or without the crew lock). Neither claims
   * the key. `dup`: the key was used.
   * Allowed while the seat is rate-limited. Never answers questions.
   */
  send(
    runId: string,
    key: string,
    text: string,
    cost?: { wake: number; pieces: readonly PromptPiece[] },
  ): Promise<SendResult>;
  /**
   * Takes back a held run with no live CLI as at restart; a failed resume ends it once. Does
   * nothing while crew is off, stopping, during startup reattach, or while a start, attach or
   * end is in progress. A CLI hold defers launches, but still checks preserved process safety.
   */
  resumeRun(runId: string): Promise<void>;
  /** Retry pause-deferred recoveries before supervising their reviews. */
  resumeDeferredRuns?(): Promise<void>;
  /** null when the seat has no live process. */
  seatFacts(seatId: string): SeatFacts | null;
  /**
   * Puts right a stale state that keeps the engine's lines from the seat's live session for
   * `runId`, where it dates from before `before` (when the owed line was recorded). One per call,
   * first match: `owner`, the seat's row names no run or an ended one while its live process runs
   * `runId` (the row is set back to it); `attach`, an attach left unfinished for
   * RELAY_ATTACH_STUCK_MS, whenever it began (it is finished, its open turn as the keeper reported
   * it); `turn`, a turn begun before
   * then is still counted as open (the CLI is interrupted, and only once it confirms is the turn
   * counted as ended). Never for a seat waiting on a dialog or still starting. Null when nothing
   * was put right, a refused or unanswered interrupt included.
   */
  recoverRelay?(seatId: string, runId: string, before: number): Promise<RelayRecovery | null>;
  /**
   * A live writer run that is neither its seat's (the seat's row and process are on another run)
   * nor set aside: its own branch's worktree under the crew root, so the engine can set it aside
   * and wake it through the usual hand-back. Null when the run is its seat's, has no branch, or no
   * such worktree exists apart from the one the seat is in.
   */
  strandedWorktree?(runId: string): Promise<string | null>;
  /**
   * Whether the seat's CLI session is attached and alive, for the run its row holds: the process
   * the hub holds, not the run row. Null while the hub cannot tell: crew is off or stopping, the startup take-back is running,
   * or a start, resume or account move for the seat is under way. Never throws.
   */
  sessionAlive?(seatId: string): boolean | null;
  /**
   * Ends the run `ok`, `endedBy: "engine"` (`"superseded"` when the hub drops a review, so the missing report is no error), only when it is its seat's current run, closes its
   * process (with none attached, ends any keeper it left and revokes its token), removes its worktree (a failure leaves a `cleanup:<run>` blocked note) and leaves the
   * seat idle. An ended or unknown run is left alone, with no event. A run Stop is already ending
   * stays Stop's (endedBy operator, seat stopped, worktree kept). Does nothing on a server that
   * does not run crew (disabled, or without the crew lock).
   */
  endRunByEngine(runId: string, reason?: "superseded"): Promise<void>;
  /** The run's CLI listed the hub's tools: its `mc` server loaded. */
  mcpToolsListed?(runId: string): void;
  /**
   * Takes the run off its seat while it is in review: the process is closed, the worktree kept and
   * the seat left idle with no run; the run is not ended and no event is emitted. Null (nothing
   * done) unless the seat holds the run, its process is alive between turns and no start is on.
   * A run whose Claude exited after its report and push has no process: its seat is just freed.
   * Never throws.
   */
  setAside(runId: string): Promise<{ worktree: string } | null>;
  /**
   * Puts a set-aside run back on its seat: its CLI session resumed in its own worktree, with no
   * "carry on" line. A 409 while the seat is busy (or the run is not aside); a run that cannot be
   * resumed is ended `failed` and a 500 thrown.
   */
  wakeRun(runId: string, options?: { reviewResume?: boolean }): Promise<void>;
  /**
   * The operator ends a run that is set aside, without waking a CLI: the run ends ok (endedBy
   * operator), its worktree is removed and the seat is left as it is. A 409 when the run is not
   * set aside.
   */
  endAsideRun(runId: string): Promise<void>;
  /**
   * Takes the crew lock, then resumes every active run once, in the background. Does nothing when
   * disabled; never throws (a failure leaves crew off with a note, or one seat in error).
   */
  start(): void;
  /** Ends every process (runs stay active for the reattach) and releases the lock. */
  stopAll(): Promise<void>;
  /**
   * `opts.loop`: the run row is created with this loop state. `opts.override`: the template
   * profile to use instead of the routed one; it is stored for the ticket before the run starts.
   * `opts.flight`: FLIGHT explicitly cleared this start while away; its PR still goes through the away gate.
   * `opts.operator`: a manual HUD start, exempt from away-only start restrictions.
   */
  startRun(
    seatId: string,
    issue: number,
    opts?: StartRunOptions,
  ): Promise<{ runId: string; branch: string }>;
  /**
   * Starts the watch seat (FLIGHT): no ticket and no branch, a detached worktree of the default
   * branch, and the watch brief as its one first line, then `opts.first` after a blank line.
   */
  startWatch(
    seatId: string,
    opts?: {
      first?: string;
      firstPieces?: readonly PromptPiece[];
      /** The operator's explicit start (the dock). */
      operator?: boolean;
    },
  ): Promise<{ runId: string }>;
  /**
   * Starts the AUDIT seat: no ticket and no branch, a detached read-only worktree of the default
   * branch, and the audit brief (the pack of the crew's record) as its one first line.
   */
  startAudit(seatId: string, opts?: { first?: string }): Promise<{ runId: string }>;
  /**
   * The live check of a CLI update (`cli-auto.ts`): starts one build seat of `vendor` that holds no
   * run, through the same start path a real run takes (its account binding, seat config, sandbox
   * and, for Codex, the app-server), in a throwaway worktree, with one harmless task (read a file
   * that holds a random nonce and say what is in it). The CLI hold does not stop it. The run and
   * the worktree are gone when it returns, and the seat is left as it was (idle). Never starts on
   * a seat that has a run, a start under way or a pause; it never throws.
   */
  checkCli(vendor: CrewVendor): Promise<CliCheckResult>;
  /**
   * Starts a review run on a scratch seat: a detached worktree at the review's sha with the diff
   * files in `.mc-review/`, the CLI in scratch mode (its session-mates' worktrees, the author's
   * included, are read-denied) and RETRO's brief. Refuses a review that is no longer wanted. The
   * worktree goes when the run ends, however it ends.
   */
  startReview(seatId: string, reviewId: number): Promise<{ runId: string }>;
  /**
   * `questions` says which of the seat's open questions the message closes: all (the default, the
   * operator's reply), only those not passed to the operator, or none. `commsIds` are the stored
   * messages the text carries: they are marked delivered once the seat took it. "queued" means the
   * seat's prompt has not taken the line yet (a cmux seat types it when the prompt is free);
   * `onTyped` hears when it does.
   */
  message(
    seatId: string,
    text: string,
    opts: {
      interrupt: boolean;
      questions?: "all" | "unpassed" | "none";
      enforcePause?: boolean;
      expectedRunId?: string;
      beforeWrite?: () => void;
      commsIds?: readonly string[];
      /** Hears true once the seat took the line (at once unless its prompt types it later), else false. */
      onTyped?: (ok: boolean) => void;
    },
  ): Promise<MessageOutcome>;
  interrupt(seatId: string): Promise<void>;
  /**
   * FLIGHT's answer to the dialog open in a seat's cmux workspace (`answerCmuxDialog`). Throws with
   * the reason when the seat is not waiting on one in cmux, or the dialog is not the one named by
   * its id. Returns the option picked, as the screen showed it.
   */
  answerDialog(seatId: string, answer: { option: number; dialog: string }): Promise<string>;
  /** Ends the run and leaves the seat idle for its next ticket; `hold` benches it (stopped) instead. */
  endRun(seatId: string, opts?: { hold?: boolean }): Promise<void>;
  /** null when the seat has no live session, or it did not answer. */
  contextUsage(seatId: string): Promise<ContextUsage | null>;
  seat(seatId: string): SeatSessionRow | null;
  /**
   * Seats busy in memory, which their rows may not show yet: a start or resume before its process
   * runs (its checkout, its install), and a seat mid-turn (a line written counts at once, before
   * the CLI's turn starts). Never throws.
   */
  busy(): SeatBusy[];
  /** Whether the seat is starting, has a process, or its seat row is active; a store error counts as busy. */
  seatBusy(seatId: string): boolean;
  holdsCrewLock?(): boolean;
  /**
   * Ends a removed seat's detached aside and publishes its lifecycle event synchronously;
   * `endedBy` defaults to operator.
   */
  endRemovedAside?(runId: string, endedBy?: Exclude<EndedBy, "exit">): boolean;
  status(): { enabled: boolean; note: string | null };
  /**
   * Runs `fn` after everything queued for the clone `checkout` (a checkout, a commit); a failure
   * does not block what follows. The mc tools' git writes go through here.
   */
  inClone<T>(checkout: string, fn: () => Promise<T>): Promise<T>;
  /** Whether a run is starting in the worktree: from its install until the seat's session points at it. */
  isStartingWorktree(path: string): boolean;
}

/** One seat `busy()` names. */
export interface SeatBusy {
  seatId: string;
  state: Extract<SeatState, "starting" | "running">;
}

interface SeatInfo {
  seat: CrewSeatConfig;
  session: CrewSessionConfig;
  repo: CcConfig["repos"][number];
}

/** A seat with a process. */
interface Live {
  info: SeatInfo;
  session: CrewSession;
  run: Run;
  /** Every line and control request goes through here, so they keep their order. */
  chain: Promise<void>;
  /** A user line has been written and its turn's `result` has not come. */
  inTurn: boolean;
  /** An interrupt was accepted during this turn: its error result is the interrupt, not a failure. */
  interrupted: boolean;
  /** A `rejected` rate limit came this turn: the seat stays parked until the next line. */
  parkedTurn: boolean;
  /** The operator or the engine ended the run: the exit is `ok`, not a crash. */
  ending: Promise<void> | null;
  /** Who is ending the run, while `ending` is set. */
  endedBy: Exclude<EndedBy, "exit"> | null;
  /** The operator also took the seat out of rotation: it ends stopped, not idle. */
  hold: boolean;
  /** When the rate limit that parked this turn lifts (ms); null until one comes, and after a line. */
  rateLimitedUntil: number | null;
  lastFoldAt: number;
  foldTimer: NodeJS.Timeout | undefined;
  /** `Date.now()` at a resume's spawn; null for a fresh start, and for a woken run (no carry-on line). */
  resumedAt: number | null;
  /** `Date.now()` at a resume's spawn, however it was resumed; null for a fresh start. */
  spawnedAt: number | null;
  /** Stops this seat's events reaching the supervisor (a process being discarded). */
  off: () => void;
  /** The process's last stderr line (cleaned), for the reason when it crashes. */
  lastStderr: string | null;
  /** now() when lastStderr came; the reason uses it only within STDERR_RECENT_MS of the exit. */
  lastStderrAt: number | null;
  /** The keeper's id: the stored cursor counts the lines of this one keeper only. */
  spawn: string;
  /** Attached to a keeper that is still replaying the lines the hub missed: no line goes out yet. */
  attaching: boolean;
  /** Releases the queue held until an attaching keeper finishes replaying, once only. */
  releaseAttachBarrier: (() => void) | null;
  /** now() when the attach began; null for a session the hub started itself. */
  attachStartedAt: number | null;
  /** At an attach: the keeper's line count, below which the lines are a replay of what the last hub missed. */
  replayedBelow: number;
  /** At an attach: the keeper said a turn was open. A replayed `result` is then an earlier turn's. */
  awaitingAtAttach: boolean;
  /** The keeper attached to for this live session, retained until a retake has made it safe to replace. */
  keeperPid: number | null;
}

/** `get_context_usage`'s answer, or null when it is not the shape the CLI sends (spike). */
function toContextUsage(v: unknown): ContextUsage | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  if (!Array.isArray(r.categories)) return null;
  const categories: ContextUsage["categories"] = [];
  for (const c of r.categories) {
    const name = (c as { name?: unknown })?.name;
    const tokens = (c as { tokens?: unknown })?.tokens;
    if (typeof name === "string" && typeof tokens === "number" && Number.isFinite(tokens)) {
      categories.push({ name: name.slice(0, 100), tokens });
    }
  }
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const total = num(r.totalTokens);
  if (total === null) return null;
  return { categories, total, window: num(r.maxTokens) };
}

/** After a failed context ask, how long before a read asks again (ms). */
const CONTEXT_RETRY_MS = 30 * 1000;

/**
 * A seat's last context usage. The CLI is asked once per turn, after it ends, never per request:
 * every answer is a 30 KB line in the CLI's output (#934).
 */
interface ContextCache {
  usage: ContextUsage | null;
  /** A turn has ended since `usage` was asked for (or it never was): the next read asks once. */
  stale: boolean;
  inflight: Promise<void> | null;
  /** After a failed ask: the earliest time (ms) the next read may ask again, inside the same turn. */
  retryAt: number;
}

export function createSupervisor(deps: SupervisorDeps): Supervisor {
  const { config, store, bus } = deps;
  const contextCaches = new WeakMap<Live, ContextCache>();
  /** Asks the seat's CLI for its context usage and caches the answer; at most one ask at a time. */
  const refreshContext = (l: Live): Promise<void> => {
    let cache = contextCaches.get(l);
    if (!cache) {
      cache = { usage: null, stale: true, inflight: null, retryAt: 0 };
      contextCaches.set(l, cache);
    }
    if (cache.inflight) return cache.inflight;
    const c = cache;
    c.stale = false;
    c.inflight = (async () => {
      try {
        const usage = toContextUsage(await l.session.control("get_context_usage"));
        if (usage === null) throw new Error("not the usage shape");
        c.usage = usage;
      } catch {
        // keep the last answer (old, not wrong), and ask again soon rather than next turn
        c.stale = true;
        c.retryAt = now() + CONTEXT_RETRY_MS;
      } finally {
        c.inflight = null;
      }
    })();
    return c.inflight;
  };
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((msg: string) => process.stderr.write(`crew: ${msg}\n`));
  const cmux: Cmux | null =
    deps.cmuxCommand === undefined ? null : createCmux(deps.cmuxCommand, log, deps.cmuxOptions);
  const exitGrace = deps.cmuxExitGraceMs === undefined ? {} : { exitGraceMs: deps.cmuxExitGraceMs };
  /** Stops a Claude left in a seat's own workspace, so no launch is typed into it. */
  const stopInSeat = (
    workspace: string,
    pid: number | null,
    why: { runId: string | null; sessionId?: string; pidStart?: number; reason: string },
  ) =>
    cmux === null
      ? Promise.resolve(pid === null || !pidAlive(pid))
      : stopSeatClaude(cmux, workspace, pid, {
          ...(deps.cmuxExitGraceMs === undefined ? {} : { graceMs: deps.cmuxExitGraceMs }),
          ...(why.runId === null ? {} : { runId: why.runId }),
          ...(why.sessionId === undefined ? {} : { sessionId: why.sessionId }),
          ...(why.pidStart === undefined ? {} : { pidStart: why.pidStart }),
          reason: why.reason,
          log,
        });
  /**
   * Whether `ps` names the pid's program a Claude. cmux may list a dead Claude's pid that the OS has
   * since given to another program (#2508): that one counts as gone and is never signalled. A pid
   * `ps` cannot read is not confirmed, so it is left alone too.
   */
  const isClaudePid = (pid: number): boolean => {
    try {
      const info = (deps.processStart ?? processInfo)(pid);
      if (info === null) return false;
      if (CLAUDE_PROCESS.test(info.command)) return true;
      // an npm global install: `node /prefix/bin/claude`, a link into the package
      const bin = CLAUDE_NODE_BIN.exec(info.command)?.[1];
      return bin !== undefined && realpathSync(bin).includes("/@anthropic-ai/claude-code/");
    } catch {
      return false;
    }
  };
  /**
   * Stops every live Claude cmux lists in a seat's own workspace; true once none runs there. False
   * when cmux cannot list them: the start waits rather than type into a Claude it cannot see. A
   * Claude whose saved pid is another open run's is never stopped (#2381): an earlier run's end
   * that lands late must not end the run now in the seat, so the start waits instead.
   */
  async function seatShellFree(
    workspace: string,
    seatId: string,
    runId: string,
  ): Promise<boolean | "guarded"> {
    let live: { pid: number; sessionId: string }[];
    try {
      live = ((await cmux?.agents()) ?? [])
        .filter(
          (a) =>
            a.workspaceId === workspace && a.pid !== null && pidAlive(a.pid) && isClaudePid(a.pid),
        )
        .map((a) => ({ pid: a.pid as number, sessionId: a.sessionId }));
    } catch (e) {
      // nothing proves the shell free: a Claude no saved pid names may still run there
      log(`cmux would not say what runs in the seat workspace ${workspace}: ${errText(e)}`);
      return false;
    }
    const seen = new Set<number>();
    for (const { pid, sessionId } of live) {
      if (pid === process.pid || seen.has(pid)) continue;
      seen.add(pid);
      // the run whose Claude it is: its saved pid, and its session where saved (a reused pid is not)
      const ownerRun = store.runsWithSettingPrefix(seatId, CMUX_WORKSPACE_PREFIX).find((r) => {
        const saved = savedWorkspace(r.id);
        return (
          saved?.pid === pid && (saved.sessionId === undefined || saved.sessionId === sessionId)
        );
      });
      const owner = ownerRun?.id ?? null;
      if (ownerRun !== undefined && ownerRun.id !== runId && ownerRun.endedAt === null) {
        log(
          `${seatId}: run ${ownerRun.id}, still open, has its Claude (pid ${pid}) running in the seat workspace ${workspace}; ${runId} does not start and stops nothing`,
        );
        return false;
      }
      log(
        `${seatId}: a Claude (pid ${pid}, run ${owner ?? "unknown"}) still runs in the seat workspace ${workspace}; stopping it`,
      );
      if (
        !(await stopInSeat(workspace, pid, {
          runId: owner,
          sessionId,
          reason: `${runId} starts in the seat's workspace`,
        }))
      )
        return false;
    }
    const unlisted = await unlistedClaudeStopped(workspace, seatId, runId);
    return unlisted === "free" ? true : unlisted;
  }
  /**
   * cmux may not list a Claude that still holds the seat's shell (a stale or missing record, #2456).
   * The screen says whether one is there; its pid is the launcher's, kept in a run's folder. A Claude
   * no open run owns is stopped (by its start time). "free" only once the screen, read again after,
   * shows no Claude. "guarded" when it cannot be read, shows a Claude no pid proves stoppable, or
   * the stop failed: the run starts under a keeper, and no launch is typed into the shell.
   */
  async function unlistedClaudeStopped(
    workspace: string,
    seatId: string,
    runId: string,
  ): Promise<"free" | "guarded"> {
    const shown = async (): Promise<boolean | null> => {
      try {
        return claudeShownOnScreen((await cmux?.readScreen(workspace, 12)) ?? "");
      } catch (e) {
        log(`${seatId}: could not read the seat workspace ${workspace}: ${errText(e)}`);
        return null;
      }
    };
    const first = await shown();
    if (first === null) return "guarded";
    if (!first) return "free";
    // a pid file in an open or not yet removed run folder, and the one kept as a run's folder went
    const candidates: { runId: string; open: boolean; pid: number; startedAt: number }[] = [];
    for (const r of store.runs(seatId, 20)) {
      if (r.id === runId) continue;
      const c = launchedClaudeIn(crewKeeperDir(deps.dbPath, r.id));
      if (c !== null) candidates.push({ runId: r.id, open: r.endedAt === null, ...c });
    }
    const kept = parseJson<unknown>(store.getSetting(seatClaudeKey(seatId)), null) as {
      runId?: unknown;
      pid?: unknown;
      pidStart?: unknown;
    } | null;
    if (
      typeof kept?.runId === "string" &&
      typeof kept.pid === "number" &&
      typeof kept.pidStart === "number"
    )
      candidates.push({ runId: kept.runId, open: false, pid: kept.pid, startedAt: kept.pidStart });
    for (const c of candidates) {
      if (c.pid === process.pid || !pidAlive(c.pid)) continue;
      if (c.open) {
        log(
          `${seatId}: run ${c.runId}, still open, has its Claude (pid ${c.pid}) on the screen of the seat workspace ${workspace}; ${runId} stops nothing and starts under a keeper`,
        );
        return "guarded";
      }
      log(
        `${seatId}: a Claude (pid ${c.pid}, run ${c.runId}, ended) that cmux does not list may still run in the seat workspace ${workspace}; stopping it`,
      );
      const stopped = await stopInSeat(workspace, c.pid, {
        runId: c.runId,
        pidStart: c.startedAt,
        reason: `${runId} starts in the seat's workspace`,
      });
      if (!stopped) {
        log(`${seatId}: could not stop it; ${runId} starts under a keeper, no launch typed`);
        return "guarded";
      }
    }
    store.deleteSetting(seatClaudeKey(seatId));
    // a stopped Claude's frame stays until the shell redraws; a stale pid stopped nothing: look again
    for (let t = 0; t < 4; t++) {
      await sleep(500);
      const now = await shown();
      if (now === null) return "guarded";
      if (!now) return "free";
    }
    log(
      `${seatId}: the seat workspace ${workspace} still shows a Claude no pid proves stopped; ${runId} starts under a keeper, no launch typed`,
    );
    return "guarded";
  }
  /**
   * A Claude run that starts under a keeper, not in cmux, whatever the reason. The streak ends at
   * the next confirmed live cmux start; a second start in a row tells FLIGHT (#2456).
   */
  function noteKeeperStart(seatId: string, run: Run, reason: string): void {
    const streak = Number(store.getSetting(keeperStreakKey(seatId)) ?? 0) + 1;
    store.setSetting(keeperStreakKey(seatId), String(streak));
    const flight = streak > 1 ? flightSeat(config)?.seat : undefined;
    if (flight === undefined) return;
    store.addComms({
      at: now(),
      from: COMMS_MC,
      senderKind: "hub",
      to: flight.id,
      ticket: run.ticket,
      ref: run.ticket,
      text: `${seatId}: ${streak} starts in a row ran under the keeper, not in cmux, where nobody can watch them. This start (run ${run.id}): ${reason}.`,
    });
  }
  /** A Claude run lives in a cmux workspace, not under a keeper. */
  const viaCmux = (run: Pick<Run, "id" | "vendor">) =>
    cmux !== null && run.vendor !== "codex" && store.getSetting(cmuxKeeperKey(run.id)) === null;
  const savedWorkspace = (runId: string): CmuxSaved | null => {
    try {
      const v = parseJson<unknown>(store.getSetting(cmuxWorkspaceKey(runId)), null) as {
        workspace?: unknown;
        pid?: unknown;
        sessionId?: unknown;
        pidStart?: unknown;
        source?: { path?: unknown; lines?: unknown };
      } | null;
      if (v === null || typeof v.workspace !== "string") return null;
      const src = v.source;
      return {
        workspace: v.workspace,
        pid: typeof v.pid === "number" ? v.pid : null,
        ...(typeof v.pidStart === "number" ? { pidStart: v.pidStart } : {}),
        ...(typeof v.sessionId === "string" ? { sessionId: v.sessionId } : {}),
        ...(typeof src?.path === "string" && typeof src.lines === "number"
          ? { source: { path: src.path, lines: src.lines } }
          : {}),
      };
    } catch {
      return null;
    }
  };
  const hubStartedAt = deps.hubStartedAt ?? Date.now() - process.uptime() * 1000;
  /**
   * The start time a run's saved pid is checked by. A record saved before start times were kept
   * (#2381) takes its process's own only when that process started before this hub: no Claude this
   * hub launched (the next run's, on a reused pid) did. It is saved back. Otherwise none, and a stop
   * that cmux cannot match to the run's session stops nothing.
   */
  const trustedPidStart = (runId: string, saved: CmuxSaved): number | undefined => {
    if (saved.pidStart !== undefined || saved.pid === null) return saved.pidStart;
    const started = processInfo(saved.pid)?.startedAt;
    // ps gives whole seconds: a second's margin so a process from just after the hub never passes
    if (started === undefined || started + 1000 > hubStartedAt) return undefined;
    store.setSetting(cmuxWorkspaceKey(runId), JSON.stringify({ ...saved, pidStart: started }));
    log(
      `${runId}: its saved Claude (pid ${saved.pid}) started before this hub, at ${new Date(started).toISOString()}; that start is kept as its own`,
    );
    return started;
  };
  const savedSource = (runId: string): { path: string; lines: number } | null => {
    const v = parseJson<unknown>(store.getSetting(cmuxSourceKey(runId)), null) as {
      path?: unknown;
      lines?: unknown;
    } | null;
    return typeof v?.path === "string" && typeof v.lines === "number"
      ? { path: v.path, lines: v.lines }
      : null;
  };
  /**
   * A driver's word on its run's workspace: kept, or (null) forgotten. How far Claude's transcript was
   * read outlives the workspace until the run ends: a resume in a new workspace starts from it.
   */
  function keepWorkspace(runId: string, state: CmuxSaved | null): void {
    if (state === null) {
      store.deleteSetting(cmuxWorkspaceKey(runId));
      return;
    }
    store.setSetting(cmuxWorkspaceKey(runId), JSON.stringify(state));
    if (state.source !== undefined)
      store.setSetting(cmuxSourceKey(runId), JSON.stringify(state.source));
    // a resume's new Claude: a kept stop of the run's earlier one (made before it started) no longer
    // ends it; a stop of another Claude of the run made since stays, for a restart (#2441)
    const kept = savedHubStop(runId);
    if (
      state.pid !== null &&
      kept !== null &&
      kept.pid !== state.pid &&
      (state.pidStart === undefined || kept.at < state.pidStart)
    )
      store.deleteSetting(cmuxHubStopKey(runId));
  }
  /**
   * A stop the hub made of an open run's Claude outside its session, kept from its start until the
   * run ends (removeRunFiles): a hub that goes down meanwhile still ends it as the hub's stop (#2441).
   */
  function keepHubStop(runId: string, stop: HubStop | null): void {
    if (stop === null) store.deleteSetting(cmuxHubStopKey(runId));
    else if (store.run(runId)?.endedAt === null)
      store.setSetting(cmuxHubStopKey(runId), JSON.stringify(stop));
  }
  /** Forgets a kept stop that failed, unless a newer one has replaced it. */
  function dropHubStop(runId: string, stop: HubStop): void {
    const kept = savedHubStop(runId);
    if (kept?.pid === stop.pid && kept.at === stop.at) store.deleteSetting(cmuxHubStopKey(runId));
  }
  /** A stop the hub made of an open run's Claude, kept until the run ends (#2441). */
  const savedHubStop = (runId: string): HubStop | null => {
    const v = parseJson<unknown>(store.getSetting(cmuxHubStopKey(runId)), null) as {
      workspace?: unknown;
      pid?: unknown;
      pidStart?: unknown;
      at?: unknown;
    } | null;
    if (typeof v?.workspace !== "string" || typeof v.pid !== "number" || typeof v.at !== "number")
      return null;
    return {
      runId,
      workspace: v.workspace,
      pid: v.pid,
      ...(typeof v.pidStart === "number" ? { pidStart: v.pidStart } : {}),
      at: v.at,
    };
  };
  /**
   * Closes the cmux workspace a run holds, and forgets it. False when cmux would not close it and
   * its Claude may still run, or cmux still lists it: a dead Claude does not close its workspace,
   * and a start beside it would make a second one of the same name. With cmux down (after a reboot,
   * say) and the pid gone, nothing is left to close, so the run may resume, on the keeper when cmux
   * stays down.
   */
  async function closeWorkspace(runId: string): Promise<boolean> {
    const saved = savedWorkspace(runId);
    if (saved === null) return true;
    const durable = store.getSetting(cmuxSeatWorkspaceKey(store.run(runId)?.agentId ?? ""));
    if (durable === saved.workspace) {
      // the seat's workspace stays open, its shell free for the next run: the run's Claude goes.
      // A record saved before the session was kept with the pid falls back on the run's session.
      const sessionId = saved.sessionId ?? store.run(runId)?.sessionId ?? undefined;
      const pidStart = trustedPidStart(runId, saved);
      if (
        !(await stopInSeat(saved.workspace, saved.pid, {
          runId,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(pidStart === undefined ? {} : { pidStart }),
          reason: "its run's workspace is closed",
        }))
      ) {
        log(`could not stop the Claude of ${runId} in its seat's workspace`);
        return false;
      }
      store.deleteSetting(cmuxWorkspaceKey(runId));
      return true;
    }
    try {
      await cmux?.close(saved.workspace);
    } catch (e) {
      log(`could not close the cmux workspace of ${runId}: ${errText(e)}`);
      if (saved.pid !== null && pidAlive(saved.pid)) return false;
      // A still-active run can resume on the keeper after a reboot: cmux cannot list its old
      // workspace and its recorded Claude pid is gone. An ended run is different: retain its
      // workspace setting until cmux confirms closure, so a later start cannot open beside it.
      if (
        store.run(runId)?.endedAt === null &&
        (await cmux?.ping().catch(() => "down")) === "down"
      ) {
        store.deleteSetting(cmuxWorkspaceKey(runId));
        return true;
      }
      try {
        if ((await cmux?.workspaces())?.some((w) => w.id === saved.workspace)) return false;
      } catch {
        // cmux's close result cannot prove removal while its workspace list is unavailable
        return false;
      }
    }
    store.deleteSetting(cmuxWorkspaceKey(runId));
    return true;
  }
  /**
   * Closes the workspaces the seat's earlier runs left open (one cmux would not close when its run
   * ended). False when one is still open: the seat starts nothing beside it. A run not yet ended
   * whose Claude still runs is never stopped by another run's start (#2381): that start waits.
   */
  async function closeSeatWorkspaces(seatId: string, runId: string): Promise<boolean> {
    for (const earlier of store.runsWithSettingPrefix(seatId, CMUX_WORKSPACE_PREFIX)) {
      if (earlier.id === runId) continue;
      const pid = savedWorkspace(earlier.id)?.pid ?? null;
      if (earlier.endedAt === null && pid !== null && pidAlive(pid)) {
        log(
          `${seatId}: run ${earlier.id}, still open, has its Claude (pid ${pid}) running; ${runId} does not start and stops nothing`,
        );
        return false;
      }
      if (!(await closeWorkspace(earlier.id))) return false;
    }
    return true;
  }
  /** Ends a run's process: its cmux workspace and any keeper it has. */
  async function endProcess(dir: string, runId: string, waitMs: number): Promise<boolean> {
    return (await closeWorkspace(runId)) && (await endKeeper(dir, waitMs, log));
  }
  /** A message waiting at a resume leads: the hub's "carry on" must not be the seat's first word. */
  const withInbox = (
    seatId: string,
    runId: string,
    text: string,
    inboxFirst = false,
  ): InboxContext => {
    const inbox = deps.inbox?.(seatId, runId) ?? { text: "", messageIds: [] };
    const joined = inboxFirst ? `${inbox.text}\n\n${text}` : `${text}\n\n${inbox.text}`;
    return {
      text: inbox.text === "" ? text : text === "" ? inbox.text : joined,
      messageIds: inbox.messageIds,
    };
  };
  const markInboxRead = (seatId: string, inbox: InboxContext) =>
    store.markCommsInboxRead(seatId, inbox.messageIds);
  const crew = config.crew;

  async function reconcileCmuxWorkspaces(): Promise<void> {
    if (cmux === null || crew === undefined) return;
    await cmux.ensure();
    await reconcileCmuxSeatWorkspaces({
      cmux,
      store,
      seats: crew.sessions.flatMap((session) => {
        const repo = config.repos.find((candidate) => candidate.id === session.repoId);
        return session.seats.map((seat) => ({
          id: seat.id,
          repo: repo?.github ?? session.repoId,
          cwd: session.checkout,
        }));
      }),
      hubUrl: deps.hubUrl ?? "http://127.0.0.1",
      appLayout: deps.appLayout,
    });
  }

  /**
   * The advice a new run starts with: the one recorded for its ticket and step, else the hub's
   * default (the seat's own model and effort), which is recorded too. A hub default belongs to the
   * seat it was made for, so a later run rebuilds it from its own seat. A loop with no step gets none.
   */
  function adviceFor(
    repoId: RepoId,
    issue: number,
    loop: LoopKind,
    seat: CrewSeatConfig,
    at: number,
  ): ModelAdvice | null {
    const step = adviceStepOf(loop);
    if (step === null) return null;
    const stored = store.modelAdvice(repoId, issue, step);
    if (stored !== null && stored.by !== "hub") return stored;
    const fallback: ModelAdvice = {
      step,
      model: seat.model,
      effort: seat.effort ?? null,
      reason: HUB_DEFAULT_REASON,
      by: "hub",
      at,
    };
    store.setModelAdvice(repoId, issue, fallback);
    return fallback;
  }

  function seatForAccount(seat: CrewSeatConfig, accountId: string): CrewSeatConfig {
    const account = config.accounts.find((a) => a.id === accountId);
    const bound = { ...seat };
    // Direct supervisor fixtures may omit the loader's resolved model metadata.
    if (account === undefined || bound.modelVendor === undefined) bound.accountId = accountId;
    else applySeatAccount(bound, account);
    return bound;
  }

  /** Read per call: the crew reloader changes the config's seats while the hub runs. */
  function findSeat(seatId: string): SeatInfo | undefined {
    for (const session of crew?.sessions ?? []) {
      const seat = session.seats.find((s) => s.id === seatId);
      if (seat === undefined) continue;
      const repo = config.repos.find((r) => r.id === session.repoId);
      const runId = store.seatSession(seatId)?.runId;
      const binding =
        runId == null || store.run(runId)?.endedAt !== null ? null : transferState(runId);
      const bound = binding === null ? seat : seatForAccount(seat, binding.target);
      return repo === undefined ? undefined : { seat: bound, session, repo }; // the loader refuses a missing repo
    }
    return undefined;
  }

  /** The queued handoff lines in a Codex outbox file; an unreadable file reads as empty. */
  const readOutbox = (path: string): [string, string][] => {
    const entries = parseJson<unknown>(readFileSync(path, "utf8"), []);
    return Array.isArray(entries)
      ? entries.filter(
          (e): e is [string, string] =>
            Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string",
        )
      : [];
  };

  const transferKey = (runId: string) => `account-transfer:${runId}`;
  function transferState(runId: string): AccountTransfer | null {
    const text = store.getSetting(transferKey(runId));
    return parseJson<AccountTransfer | null>(text, null);
  }
  function runBindingProblem(run: Run, accountId: string): boolean {
    const account = config.accounts.find((a) => a.id === accountId);
    if (!account) return true;
    // Legacy machine-login runs keep their saved provider across config edits.
    return (
      (transferState(run.id) !== null || account.cliProfile !== undefined) &&
      account.vendor !== (run.vendor ?? "claude")
    );
  }

  let accountUpdate: Promise<void> | null = null;
  function withAccountUpdate<T>(fn: () => Promise<T>): Promise<T> {
    const update = (accountUpdate ?? Promise.resolve()).then(fn);
    const settled = update
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (accountUpdate === settled) accountUpdate = null;
      });
    accountUpdate = settled;
    return update;
  }

  const transfers = new Map<string, Promise<AccountTransferResult>>();
  const profilePolicyKey = (runId: string) => `account-profile-denies:${runId}`;
  const credentialPolicyKey = (runId: string) => `flight-credential-revision:${runId}`;
  const runtimeProfileKey = (runId: string) => `runtime-profile:${runId}`;
  const flightProfileKey = (runId: string) => `flight-runtime-profile:${runId}`;
  // Change it when FLIGHT's launch arguments change: a surviving keeper keeps the ones it started with.
  const FLIGHT_RUNTIME_PROFILE = "controller-v3";
  // The same for crew seats. A keeper started before seats had this key counts as this profile.
  const SEAT_RUNTIME_PROFILE = "seat-v1";
  const credentialRevision = (env: Record<string, string> | undefined): string =>
    createHash("sha256")
      .update(JSON.stringify(Object.entries(env ?? {}).sort()))
      .digest("hex");
  const profileDenies = () =>
    config.accounts.flatMap((a) => {
      const profile = a.vendor === "codex" ? codexProfile(a) : a.cliProfile;
      return profile === undefined ? [] : [realish(profile)];
    });

  const live = new Map<string, Live>();
  /** Per run: the call to FLIGHT about its open dialog, made if the dialog is still open when it fires. */
  const dialogTimers = new Map<string, NodeJS.Timeout>();
  /** Per run: the dialog the latest cmux screen read still shows. */
  const openDialogs = new Map<string, CmuxDialog>();
  /** Seats whose start is between the busy check and the first seat row. */
  const starting = new Set<string>();
  /** Runs already taken back once: a second such exit ends them as a crash. In memory only, so a hub restart allows one more. */
  const retakenRuns = new Set<string>();
  /** Writer tickets reserved between their eligibility check and the run row being stored. */
  const startingTickets = new Set<string>();
  /** Worktrees a start is using, from the checkout until the seat row points at them (or the start fails). */
  const startingWorktrees = new Set<string>();
  /** Runs of a CLI update's live check: nothing of theirs is a seat's own to answer for. */
  const checkRuns = new Map<string, { stderr: string | null }>();
  const deferredRecoveries = new Set<string>();
  let recoveringDeferred: Promise<void> | null = null;
  let unpauseResume: (() => void) | undefined;
  /** Per clone: `prepareCheckout` calls queue here (concurrent fetch/prune race on ref locks). */
  const cloneQueues = new Map<string, Promise<unknown>>();
  const transcripts = new Map<string, FoldState>();
  /** Per run: its newest spawn, which owns the run's token, files and test-lock hold. */
  const spawns = new Map<string, object>();
  const digests = new Map<string, string>();
  let started = false;
  let holdsLock = false;
  let lockNote: string | null = null;
  let stopping = false;
  let reattaching: Promise<void> | null = null;
  /** Stops listening for the CLI hold's release (set by `start`). */
  let unholdResume: (() => void) | undefined;
  const listeners = new Set<(e: SupervisorEvent) => void>();

  /** Never throws: a listener's failure is logged and the others still hear the event. */
  function emit(e: SupervisorEvent): void {
    for (const fn of [...listeners]) {
      try {
        fn(e);
      } catch (err) {
        log(`${e.seatId}: a ${e.kind} listener failed: ${errText(err)}`);
      }
    }
  }

  const lockPath = () => join(crew?.worktrees ?? "", CREW_LOCK_FILE);

  /** Whether this server runs crew now: enabled, configured, no lock note and holding the lock. */
  const mayAct = () => deps.enabled && crew !== undefined && lockNote === null && holdsLock;

  /** The one end path: persist context before a seat row or worktree can be released. */
  function recordEnded(
    runId: string,
    at: number,
    status: Run["status"],
    by: NonNullable<Run["endedBy"]>,
  ): void {
    store.setRunEnded(runId, at, status, by);
  }

  /** `gone`: the run is unknown, ended, or not its seat's current one. */
  const runGone = (runId: string, seatId: string): boolean =>
    store.run(runId)?.endedAt !== null || store.seatSession(seatId)?.runId !== runId;

  /** Throws unless this server runs crew; returns the seat. */
  function need(seatId: string): SeatInfo {
    if (!mayAct()) throw new SupervisorError(409, lockNote ?? CREW_DISABLED);
    const info = findSeat(seatId);
    if (!info) throw new SupervisorError(404, "unknown seat");
    return info;
  }

  /** Throws while the CLI is held back (it failed its smoke test): nothing starts or resumes. */
  function refuseWhileHeld(): void {
    const why = deps.cliHold?.reason;
    if (why != null) throw new SupervisorError(409, why);
  }

  /**
   * The run's `cliVersion` field: the version it starts on, else nothing. Called just before the
   * run is created, so it also refuses a start the hold caught during the checkout or the read.
   */
  const isCodex = (info: SeatInfo) =>
    config.accounts.find((a) => a.id === info.seat.accountId)?.vendor === "codex";

  const resumeModel = (info: SeatInfo, run: Run): string => {
    if (run.model !== null) return run.model;
    const vendor = run.vendor ?? "claude";
    if (config.accounts.find((a) => a.id === info.seat.accountId)?.vendor !== vendor)
      throw new Error(`${CANNOT_START}: saved model missing and account vendor changed`);
    // Codex runs always save their model. Only legacy Claude rows need a fallback.
    if (vendor === "codex") throw new Error(`${CANNOT_START}: saved Codex model missing`);
    return info.seat.model;
  };

  /** What the run's loop sets for its own step (plan or build); the seat's own values fill the rest. */
  const stepSetOf = (run: Run): { model?: string; effort?: string } =>
    run.profile && (run.loopKind === "plan" || run.loopKind === "build")
      ? loopStepSetting(loopOf(run.profile.profile), run.loopKind)
      : {};
  const runEffort = (info: SeatInfo, run: Run): string | null =>
    stepSetOf(run).effort ?? info.seat.effort ?? null;

  async function startedOn(info: SeatInfo, ignoreHold = false): Promise<{ cliVersion?: string }> {
    if (isCodex(info)) return {};
    if (!ignoreHold) refuseWhileHeld();
    let v: string | null = null;
    try {
      v = await (deps.cliVersion ?? probeClaudeVersion)();
    } catch {
      // the run starts without a recorded version
    }
    if (!ignoreHold) refuseWhileHeld();
    return v === null ? {} : { cliVersion: v };
  }

  /** The seat's call sign in every message and commit (`guido-1` → `GUIDO-1`). */
  const call = (info: SeatInfo): string => seatCallSign(info.seat.id);
  const noLive = (info: SeatInfo) =>
    new SupervisorError(409, `${call(info)} has no live session; start it on a ticket`, {
      deadSession: true,
    });

  function liveOrRefuse(info: SeatInfo): Live {
    const l = live.get(info.seat.id);
    if (!l?.session.alive) {
      const row = store.seatSession(info.seat.id);
      if (row?.runId != null && row.state !== "stopped" && store.run(row.runId)?.endedAt === null) {
        void resumeRun(row.runId).catch((e: unknown) =>
          log(`${info.seat.id}: could not resume: ${errText(e)}`),
        );
        throw new SupervisorError(409, `${call(info)} is being resumed; try again in a moment`);
      }
      throw noLive(info);
    }
    if (l.ending !== null) throw noLive(info);
    return l;
  }

  function setSeat(seatId: string, patch: Partial<SeatSessionRow>): void {
    const prev = store.seatSession(seatId) ?? {
      seatId,
      runId: null,
      cliSessionId: null,
      state: "idle" as SeatState,
      reason: null,
      worktree: null,
      updatedAt: 0,
    };
    const next = { ...prev, ...patch, seatId, updatedAt: now() };
    store.setSeatSession(next);
    bus.emit("agents");
  }

  const setState = (l: Live, state: SeatState, reason: string | null) => {
    const row = store.seatSession(l.info.seat.id);
    if (row?.state === state && row.reason === reason) return;
    setSeat(l.info.seat.id, { state, reason });
  };

  /**
   * Folds new transcript lines into the run row (written when it changed, or when `write`) and its
   * digest. The row is marked folded only when the fold read the transcript. Never throws: it runs
   * from a timer, where a store error (a locked DB) would crash the hub; a failure is logged and
   * the next fold writes again.
   */
  function fold(l: Live, write = false): void {
    clearTimeout(l.foldTimer);
    l.foldTimer = undefined;
    l.lastFoldAt = Date.now();
    let facts: ReturnType<typeof foldPath> = null;
    try {
      facts = foldPath(transcripts, l.run.transcriptPath, undefined, l.run.vendor);
    } catch {
      // unreadable now: the next fold (or the backfill, once ended) reads it again
    }
    const r: Run = { ...l.run };
    if (facts) applyFacts(r, facts);
    try {
      if (write || JSON.stringify(r) !== JSON.stringify(l.run)) {
        store.upsertRun(r, facts !== null);
        l.run = r;
        bus.emit("agents");
      }
      if (facts) persistDigest(store, digests, r.id, facts.digest);
    } catch (e) {
      // `l.run` keeps the last row written, so the next fold sees the change and writes it
      if (write) l.run = r;
      log(`${l.info.seat.id}: could not record run ${r.id}: ${errText(e)}`);
    }
  }

  function foldSoon(l: Live): void {
    if (l.foldTimer !== undefined) return;
    const wait = Math.max(0, l.lastFoldAt + CREW_FOLD_EVERY_MS - Date.now());
    l.foldTimer = setTimeout(() => fold(l), wait);
    l.foldTimer.unref();
  }

  function noteMissingReport(
    info: SeatInfo,
    run: Run,
    exit: Pick<NonNullable<Run["noReport"]>, "code" | "signal" | "lastStderr"> & {
      error?: string;
      lastStderrAt?: number | null;
      endReason?: string | null;
    },
    facts: ReturnType<typeof foldPath>,
    at: number,
  ): void {
    try {
      if (
        recordNoReport(
          store,
          run,
          seatDef(info.seat).loop,
          {
            code: exit.code,
            signal: exit.signal,
            error: exit.error === undefined ? undefined : cleanText(exit.error, STDERR_TEXT_MAX),
            lastStderr: recentStderr(exit, at),
          },
          facts,
          at,
        )
      )
        bus.emit("attention");
    } catch (e) {
      log(`${run.agentId}: could not record missing report for ${run.id}: ${errText(e)}`);
    }
  }

  /**
   * Takes back a run whose process did not end on its own. A keeper that is still alive is attached
   * to; one that has gone (or left an exit) has its folder removed first, so the run resumes with
   * `--resume` / `thread/resume` instead of failing as "exited". Never throws.
   */
  async function retake(l: Live): Promise<void> {
    const seatId = l.info.seat.id;
    const runId = l.run.id;
    try {
      const row = store.seatSession(seatId);
      if (row === null || row.runId !== runId || row.state === "stopped") return;
      if (store.run(runId)?.endedAt !== null) return;
      const dir = crewKeeperDir(deps.dbPath, runId);
      // A Codex attach that could not confirm its floor closed its transport, so its keeper may
      // still be finishing while this exit reaches us. End it before its folder can be reused.
      if (l.run.vendor === "codex" && l.keeperPid !== null && pidAlive(l.keeperPid)) {
        if (!(await endAndRemoveKeeper(seatId, runId))) {
          failResume(row, `${RESUME_FAILED}: could not end the old keeper`);
          return;
        }
      } else if (readKeeperExit(dir) !== null || !keeperAlive(dir)) {
        if (!(await endAndRemoveKeeper(seatId, runId))) {
          failResume(row, `${RESUME_FAILED}: could not end the old keeper`);
          return;
        }
      }
      await recoverSession(row);
    } catch (e) {
      log(`${seatId}: could not take back ${runId}: ${errText(e)}`);
    }
  }

  function writeSeatSidebarStatus(seatId: string, state: "Idle" | "Running"): void {
    const workspace = store.getSetting(cmuxSeatWorkspaceKey(seatId));
    const ticket = store.getSetting(`cmux.seat-ticket:${seatId}`);
    if (workspace === null) return;
    void cmux
      ?.setStatus(workspace, "mc-seat", `${state}${ticket === null ? "" : ` · ${ticket}`}`)
      .catch((error) => log(`${seatId}: could not write cmux seat status: ${errText(error)}`));
  }

  /**
   * Whether the run's last report and its push are one recent pair: the push at or after the report
   * (the hub pushes on a report), and both only just now. A push long after its report (more work,
   * unreported), or a report after its push, is no such pair.
   */
  function reportedAndPushed(runId: string): boolean {
    const reported = store.evidenceNotes(runId).at(-1)?.at;
    const pushed = store.runPush(runId)?.at;
    if (reported === undefined || pushed === undefined || pushed < reported) return false;
    return now() - reported <= REPORTED_EXIT_WINDOW_MS;
  }

  /** A hub message stayed unsent on a seat's prompt line through every quick Enter: FLIGHT hears of it (#2425). */
  function unsentToFlight(seatId: string, runId: string, ticket: string | null) {
    return () => {
      const flight = flightSeat(config)?.seat;
      if (flight === undefined) return;
      store.addComms({
        at: now(),
        from: COMMS_MC,
        senderKind: "hub",
        to: flight.id,
        ticket,
        ref: ticket,
        text: `${seatId}: run ${runId}'s Claude may have the hub's message unsent on its prompt line: after several Enters the hub could not see it go. While it is still there and no dialog is open, the hub presses Enter again once a minute. If a dialog is open in its workspace, the hub calls you with it: answer it with answer_dialog.`,
      });
    };
  }

  function onExit(
    l: Live,
    e: { code: number | null; signal: string | null; reason?: string; retake?: true; at?: number },
  ): void {
    const seatId = l.info.seat.id;
    const transferPending = transferState(l.run.id)?.pending === true;
    // who or what ended it, on every exit (#2371)
    const how = [
      e.code === null ? null : `code ${e.code}`,
      e.signal === null ? null : `signal ${e.signal}`,
      e.reason ?? null,
    ].filter((p) => p !== null);
    if (how.length === 0) how.push("unknown");
    // the hub stopped its Claude, through this session or another of the run's (#2441): no crash
    const hubEnded = l.ending !== null || e.reason === CMUX_STOPPED_BY_HUB;
    log(
      `${seatId}: run ${l.run.id}'s CLI exited, ${transferPending ? "as part of its pending account transfer" : e.reason === CMUX_RESTORED_WITHOUT_SETTINGS ? "ended by the hub's cmux restore" : hubEnded ? `ended by ${l.endedBy ?? "the hub"}` : stopping ? "as the hub stops" : "on its own"} (${how.join(", ")})`,
    );
    if (transferPending) return;
    if (e.reason === CMUX_NOT_ANSWERING) {
      // a Claude the hub cannot tell is the run's own sits in the seat's shell: FLIGHT hears of it
      const flight = flightSeat(config)?.seat;
      if (flight !== undefined)
        store.addComms({
          at: now(),
          from: COMMS_MC,
          senderKind: "hub",
          to: flight.id,
          ticket: l.run.ticket,
          ref: l.run.ticket,
          text: `${seatId}: run ${l.run.id}'s own Claude did not answer within a minute of its start in the seat's workspace. The hub stops that Claude by its pid and takes the run back; a second time counts as a crash.`,
        });
    }
    clearDialog(l);
    const viewState = store.getSetting(codexCmuxViewKey(l.run.id));
    if (viewState !== null) {
      endCodexCmuxView(viewState, new Date(e.at ?? now()));
      store.deleteSetting(codexCmuxViewKey(l.run.id));
    }
    if (live.get(seatId) === l) live.delete(seatId);
    writeSeatSidebarStatus(seatId, "Idle");
    if (stopping && l.ending === null) {
      // The hub is going down: the run stays active and is resumed on the next start.
      fold(l);
      return;
    }
    // The run did not end on its own (its keeper was lost, or a reattach was not confirmed in time):
    // it is taken back once, not failed. The next such exit is a crash.
    if (
      e.retake === true &&
      l.ending === null &&
      l.endedBy === null &&
      !retakenRuns.has(l.run.id) &&
      !checkRuns.has(l.run.id)
    ) {
      retakenRuns.add(l.run.id);
      fold(l);
      log(`${seatId}: run ${l.run.id} did not end on its own; taking it back`);
      void retake(l);
      return;
    }
    // A Claude that quits just after its report and push has finished its work: no crash
    const reportedExit = l.ending === null && l.endedBy === null && reportedAndPushed(l.run.id);
    // A loop run's PR is still the run's to carry: it stays on its seat with no process, idle, for
    // the engine to set aside as usual (#2371). A line the engine owes it first resumes it.
    if (reportedExit && freshEligible(l) && !runGone(l.run.id, seatId)) {
      log(
        `${seatId}: its Claude exited after its report and push; the run stays for the engine to set aside`,
      );
      fold(l, true);
      setSeat(seatId, { state: "idle", reason: null });
      // Engine.start reconciles this event and sets the completed run aside.
      emit({ kind: "idle", seatId, runId: l.run.id, resumed: false });
      return;
    }
    if (reportedExit)
      log(`${seatId}: its Claude exited after its report and push; the run ends ok`);
    // A build seat's CLI that stopped mid-run on its own (a crash, not an end or a failed resume)
    // carries on in a fresh session of the same run, from its run notes (#2319).
    const resumeWindowMs = deps.resumeWindowMs ?? RESUME_WINDOW_MS;
    if (
      !reportedExit &&
      !hubEnded &&
      l.endedBy === null &&
      !(l.spawnedAt !== null && Date.now() - l.spawnedAt < resumeWindowMs) &&
      freshEligible(l) &&
      !runGone(l.run.id, seatId) &&
      claimFresh(l.run.id, now())
    ) {
      fold(l);
      transcripts.delete(l.run.transcriptPath);
      const info = l.info;
      const runId = l.run.id;
      log(`${seatId}: ${freshEventText("crash")}`);
      starting.add(seatId);
      void (async () => {
        try {
          if (!(await endAndRemoveKeeper(seatId, runId))) {
            const row = store.seatSession(seatId);
            if (row !== null) failResume(row, "could not end the old session for a fresh one");
            return;
          }
          const run = store.run(runId);
          const ticket = run === null ? null : await freshTicket(info, run);
          if (ticket !== null) return await relaunchFresh(info, runId, "crash", ticket);
          // with no ticket to start from, the crashed session is resumed as at a hub restart
          const row = store.seatSession(seatId);
          if (row === null || runGone(runId, seatId)) return;
          log(`${seatId}: its ticket could not be read; resuming the crashed session instead`);
          await resumeOne(row);
        } finally {
          starting.delete(seatId);
        }
      })();
      return;
    }
    // The engine's end was recorded when it began (its time and status stand).
    const byEngine = l.endedBy === "engine";
    l.run = {
      ...l.run,
      endedAt: byEngine ? (l.run.endedAt ?? now()) : (e.at ?? now()),
      status: hubEnded || reportedExit ? "ok" : "failed",
    };
    fold(l, true);
    const fresh = store.run(l.run.id);
    const parked = fresh?.loop?.hold?.kind;
    const failedReview =
      fresh?.reviewId != null && store.review(fresh.reviewId)?.state === "failed";
    const isCheck = checkRuns.has(l.run.id);
    if (
      !isCheck &&
      ((l.endedBy === null && e.reason !== CMUX_STOPPED_BY_HUB) ||
        parked === "silent" ||
        parked === "budget" ||
        failedReview)
    )
      noteMissingReport(
        l.info,
        l.run,
        { ...e, lastStderr: l.lastStderr, lastStderrAt: l.lastStderrAt },
        transcripts.get(l.run.transcriptPath)?.facts ?? null,
        l.run.endedAt as number,
      );
    transcripts.delete(l.run.transcriptPath);
    digests.delete(l.run.id);
    if (byEngine) {
      emit({ kind: "seat-free", seatId, runId: l.run.id });
      return;
    }
    // The cmux session tries this as Claude exits. Retry from the run-end path so a refused close
    // cannot leave a workspace behind without the supervisor recording and attempting its cleanup.
    if (viaCmux(l.run)) void endAndRemoveKeeper(seatId, l.run.id);
    recordEnded(l.run.id, l.run.endedAt as number, l.run.status, l.endedBy ?? "exit");
    removeRunFiles(l.run.id);
    closeRunItems(l.info, l.run.id);
    // read before the seat row changes
    const worktree = store.seatSession(seatId)?.worktree ?? null;
    void dropScratch(l.info, l.run.id, l.run.seq, worktree);
    if (hubEnded) {
      setSeat(seatId, { state: l.hold ? "stopped" : "idle", reason: null, runId: null });
    } else if (isCheck || reportedExit) {
      // a check that died is the check's answer, not an error on the seat
      setSeat(seatId, { state: "idle", reason: null, runId: null });
    } else {
      // Neither a code nor a signal: the CLI never started (its stderr event says why).
      const how = e.code ?? e.signal;
      const resumeWindow = deps.resumeWindowMs ?? RESUME_WINDOW_MS;
      const failedResume = l.spawnedAt !== null && Date.now() - l.spawnedAt < resumeWindow;
      const why = how === null ? CANNOT_START : `process exited ${how}`;
      // A CLI that ran and failed: its own last word (already cleaned and cut) says why. One that
      // never started keeps the fixed text (the spawn error names the command's path; it is logged).
      const said =
        how !== null &&
        l.lastStderr &&
        l.lastStderrAt !== null &&
        now() - l.lastStderrAt <= STDERR_RECENT_MS
          ? l.lastStderr
          : null;
      const reason = failedResume
        ? `${RESUME_FAILED}: ${said ?? why}`
        : `${why}${said === null ? "" : `: ${said}`}`;
      setSeat(seatId, { state: "error", reason: e.reason ?? reason });
    }
    emit({ kind: "run-ended", seatId, runId: l.run.id, endedBy: l.endedBy ?? "exit" });
  }

  /**
   * A dialog still open in a seat's cmux workspace after `cmuxDialogReportMs` is FLIGHT's to see:
   * a call with its question and options, which the watch delivers after its debounce. FLIGHT's own
   * dialog waits on the operator, whose HUD shows the seat waiting.
   */
  const sameDialog = (a: CmuxDialog | undefined, b: CmuxDialog) =>
    a !== undefined &&
    a.question === b.question &&
    a.options.length === b.options.length &&
    a.options.every((option, index) => option === b.options[index]);

  function clearDialog(l: Live): void {
    openDialogs.delete(l.run.id);
    clearTimeout(dialogTimers.get(l.run.id));
    dialogTimers.delete(l.run.id);
  }

  function reportDialogLater(l: Live, dialog: CmuxDialog): void {
    const runId = l.run.id;
    const seatId = l.info.seat.id;
    if (seatDef(l.info.seat).loop === "watch") return;
    clearTimeout(dialogTimers.get(runId));
    const timer = setTimeout(() => {
      dialogTimers.delete(runId);
      if (live.get(seatId)?.run.id !== runId) return;
      // The cmux record can remain needsInput after a dialog has closed or changed. Its screen
      // updates this map independently, so tell FLIGHT only about the dialog still on screen.
      if (!sameDialog(openDialogs.get(runId), dialog)) return;
      // A turn's end or exit clears the dialog; a seat no longer waiting has none open either way.
      if (store.seatSession(seatId)?.state !== "needs-input") return;
      try {
        recordSeatCall(store, l.info.repo.id, {
          seat: seatId,
          reason: cmuxDialogReason(dialog),
          ref: l.run.ticket ?? null,
          at: now(),
        });
        bus.emit("attention");
      } catch (err) {
        log(`${seatId}: could not tell FLIGHT about an open dialog: ${err}`);
      }
    }, deps.cmuxDialogReportMs ?? CMUX_DIALOG_REPORT_MS);
    timer.unref?.();
    dialogTimers.set(runId, timer);
  }

  /** Tickets whose run already lost its `mc` tools once: a second failure is FLIGHT's to read. */
  const mcpLoadFailures = new Map<string, { n: number; at: number }>();
  /** Runs whose `mc` was pending at init, until their CLI lists the tools. */
  const mcpPending = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Runs whose CLI already listed the tools, with when. Under load the hub can answer `tools/list`
   * before it reads the init line that says `mc` is pending; that late init must arm no timer.
   * Entries older than MCP_LISTED_KEEP_MS are dropped as new ones come in.
   */
  const mcpListed = new Map<string, number>();
  function clearMcpPending(runId: string): void {
    clearTimeout(mcpPending.get(runId));
    mcpPending.delete(runId);
  }
  function mcpToolsListed(runId: string): void {
    const at = now();
    for (const [id, listedAt] of mcpListed) {
      if (at - listedAt > MCP_LISTED_KEEP_MS) mcpListed.delete(id);
    }
    mcpListed.set(runId, at);
    clearMcpPending(runId);
  }

  /**
   * A run whose `mc` server failed to load cannot commit, test or report. End it with the named
   * reason and start the ticket again once; the second failure leaves the seat in error and calls
   * FLIGHT. The restart is the ordinary start, so its checks still apply.
   */
  async function mcpToolsNotLoaded(l: Live): Promise<void> {
    const { info } = l;
    const run = store.run(l.run.id) ?? l.run;
    const seatId = info.seat.id;
    if (runGone(run.id, seatId) || l.ending !== null) return;
    const reviewId = run.reviewId ?? null;
    const key = `${seatId}:${reviewId === null ? (run.ticket ?? run.id) : `review-${reviewId}`}`;
    const prior = mcpLoadFailures.get(key);
    const failures = prior !== undefined && now() - prior.at < MCP_LOAD_RETRY_WINDOW_MS ? 2 : 1;
    mcpLoadFailures.set(key, { n: failures, at: now() });
    clearMcpPending(run.id);
    if (reviewId !== null) {
      // a review starts again through the engine's own path: queued, then started once more
      noteMissingReport(
        info,
        run,
        { code: null, signal: null, lastStderr: null, error: MC_TOOLS_NOT_LOADED },
        null,
        now(),
      );
      await endRunByEngine(run.id);
      const at = now();
      if (failures === 1) {
        store.setReviewState(reviewId, ["running", "starting"], "queued", { at });
        bus.emit("attention");
        return;
      }
      mcpLoadFailures.delete(key);
      store.setReviewState(reviewId, ["running", "starting"], "failed", {
        at,
        failure: MC_TOOLS_NOT_LOADED,
      });
      recordSeatCall(store, info.repo.id, {
        seat: seatId,
        reason: `${MC_TOOLS_NOT_LOADED} (review run #${run.seq}, started again once)`,
        ref: run.ticket,
        at,
      });
      bus.emit("attention");
      return;
    }
    const issue = run.ticket === null ? NaN : Number(run.ticket.split("#").pop());
    const def = seatDef(info.seat);
    // Only a fresh ticket run starts over cleanly. A review, a resumed or woken run holds loop
    // state a new run would lose, and a scratch or watch seat has no ticket start.
    const restartable =
      Number.isInteger(issue) &&
      run.reviewId == null &&
      l.resumedAt === null &&
      def.mode !== "scratch" &&
      def.loop !== "watch" &&
      def.loop !== "audit";
    if (!restartable) {
      setSeat(seatId, { state: "error", reason: MC_TOOLS_NOT_LOADED });
      recordSeatCall(store, info.repo.id, {
        seat: seatId,
        reason: `${MC_TOOLS_NOT_LOADED} (run #${run.seq}); this kind of run is not started again automatically, and it is left as it is`,
        ref: run.ticket,
        at: now(),
      });
      bus.emit("attention");
      return;
    }
    noteMissingReport(
      info,
      run,
      { code: null, signal: null, lastStderr: null, error: MC_TOOLS_NOT_LOADED },
      null,
      now(),
    );
    await endRunByEngine(run.id);
    let again = "";
    if (failures === 1 && Number.isInteger(issue)) {
      try {
        await startRun(seatId, issue);
        return;
      } catch (err) {
        again = `; starting it again failed: ${errText(err)}`;
      }
    }
    mcpLoadFailures.delete(key);
    setSeat(seatId, { state: "error", reason: MC_TOOLS_NOT_LOADED });
    recordSeatCall(store, info.repo.id, {
      seat: seatId,
      reason: `${MC_TOOLS_NOT_LOADED} (run #${run.seq}, started again once)${again}`,
      ref: run.ticket,
      at: now(),
    });
    bus.emit("attention");
  }

  function onEvent(l: Live, e: SessionEvent): void {
    switch (e.kind) {
      case "init":
        // Codex names its thread once; a cmux run's session changes when the operator clears it
        if (l.run.vendor === "codex" || (viaCmux(l.run) && e.sessionId !== l.run.sessionId)) {
          l.run = { ...l.run, sessionId: e.sessionId };
          store.upsertRun(l.run);
          setSeat(l.info.seat.id, { cliSessionId: e.sessionId });
        }
        break;
      case "mcp-load-pending": {
        const runId = l.run.id;
        if (mcpListed.has(runId)) break;
        const timer = setTimeout(() => {
          mcpPending.delete(runId);
          void mcpToolsNotLoaded(l).catch((err: unknown) =>
            log(`${l.info.seat.id}: could not handle pending mc tools: ${errText(err)}`),
          );
        }, deps.mcpPendingMs ?? MCP_PENDING_MS);
        timer.unref?.();
        clearTimeout(mcpPending.get(runId));
        mcpPending.set(runId, timer);
        break;
      }
      case "mcp-load-failed":
        void mcpToolsNotLoaded(l).catch((err: unknown) =>
          log(`${l.info.seat.id}: could not handle failed mc tools: ${errText(err)}`),
        );
        break;
      case "needs-input":
        l.inTurn = true;
        setState(l, "needs-input", CMUX_NEEDS_INPUT_TEXT);
        if (e.dialog === undefined) clearDialog(l);
        else {
          openDialogs.set(l.run.id, e.dialog);
          reportDialogLater(l, e.dialog);
        }
        break;
      case "turn-refused":
        if (!e.active) {
          l.inTurn = false;
          setState(l, "idle", LAST_TURN_ERROR);
        }
        break;
      case "turn-start":
        clearDialog(l);
        if (l.resumedAt !== null && !runGone(l.run.id, l.info.seat.id))
          store.addLoopEvent(
            `${l.run.id}:resume-confirmed:${l.resumedAt}`,
            l.run.id,
            "Session resumed",
            now(),
          );
        l.inTurn = true;
        store.setSeatTurnStarted(l.info.seat.id, now());
        if (!l.parkedTurn) setState(l, "running", null);
        break;
      case "tool-result":
        if (
          crewProfileOf(l.info.seat.role, seatDef(l.info.seat).loop) === "flight-full" &&
          e.command !== undefined &&
          flightShellWrite(e.command)
        ) {
          const key = `flight-shell-audit:${l.run.id}:${e.toolUseId}`;
          if (store.getSetting(key) === null) {
            store.addFlightDecision({
              at: now(),
              kind: "shell",
              seatId: l.info.seat.id,
              targetRunId: l.run.id,
              ref: null,
              questionId: null,
              about: cleanText(e.command, 1500),
              decision: `Shell ${e.ok ? "completed" : "failed"}; exit ${e.exitCode ?? "not supplied"}; cwd ${cleanText(e.cwd ?? "unknown", 1000)}`,
              basis: "The Codex command completion recorded this result.",
            });
            store.setSetting(key, "recorded");
            if (flightShellBreakerWrite(e.command, flightShellContext(store, l.run.id, e.cwd)))
              noteFlightWrite(store, bus, now(), "shell", { command: cleanText(e.command, 1500) });
            bus.emit("flight");
          }
        }
        // the call has ended, however it ended: its hold goes (a Post hook may never come)
        deps.lock.release(
          { runId: l.run.id, toolUseId: e.toolUseId },
          // a wrapped call that succeeded says nothing of the check: done, never pass (#1411)
          e.ok === undefined ? undefined : !e.ok ? true : e.wrapped ? undefined : false,
        );
        // a Codex command says how it exited; a Claude call's end comes by its Post hook instead
        if (e.ok !== undefined) {
          void deps.checks?.end({ runId: l.run.id, toolUseId: e.toolUseId }, e.ok, e.exitCode);
        }
        // A replayed result was counted before this attach, so do not count it twice.
        if (
          e.bytes !== undefined &&
          e.bytes > 0 &&
          !(l.awaitingAtAttach && l.session.lines <= l.replayedBelow)
        ) {
          try {
            store.addToolResultBytes(l.run.id, e.bytes, now());
          } catch (err) {
            log(`${l.run.agentId}: could not count a tool result: ${errText(err)}`);
          }
        }
        break;
      case "result": {
        // No call is in flight once the turn has ended: whatever the run held is freed. Not for a
        // result replayed at an attach while a later turn is open: its hold is that turn's.
        // Its dialog went with it, so FLIGHT is not told of one already closed.
        if (!(l.awaitingAtAttach && l.session.lines <= l.replayedBelow)) {
          deps.lock.releaseRun(l.run.id);
          deps.checks?.dropRun(l.run.id);
          clearDialog(l);
        }
        const interrupted = l.interrupted;
        l.inTurn = false;
        l.interrupted = false;
        const cache = contextCaches.get(l);
        if (cache) {
          cache.stale = true;
          cache.retryAt = 0;
        }
        fold(l);
        if (l.parkedTurn) {
          l.parkedTurn = false; // parked stays until the next line starts a turn
        } else {
          // An interrupted turn ends `is_error` (error_during_execution): that is the interrupt.
          setState(l, "idle", e.isError && !interrupted ? LAST_TURN_ERROR : null);
          store.setSeatTurnEnded(l.info.seat.id, now());
          // a run being ended is no one's to nudge; nor is one still replaying (`onAttached` says)
          if (l.ending === null && !l.attaching) {
            emit({ kind: "idle", seatId: l.info.seat.id, runId: l.run.id, resumed: false });
            void freshAtTurnEnd(l).catch((err: unknown) =>
              log(`${l.info.seat.id}: fresh session check failed: ${errText(err)}`),
            );
          }
        }
        // after the result's effects, which a replay of it applies again without harm
        saveCursor(l);
        break;
      }
      case "attached":
        // a cmux attach began on cmux's record alone, which can say `running` long after the turn
        // ended (#2413); the driver's first poll read the screen too, and its word stands
        if (viaCmux(l.run)) l.inTurn = e.awaiting;
        onAttached(l, e.awaiting);
        break;
      case "rate-limit":
        if (e.status === "rejected") {
          l.parkedTurn = true;
          l.rateLimitedUntil = e.resetsAt;
          const until = e.resetsAt === null ? "—" : clockHm(e.resetsAt, config.operator.timezone);
          setState(l, "parked", `${RATE_LIMIT_PARK_PREFIX} until ${until}`);
        }
        break;
      case "output":
        foldSoon(l);
        break;
      case "stderr": {
        l.lastStderr = e.text;
        l.lastStderrAt = now();
        const checkRun = checkRuns.get(l.run.id);
        if (checkRun !== undefined) checkRun.stderr = e.text;
        log(`${l.info.seat.id}: ${e.text}`);
        break;
      }
      case "exit":
        onExit(l, e);
        break;
      default:
        break;
    }
  }

  /** Runs `fn` after everything queued for the seat; a failure does not block what follows. */
  function enqueue<T = void>(l: Live, fn: () => Promise<T> | T): Promise<T> {
    const p = l.chain.then(fn);
    l.chain = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  /**
   * Writes the line to the seat. `typed` is null when the CLI has it now, else true once the
   * seat's prompt took it (cmux types it when the prompt is free) and false if it never will.
   */
  function writeLine(
    l: Live,
    line: string,
    beforeWrite?: () => void,
  ): DeliveryEnvelope & { typed: Promise<boolean> | null } {
    // Reload applies focus by replacing seat objects. Never import the launch-time copy again.
    const current = findSeat(l.info.seat.id);
    if (!current)
      throw new SupervisorError(
        409,
        "Seat was removed before delivery. Restore its configuration before messaging this run.",
      );
    const envelope = instructionEnvelope(
      store,
      current.seat,
      l.run.id,
      seatDef(l.info.seat).loop === "watch",
      line,
    );
    beforeWrite?.();
    const pending = pendingPromptVersions.get(l.run.id);
    if (pending) {
      // Fail closed before any provider input. A failed send keeps the prepared identity retryable.
      pending.hash = savePromptVersion(l.run, pending.rolePath, envelope.text, pending.hash);
    }
    let typed: Promise<boolean> | null;
    try {
      typed = l.session.send(envelope.text) ?? null;
    } catch {
      throw noLive(l.info);
    }
    store.setSetting(`instruction.delivered:${l.run.id}`, envelope.revision);
    if (pending) {
      pendingPromptVersions.delete(l.run.id);
      savePromptSections(
        l.run,
        envelope.text,
        [...envelope.pieces, ...pending.briefPieces],
        pending.system,
      );
    }
    l.inTurn = true;
    l.parkedTurn = false;
    l.rateLimitedUntil = null;
    // A completed Codex interrupt leaves the seat idle until the replacement is sent.
    if (l.run.vendor === "codex") setState(l, "running", null);
    return { ...envelope, typed };
  }

  /** The messages a line carried are delivered once the seat's prompt took it, not before. */
  function whenTyped(seatId: string, typed: Promise<boolean> | null, markRead: () => void): void {
    if (typed === null) {
      markRead();
      return;
    }
    void typed.then((ok) => {
      if (!ok) return;
      try {
        markRead();
      } catch (e) {
        log(`${seatId}: could not mark its messages delivered: ${errText(e)}`);
      }
    });
  }

  async function sendInterrupt(l: Live): Promise<void> {
    try {
      await l.session.control("interrupt", {
        onSuccess: () => {
          // Codex reports interrupted turns separately from failed ones.
          if (l.run.vendor !== "codex") l.interrupted = true;
          // The cancelled call's check reservation must not outlive it (its process may linger).
          deps.checks?.interrupted?.(l.run.id);
        },
      });
    } catch (e) {
      if (e instanceof SessionControlError && e.kind === "ended") throw noLive(l.info);
      if (e instanceof SessionControlError && e.kind === "timeout")
        throw new SupervisorError(504, `${call(l.info)} did not answer the interrupt`, {
          cause: e,
        });
      throw new SupervisorError(409, `${call(l.info)} refused the interrupt: ${errText(e)}`, {
        cause: e,
      });
    }
  }

  function inClone<T>(checkout: string, fn: () => Promise<T>): Promise<T> {
    const prev = cloneQueues.get(checkout) ?? Promise.resolve();
    const p = prev.then(fn, fn);
    const tail = p.catch(() => {});
    cloneQueues.set(checkout, tail);
    void tail.then(() => {
      if (cloneQueues.get(checkout) === tail) cloneQueues.delete(checkout);
    });
    return p;
  }

  /** Python's and its tools' caches, the seat's own in the sandbox's temp root; `uv run` uses the hub's install, offline. */
  function crewPythonEnv(tmp: string, seatId: string): Record<string, string> {
    return {
      UV_NO_SYNC: "1",
      UV_OFFLINE: "1",
      UV_CACHE_DIR: `${tmp}/mc-uv-cache/${seatId}`,
      PYTHONPYCACHEPREFIX: `${tmp}/mc-pycache/${seatId}`,
      RUFF_CACHE_DIR: `${tmp}/mc-ruff-cache/${seatId}`,
      MYPY_CACHE_DIR: `${tmp}/mc-mypy-cache/${seatId}`,
      COVERAGE_FILE: `${tmp}/mc-pycache/${seatId}/.coverage`,
      PYTEST_ADDOPTS: "-p no:cacheprovider",
    };
  }

  /**
   * No git identity: a seat cannot commit, and the mc commit tool names each commit's author.
   * pnpm's store is hub-owned below crew.worktrees, never inside a worktree or seat temp root.
   * Python's caches likewise (`crewPythonEnv`). pnpm stays on its installed version (`CREW_PNPM_ENV`).
   */
  function crewEnv(
    seatId: string,
    tmp: string,
    fullGit = false,
    readOnlyReview = false,
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const k of CREW_ENV_KEYS) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    env.HOME = homedir();
    env.PATH = nodeFirstPath(process.execPath, env.PATH ?? "");
    env.TMPDIR = tmp;
    env.TMP = tmp;
    env.TEMP = tmp;
    env.CLAUDE_CODE_TMPDIR = tmp;
    env[PNPM_STORE_ENV] = sharedPnpmStoreDir(crew?.worktrees ?? "");
    const testWorkers = String(crew?.testWorkers ?? DEFAULT_TEST_WORKERS);
    env.VITEST_MAX_WORKERS = testWorkers;
    // Vitest 3 reads pool-specific caps, while Vitest 4 reads VITEST_MAX_WORKERS.
    env.VITEST_MAX_THREADS = testWorkers;
    env.VITEST_MAX_FORKS = testWorkers;
    env.PYTEST_XDIST_AUTO_NUM_WORKERS = testWorkers;
    Object.assign(env, crewPythonEnv(tmp, seatId));
    // FLIGHT's full profile pushes as the operator does: their git config and credential helper
    // apply (the seats' GIT_CONFIG_GLOBAL=/dev/null would leave `git push` with no credentials).
    // Repo hooks and the filesystem monitor stay off.
    const git: NodeJS.ProcessEnv = { ...CREW_GIT_ENV };
    if (fullGit) {
      delete git.GIT_CONFIG_GLOBAL;
      delete git.GIT_CONFIG_NOSYSTEM;
      delete git.GIT_ATTR_NOSYSTEM;
    }
    // a review with nothing installed: a stray pnpm call must not start an install from the PR
    const noInstall: NodeJS.ProcessEnv = readOnlyReview ? CREW_PNPM_NO_INSTALL_ENV : {};
    return { ...env, ...CREW_CLI_ENV, ...CREW_PNPM_ENV, ...noInstall, ...git };
  }

  /**
   * A run has ended (however it ended): its open questions close. Never throws;
   * the end itself is already recorded.
   */
  function closeRunItems(info: SeatInfo, runId: string | null): void {
    try {
      const seatId = info.seat.id;
      // only this run's questions: another run of the seat, set aside, may still wait on the operator
      if (runId === null) store.endSeatQuestions(seatId, now());
      else store.endRunQuestions(runId, now());
      bus.emit("attention");
    } catch (e) {
      log(`${info.seat.id}: could not close the run's questions: ${errText(e)}`);
    }
  }

  /** A start's docs and skills; a seat on a repo other than the hub's own also gets the hub's skills. */
  const readDocs = async (checkout: string, baseSha: string, repoId: RepoId): Promise<RepoDocs> =>
    readRepoDocsAndSkills(
      checkout,
      baseSha,
      await sharedSkillsFor(deps.config.hubRepo, deps.hubRoot, repoId),
    );
  /**
   * The commands a seat on `repo` may run: the repo's own `commands`; else this repo's pnpm
   * defaults where the hub's own files live; else the checks its CLAUDE.md Mission Control block
   * lists (a Python repo's `pytest`, not pnpm).
   */
  const commandsOf = async (repo: SeatInfo["repo"]): Promise<SeatCommands> => {
    if (repo.commands !== undefined) return repo.commands;
    if (ownsHubFiles(deps.config, repo.id)) return defaultSeatCommands();
    const rules = await deps.rules(repo.id);
    const checks = rules instanceof Error ? [] : [...rules.checks];
    return { writer: checks, review: checks };
  };
  const rolesDir = (): string => deps.rolesDir ?? join(deps.hubRoot, "roles");

  const pendingPromptVersions = new Map<
    string,
    {
      hash: string;
      rolePath: string;
      briefPieces: readonly PromptPiece[];
      system: readonly PromptPiece[] | null;
    }
  >();
  function recordPromptVersion(
    run: Run,
    rolePath: string,
    brief: string,
    briefPieces: readonly PromptPiece[],
    system: readonly PromptPiece[] | null,
  ): void {
    const current = need(run.agentId);
    const envelope = instructionEnvelope(
      store,
      current.seat,
      run.id,
      seatDef(current.seat).loop === "watch",
      brief,
    );
    // Preserve the original no-spawn guard. Final delivery replaces only this prepared identity.
    const hash = savePromptVersion(run, rolePath, envelope.text);
    pendingPromptVersions.set(run.id, { hash, rolePath, briefPieces, system });
  }
  /** Archive the prepared brief, then replace only that identity with the final queued envelope. */
  function savePromptVersion(
    run: Run,
    rolePath: string,
    brief: string,
    preparedHash?: string,
  ): string {
    const instructions = readFileSync(crewPromptPath(deps.dbPath, run.id), "utf8");
    const payload = ["developer-instructions", instructions, "first-brief", brief].join("\0");
    const hash = createHash("sha256").update(payload).digest("hex");
    store.setRunPromptVersion(run.id, hash, rolePath, now(), preparedHash);
    return hash;
  }
  function savePromptSections(
    run: Run,
    brief: string,
    briefPieces: readonly PromptPiece[],
    system: readonly PromptPiece[] | null,
  ): void {
    // a launch that kept its prompt file (a resume, a transfer) sent nothing new
    if (system === null) return;
    try {
      const instructions = readFileSync(crewPromptPath(deps.dbPath, run.id), "utf8");
      store.recordPromptSections(
        run.id,
        0,
        now(),
        mergeSections(
          promptSections(instructions, system, "role"),
          promptSections(brief, briefPieces, "orders"),
        ),
      );
    } catch (e) {
      log(`${run.agentId}: could not record the prompt's sections: ${errText(e)}`);
    }
  }

  async function deliverFirstLine(l: Live, text: string, markRead: () => void): Promise<void> {
    try {
      await enqueue(l, () => {
        whenTyped(l.run.agentId, writeLine(l, text).typed, markRead);
      });
    } catch (cause) {
      pendingPromptVersions.delete(l.run.id);
      log(`${l.run.agentId}: could not deliver first brief: ${errText(cause)}`);
      await l.session.close();
      throw new SupervisorError(
        500,
        "Could not deliver the first brief. Check prompt audit storage and current seat guidance before retrying.",
        { cause },
      );
    }
  }

  /**
   * Token and MCP files a hub that went down without seeing its processes exit left behind: their
   * tokens died with its memory. Run once the crew lock is held, before any spawn. The lock lives
   * in `crew.worktrees`, not beside the DB, so the files of every run the DB still holds active are
   * kept (their resume rewrites them); only the rest go. Every draft PR body file goes too. A
   * store that cannot say which runs are active removes nothing.
   */
  function sweepRunFiles(): void {
    try {
      const activeRows = heldSessions();
      const active = new Set(activeRows.map((r) => r.runId));
      const keeping = new Set(
        activeRows.flatMap((r) =>
          r.runId === null ? [] : [basename(crewKeeperDir(deps.dbPath, r.runId))],
        ),
      );
      const ended = store.runsActiveSince(0).filter((r) => r.endedAt !== null);
      const endedKeepers = new Map(
        ended.map((r) => [basename(crewKeeperDir(deps.dbPath, r.id)), r.id]),
      );
      const removeOrphan = (folder: string) => {
        rmSync(folder, { recursive: true, force: true });
        const runId = endedKeepers.get(basename(folder));
        if (runId !== undefined) removeRunFiles(runId);
      };
      const dir = crewDir(deps.dbPath);
      const codexHomes = new Set(
        store
          .runsActiveSince(Number.MAX_SAFE_INTEGER)
          .filter((r) => r.endedAt === null && r.vendor === "codex")
          .map((r) => basename(crewCodexDir(deps.dbPath, r.id))),
      );
      const skillsDirs = new Set(
        store
          .runsActiveSince(Number.MAX_SAFE_INTEGER)
          .filter((r) => r.endedAt === null && r.vendor !== "codex")
          .map((r) => basename(crewSkillsDir(deps.dbPath, r.id))),
      );
      for (const name of readdirSync(dir)) {
        if (CREW_CODEX_DIR.test(name) && !codexHomes.has(name)) {
          rmSync(join(dir, name), { recursive: true, force: true });
          continue;
        }
        if (CREW_SKILLS_DIR.test(name) && !skillsDirs.has(name)) {
          rmSync(join(dir, name), { recursive: true, force: true });
          continue;
        }
        // a keeper's folder of a run that is no longer active: its keeper and CLI are ended, then it goes
        if (CREW_KEEPER_DIR.test(name)) {
          const folder = join(dir, name);
          if (keeping.has(name) && !endedKeepers.has(name)) continue;
          if (!keeperAlive(folder)) {
            removeOrphan(folder);
            continue;
          }
          void endKeeper(folder, keeperEndWait(), log).then((ended) => {
            if (ended) removeOrphan(folder);
            else log(`could not end the orphan keeper in ${folder}; its folder is kept`);
          });
          continue;
        }
        // a PR body file left by a hub that died during `gh pr create`: no draft_pr runs before
        // this start, since every older process's token died with that hub
        const stale =
          CREW_PR_BODY_FILE.test(name) ||
          (RUN_SECRET_FILE.test(name) && !active.has(name.replace(RUN_SECRET_FILE, "")));
        if (!stale) continue;
        rmSync(join(dir, name), { force: true });
      }
      // Also covers a crash after the keeper folder went but before its temp root did.
      for (const run of ended) removeRunFiles(run.id);
    } catch (e) {
      log(`could not clear old run files: ${errText(e)}`);
    }
  }

  const isActive = (row: SeatSessionRow | null) =>
    row !== null && row.runId !== null && ACTIVE_SEAT_STATES.includes(row.state);

  /**
   * The one way a seat's process is spawned, fresh or resumed: the prompt file (role brief + the
   * repo's CLAUDE.md and reference index, read from verified objects at the run's base), a new
   * token with its two 0600 files, the guard hook and the sandbox for this worktree, the minimal env, and the run's transcript (appended
   * to). A resume keeps the run's own prompt file (R28). It does not know the run's base, so it
   * rebuilds a missing one from the role brief alone: never from the worktree, which is the
   * seat's to write. Registers the live seat and its events; throws when the hook command cannot
   * be built (before any token exists) or the spawn itself throws (after undoing the token and
   * files).
   */
  async function checkedLaunch(
    configured: SeatInfo,
    run: Run,
    cliSessionId: string,
    checkout: { path: string; branch: string; gitDir: string },
    resume: boolean,
    repoDocs: RepoDocs | null,
    references = "",
    keepPrompt = false,
    beforeLaunch?: () => Run | undefined,
    beforeSpawn?: (system: readonly PromptPiece[] | null) => void,
    stage?: { cli: boolean },
  ): Promise<Live> {
    const binding = transferState(run.id);
    const seated =
      binding === null
        ? configured
        : { ...configured, seat: seatForAccount(configured.seat, binding.target) };
    const commands = await commandsOf(seated.repo);
    const suiteProblem = fullSuiteProblem(seated.repo.fullSuite ?? [], commands.writer);
    if (suiteProblem !== null && seated.repo.commands === undefined)
      throw new SupervisorError(409, `repos[].full_suite: ${suiteProblem}`);
    const info = { ...seated, repo: { ...seated.repo, commands } };
    if (runBindingProblem(run, info.seat.accountId))
      throw new SupervisorError(
        409,
        "configured run account is missing or has a different provider",
      );
    await assertSeatGitVersion();
    await assertSeatGitConfig(
      checkout.path,
      [...(modeOfSeat(info.seat) === "read-only" ? [] : [checkout.path]), seatTmp(run.id)],
      [dirname(deps.dbPath)],
    );
    // Every seat receives this read-only sandbox grant, even if this repository has no pnpm
    // lockfile and therefore did not run installation.
    await prepareSharedPnpmStore(crew?.worktrees ?? "", info.seat.id);
    const unavailable = seatUnavailable(info.seat, run.model ?? undefined, run.vendor ?? "claude");
    if (unavailable) throw new SupervisorError(409, unavailable);
    if (run.vendor === "codex") {
      if (stage) stage.cli = true;
      const cliVersion = await probeCodexVersion(deps.codexCommand ?? CODEX_COMMAND);
      if (stopping) throw new Error(SHUTTING_DOWN);
      store.setRunCliVersionIfLive(run.id, cliVersion);
    }
    let inCmux = false;
    let keeperWhy = "";
    if (cmux !== null && run.vendor !== "codex") {
      try {
        await cmux.ensure();
        // the seat's own workspace in the Mission Control group; one cmux cannot make is a keeper start too
        await reconcileCmuxWorkspaces();
        inCmux = true;
      } catch (e) {
        if (!(e instanceof CmuxError)) throw e;
        // No seat may wait on cmux, FLIGHT least of all: the run starts on the keeper instead.
        log(`${info.seat.id}: ${e.message}; starting on the keeper instead`);
        keeperWhy = e.message;
      }
      if (stopping) throw new Error(SHUTTING_DOWN);
      if (inCmux) {
        // a run from before seat workspaces holds its own: it closes; the seat's own one stays
        const durableWorkspace = store.getSetting(cmuxSeatWorkspaceKey(info.seat.id));
        // in the seat's own workspace this stops the run's Claude if it still runs there
        if (!(await closeWorkspace(run.id)))
          throw new SupervisorError(409, "could not close the run's earlier cmux workspace");
        if (!(await closeSeatWorkspaces(info.seat.id, run.id)))
          throw new SupervisorError(409, "could not close the seat's earlier cmux workspace");
        // the launch is typed into the seat's shell: never into a Claude still running there
        const free =
          durableWorkspace === null
            ? true
            : await seatShellFree(durableWorkspace, info.seat.id, run.id);
        if (free === false) throw new SupervisorError(409, SEAT_WORKSPACE_BUSY);
        if (free === "guarded") {
          // a Claude the hub cannot clear holds the shell: the run starts under a keeper, nothing typed
          inCmux = false;
          keeperWhy = "a Claude cmux does not list still holds the seat's workspace";
          log(`${info.seat.id}: ${keeperWhy}; ${run.id} starts under a keeper instead`);
        } else store.deleteSetting(cmuxKeeperKey(run.id));
      }
      if (!inCmux) {
        const old = savedWorkspace(run.id);
        // two CLIs must never run one session: cmux's may still run though cmux will not answer
        if (old?.pid != null && pidAlive(old.pid))
          throw new SupervisorError(
            409,
            "the run's Claude in cmux still runs and cmux will not answer",
          );
        store.deleteSetting(cmuxWorkspaceKey(run.id));
        store.setSetting(cmuxKeeperKey(run.id), "1");
        noteKeeperStart(info.seat.id, run, keeperWhy);
      }
    }
    while (accountUpdate !== null) await accountUpdate;
    if (stopping) throw new Error(SHUTTING_DOWN);
    const bindingProblem = accountBindingProblem(config.accounts);
    if (bindingProblem) throw new SupervisorError(409, bindingProblem);
    const privateEnv =
      crewProfileOf(info.seat.role, seatDef(info.seat).loop) === "flight-full"
        ? await deps.flightEnvironment?.()
        : undefined;
    if (stopping) throw new Error(SHUTTING_DOWN);
    if (seatDef(info.seat).loop === "watch" && needsDirectionContext(store, run.id)) {
      const sha = (
        await crewGit(
          checkout.path,
          ["rev-parse", "HEAD"],
          await cloneGitDir(info.session.checkout),
          { gitDir: checkout.gitDir },
        )
      ).trim();
      store.setSetting(
        directionKey(run.id),
        JSON.stringify(await readDirectionContext(info.session.checkout, sha, resume)),
      );
    }
    const current = beforeLaunch?.();
    if (current !== undefined) run = current;
    if (stage) stage.cli = true;
    return launch(
      info,
      run,
      cliSessionId,
      checkout,
      resume,
      repoDocs,
      references,
      keepPrompt,
      beforeSpawn,
      privateEnv,
      inCmux,
    );
  }

  /**
   * The dollars one CLI session may spend: the run's budget less what its other sessions spent. The
   * CLI counts only its own session, so a run's later session, or a resume of one, would
   * otherwise get the whole budget again. A run with one session gets its whole budget. The spend
   * is the larger of the run's cost and the sum of the transcript's latest `total_cost_usd` per
   * session; this session's own figure is left out. Undefined when the run has no dollar cap.
   */
  function sessionBudget(run: Run, sessionId: string): number | undefined {
    const budget = run.profile?.profile.budgetUsd;
    if (budget == null) return undefined;
    const costs = new Map<string, number>();
    try {
      let current = "";
      for (const line of readFileSync(run.transcriptPath, "utf8").split("\n")) {
        if (!line.startsWith("{")) continue;
        const init = line.includes('"init"');
        if (!init && !line.includes('"total_cost_usd"')) continue;
        let ev: unknown;
        try {
          ev = parseJson<unknown>(line, undefined, rethrowJson);
        } catch {
          continue;
        }
        if (!isObj(ev)) continue;
        if (ev.type === "system" && ev.subtype === "init" && typeof ev.session_id === "string")
          current = ev.session_id;
        else if (ev.type === "result" && typeof ev.total_cost_usd === "number")
          costs.set(typeof ev.session_id === "string" ? ev.session_id : current, ev.total_cost_usd);
      }
    } catch {
      // no readable transcript: the run's own cost stands
    }
    const spent = Math.max(
      run.costUsd ?? 0,
      [...costs.values()].reduce((a, b) => a + b, 0),
    );
    const others = Math.max(0, spent - (costs.get(sessionId) ?? 0));
    // whole cents, rounded down, so the CLI never gets more than is left
    const cents = Math.floor((budget - others) * 100 + 1e-9) / 100;
    return Math.max(cents, MIN_SESSION_BUDGET_USD);
  }

  function launch(
    info: SeatInfo,
    run: Run,
    cliSessionId: string,
    checkout: { path: string; branch: string; gitDir: string },
    resume: boolean,
    repoDocs: RepoDocs | null,
    references = "",
    keepPrompt = false,
    beforeSpawn?: (system: readonly PromptPiece[] | null) => void,
    privateEnv?: Record<string, string>,
    /** A Claude run in a cmux workspace; false: on the keeper (`claude -p`). */
    inCmux = false,
  ): Live {
    const pause = pausedSeat(store, info.seat.id, run.id);
    if (pause) throw new SupervisorError(409, `Paused: ${pause.reason}`);
    const def = seatDef(info.seat);
    const readOnlyReview =
      run.reviewId != null && store.review(run.reviewId)?.installNote !== undefined;
    const fullAccess = crewProfileOf(info.seat.role, def.loop) === "flight-full";
    const upgradeFlight =
      fullAccess && store.getSetting(flightProfileKey(run.id)) !== FLIGHT_RUNTIME_PROFILE;
    const model =
      resume || keepPrompt
        ? resumeModel(info, run)
        : run.reviewId != null && run.model !== null
          ? run.model
          : (stepSetOf(run).model ?? info.seat.model);
    const tokenPath = crewTokenPath(deps.dbPath, run.id);
    const mcpPath = crewMcpPath(deps.dbPath, run.id);
    const hub = `http://${LOOPBACK_HOST}:${deps.hubPort}`;
    // throws for a path it cannot quote: the start is refused before a token exists
    const hookCommand = guardHookCommand({
      node: crew?.node ?? DEFAULT_CREW_NODE,
      entry: join(deps.hubRoot, HOOK_ENTRY),
      tokenFile: tokenPath,
      url: `${hub}${GUARD_CHECK_PATH}`,
    });
    const promptPath = crewPromptPath(deps.dbPath, run.id);
    let system: PromptPiece[] | null = null;
    if ((!resume && !keepPrompt) || !existsSync(promptPath) || upgradeFlight) {
      if (resume && !upgradeFlight) {
        log(
          `${info.seat.id}: prompt file missing on resume; rebuilt from the role brief, without the repo's CLAUDE.md, AGENTS.md or reference index`,
        );
      }
      // The role's prompt becomes the system prompt: only a file whose real path is in the roles folder.
      const promptFile = realpathSync(
        join(rolesDir(), def.prompt.slice(ROLE_PROMPT_DIR.length + 1)),
      );
      if (!isInside(promptFile, realpathSync(rolesDir()))) {
        throw new Error(`crew: ${def.prompt} is outside the roles folder`);
      }
      const roleBrief = readFileSync(promptFile, "utf8");
      // Repo guidance is operator-written advice for FLIGHT, not a gate used by the scheduler or
      // by seats. It is deliberately appended only to the watch seat's prompt.
      const guidance =
        def.loop === "watch"
          ? deps.config.repos.find((repo) => repo.id === info.session.repoId)?.guidance
          : undefined;
      const advice =
        guidance === undefined
          ? ""
          : [
              "# Mission Control work guidance (advice, not rules)",
              guidance.priority.length ? `Prefer priority: ${guidance.priority.join(", ")}.` : "",
              guidance.milestone.length
                ? `Prefer milestone: ${guidance.milestone.join(", ")}.`
                : "",
              guidance.labels.length
                ? `Labels (${guidance.labelMode}): ${guidance.labels.join(", ")}.`
                : "",
              guidance.avoid.length ? `Avoid: ${guidance.avoid.join(", ")}.` : "",
              guidance.direction,
            ]
              .filter((line) => line !== "")
              .join("\n");
      writeFileSync(
        promptPath,
        rolePrompt(
          roleBrief,
          repoDocs?.claudeMd ?? null,
          [advice, references].filter(Boolean).join("\n\n"),
          repoDocs?.agentsMd ?? null,
          store.instructions.active(info.seat.id).length
            ? seatInstructionBlock(store.instructions.active(info.seat.id))
            : "",
        ),
        {
          mode: 0o600,
        },
      );
      const block = (heading: string, body: string | null | undefined): number =>
        body == null || body.trim() === "" ? 0 : textBytes(`\n\n${heading}\n\n${body}`);
      system = [
        {
          section: "orders",
          bytes:
            textBytes(advice) +
            (store.instructions.active(info.seat.id).length
              ? textBytes(seatInstructionBlock(store.instructions.active(info.seat.id)))
              : 0),
        },
        {
          section: "rules",
          bytes:
            textBytes(references) +
            // the text rolePrompt carries, not the raw file
            block(
              CLAUDE_MD_HEADING,
              repoDocs?.claudeMd == null ? null : withoutHubConfig(repoDocs.claudeMd),
            ) +
            block(AGENTS_MD_HEADING, repoDocs?.agentsMd),
        },
      ];
    }
    beforeSpawn?.(system);
    // a cmux run's cursor counts the lines of the run's own workspace, so the run id stands for it
    const keeperSpawn = inCmux ? run.id : randomUUID();
    const release = grant(info, run);
    // A resume's earlier token (its process gone) is dropped before the new one is issued.
    deps.tokens.revoke(run.id);
    const token = deps.tokens.issue(info.seat.id, run.id);
    let session: CrewSession;
    try {
      // the cursor of an earlier keeper counts that keeper's lines, not this one's
      store.deleteKeeperCursor(run.id);
      for (const why of repoDocs?.skills?.refused ?? []) {
        log(`${info.seat.id}: skill left out of the run: ${why}`);
      }
      writePrivate(tokenPath, token);
      writePrivate(mcpPath, crewMcpConfig(`${hub}${MCP_PATH}`, token));
      const cwd = realpathSync(checkout.path);
      // a review seat reads nothing of its session-mates': the author's worktree is among them
      const mates =
        modeOfSeat(info.seat) === "scratch"
          ? [
              ...info.session.seats.flatMap((s) => {
                const w = s.id === info.seat.id ? null : store.seatSession(s.id)?.worktree;
                return w == null ? [] : [realish(w)];
              }),
              // a run set aside in review has no seat row to name its worktree
              ...store.offSeatRuns().flatMap((r) => {
                const w = r.loop?.hold?.worktree;
                const mate = info.session.seats.some((s) => s.id === r.agentId);
                return w == null || !mate || r.agentId === info.seat.id ? [] : [realish(w)];
              }),
            ]
          : [];
      const tmpPath = run.vendor === "codex" ? codexSeatTmp(cwd, run.id) : seatTmp(run.id);
      for (const path of [dirname(tmpPath), tmpPath]) ensurePrivateDir(path);
      const tmp = realpathSync(tmpPath);
      // made here, before the seat runs: the trim hook writes in it outside the sandbox
      if (run.vendor !== "codex") {
        const outDir = join(tmp, TOOL_OUTPUT_DIR);
        try {
          mkdirSync(outDir, { mode: 0o700 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
        const st = lstatSync(outDir);
        if (!st.isDirectory() || st.uid !== process.getuid?.())
          throw new Error("crew tool-output folder must be a directory owned by the server");
      }
      const pnpmStore = sharedPnpmStoreDir(crew?.worktrees ?? "");
      if (run.vendor === "codex")
        store.setSetting(codexTmpKey(run.id), JSON.stringify({ worktree: cwd, tmp }));
      const gitCommonDir = realpathSync(join(info.session.checkout, ".git"));
      const sandboxBase = {
        cwd,
        ...(run.vendor === "codex" ? {} : { tempRoot: tmp }),
        gitCommonDir,
        worktreeGitDir: realpathSync(checkout.gitDir),
        home: homedir(),
        dataDir: realpathSync(dirname(deps.dbPath)),
        hubRoot: existsSync(deps.hubRoot) ? realpathSync(deps.hubRoot) : deps.hubRoot,
        pnpmStoreDir: pnpmStore,
        denyRead: [
          ...seatDenyRead(deps.config, deps.hubRoot, info.session.id, mates),
          ...profileDenies(),
          ...(run.vendor === "codex"
            ? [`/tmp/claude-${process.getuid?.()}`, `/private/tmp/claude-${process.getuid?.()}`]
            : []),
        ],
      };
      const sandbox = {
        ...sandboxBase,
        toolchainDirs: seatToolchainDirs(
          process.execPath,
          process.env.PATH ?? "",
          homedir(),
          sandboxReadDenies(sandboxBase),
        ),
        allowRead: crew?.allowRead ?? [],
      };
      if (run.vendor === "codex") {
        addMcTmpExclude(gitCommonDir);
        const claudeTmpParentPath = dirname(seatTmp(run.id));
        ensurePrivateDir(claudeTmpParentPath);
        const claudeTmpParent = realpathSync(claudeTmpParentPath);
        let auth: string;
        try {
          const account = config.accounts.find((a) => a.id === info.seat.accountId);
          if (!account || runBindingProblem(run, info.seat.accountId))
            throw new Error("configured Codex account is missing or has a different provider");
          const profile = codexProfile(account);
          const path =
            account?.cliProfile === undefined && deps.codexAuthPath !== undefined
              ? deps.codexAuthPath
              : join(profile, "auth.json");
          auth = readFileSync(path, "utf8");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT")
            throw new Error("no Codex login", { cause: e });
          throw e;
        }
        const command = deps.codexCommand ?? CODEX_COMMAND;
        const dir = crewKeeperDir(deps.dbPath, run.id);
        const runDir = crewCodexDir(deps.dbPath, run.id);
        const home = join(runDir, "codex-home");
        // outside the data folder, which the seat sandbox denies: zsh could not read a .zprofile there
        const zdotdir = join(crew?.worktrees ?? "", ZSH_NODE_FIRST_DIR);
        const env = Object.fromEntries(
          Object.entries(
            crewEnv(
              info.seat.id,
              tmp,
              crewProfileOf(info.seat.role, def.loop) === "flight-full",
              readOnlyReview,
            ),
          ).filter(
            (e): e is [string, string] => !e[0].startsWith("CLAUDE_") && typeof e[1] === "string",
          ),
        );
        Object.assign(env, {
          CODEX_HOME: home,
          [CODEX_SEAT_TOKEN_ENV]: token,
          SHELL: CODEX_SHELL,
          ZDOTDIR: zdotdir,
          TMPDIR: tmp,
          TMP: tmp,
          TEMP: tmp,
          [PNPM_STORE_ENV]: pnpmStore,
          UV_CACHE_DIR: join(tmp, "uv-cache"),
          PYTHONPYCACHEPREFIX: join(tmp, "pycache"),
          RUFF_CACHE_DIR: join(tmp, "ruff-cache"),
          MYPY_CACHE_DIR: join(tmp, "mypy-cache"),
          COVERAGE_FILE: join(tmp, ".coverage"),
        });
        const marker = `mc_run="${run.id}"`;
        session = startCodexSession({
          command,
          args: ["app-server", "-c", marker],
          cwd,
          env,
          privateEnv,
          fullAccess: crewProfileOf(info.seat.role, def.loop) === "flight-full",
          transcriptPath: run.transcriptPath,
          node: crew?.node ?? DEFAULT_CREW_NODE,
          entry: join(deps.hubRoot, KEEPER_ENTRY),
          dir,
          spawn: keeperSpawn,
          marker,
          model,
          effort: runEffort(info, run),
          developerInstructions: readFileSync(promptPath, "utf8"),
          resumeThreadId: resume ? cliSessionId : null,
          outboxPath: join(runDir, CODEX_OUTBOX_FILE),
          approve: codexApprover(info, run, cwd),
          log,
          controlTimeoutMs: deps.controlTimeoutMs,
          stopGraceMs: deps.stopGraceMs,
          prepare: () => {
            mkdirSync(runDir, { recursive: true, mode: 0o700 });
            mkdirSync(home, { recursive: true, mode: 0o700 });
            mkdirSync(zdotdir, { recursive: true, mode: 0o700 });
            // a login shell's /etc/zprofile reorders PATH: put the hub's Node back first
            // (the same file for every seat, so one folder; read-only to a seat)
            writePrivate(join(zdotdir, ".zprofile"), zprofileNodeFirst(process.execPath));
            writePrivate(
              join(home, "config.toml"),
              // Close the shared parent of the Claude seats' temp roots (`crewTempRoot`): the
              // Codex root-read base would otherwise reach them. Codex's own temp root is in
              // its worktree, so this deny no longer sits above anything the seat resolves.
              codexSeatConfig(
                sandbox,
                def.mode,
                `${hub}${MCP_PATH}`,
                tmp,
                crewProfileOf(info.seat.role, def.loop) === "flight-full",
              ).replace(
                '":root"="read"',
                ['":root"="read"', `${JSON.stringify(claudeTmpParent)}="deny"`].join("\n"),
              ),
            );
            writePrivate(join(home, "auth.json"), auth);
            // a resume has no skills read; its home already holds the run's
            if (repoDocs?.skills !== undefined) {
              copySkillsToCodexHome(home, repoDocs.skills.skills);
            }
          },
        });
        if (cmux !== null) {
          void (async () => {
            try {
              await cmux.ensure();
              await reconcileCmuxWorkspaces();
              if (store.run(run.id)?.endedAt !== null) return;
              const workspace = store.getSetting(cmuxSeatWorkspaceKey(info.seat.id));
              if (workspace !== null) {
                // This note remains in the seat panel after the run's private files are removed.
                const viewDir = join(dirname(deps.dbPath), "cmux-views");
                mkdirSync(viewDir, { recursive: true, mode: 0o700 });
                const state = join(viewDir, `${run.id}.state`);
                store.setSetting(codexCmuxViewKey(run.id), state);
                await startCodexCmuxView({
                  cmux,
                  workspace,
                  transcript: run.transcriptPath,
                  state,
                });
              }
            } catch (error) {
              log(`${info.seat.id}: could not prepare its Codex cmux view: ${errText(error)}`);
            }
          })();
        }
      } else {
        const skillsDir = crewSkillsDir(deps.dbPath, run.id);
        // a resume has no skills read; the folder the start built is still there
        if (repoDocs?.skills !== undefined && repoDocs.skills.skills.length > 0) {
          writeSkillPlugin(skillsDir, info.repo.id, repoDocs.skills.skills);
        }
        const cliInput = {
          pluginDir: existsSync(join(skillsDir, ".claude-plugin")) ? skillsDir : undefined,
          commands: info.repo.commands,
          protectedFiles: info.repo.protectedFiles,
          granted: runPathGrants(store, run.id),
          workflowsOpen: info.repo.flightPowers === "superuser",
          model,
          effort: runEffort(info, run) ?? undefined,
          mode: def.mode,
          profile: crewProfileOf(info.seat.role, def.loop),
          mcTools: def.mcTools,
          runTools: runSeatGrants(config, store, { seatId: info.seat.id, runId: run.id }).filter(
            (tool) => !def.mcTools.includes(tool),
          ),
          rolePromptFile: promptPath,
          sessionId: cliSessionId,
          resume,
          area: info.seat.area,
          sandbox,
          mcpConfigFile: mcpPath,
          hook: {
            command: hookCommand,
            timeoutS: GUARD_HOOK_TIMEOUT_S,
            trim: {
              command: trimHookCommand({
                node: crew?.node ?? DEFAULT_CREW_NODE,
                entry: join(deps.hubRoot, TRIM_ENTRY),
                dir: join(tmp, TOOL_OUTPUT_DIR),
              }),
              timeoutS: TRIM_HOOK_TIMEOUT_S,
            },
          },
        } satisfies Omit<CrewCliInput, "print" | "maxBudgetUsd">;
        // print mode only: an interactive Claude has no CLI cost cap
        const keeperArgs = (sessionResume: boolean) => [
          ...(deps.commandArgs ?? []),
          ...crewCliArgs({
            ...cliInput,
            resume: sessionResume,
            print: true,
            maxBudgetUsd: sessionBudget(run, cliSessionId),
          }),
        ];
        const crewEnvironment = crewEnv(
          info.seat.id,
          tmpPath,
          crewProfileOf(info.seat.role, def.loop) === "flight-full",
          readOnlyReview,
        );
        if (inCmux && cmux !== null) {
          const ref =
            run.reviewId != null
              ? `PR ${store.review(run.reviewId)?.prNumber ?? "?"}`
              : (run.ticket ?? info.seat.role);
          const env = Object.fromEntries(
            Object.entries(crewEnvironment).filter(
              (e): e is [string, string] => typeof e[1] === "string",
            ),
          );
          const configDir = claudeConfigDir(env);
          const inWorkspace = startCmuxSession({
            cmux,
            name: `${info.seat.id} · ${ref}`,
            cwd,
            command: deps.command ?? CLAUDE_COMMAND,
            args: [...(deps.commandArgs ?? []), ...crewCliArgs({ ...cliInput, print: false })],
            env,
            claudeConfigDir: configDir,
            ...(privateEnv === undefined ? {} : { privateEnv }),
            dir: crewKeeperDir(deps.dbPath, run.id),
            transcriptPath: run.transcriptPath,
            cliSessionId,
            runId: run.id,
            messageDir: join(tmp, "mc-messages"),
            source: resume ? savedSource(run.id) : null,
            ...(store.getSetting(cmuxSeatWorkspaceKey(info.seat.id)) === null
              ? {}
              : { seatWorkspace: store.getSetting(cmuxSeatWorkspaceKey(info.seat.id)) as string }),
            save: (saved) => keepWorkspace(run.id, saved),
            keepHubStop: (stop) => keepHubStop(run.id, stop),
            dropHubStop: (stop) => dropHubStop(run.id, stop),
            log,
            unsent: unsentToFlight(info.seat.id, run.id, run.ticket),
            ...(deps.cmuxSubmitCheckMs === undefined
              ? {}
              : { submitCheckMs: deps.cmuxSubmitCheckMs }),
            ...(deps.cmuxPollMs === undefined ? {} : { pollMs: deps.cmuxPollMs }),
            ...(deps.cmuxStaleRunningMs === undefined
              ? {}
              : { staleRunningMs: deps.cmuxStaleRunningMs }),
            ...(deps.cmuxStartWaitMs === undefined ? {} : { startWaitMs: deps.cmuxStartWaitMs }),
            ...(deps.cmuxAnswerWaitMs === undefined ? {} : { answerWaitMs: deps.cmuxAnswerWaitMs }),
            ...exitGrace,
          });
          const seatWorkspace = store.getSetting(cmuxSeatWorkspaceKey(info.seat.id));
          if (seatWorkspace !== null) {
            const ticket = run.ticket ?? info.seat.role;
            store.setSetting(`cmux.seat-ticket:${info.seat.id}`, ticket);
            void cmux
              .setStatus(seatWorkspace, "mc-seat", `Running · ${ticket}`)
              .catch((error) =>
                log(`${info.seat.id}: could not write cmux seat status: ${errText(error)}`),
              );
          }
          // A start cmux could not make goes on under a keeper: no seat waits on cmux, FLIGHT least
          // of all. The workspace is closed and its Claude stopped before this runs.
          void inWorkspace.ready.then(() => {
            if (inWorkspace.alive) store.deleteSetting(keeperStreakKey(info.seat.id));
          });
          session = withKeeperFallback(inWorkspace, (reason) => {
            log(`${info.seat.id}: ${reason}; the run goes on under a keeper`);
            noteKeeperStart(info.seat.id, run, reason);
            store.setSetting(cmuxKeeperKey(run.id), "1");
            keepWorkspace(run.id, null);
            store.deleteKeeperCursor(run.id);
            const spawn = randomUUID();
            const keeper = startSession({
              command: deps.command,
              // the session cmux's Claude began, if it wrote any of it, is taken up, not begun again
              args: keeperArgs(resume || claudeTranscript(configDir, cliSessionId) !== null),
              cwd,
              transcriptPath: run.transcriptPath,
              privateEnv,
              env: crewEnvironment,
              node: crew?.node ?? DEFAULT_CREW_NODE,
              entry: join(deps.hubRoot, KEEPER_ENTRY),
              dir: crewKeeperDir(deps.dbPath, run.id),
              spawn,
              cliSessionId,
              log,
              controlTimeoutMs: deps.controlTimeoutMs,
              stopGraceMs: deps.stopGraceMs,
            });
            const l = live.get(info.seat.id);
            if (l?.run.id === run.id) l.spawn = spawn;
            return keeper;
          });
        } else
          session = startSession({
            command: deps.command,
            args: keeperArgs(resume),
            cwd,
            transcriptPath: run.transcriptPath,
            privateEnv,
            env: crewEnvironment,
            node: crew?.node ?? DEFAULT_CREW_NODE,
            entry: join(deps.hubRoot, KEEPER_ENTRY),
            dir: crewKeeperDir(deps.dbPath, run.id),
            spawn: keeperSpawn,
            cliSessionId,
            log,
            controlTimeoutMs: deps.controlTimeoutMs,
            stopGraceMs: deps.stopGraceMs,
          });
      }
    } catch (e) {
      release();
      throw e;
    }
    store.setSetting(profilePolicyKey(run.id), JSON.stringify(profileDenies()));
    if (privateEnv !== undefined)
      store.setSetting(credentialPolicyKey(run.id), credentialRevision(privateEnv));
    store.setSetting(
      runtimeProfileKey(run.id),
      fullAccess ? FLIGHT_RUNTIME_PROFILE : SEAT_RUNTIME_PROFILE,
    );
    if (fullAccess) store.setSetting(flightProfileKey(run.id), FLIGHT_RUNTIME_PROFILE);
    const l = track(info, run, session, release, {
      spawn: keeperSpawn,
      resumedAt: resume && !transferState(run.id)?.pending ? Date.now() : null,
      spawnedAt: resume ? Date.now() : null,
    });
    // the resume window runs from the CLI's start, not from the keeper's: its own boot is not the CLI's
    if (resume) {
      void session.ready.then(() => {
        if (l.spawnedAt !== null) l.spawnedAt = Date.now();
      });
    }
    return l;
  }

  function codexApprover(info: SeatInfo, run: Run, cwd: string) {
    return createCodexApprover({
      config,
      repoId: info.repo.id,
      seatId: info.seat.id,
      runId: run.id,
      mode: seatDef(info.seat).mode,
      fullAccess: crewProfileOf(info.seat.role, seatDef(info.seat).loop) === "flight-full",
      floor: (event, verdict, commandCwd) =>
        flightFloor({
          store,
          bus,
          repoId: info.repo.id,
          runId: run.id,
          seatId: info.seat.id,
          event,
          verdict,
          now: now(),
          cwd: commandCwd ?? cwd,
          rules: deps.rules,
        }),
      area: info.seat.area,
      granted: runPathGrants(store, run.id),
      cwd,
      lock: deps.lock,
      ...(deps.checks === undefined ? {} : { checks: deps.checks }),
      ...(deps.knownSecrets === undefined ? {} : { knownSecrets: deps.knownSecrets }),
      tell: (text) => {
        const l = live.get(info.seat.id);
        if (l?.run.id !== run.id) return;
        try {
          l.session.send(text);
        } catch {
          // the seat is gone; the guard hit still records the refusal
        }
      },
      superuserTools: deps.superuserTools,
      runGrants: () => runSeatGrants(config, store, { seatId: info.seat.id, runId: run.id }),
      record: (rule, text) => {
        store.addGuardHit({ agentId: info.seat.id, runId: run.id, rule, text, at: now() });
        bus.emit("guard");
      },
    });
  }

  function removeRunFiles(runId: string): void {
    pendingPromptVersions.delete(runId);
    store.deleteSetting(cmuxSourceKey(runId));
    store.deleteSetting(cmuxKeeperKey(runId));
    store.deleteSetting(cmuxHubStopKey(runId));
    void deps.reviewPreviews?.close(runId);
    try {
      if (keeperAlive(crewKeeperDir(deps.dbPath, runId))) return;
      // The Codex dir (its auth copy) goes first, whatever happens to the temp root.
      rmSync(crewCodexDir(deps.dbPath, runId), { recursive: true, force: true });
      rmSync(crewSkillsDir(deps.dbPath, runId), { recursive: true, force: true });
      const codexTmp = store.getSetting(codexTmpKey(runId));
      if (codexTmp === null) rmSync(seatTmp(runId), { recursive: true, force: true });
      else if (!removeCodexTmp(runId, codexTmp)) {
        log(`could not remove run files of ${runId}: temp root changed`);
        return;
      }
    } catch (e) {
      log(`could not remove run files of ${runId}: ${errText(e)}`);
    }
  }

  function seatTmp(runId: string): string {
    return crewTempRoot(deps.dbPath, runId, process.getuid?.() ?? 0);
  }

  function codexSeatTmp(worktree: string, runId: string): string {
    const key = createHash("sha256").update(`${deps.dbPath}:${runId}`).digest("hex").slice(0, 12);
    return join(worktree, MC_TMP_DIR_NAME, key);
  }

  function codexTmpKey(runId: string): string {
    return `codex-tmp:${runId}`;
  }

  /** A seat can write its worktree, so validate this whole path before recursive cleanup. */
  function removeCodexTmp(runId: string, value: string): boolean {
    let saved: { worktree: string; tmp: string };
    try {
      saved = parseJson<unknown>(value, undefined, rethrowJson) as {
        worktree: string;
        tmp: string;
      };
      if (typeof saved.worktree !== "string" || typeof saved.tmp !== "string") return false;
      const parent = dirname(saved.tmp);
      const key = basename(saved.tmp);
      const worktree = realpathSync(saved.worktree);
      const expected = join(worktree, MC_TMP_DIR_NAME, key);
      try {
        const parentStat = lstatSync(parent);
        if (
          !parentStat.isDirectory() ||
          parentStat.uid !== process.getuid?.() ||
          (parentStat.mode & 0o777) !== 0o700
        )
          return false;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          store.deleteSetting(codexTmpKey(runId));
          return true;
        }
        return false;
      }
      try {
        const tmpStat = lstatSync(saved.tmp);
        if (
          !tmpStat.isDirectory() ||
          tmpStat.uid !== process.getuid?.() ||
          (tmpStat.mode & 0o777) !== 0o700 ||
          realpathSync(saved.tmp) !== expected
        )
          return false;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          store.deleteSetting(codexTmpKey(runId));
          return true;
        }
        return false;
      }
      rmSync(saved.tmp, { recursive: true, force: true });
      store.deleteSetting(codexTmpKey(runId));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        store.deleteSetting(codexTmpKey(runId));
        return true;
      }
      return false;
    }
  }

  /**
   * One spawn's grant on a run: it owns the run's token, files, keeper folder and test-lock hold.
   * The returned release undoes it, unless a later spawn of the run has taken it over. Defensive, and
   * untested: the supervisor never runs two processes for one run, so a later spawn cannot exist
   * while this one lives (it would take overlapping processes no code path makes).
   */
  function grant(info: SeatInfo, run: Run): () => void {
    const spawn = {};
    spawns.set(run.id, spawn);
    return () => {
      if (spawns.get(run.id) !== spawn) return;
      spawns.delete(run.id);
      deps.tokens.revoke(run.id);
      deps.lock.releaseRun(run.id);
      for (const p of [crewTokenPath(deps.dbPath, run.id), crewMcpPath(deps.dbPath, run.id)]) {
        try {
          rmSync(p, { force: true });
        } catch (e) {
          log(`${info.seat.id}: could not remove ${p}: ${errText(e)}`);
        }
      }
      try {
        rmSync(seatTmp(run.id), { recursive: true, force: true });
      } catch (e) {
        log(`${info.seat.id}: could not remove crew temp files: ${errText(e)}`);
      }
      removeKeeper(info.seat.id, run.id);
    };
  }

  /** Removes a run's keeper folder and its cursor. Never throws. */
  function removeKeeper(seatId: string, runId: string): void {
    try {
      // a Claude still alive as its run's folder goes: the seat's next start finds it by this (#2456)
      const claude = launchedClaudeIn(crewKeeperDir(deps.dbPath, runId));
      if (claude !== null && pidAlive(claude.pid) && claude.pid !== process.pid)
        store.setSetting(
          seatClaudeKey(seatId),
          JSON.stringify({ runId, pid: claude.pid, pidStart: claude.startedAt }),
        );
      rmSync(crewKeeperDir(deps.dbPath, runId), { recursive: true, force: true });
      store.deleteKeeperCursor(runId);
      if (store.run(runId)?.endedAt != null) removeRunFiles(runId);
    } catch (e) {
      log(`${seatId}: could not remove the keeper folder of ${runId}: ${errText(e)}`);
    }
  }

  /** How long `endKeeper` waits for a keeper and CLI to take the SIGTERM: their stop grace twice, and a margin. */
  const keeperEndWait = () => 2 * (deps.stopGraceMs ?? STOP_GRACE_MS) + 5000;

  /**
   * Ends a run's keeper and CLI, then removes the folder and the cursor. A folder whose keeper is
   * not alive goes at once; one whose processes will not end is kept (and said), so the next start
   * finds it. True when the keeper is gone. Never throws.
   */
  async function endAndRemoveKeeper(seatId: string, runId: string): Promise<boolean> {
    const dir = crewKeeperDir(deps.dbPath, runId);
    try {
      if (!(await closeWorkspace(runId))) {
        log(`${seatId}: could not close the cmux workspace of ${runId}; its folder is kept`);
        return false;
      }
      if (keeperAlive(dir) && !(await endKeeper(dir, keeperEndWait(), log))) {
        log(`${seatId}: could not end the keeper of ${runId}; its folder is kept`);
        return false;
      }
    } catch (e) {
      log(`${seatId}: could not end the keeper of ${runId}: ${errText(e)}`);
      return false;
    }
    removeKeeper(seatId, runId);
    return true;
  }

  /** Registers a seat's process: its exit releases the grant, and its events reach `onEvent`. */
  function track(
    info: SeatInfo,
    run: Run,
    session: CrewSession,
    release: () => void,
    init: Partial<Live> & { spawn: string },
  ): Live {
    // First, so it runs before the seat's own exit handling: never removed, unlike `l.off`, so a
    // discarded process still revokes its token when it exits.
    session.on((e) => {
      // A retake owns this grant until it has proved the old keeper gone. Removing its folder
      // here could let a new keeper race the old one's final socket cleanup.
      if (e.kind === "exit" && e.retake !== true) release();
    });
    const l: Live = {
      info,
      session,
      run,
      chain: Promise.resolve(),
      inTurn: false,
      interrupted: false,
      parkedTurn: false,
      ending: null,
      endedBy: null,
      hold: false,
      rateLimitedUntil: null,
      lastFoldAt: 0,
      foldTimer: undefined,
      resumedAt: null,
      spawnedAt: null,
      off: () => {},
      lastStderr: null,
      lastStderrAt: null,
      attaching: false,
      releaseAttachBarrier: null,
      attachStartedAt: null,
      replayedBelow: 0,
      awaitingAtAttach: false,
      keeperPid: null,
      ...init,
    };
    live.set(info.seat.id, l);
    l.off = session.on((e) => onEvent(l, e));
    return l;
  }

  /** Ends a run that cannot be resumed: the run failed, the seat in error with `reason`. */
  function failResume(
    row: SeatSessionRow,
    reason: string,
    opts: {
      record?: boolean;
      exit?: Pick<NonNullable<Run["noReport"]>, "code" | "signal" | "lastStderr"> & { at: number };
    } = {},
  ): void {
    const run = row.runId === null ? null : store.run(row.runId);
    const open = run !== null && run.endedAt === null;
    if (open) {
      const at = now();
      const facts = foldOpenRun(run);
      recordEnded(run.id, at, "failed", "exit");
      removeRunFiles(run.id);
      const info = findSeat(row.seatId);
      if (info && opts.record !== false)
        noteMissingReport(
          info,
          run,
          opts.exit ?? { code: null, signal: null, lastStderr: null, error: reason },
          facts,
          opts.exit?.at ?? at,
        );
    }
    setSeat(row.seatId, { state: "error", reason });
    if (row.runId !== null) {
      // the run's token goes with it, and so does its keeper: nothing is left running for a failed run
      dropGrant(row.seatId, row.runId);
      void endAndRemoveKeeper(row.seatId, row.runId);
    }
    const info = findSeat(row.seatId);
    if (info) closeRunItems(info, run?.id ?? null);
    if (open) emit({ kind: "run-ended", seatId: row.seatId, runId: run.id, endedBy: "exit" });
    if (info && run !== null) void dropScratch(info, run.id, run.seq, row.worktree);
  }

  /**
   * A build run that may continue in a fresh CLI session (#2319): a Claude writer's ticket run on
   * its branch, in the engine's loop. Review, FLIGHT, audit, check, Codex and hand-started runs keep
   * today's resume or end.
   */
  const freshEligible = (l: Live): boolean =>
    l.run.loop != null &&
    l.run.vendor !== "codex" &&
    l.run.reviewId == null &&
    l.run.branch !== null &&
    l.run.ticket !== null &&
    !checkRuns.has(l.run.id) &&
    seatDef(l.info.seat).loop === "build" &&
    modeOfSeat(l.info.seat) === "writer";

  /** Records a fresh session's start; false (nothing recorded) once the run has had its hour's share. */
  function claimFresh(runId: string, at: number): boolean {
    const recent = parseJson<unknown>(store.getSetting(seatFreshKey(runId)), []);
    const kept = (Array.isArray(recent) ? recent : []).filter(
      (t): t is number => typeof t === "number" && at - t < SEAT_FRESH_WINDOW_MS,
    );
    if (kept.length >= SEAT_FRESH_MAX) return false;
    store.setSetting(seatFreshKey(runId), JSON.stringify([...kept, at]));
    return true;
  }

  /**
   * The open findings of the PR's latest reported review, most severe first, ten at most: one line
   * each with the file, line, summary and required fix. What a continuation or fresh session must fix.
   */
  function openFindingLines(repoId: string, prNumber: number | null | undefined): string[] {
    const review = prNumber == null ? null : store.latestReportedReview(repoId, prNumber);
    if (review === null) return [];
    const severityRank: Record<string, number> = { Critical: 0, Important: 1 };
    return store
      .findingsOf(review.id)
      .filter((finding) => finding.state === "open" && finding.resolution == null)
      .sort(
        (left, right) => (severityRank[left.severity] ?? 2) - (severityRank[right.severity] ?? 2),
      )
      .slice(0, 10)
      .map(
        (finding) =>
          `Open ${finding.severity} finding at ${finding.file}:${finding.line}: ${cleanText(finding.summary, 1500)}. Required next action: ${cleanText(finding.fix, 1500)}`,
      );
  }

  /** The ticket's run notes and the hub's events on it, as a brief shows them; null when there are none. */
  const ticketNotes = (repoId: string, ticket: string): string | null =>
    runNotesText(
      store.seatMemory.runNotes(repoId, ticket),
      store.seatMemory.ticketEvents(repoId, ticket),
    );

  /** Why the run's session should end at this turn's end, or null: its context, or a newer CLI. */
  async function freshWhy(l: Live): Promise<FreshWhy | null> {
    const context = store.digest(l.run.id)?.contextTokens ?? null;
    if (context !== null && context > (deps.seatContextRotateTokens ?? SEAT_CONTEXT_ROTATE_TOKENS))
      return "context";
    if (!l.run.cliVersion) return null;
    let current: string | null = null;
    try {
      current = await (deps.cliVersion ?? probeClaudeVersion)();
    } catch {
      return null;
    }
    return current !== null && current !== l.run.cliVersion ? "cli-version" : null;
  }

  /**
   * At a turn's end: a build seat past the context line, or on an older CLI than the one installed,
   * gets a fresh session once nothing else waits in its chain and it has not started a turn since.
   */
  async function freshAtTurnEnd(l: Live): Promise<void> {
    if (!freshEligible(l)) return;
    const why = await freshWhy(l);
    if (why === null) return;
    const seatId = l.info.seat.id;
    // a fresh session starts from the ticket: unreadable now, the seat carries on and the next
    // turn's end tries again
    const ticket = await freshTicket(l.info, l.run);
    if (ticket === null) {
      log(`${seatId}: ${freshEventText(why)}, but its ticket could not be read; it carries on`);
      return;
    }
    await enqueue(l, async () => {
      if (live.get(seatId) !== l || l.inTurn || l.ending !== null || l.attaching) return;
      if (!l.session.alive || stopping || runGone(l.run.id, seatId)) return;
      if (!claimFresh(l.run.id, now())) {
        log(
          `${seatId}: ${freshEventText(why)}, but the run has had ${SEAT_FRESH_MAX} fresh sessions this hour; it carries on`,
        );
        return;
      }
      starting.add(seatId);
      try {
        await discard(l);
        if (!(await endAndRemoveKeeper(seatId, l.run.id))) {
          const row = store.seatSession(seatId);
          if (row !== null) failResume(row, "could not end the old session for a fresh one");
          return;
        }
        await relaunchFresh(l.info, l.run.id, why, ticket);
      } finally {
        starting.delete(seatId);
      }
    });
  }

  /** The run's ticket as GitHub has it now (its body holds the plan), or null when it cannot be read. */
  async function freshTicket(info: SeatInfo, run: Run): Promise<TicketView | null> {
    const issue = issueOf(run);
    if (issue === null) return null;
    try {
      return await deps.fetchTicket(info.repo, issue);
    } catch (e) {
      log(`${info.seat.id}: could not read ${info.repo.github}#${issue}: ${errText(e)}`);
      return null;
    }
  }

  /**
   * The run's next CLI session, fresh rather than resumed: same run, branch, worktree and prompt
   * file, a new session id, and a first line built from the ticket (read by the caller), its run
   * notes, its PR's open review findings and the repo's lessons. The old process is already gone.
   * A failure ends the run as a failed resume does.
   */
  async function relaunchFresh(
    info: SeatInfo,
    runId: string,
    why: FreshWhy,
    ticket: TicketView,
  ): Promise<void> {
    const seatId = info.seat.id;
    const row = store.seatSession(seatId);
    const run = store.run(runId);
    if (row === null || run === null || row.runId !== runId || runGone(runId, seatId)) return;
    if (row.worktree === null || run.branch === null || run.ticket === null) {
      failResume(row, "could not start a fresh session: no worktree or branch recorded");
      return;
    }
    try {
      const checkout = await existingCheckout(info.session.checkout, row.worktree, run.branch);
      if (stopping || runGone(runId, seatId)) return;
      const cliSessionId = randomUUID();
      const next: Run = { ...run, sessionId: cliSessionId, ...(await startedOn(info)) };
      const l = await checkedLaunch(info, next, cliSessionId, checkout, false, null, "", true);
      // ended while it launched (the engine, the operator): the new process goes with it
      if (runGone(runId, seatId)) {
        await discard(l);
        await endAndRemoveKeeper(seatId, runId);
        return;
      }
      // recorded only now: a hub stop before this resumes the old session, which still exists
      store.upsertRun(next);
      setSeat(seatId, { cliSessionId, state: "starting", reason: null });
      await l.session.ready;
      if (!l.session.alive) throw new Error("the fresh CLI did not start");
      const brief = freshBrief({
        call: call(info),
        here: seatDef(info.seat).here,
        repo: info.repo.github,
        issue: ticket.number,
        title: ticket.title,
        body: ticket.body,
        bodyNote: cutNoteText(
          ticket.body,
          ticket.bodyTruncated,
          ticket.bodyLength ?? ticket.body.length,
        ),
        branch: run.branch,
        ...(info.repo.review !== undefined ? { repoBot: true } : {}),
        why,
        findings: openFindingLines(run.repoId, run.loop?.prNumber),
        decisions: store.answeredQuestionsOn(run.ticket, BRIEF_DECISIONS_MAX),
        runNotes: ticketNotes(run.repoId, run.ticket),
        lessons: store.seatMemory.acceptedLessons(run.repoId),
      });
      const inbox = withInbox(seatId, runId, brief);
      await deliverFirstLine(l, inbox.text, () => markInboxRead(seatId, inbox));
      store.addLoopEvent(`${runId}:fresh:${cliSessionId}`, runId, freshEventText(why), now());
      log(`${seatId}: ${freshEventText(why)}`);
    } catch (e) {
      log(`${seatId}: could not start a fresh session: ${errText(e)}`);
      // the hub is going down: the run stays active and the next hub resumes it
      if (!stopping && !runGone(runId, seatId))
        failResume(row, `could not start a fresh session: ${errText(e)}`);
    }
  }

  const keepsWorktree = (run: Run): boolean => {
    if (run.reviewId != null || !run.ticket || !run.branch || run.loop?.phase === "done")
      return false;
    const card = store.boardCardOf(run.ticket);
    if (card?.repoId === run.repoId && card.closed) return false;
    return !store
      .pullRequestsOnTicket(run.repoId, run.ticket)
      .some((pr) => pr.branch === run.branch && pr.state === "merged");
  };

  /** The run's branch when its PR merged, or closed on a closed ticket: it goes with the worktree. */
  const branchToDrop = (run: Run): { deleteBranch: string } | Record<string, never> => {
    if (run.reviewId != null || !run.ticket || !run.branch) return {};
    const pr = store.pullRequestOfBranch(run.repoId, run.branch);
    if (pr?.state === "merged") return { deleteBranch: run.branch };
    const card = store.boardCardOf(run.ticket);
    return pr?.state === "closed" && card?.repoId === run.repoId && card.closed
      ? { deleteBranch: run.branch }
      : {};
  };

  /**
   * Removes a review run's scratch worktree once the run is over. Never throws: a failure is
   * logged and raised as the same blocked note the engine's end raises.
   */
  async function dropScratch(
    info: SeatInfo,
    runId: string,
    seq: number,
    worktree: string | null,
  ): Promise<void> {
    if (worktree === null) return;
    const ended = store.run(runId);
    // an unfinished ticket run keeps its worktree: the next run on the ticket carries on in it
    if (ended && keepsWorktree(ended)) return;
    const seatId = info.seat.id;
    try {
      await inClone(info.session.checkout, () =>
        removeCheckout(info.session.checkout, worktree, {
          force: true,
          ...(ended ? branchToDrop(ended) : {}),
        }),
      );
    } catch (e) {
      log(`${seatId}: could not remove ${worktree}: ${errText(e)}`);
      try {
        store.raiseNote({
          key: `cleanup:${runId}`,
          kind: "blocked",
          runId,
          seatId,
          repoId: info.repo.id,
          text: `${call(info)}'s worktree for run #${seq} could not be removed; remove ${worktree} by hand.`,
          at: now(),
        });
        bus.emit("attention");
      } catch (err) {
        log(`${seatId}: could not record the cleanup note: ${errText(err)}`);
      }
    }
  }

  /**
   * With more than one session, worktrees still directly in `crew.worktrees` (made before each
   * session had a folder) are readable by every seat until their runs end: said once at start.
   */
  function noteFlatWorktrees(): void {
    if (!crew || crew.sessions.length < 2) return;
    const seatIds = crew.sessions.flatMap((s) => s.seats.map((x) => x.id));
    let names: string[];
    try {
      names = readdirSync(crew.worktrees);
    } catch {
      return;
    }
    const n = names.filter((name) => seatIds.some((id) => name.startsWith(`${id}-`))).length;
    if (n > 0) {
      log(
        `crew: ${n} worktrees of other sessions are in the old flat layout and stay readable until their runs end`,
      );
    }
  }

  /**
   * Review worktrees no active run owns (left by a crash, or by a run that ended while the hub
   * was down) are removed. Never throws.
   */
  async function sweepScratch(): Promise<void> {
    if (!crew) return;
    const list = (dir: string): string[] => {
      try {
        return readdirSync(dir);
      } catch (e) {
        // a session folder not made yet is not worth a line
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" || dir === crew.worktrees) {
          log(`could not list ${dir}: ${errText(e)}`);
        }
        return [];
      }
    };
    for (const session of crew.sessions) {
      // a review worktree is in its session's folder, or flat if it was made before the folders
      const found = [crew.worktrees, join(crew.worktrees, session.id)].flatMap((dir) =>
        list(dir).map((name) => join(dir, name)),
      );
      for (const seat of [...session.seats]) {
        if (modeOfSeat(seat) !== "scratch") continue;
        const mine = `${seat.id}-review-`;
        for (const path of found) {
          const name = basename(path);
          if (!name.startsWith(mine) || !/^\d+$/.test(name.slice(mine.length))) continue;
          try {
            await inClone(session.checkout, async () => {
              // read inside the queue: a review being started by now owns its path
              const row = store.seatSession(seat.id);
              const runEnd = row?.runId == null ? undefined : store.run(row.runId)?.endedAt;
              const active = row?.worktree === path && runEnd === null;
              if (active || starting.has(seat.id) || live.has(seat.id)) return;
              await removeCheckout(session.checkout, path, { force: true });
            });
          } catch (e) {
            log(`${seat.id}: could not remove ${path}: ${errText(e)}`);
          }
        }
      }
    }
    // after the worktrees above are gone: a private pnpm store outlives a worktree that was
    // removed some other way, and a crash leaves one behind
    try {
      const n = await sweepPnpmStores([
        crew.worktrees,
        ...crew.sessions.map((session) => join(crew.worktrees, session.id)),
      ]);
      if (n > 0) log(`crew: removed ${n} pnpm stores of worktrees that no longer exist`);
    } catch (e) {
      log(`could not sweep pnpm stores: ${errText(e)}`);
    }
  }

  /**
   * Revokes the token and frees the test-lock holds of a run whose process the hub does not
   * reattach, and removes its token files. Never throws.
   */
  function dropGrant(seatId: string, runId: string): void {
    try {
      deps.tokens.revoke(runId);
      deps.lock.releaseRun(runId);
      for (const p of [crewTokenPath(deps.dbPath, runId), crewMcpPath(deps.dbPath, runId)]) {
        rmSync(p, { force: true });
      }
    } catch (e) {
      log(`${seatId}: could not drop the grant of ${runId}: ${errText(e)}`);
    }
  }

  /**
   * Folds a run's transcript into its (still open) row, as Stop does for a run with no process, so
   * the end that follows keeps what the seat did while no hub was watching. Never throws a fold's
   * failure: the next read of the transcript (the backfill) has it.
   */
  function foldOpenRun(run: Run): ReturnType<typeof foldPath> {
    const r: Run = { ...run };
    let facts: ReturnType<typeof foldPath> = null;
    try {
      facts = foldPath(new Map(), run.transcriptPath, undefined, run.vendor);
      if (facts) applyFacts(r, facts);
      store.upsertRun(r, facts !== null);
      if (facts) persistDigest(store, digests, run.id, facts.digest);
    } catch (e) {
      log(`${run.agentId}: could not fold run ${run.id}: ${errText(e)}`);
    }
    return facts;
  }

  /** Held unended runs are recovered even after an error; stopped seats stay stopped. */
  function heldSessions(): SeatSessionRow[] {
    const rows = new Map(store.activeSeatSessions().map((row) => [row.seatId, row]));
    for (const { seatId } of store.liveSeatRuns()) {
      if (rows.has(seatId)) continue;
      const row = store.seatSession(seatId);
      if (row !== null) rows.set(seatId, row);
    }
    return [...rows.values()].filter((row) => row.state !== "stopped");
  }

  /**
   * Takes each active run's seat back after the lock is taken (spec §8b.2), once, in order. A seat
   * still running under its keeper is attached to: the lines it wrote meanwhile are replayed and
   * nothing is respawned or sent. A run whose CLI exited while no hub was attached is ended
   * `failed`. A run with no keeper (a reboot) is resumed with `--resume` in its own worktree; one
   * whose keeper speaks another version has the keeper ended first, so two CLIs never run one
   * session. A run that cannot be taken back is failed with the reason. One row's failure never
   * stops the others; a store that cannot list the runs is logged (the caller catches it, so no
   * rejection escapes).
   */
  function reattach(): Promise<void> {
    if (reattaching !== null) return reattaching;
    reattaching = (async () => {
      const heldRunIds = new Set(store.liveSeatRuns().map(({ run }) => run.id));
      for (const run of store.runsActiveSince(0)) {
        // A supervisor-owned generated session with no seat session was saved before its seat
        // existed. Observed loops use their own transcript paths and never have a crew session.
        const abandonedStart =
          run.transcriptPath === crewTranscriptPath(deps.dbPath, run.id) &&
          run.sessionId !== null &&
          RUN_SESSION_ID.test(run.sessionId);
        if (
          run.endedAt !== null ||
          heldRunIds.has(run.id) ||
          starting.has(run.agentId) ||
          // a run set aside is off its seat by design; its hold is its own record
          run.loop?.hold?.worktree != null ||
          !abandonedStart
        )
          continue;
        // its keeper may have outlived the start: one still running keeps the run for the next start
        if (!(await endAndRemoveKeeper(run.agentId, run.id))) continue;
        const at = now();
        store.upsertRun({ ...run, endedAt: at, status: "failed" });
        recordEnded(run.id, at, "failed", "exit");
        removeRunFiles(run.id);
        dropGrant(run.agentId, run.id);
        emit({ kind: "run-ended", seatId: run.agentId, runId: run.id, endedBy: "exit" });
      }
      // only when a restart cut a check off: any other start claims its recoveries without waiting
      if (staleChecks()) await endStaleChecks();
      for (const row of heldSessions()) {
        if (stopping) return;
        await recoverSession(row);
      }
    })().finally(() => {
      reattaching = null;
    });
    return reattaching;
  }

  async function recoverSession(row: SeatSessionRow, retry = false): Promise<void> {
    // With no config write pending, claim recovery before start() returns to its caller.
    while (accountUpdate !== null) await accountUpdate;
    const current = store.seatSession(row.seatId);
    if (
      row.runId === null ||
      current?.runId !== row.runId ||
      current.state === "stopped" ||
      store.run(row.runId)?.endedAt !== null
    )
      return;
    row = current;
    const seat = findSeat(row.seatId)?.seat;
    const run = store.run(row.runId ?? "");

    const l = live.get(row.seatId);
    if (starting.has(row.seatId) || l?.session.alive || l?.ending != null) return;
    starting.add(row.seatId);
    try {
      if (l !== undefined) {
        fold(l);
        l.off();
        await l.session.detach();
        live.delete(row.seatId);
      }
      const transfer = transferState(row.runId as string);
      if (seat && run) {
        const dir = crewKeeperDir(deps.dbPath, run.id);
        if (runBindingProblem(run, seat.accountId)) {
          if (!(await endProcess(dir, run.id, keeperEndWait()))) return;
          dropGrant(row.seatId, run.id);
          setSeat(row.seatId, {
            state: "error",
            reason: "configured run account is missing or has a different provider",
          });
          return;
        }
        const denied = parseJson(store.getSetting(profilePolicyKey(run.id)), []) as string[];
        const flight = crewProfileOf(seat.role, seatDef(seat).loop) === "flight-full";
        const credentialsChanged =
          flight &&
          deps.flightEnvironment !== undefined &&
          store.getSetting(credentialPolicyKey(run.id)) !==
            credentialRevision(await deps.flightEnvironment());
        if (
          credentialsChanged ||
          (flight
            ? store.getSetting(flightProfileKey(run.id)) !== FLIGHT_RUNTIME_PROFILE
            : (store.getSetting(runtimeProfileKey(run.id)) ?? SEAT_RUNTIME_PROFILE) !==
              SEAT_RUNTIME_PROFILE) ||
          profileDenies().some((profile) => !denied.includes(profile))
        ) {
          if (!(await endProcess(dir, run.id, keeperEndWait()))) return;
          dropGrant(row.seatId, run.id);
          if (
            deps.cliHold?.reason != null ||
            stopping ||
            seatUnavailable(seat, run.model ?? undefined, run.vendor ?? "claude")
          )
            return;
          if (!transfer?.pending) return await resumeOne(row);
        }
        if (seatUnavailable(seat, run.model ?? undefined, run.vendor ?? "claude")) return;
      }
      // Startup can attach a safe keeper while held; later retries only validate its safety.
      if (retry && deps.cliHold?.reason != null) return;
      if (transfer?.pending) {
        if (deps.cliHold?.reason != null) {
          log(`${row.seatId}: resume held: ${deps.cliHold.reason}`);
          return;
        }
        try {
          const moving = moveAccount(row.seatId, transfer);
          transfers.set(row.seatId, moving);
          try {
            await moving;
          } finally {
            transfers.delete(row.seatId);
          }
        } catch (e) {
          log(`${row.seatId}: account transfer recovery failed: ${errText(e)}`);
          setSeat(row.seatId, {
            state: "error",
            reason: "account transfer interrupted; run retained for recovery",
          });
        }
      } else await takeBack(row);
    } catch (e) {
      log(`${row.seatId}: could not resume: ${errText(e)}`);
      try {
        failResume(row, `${RESUME_FAILED}: ${cleanText(errText(e), STDERR_TEXT_MAX).trim()}`);
      } catch {
        // the store is failing too: already logged
      }
    } finally {
      starting.delete(row.seatId);
    }
  }

  async function resumeRun(runId: string): Promise<void> {
    if (!mayAct() || stopping) return;
    if (reattaching !== null) {
      // Discovery can finish while Claude recovery is still running; recover Codex after it.
      if (store.run(runId)?.vendor !== "codex") return;
      await reattaching;
    }
    if (!mayAct() || stopping) return;
    const run = store.run(runId);
    if (run === null || runGone(runId, run.agentId)) return;
    const row = store.seatSession(run.agentId);
    if (row !== null) await recoverSession(row, true);
  }

  function resumeDeferredRuns(): Promise<void> {
    if (recoveringDeferred !== null) return recoveringDeferred;
    recoveringDeferred = (async () => {
      if (reattaching !== null) await reattaching;
      if (!mayAct() || stopping || deps.cliHold?.reason != null) return;
      for (const runId of deferredRecoveries) {
        const run = store.run(runId);
        if (run === null || runGone(runId, run.agentId)) {
          deferredRecoveries.delete(runId);
          continue;
        }
        if (pausedSeat(store, run.agentId)) continue;
        await resumeRun(runId);
        if (live.get(run.agentId)?.session.alive || runGone(runId, run.agentId))
          deferredRecoveries.delete(runId);
      }
    })().finally(() => {
      recoveringDeferred = null;
    });
    return recoveringDeferred;
  }

  async function readOnlyCheckout(info: SeatInfo, row: SeatSessionRow, run: Run) {
    const path = row.worktree;
    if (path === null) throw new Error("no worktree recorded");
    return inClone(info.session.checkout, async () => {
      const checkout =
        crewProfileOf(info.seat.role, seatDef(info.seat).loop) === "flight-full"
          ? await existingFlightCheckout(info.session.checkout, path)
          : await existingReadOnlyCheckout(info.session.checkout, path, run.branch);
      if (runGone(run.id, row.seatId)) throw new Error("run ended during checkout validation");
      if (run.branch !== null) {
        const current = store.run(run.id);
        if (current === null) throw new Error("run missing");
        store.upsertRun({ ...current, branch: null });
        run.branch = null;
      }
      return { branch: "", ...checkout };
    });
  }

  /** One active run's seat after a restart: attach to its keeper, record its end, or resume it. */
  async function takeBack(row: SeatSessionRow): Promise<void> {
    const runId = row.runId;
    if (runId === null) return;
    const dir = crewKeeperDir(deps.dbPath, runId);
    const cursor = store.keeperCursor(runId);
    let checkoutMissing = false;
    let checkoutProblem = "could not resume: checkout missing";
    const info = findSeat(row.seatId);
    const run = store.run(runId);
    if (info && run?.endedAt === null && run.reviewId == null) {
      const def = seatDef(info.seat);
      if (def.mode === "read-only" && def.loop !== "plan") {
        try {
          const checkout = await readOnlyCheckout(info, row, run);
          if (def.loop === "watch" && needsDirectionContext(store, run.id)) {
            const sha = (
              await crewGit(
                checkout.path,
                ["rev-parse", "HEAD"],
                await cloneGitDir(info.session.checkout),
                { gitDir: checkout.gitDir },
              )
            ).trim();
            store.setSetting(
              directionKey(run.id),
              JSON.stringify(await readDirectionContext(info.session.checkout, sha, true)),
            );
          }
        } catch (error) {
          if (error instanceof DirectionContextError) checkoutProblem = error.message;
          if (runGone(runId, row.seatId)) return;
          // Discover the keeper first: an exit keeps its reason; a missing keeper goes through resume.
          checkoutMissing = true;
        }
      }
    }
    if (runGone(runId, row.seatId) || stopping) return;
    const found = viaCmux({ id: runId, vendor: row.vendor })
      ? await attachWorkspace(row, runId)
      : await attachSession({
          dir,
          // the cursor counts the lines of the keeper it was taken from; any other keeper is read from 0
          // Codex needs earlier item paths and unresolved requests even before the saved cursor.
          from: (h) => (row.vendor === "codex" ? 0 : cursor?.spawn === h.spawn ? cursor.line : 0),
          // A Claude keeper from before #798 never saw a `result` (the CLI does not print `type`
          // first), so it says a turn is open after every turn, and the seat would wait on it forever
          // (FLIGHT never woken). The transcript says whether the CLI is between turns. One gap: a
          // keeper whose transcript write failed holds later lines in memory only, so the file can end
          // at an older result while a turn runs. The seat then looks idle until the turn's next line
          // starts a turn again (a replayed one does at once).
          awaiting: (h) =>
            h.awaiting &&
            (row.vendor === "codex" ||
              h.parsedResults === true ||
              run === null ||
              !endsAtResult(run.transcriptPath)),
          raw: row.vendor === "codex",
          controlTimeoutMs: deps.controlTimeoutMs,
          stopGraceMs: deps.stopGraceMs,
          log,
        });
    // The attach awaited: the operator or the engine may have ended the run meanwhile. Whoever did
    // recorded the end and set the seat; nothing here may overwrite it.
    const moved = () => store.seatSession(row.seatId)?.runId !== runId;
    if (moved()) {
      // whoever ended the run found no process to end, so the run's token and holds are still here
      dropGrant(row.seatId, runId);
      if (found.kind === "attached") await found.session.close();
      // endRunByEngine may be ending this folder too (no live entry): same pids, forced removal
      await endAndRemoveKeeper(row.seatId, runId);
      return;
    }
    if (found.kind === "attached") {
      if (stopping) return found.session.detach();
      if (checkoutMissing) {
        dropGrant(row.seatId, runId);
        await found.session.close();
        if (runGone(runId, row.seatId)) return;
        return failResume(row, checkoutProblem);
      }
      // no await before the seat is tracked: the replay's first line must find its listeners
      return attachOne(row, runId, found.session, found.hello, cursor);
    }
    if (stopping) return;
    if (found.kind === "exited") {
      // The CLI exited while no hub was attached: the end is recorded as the exit path would.
      dropGrant(row.seatId, runId);
      const how = found.exit.code ?? found.exit.signal;
      const said = recentStderr(found.exit, found.exit.at)?.trim() ?? "";
      return failResume(
        row,
        how === null
          ? found.exit.endReason === null
            ? CANNOT_START
            : said
          : `process exited ${how}${said === "" ? "" : `: ${said}`}`,
        { exit: found.exit },
      );
    }
    // No keeper to attach to: a reboot took it, or it speaks a version this hub does not.
    if (found.version !== null) {
      log(`${row.seatId}: keeper speaks version ${found.version}; ending it before the resume`);
    }
    dropGrant(row.seatId, runId);
    if (deps.cliHold?.reason != null) {
      // the run stays active; the release of the hold resumes it
      log(`${row.seatId}: resume held: ${deps.cliHold.reason}`);
      return;
    }
    // Two CLIs must never run one session: the old keeper and its CLI are gone before the resume.
    const ended = await endProcess(dir, runId, keeperEndWait());
    if (moved()) return;
    if (!ended) {
      log(`${row.seatId}: could not end the old keeper`);
      return failResume(row, `${RESUME_FAILED}: could not end the old keeper`);
    }
    return resumeOne(row);
  }

  /**
   * A Claude run's workspace, when its record and its process are both still there: the driver that
   * takes it over, and what `attachOne` needs of a keeper's hello. Anything else is "gone", and the
   * run resumes in a new workspace.
   */
  async function attachWorkspace(
    row: SeatSessionRow,
    runId: string,
  ): Promise<
    | {
        kind: "attached";
        session: CrewSession;
        hello: Pick<KeeperHello, "spawn" | "lines" | "awaiting">;
      }
    | { kind: "gone"; version: null }
  > {
    const gone = { kind: "gone", version: null } as const;
    const run = store.run(runId);
    // the hub was stopping the run's Claude when it went down, and that Claude is gone: the run
    // ends as that stop, at its time, through a session over it (#2441)
    const stop = savedHubStop(runId);
    const savedNow = stop === null ? null : savedWorkspace(runId);
    if (
      stop !== null &&
      !pidAlive(stop.pid) &&
      // a stop of the run's other Claude says nothing of this one, which the checks below take over
      (savedNow === null || savedNow.pid === null || savedNow.pid === stop.pid) &&
      cmux !== null &&
      run !== null &&
      row.cliSessionId !== null
    ) {
      const durable = store.getSetting(cmuxSeatWorkspaceKey(row.seatId)) === stop.workspace;
      log(
        `${row.seatId}: run ${runId}'s Claude (pid ${stop.pid}) is gone; the hub had stopped it at ${new Date(stop.at).toISOString()}`,
      );
      return {
        kind: "attached",
        session: attachCmuxSession({
          cmux,
          name: `${row.seatId} · ${run.ticket ?? ""}`,
          cwd: row.worktree ?? "",
          command: deps.command ?? CLAUDE_COMMAND,
          args: [],
          env: {},
          dir: crewKeeperDir(deps.dbPath, runId),
          transcriptPath: run.transcriptPath,
          cliSessionId: row.cliSessionId,
          runId,
          messageDir: join(seatTmp(runId), "mc-messages"),
          save: (state) => keepWorkspace(runId, state),
          log,
          workspace: stop.workspace,
          ...(durable ? { seatWorkspace: stop.workspace } : {}),
          pid: stop.pid,
          ...(stop.pidStart === undefined ? {} : { pidStart: stop.pidStart }),
          source: null,
          hubStop: stop,
        }),
        hello: { spawn: runId, lines: 0, awaiting: false },
      };
    }
    const saved = savedWorkspace(runId);
    if (
      cmux === null ||
      saved === null ||
      saved.pid === null ||
      !pidAlive(saved.pid) ||
      run === null ||
      row.cliSessionId === null
    )
      return gone;
    // The seat's own workspace outlives its runs: the run's live Claude there is taken over, never
    // launched over, even while cmux cannot say what runs in it (just after an Update).
    const durable = store.getSetting(cmuxSeatWorkspaceKey(row.seatId)) === saved.workspace;
    let record: Awaited<ReturnType<Cmux["agents"]>>[number] | undefined;
    try {
      record = (await cmux.agents()).find(
        (a) => a.workspaceId === saved.workspace && a.pid === saved.pid,
      );
      // cmux keeps no record of some sessions: Claude's live pid in the open workspace stands for it
      if (
        record === undefined &&
        !durable &&
        !(await cmux.workspaces()).some((w) => w.id === saved.workspace)
      )
        return gone;
    } catch (e) {
      log(`${row.seatId}: cmux would not say what runs in its workspace: ${errText(e)}`);
      if (!durable) return gone;
    }
    let messageDir = join(seatTmp(runId), "mc-messages");
    try {
      messageDir = join(realpathSync(seatTmp(runId)), "mc-messages");
    } catch {
      // the temp root is made at launch; a resume makes its own
    }
    const pidStart = trustedPidStart(runId, saved);
    const session = attachCmuxSession({
      cmux,
      name: `${row.seatId} · ${run.ticket ?? ""}`,
      cwd: row.worktree ?? "",
      command: deps.command ?? CLAUDE_COMMAND,
      args: [],
      env: {},
      dir: crewKeeperDir(deps.dbPath, runId),
      transcriptPath: run.transcriptPath,
      cliSessionId: row.cliSessionId,
      runId,
      messageDir,
      claudeConfigDir: claudeConfigDir(process.env),
      save: (state) => keepWorkspace(runId, state),
      keepHubStop: (stop) => keepHubStop(runId, stop),
      dropHubStop: (stop) => dropHubStop(runId, stop),
      log,
      unsent: unsentToFlight(row.seatId, runId, run.ticket),
      ...(deps.cmuxSubmitCheckMs === undefined ? {} : { submitCheckMs: deps.cmuxSubmitCheckMs }),
      ...(deps.cmuxPollMs === undefined ? {} : { pollMs: deps.cmuxPollMs }),
      ...(deps.cmuxStaleRunningMs === undefined ? {} : { staleRunningMs: deps.cmuxStaleRunningMs }),
      ...exitGrace,
      workspace: saved.workspace,
      ...(durable ? { seatWorkspace: saved.workspace } : {}),
      pid: saved.pid,
      ...(pidStart === undefined ? {} : { pidStart }),
      // the durable cursor outlives the workspace setting, which a fresh resume has not yet given one
      source: savedSource(runId) ?? saved.source ?? null,
      // the hub was stopping this Claude when it went down and it is not gone yet: when it goes, the run
      // ends as that stop, never as a crash (#2449)
      ...(stop !== null &&
      (stop.pid === saved.pid || (pidStart !== undefined && stop.at >= pidStart))
        ? { hubStop: stop }
        : {}),
    });
    return {
      kind: "attached",
      session,
      // with no record the driver's first poll reads the turn state from the screen
      hello: {
        spawn: runId,
        lines: 0,
        awaiting: record !== undefined && record.lifecycle !== "idle",
      },
    };
  }

  /**
   * Takes over a seat whose CLI kept running under its keeper: no spawn, no resume and no "Carry
   * on" line (`resumedAt` stays null). The seat's turn state comes from the replay and the keeper's
   * `awaiting`; nothing is sent until the replay is in (`attached`).
   */
  async function attachOne(
    row: SeatSessionRow,
    runId: string,
    session: CrewSession,
    hello: Pick<KeeperHello, "spawn" | "lines" | "awaiting">,
    cursor: KeeperCursor | null,
  ): Promise<void> {
    const info = findSeat(row.seatId);
    const run = store.run(runId);
    const refuse = async (reason: string) => {
      dropGrant(row.seatId, runId);
      await session.close();
      return failResume(row, reason, { record: reason !== RESUME_MODE_CHANGED });
    };
    if (info === undefined) return refuse("could not resume: seat removed");
    if (run === null) return refuse(`${RESUME_FAILED}: run missing`);
    // No branch is needed: nothing is checked out again (a watch or plan run has none).
    let refusal: string | null = null;
    if (run.endedAt !== null) {
      refusal = `${RESUME_FAILED}: run already ended`;
    } else if (row.cliSessionId === null) {
      refusal = `${RESUME_FAILED}: CLI session ID missing`;
    } else if ((modeOfSeat(info.seat) === "scratch") !== (run.reviewId != null)) {
      refusal = RESUME_MODE_CHANGED; // a scratch seat takes back only review runs
    }
    if (refusal !== null) return refuse(refusal);
    let developerInstructions = "";
    if (row.vendor === "codex") {
      try {
        if (row.worktree === null) return refuse(CANNOT_START);
        developerInstructions = readFileSync(crewPromptPath(deps.dbPath, runId), "utf8");
      } catch {
        return refuse(CANNOT_START);
      }
    }
    // restoreRuns has put the token back; this makes sure of it for a hub that did not run it
    try {
      deps.tokens.adopt(row.seatId, runId, readFileSync(crewTokenPath(deps.dbPath, runId), "utf8"));
    } catch (e) {
      log(`${row.seatId}: could not read the token of ${runId}: ${errText(e)}`);
    }
    let unblock = () => {};
    const chain = new Promise<void>((r) => {
      unblock = r;
    });
    let driver: CrewSession;
    try {
      driver =
        row.vendor === "codex"
          ? attachCodexSession(
              {
                from: cursor?.spawn === hello.spawn ? cursor.line : 0,
                threadId: row.cliSessionId as string,
                fullAccess:
                  crewProfileOf(info.seat.role, seatDef(info.seat).loop) === "flight-full",
                cwd: row.worktree as string,
                developerInstructions,
                model: resumeModel(info, run),
                outboxPath: join(crewCodexDir(deps.dbPath, run.id), CODEX_OUTBOX_FILE),
                effort: runEffort(info, run),
                approve: codexApprover(info, run, row.worktree ?? ""),
                controlTimeoutMs: deps.controlTimeoutMs,
                log,
              },
              session as KeeperSession,
            )
          : session;
    } catch (e) {
      return refuse(`${CANNOT_START}: ${errText(e)}`);
    }
    const l = track(info, run, driver, grant(info, run), {
      spawn: hello.spawn,
      attaching: true,
      attachStartedAt: now(),
      replayedBelow: hello.lines,
      awaitingAtAttach: hello.awaiting,
      keeperPid: readPidFile(crewKeeperDir(deps.dbPath, runId), KEEPER_PID_FILE),
      inTurn: hello.awaiting,
      parkedTurn: hello.awaiting && row.state === "parked",
      rateLimitedUntil: cursor?.spawn === hello.spawn ? cursor.rateLimitedUntil : null,
      chain,
    });
    let off = () => {};
    l.releaseAttachBarrier = () => {
      l.releaseAttachBarrier = null;
      off();
      unblock();
    };
    off = driver.on((e) => {
      if (e.kind !== "attached" && e.kind !== "exit") return;
      l.releaseAttachBarrier?.();
    });
  }

  /** The replay is in: the seat's state is what the keeper's lines say. */
  function onAttached(l: Live, awaiting: boolean): void {
    const seatId = l.info.seat.id;
    l.attaching = false;
    l.releaseAttachBarrier?.();
    l.inTurn ||= awaiting;
    fold(l, true);
    saveCursor(l);
    const row = store.seatSession(seatId);
    if (row === null) return;
    if (row.state === "starting" && !awaiting && l.session.lines === 0) {
      // The hub went down before the brief was sent: the CLI has no conversation to continue.
      l.off();
      if (live.get(seatId) === l) live.delete(seatId);
      starting.add(seatId);
      void l.session
        .close()
        .then(() => failResume(row, `${RESUME_FAILED}: initial brief was not sent`))
        .finally(() => starting.delete(seatId));
      return;
    }
    if (l.inTurn) return;
    // A turn that ended while the hub was down left the row `running` (or waiting on a dialog):
    // its result came before the cursor and is not replayed. The CLI is at its prompt (#2318).
    if (row.state === "running" || row.state === "needs-input") {
      setState(l, "idle", null);
      // its end is not known: the hub saw it no sooner than now
      if ((row.lastTurnEndedAt ?? 0) < (row.lastTurnStartedAt ?? 0))
        store.setSeatTurnEnded(seatId, now());
    }
    emit({ kind: "idle", seatId, runId: l.run.id, resumed: false });
  }

  /** Records where in its keeper's output the hub has got to, for the next hub to replay from. */
  function saveCursor(l: Live): void {
    try {
      store.setKeeperCursor({
        runId: l.run.id,
        spawn: l.spawn,
        line: l.session.lines,
        rateLimitedUntil: l.rateLimitedUntil,
      });
    } catch (e) {
      log(`could not save the keeper cursor of ${l.run.id}: ${errText(e)}`);
    }
  }

  function errorDirectionMessage(error: unknown): string {
    return error instanceof DirectionContextError
      ? `${RESUME_FAILED}: ${error.message}`
      : `${RESUME_FAILED}: ${CANNOT_START}`;
  }

  async function resumeOne(row: SeatSessionRow): Promise<void> {
    const info = findSeat(row.seatId);
    if (!info) return failResume(row, "could not resume: seat removed");
    const run = row.runId === null ? null : store.run(row.runId);
    if (run === null) return failResume(row, `${RESUME_FAILED}: run missing`);
    if (run.endedAt !== null) return failResume(row, `${RESUME_FAILED}: run already ended`);
    if (row.cliSessionId === null) {
      return failResume(row, `${RESUME_FAILED}: CLI session ID missing`);
    }
    if ((modeOfSeat(info.seat) === "scratch") !== (run.reviewId != null)) {
      return failResume(row, RESUME_MODE_CHANGED, { record: false }); // a scratch seat resumes only review runs
    }
    const def = seatDef(info.seat);
    const readOnly = def.mode === "read-only" && def.loop !== "plan";
    if (run.branch === null && run.reviewId == null && !readOnly && def.loop !== "watch") {
      return failResume(row, `${RESUME_FAILED}: no branch recorded for the run`);
    }
    let checkout: { path: string; branch: string; gitDir: string } | null = null;
    try {
      if (row.worktree === null) throw new Error("no worktree recorded");
      if (run.reviewId != null) {
        // still the clone's worktree, detached at the review's sha
        const sha = store.review(run.reviewId)?.sha ?? "";
        checkout = {
          branch: "",
          ...(await existingScratch(info.session.checkout, row.worktree, sha)),
        };
      } else if (readOnly) {
        checkout = await readOnlyCheckout(info, row, run);
      } else if (run.branch !== null) {
        // still the clone's worktree, its git dirs not redirected, still on the run's branch
        checkout = await existingCheckout(info.session.checkout, row.worktree, run.branch);
      } else if (seatDef(info.seat).loop === "watch") {
        checkout = {
          branch: "",
          ...(await existingDetached(info.session.checkout, row.worktree)),
        };
      }
    } catch {
      // failed below, unless the run was ended meanwhile
    }
    // The checkout check awaited: the engine or the operator may have ended the run meanwhile. Whoever did
    // recorded the end and set the seat; a resume must not launch for it or overwrite the seat.
    if (runGone(run.id, row.seatId)) return;
    if (checkout === null) return failResume(row, "could not resume: checkout missing");
    if (stopping) return;
    let l: Live;
    try {
      // A spawn that fails asynchronously, or a CLI that cannot find the session, exits inside
      // the resume window: the exit handler records it.
      l = await checkedLaunch(info, run, row.cliSessionId, checkout, true, null);
    } catch (e) {
      log(`${row.seatId}: could not start: ${errText(e)}`);
      if (e instanceof SupervisorError && e.status === 409 && pausedSeat(store, row.seatId)) {
        deferredRecoveries.add(run.id);
        return;
      }
      return failResume(row, errorDirectionMessage(e));
    }
    // Keep the error that the successful resume is about to replace in Activity.
    if (row.state === "error") {
      const why = row.reason ? `: ${row.reason}` : "";
      try {
        store.addAgentEvent({
          agentId: row.seatId,
          at: now(),
          from: row.state,
          to: "idle",
          text: `${HUD_STATE_LABEL[row.state]} → ${HUD_STATE_LABEL.idle}${why} (run #${run.seq} resumed)`,
        });
      } catch (e) {
        log(`${row.seatId}: could not record its previous state: ${errText(e)}`);
      }
    }
    try {
      setSeat(row.seatId, { state: "idle", reason: RESUMED });
    } catch (e) {
      // Not recorded as resumed: discard the process rather than leave one nobody can see.
      l.off();
      if (live.get(row.seatId) === l) live.delete(row.seatId);
      void l.session.close();
      throw e;
    }
    emit({ kind: "idle", seatId: row.seatId, runId: run.id, resumed: true });
  }

  async function discard(l: Live): Promise<void> {
    fold(l);
    if (l.foldTimer !== undefined) clearTimeout(l.foldTimer);
    l.off();
    await l.session.close();
    if (live.get(l.info.seat.id) === l) live.delete(l.info.seat.id);
  }

  async function moveAccount(
    seatId: string,
    transfer: AccountTransfer,
  ): Promise<AccountTransferResult> {
    const refused = (reason: string): AccountTransferResult => ({ outcome: "refused", reason });
    const row = store.seatSession(seatId);
    const run = row?.runId == null ? null : store.run(row.runId);
    const info = findSeat(seatId);
    if (!info || !row || !run || !row.worktree || !row.cliSessionId || run.endedAt !== null)
      return refused("seat has no run to move");
    const target = config.accounts.find((a) => a.id === transfer.target);
    if (!target || target.vendor !== run.vendor) {
      if (!(await endProcess(crewKeeperDir(deps.dbPath, run.id), run.id, keeperEndWait())))
        return refused("old CLI process could not be safely ended");
      dropGrant(seatId, run.id);
      setSeat(seatId, {
        state: "error",
        reason: "transfer account is missing or has a different provider",
      });
      return refused("transfer account is missing or has a different provider");
    }
    const save = () => store.setSetting(transferKey(run.id), JSON.stringify(transfer));
    // A replaced keeper may already have receipted the previous continuation.
    // Its replacement needs a new delivery, while user-message IDs stay stable.
    const superseded = new Set(transfer.supersededContinuationIds ?? []);
    if (transfer.continuationId) superseded.add(transfer.continuationId);
    transfer.supersededContinuationIds = [...superseded];
    transfer.continuationId = randomUUID();
    const outboxPath = join(crewCodexDir(deps.dbPath, run.id), CODEX_OUTBOX_FILE);
    // A late source receipt can rewrite the file from its older in-memory queue.
    // Persist the snapshot before yielding, including across a hub restart.
    transfer.queued = [
      ...new Map<string, string>([
        ...(transfer.queued ?? []),
        ...(existsSync(outboxPath) ? readOutbox(outboxPath) : []),
      ]),
    ].filter(([id]) => id !== transfer.handoffId && !superseded.has(id));
    save();
    const old = live.get(seatId);
    if (old) {
      await old.chain;
      await discard(old);
    } else {
      if (
        !(await endProcess(
          crewKeeperDir(deps.dbPath, run.id),
          run.id,
          deps.stopGraceMs ?? STOP_GRACE_MS,
        ))
      )
        return refused("old CLI process could not be safely ended; run retained for recovery");
    }
    dropGrant(seatId, run.id);
    if (stopping) return refused(SHUTTING_DOWN);
    const sourceSessionId = row.cliSessionId;
    const checkout =
      run.reviewId != null
        ? {
            branch: "",
            ...(await existingScratch(
              info.session.checkout,
              row.worktree,
              store.review(run.reviewId)?.sha ?? "",
            )),
          }
        : run.branch === null
          ? { branch: "", ...(await existingDetached(info.session.checkout, row.worktree)) }
          : await existingCheckout(info.session.checkout, row.worktree, run.branch);
    if (stopping || runGone(run.id, seatId)) return refused(SHUTTING_DOWN);
    const mergeOutbox = (handoff = false) => {
      const entries = existsSync(outboxPath)
        ? new Map<string, string>(readOutbox(outboxPath))
        : new Map<string, string>();
      for (const id of superseded) entries.delete(id);
      for (const [id, text] of transfer.queued ?? []) entries.set(id, text);
      if (!handoff)
        entries.set(
          transfer.continuationId as string,
          "Continue your work after the account transfer.",
        );
      else entries.delete(transfer.continuationId as string);
      if (handoff) {
        if (transfer.handoffSessionId !== sourceSessionId) {
          transfer.handoffId = randomUUID();
          transfer.handoffSessionId = sourceSessionId;
        }
        const current = store.run(run.id) ?? run;
        const queued = [...entries];
        entries.clear();
        entries.set(
          transfer.handoffId as string,
          transferBrief({
            call: call(info),
            ticket: run.ticket,
            title: run.ticketTitle ?? null,
            branch: run.branch,
            summary: current.summary,
            plan: current.latestPlan ?? null,
          }),
        );
        for (const [id, text] of queued) if (id !== transfer.handoffId) entries.set(id, text);
      }
      // The keeper receipts survive both a refused resume and a hub restart.
      if (existsSync(run.transcriptPath)) {
        for (const line of readFileSync(run.transcriptPath, "utf8").split("\n")) {
          try {
            const receipt = parseJson<{ type?: unknown; id?: unknown } | undefined>(
              line,
              undefined,
              rethrowJson,
            );
            if (receipt === undefined) continue;
            if (receipt.type === CODEX_DELIVERY && typeof receipt.id === "string")
              entries.delete(receipt.id);
          } catch {
            // A partial final transcript line has no receipt yet.
          }
        }
      }
      mkdirSync(crewCodexDir(deps.dbPath, run.id), { recursive: true, mode: 0o700 });
      writePrivate(outboxPath, JSON.stringify([...entries]));
      transfer.queued = [...entries].filter(([id]) => id !== transfer.handoffId);
      save();
    };
    let launched: Live | undefined;
    const attempt = async (accountId: string, resume: boolean): Promise<Live | null> => {
      const bound = { ...info, seat: seatForAccount(info.seat, accountId) };
      try {
        mergeOutbox(!resume);
        launched = await checkedLaunch(
          bound,
          store.run(run.id) ?? run,
          sourceSessionId,
          checkout,
          resume,
          null,
          "",
          true,
        );
        await launched.session.ready;
        if (launched.session.alive) return launched;
      } catch (e) {
        log(`${seatId}: account transfer launch failed: ${errText(e)}`);
      }
      if (launched) await discard(launched);
      launched = undefined;
      return null;
    };
    let outcome: "resumed" | "fresh" = "resumed";
    let moved = await attempt(transfer.target, true);
    if (!moved && !stopping) {
      outcome = "fresh";
      moved = await attempt(transfer.target, false);
    }
    if (stopping) return refused(SHUTTING_DOWN);
    if (!moved) {
      transfer.target = transfer.source;
      // A failed fresh start must not deliver its handoff to the recovered source.
      if (transfer.handoffId && existsSync(outboxPath)) {
        const entries = new Map<string, string>(readOutbox(outboxPath));
        entries.delete(transfer.handoffId);
        writePrivate(outboxPath, JSON.stringify([...entries]));
      }
      save();
      moved = await attempt(transfer.source, true);
      transfer.pending = false;
      delete transfer.queued;
      save();
      if (!moved) {
        setSeat(seatId, {
          state: "error",
          reason: "account transfer failed; source resume failed; run retained",
        });
        return refused("account transfer failed; source resume failed; run retained for recovery");
      }
      setSeat(seatId, { state: "idle", reason: null });
      return refused("account transfer failed; source session recovered");
    }
    transfer.pending = false;
    delete transfer.queued;
    save();
    if (!moved.inTurn) setSeat(seatId, { state: "idle", reason: null });
    emit({ kind: "idle", seatId, runId: run.id, resumed: outcome === "resumed" });
    return { outcome };
  }

  async function transferAccount(
    seatId: string,
    accountId: string,
  ): Promise<AccountTransferResult> {
    const refused = (reason: string): AccountTransferResult => ({ outcome: "refused", reason });
    const info = need(seatId);
    refuseWhileHeld();
    if (starting.has(seatId) || transfers.has(seatId)) return refused("seat is busy");
    const row = store.seatSession(seatId);
    const run = row?.runId == null ? null : store.run(row.runId);
    if (!run || run.endedAt !== null || row?.cliSessionId == null || row.worktree === null)
      return refused("seat has no run to move");
    if ((modeOfSeat(info.seat) === "scratch") !== (run.reviewId != null))
      return refused("seat mode changed; run cannot be transferred");
    const source = config.accounts.find((a) => a.id === info.seat.accountId);
    const target = config.accounts.find((a) => a.id === accountId);
    if (!source || !target) return refused("unknown account");
    if (target.vendor !== source.vendor || target.vendor !== (run.vendor ?? "claude"))
      return refused("destination must use the same provider");
    if (target.id === source.id) return refused("destination uses the same login");
    if (target.vendor !== "codex")
      return refused("provider cannot isolate an independently logged-in CLI profile");
    const problem = accountBindingProblem([source, target]);
    if (problem !== null) return refused(problem);
    if (live.get(seatId)?.ending != null) return refused("seat is ending");
    const transfer: AccountTransfer = { source: source.id, target: target.id, pending: true };
    store.setSetting(transferKey(run.id), JSON.stringify(transfer));
    starting.add(seatId);
    const moving = moveAccount(seatId, transfer)
      .catch((e: unknown) => {
        log(`${seatId}: account transfer failed: ${errText(e)}`);
        setSeat(seatId, {
          state: "error",
          reason: "account transfer interrupted; run retained for recovery",
        });
        return refused("account transfer interrupted; run retained for recovery");
      })
      .finally(() => {
        transfers.delete(seatId);
        starting.delete(seatId);
      });
    transfers.set(seatId, moving);
    return moving;
  }

  /**
   * Times the steps of one seat start (GitHub reads, rules, worktree and docs, the claim) and the
   * longest the event loop stood still meanwhile. A start that takes over START_SLOW_MS, or stalls
   * the loop over LOOP_STALL_MS, writes one line to the log, so a slow hub names its cause.
   */
  function startTimings(seatId: string) {
    const loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
    const began = performance.now();
    let last = began;
    const steps: string[] = [];
    return {
      step(name: string): void {
        const at = performance.now();
        steps.push(`${name} ${Math.round(at - last)}ms`);
        last = at;
      },
      done(): void {
        loop.disable();
        const total = performance.now() - began;
        const stall = loop.max / 1e6;
        if (total >= START_SLOW_MS || stall >= LOOP_STALL_MS) {
          log(
            `${seatId}: start took ${Math.round(total)}ms (event loop stalled up to ${Math.round(stall)}ms): ${steps.join(", ")}`,
          );
        }
      },
    };
  }

  async function startRun(seatId: string, issue: number, opts?: StartRunOptions) {
    const info = need(seatId);
    const unavailable = seatUnavailable(info.seat);
    if (unavailable) throw new SupervisorError(409, unavailable);
    refuseWhileHeld();
    if (info.seat.retiring) throw new SupervisorError(409, retiringText(call(info)));
    const def = seatDef(info.seat);
    const planner = def.loop === "plan";
    const readOnly = def.mode === "read-only" && !planner;
    if (def.mode === "scratch") {
      throw new SupervisorError(409, scratchStartRefusedText(call(info)));
    }
    if (def.loop === "watch") {
      throw new SupervisorError(409, watchStartRefusedText(call(info)));
    }
    if (def.loop === "audit") {
      throw new SupervisorError(409, auditStartRefusedText(call(info)));
    }
    const busy = new SupervisorError(409, `${call(info)} already has a run`);
    if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
    if (starting.has(seatId) || live.has(seatId) || isActive(store.seatSession(seatId))) {
      throw busy;
    }
    const waiting = store.offSeatRuns();
    const ref = `${info.repo.id}#${issue}`;
    const inReview = !readOnly
      ? waiting.find(
          (r) =>
            r.ticket === ref &&
            r.agentId === seatId &&
            r.loop?.phase === "review" &&
            r.loop.hold?.kind == null,
        )
      : undefined;
    const rework = wakeDueAsideRun(store, seatId);
    // Rework still goes first, except for the ticket explicitly being resumed.
    if (rework && rework.id !== inReview?.id) {
      throw new SupervisorError(409, reworkFirstText(call(info), rework.ticket ?? rework.id));
    }
    // An explicit start of a ticket in review means resume that ticket's own preserved run.
    // `wakeRun` retains its worktree and session guards, rather than creating a competing run.
    if (inReview !== undefined) {
      const branch = inReview.branch;
      if (branch === null) throw new SupervisorError(409, NOT_ASIDE);
      opts?.beforeLaunch?.(inReview);
      await wakeRun(inReview.id, { reviewResume: true });
      return { runId: inReview.id, branch };
    }
    if (!readOnly && waiting.some((r) => r.ticket === ref)) {
      throw new SupervisorError(409, ticketInReviewText(ref));
    }
    const reservesTicket = def.mode === "writer" && !planner;
    if (reservesTicket) {
      if (startingTickets.has(ref)) throw new SupervisorError(409, ticketHasRunText(ref));
      startingTickets.add(ref);
    }
    starting.add(seatId);
    let startedWorktree: string | null = null;
    const timings = startTimings(seatId);
    try {
      let ticket: TicketView | null;
      try {
        ticket = await deps.fetchTicket(info.repo, issue);
        timings.step("read the ticket");
      } catch (e) {
        throw new SupervisorError(502, `could not read ${info.repo.github}#${issue} from GitHub`, {
          cause: e,
        });
      }
      if (ticket === null) throw new SupervisorError(404, "unknown issue");
      // Every way a run starts ends here: the one eligibility check, before a worktree or a claim.
      let card = store.boardItem(info.repo.id, issue) ?? undefined;
      if (card === undefined && deps.readCard !== undefined) {
        // a card added since the last poll is on GitHub's board but not in the cache yet
        try {
          card = (await deps.readCard(info.repo.id, issue)) ?? undefined;
        } catch (e) {
          throw new SupervisorError(
            502,
            `could not read ${info.repo.github}#${issue} from GitHub`,
            {
              cause: e,
            },
          );
        }
        if (card !== undefined) {
          store.replaceBoard(info.repo.id, [
            ...store.board(info.repo.id).filter((i) => i.issueNumber !== issue),
            card,
          ]);
        }
      }
      if (card === undefined) throw new SupervisorError(422, notOnBoardText(ref));
      const rules = await deps.rules(info.repo.id);
      if (rules instanceof RepoRulesError) throw new SupervisorError(502, START_NO_RULES);
      const commands = await commandsOf(info.repo);
      timings.step("rules and commands");
      const profiles = deps.profiles?.() ?? DEFAULT_PROFILES;
      const chosen = chooseRunProfile(
        profiles,
        ticket.labels,
        card.size,
        opts?.override ?? store.profileOverride(info.repo.id, issue),
      );
      if ("refusal" in chosen) {
        throw new SupervisorError(profiles instanceof Error ? 502 : 422, chosen.refusal);
      }
      // the model and effort the loop sets for this step: checked against the seat's vendor now
      // only the seats that run the plan or build step take its settings; a read-only seat keeps its own
      const loopStep = def.loop === "plan" || def.loop === "build" ? def.loop : null;
      const stepSet = loopStep === null ? {} : loopStepSetting(loopOf(chosen.profile), loopStep);
      if (stepSet.model !== undefined || stepSet.effort !== undefined) {
        const problem = seatModelProblem({
          ...info.seat,
          model: stepSet.model ?? info.seat.model,
          lightModel: undefined,
          effort: stepSet.effort ?? info.seat.effort,
        });
        if (problem !== null) {
          throw new SupervisorError(
            422,
            loopStepSettingRefusedText(
              loopStep ?? "build",
              chosen.profile.name,
              problem.key === "effort" ? "its own effort" : "its own model",
              problem.reason,
            ),
          );
        }
      }
      const away = activeAway(store, now(), config.operator.timezone);
      const pace = paceStartCheck(store, config, now());
      if (
        away &&
        !opts?.operator &&
        (accountAtStop(config, store, info.seat.accountId, now()) ||
          awayQuotaUnknown(config, store, info.seat.accountId, now()) ||
          awayQuotaReserve(config, store, info.seat.accountId, now()))
      ) {
        throw new SupervisorError(422, AWAY_QUOTA_REFUSED);
      }
      // A detached reader does not compete for the ticket or its assignee.
      const refusal = eligibleToStart({
        ...(away && !opts?.operator
          ? { away: { pickUp: away.may.pickUp, flight: opts?.flight === true } }
          : {}),
        ...((!opts?.operator || opts.holdPace === true) && pace ? { pace } : {}),
        repoId: info.repo.id,
        issue,
        card: {
          labels: ticket.labels,
          assignees: readOnly ? [] : (card.assignees ?? []),
          blockedBy: card.blockedBy,
          size: card.size,
          status: card.status,
          state: card.state,
          closed: card.closed,
        },
        rules,
        seat: { call: call(info), area: info.seat.area, loop: def.loop },
        login: deps.login(),
        hasRun:
          !readOnly &&
          // a removed loop's or seat's open run holds no ticket (#2332)
          (store.activeTickets(agentIds(config)).has(ref) ||
            store
              .staleTakes(Number.POSITIVE_INFINITY)
              .some((r) => r.repoId === info.repo.id && r.issue === issue && r.seatId !== seatId)),
        lane: config.crew?.lane,
        laneDefault: config.crew?.laneDefault ?? false,
        body: ticket.body,
        closed: await closedReader(
          (n) => store.boardItem(info.repo.id, n)?.closed,
          info.repo,
          deps.fetchTicket,
          ticket.body,
        ),
        waits: waitReader(store, info.repo.id)(card),
      });
      if (refusal !== null) throw new SupervisorError(422, refusal);
      timings.step("eligibility checks");
      // Files the ticket lists outside the seat's area (or that a protected-file rule covers) are
      // written only on FLIGHT's logged approval; the run holds exactly those.
      const grants: string[] = [];
      if (def.mode === "writer" && !planner) {
        const extra = info.repo.protectedFiles ?? [];
        const open = info.repo.flightPowers === "superuser";
        for (const p of pathsNeedingGrant(
          info.seat.area,
          ticketPathGrants(ticket.body),
          extra,
          open,
        )) {
          const why = pathGrantProblem(p, extra, isCodex(info), open);
          if (why !== null) throw new SupervisorError(422, grantUngrantableText(p, why));
          grants.push(p);
        }
        const approved = approvedPaths(store, ref);
        const unapproved = grants.filter((p) => !approved.includes(p));
        if (unapproved.length > 0)
          throw new SupervisorError(422, grantRefusedText(ref, unapproved));
      }
      // only a build run works from the ticket's plan; planner and review runs record none
      const plan: RunPlan | undefined =
        def.loop !== "build"
          ? undefined
          : hasPlanSection(ticket.body)
            ? (store.ticketPlan(info.repo.id, ref) ?? { by: null, at: null, ref })
            : card.size !== null && !loopPlanSizes(loopOf(chosen.profile)).includes(card.size)
              ? { skipped: `Size ${card.size}` }
              : undefined;
      const title = ticket.title;
      if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
      // A CheckoutError goes out as it is: the route answers it with its own status (R26).
      // The repo's CLAUDE.md and index as origin's default branch has them, never the worktree.
      const { checkout, repoDocs, references } = await inClone(info.session.checkout, async () => {
        const where = {
          checkout: info.session.checkout,
          worktreesRoot: crew?.worktrees ?? "",
          sessionId: info.session.id,
          seatId,
          issue,
          peers: clonePeers(deps.config, deps.hubRoot),
        };
        const c = planner
          ? await preparePlanCheckout(where)
          : readOnly
            ? await prepareReadOnlyCheckout(where)
            : await prepareCheckout({
                ...where,
                title,
                mergedPullRequestBranches: store.mergedPullRequestBranches(info.repo.id),
                openPullRequestBranches: store
                  .pullRequests(info.repo.id)
                  .filter((pr) => pr.state === "open")
                  .map((pr) => pr.branch),
                pending: {
                  isPending: (path) => store.checkoutPending(path),
                  markPending: (path) => store.markCheckoutPending(path, now()),
                  clearPending: (path) => store.clearCheckoutPending(path),
                },
              });
        timings.step("worktree");
        // still under the clone lock: the tidy never sees the gap before the run row exists
        if (!planner && !readOnly) {
          startedWorktree = c.path;
          startingWorktrees.add(c.path);
        }
        const repoDocs = await readDocs(info.session.checkout, c.baseSha, info.repo.id);
        timings.step("docs and skills");
        const references = await repoReferenceIndex(info.session.checkout, c.baseSha);
        timings.step("reference index");
        return { checkout: c, repoDocs, references };
      });
      if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
      // A writer claims the ticket for this hub (another hub on the board skips an assigned card);
      // a claim GitHub refuses stops the start, since an unclaimed run could meet another hub's.
      // A planner or reviewer has no branch to share, so it leaves the assignee alone.
      if (def.mode === "writer") {
        try {
          await deps.claim?.(info.repo, issue);
        } catch (e) {
          throw new SupervisorError(502, `could not claim ${info.repo.github}#${issue} on GitHub`, {
            cause: e,
          });
        }
      }
      timings.step("claim");
      if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);

      const on = await startedOn(info);
      const startedAt = now();
      const last = store.runs(seatId, 1)[0];
      const seq = (last?.seq ?? 0) + 1;
      let runId = `${seatId}:${compactUtc(startedAt)}`;
      if (store.run(runId) !== null) runId = `${runId}-${seq}`;
      const cliSessionId = randomUUID();
      const advice = adviceFor(info.repo.id, issue, def.loop, info.seat, startedAt);
      const priorRun = opts?.loop
        ? store
            .runsOnTicket(info.repo.id, `${info.repo.id}#${issue}`)
            .filter((candidate) => candidate.branch === checkout.branch)
            .at(-1)
        : undefined;
      const prior = priorRun?.loop;
      const continuedLoop =
        opts?.loop === undefined
          ? undefined
          : {
              ...opts.loop,
              ...(prior?.mergeHold ? { mergeHold: prior.mergeHold } : {}),
              ...(prior?.controllerCheck && !prior.controllerCheck.pass
                ? { controllerCheck: prior.controllerCheck }
                : {}),
              ...(prior?.uat && !prior.uat.accepted ? { uat: prior.uat } : {}),
              ...(prior?.awaitingFlight ? { awaitingFlight: prior.awaitingFlight } : {}),
            };
      const continuation =
        priorRun === undefined
          ? null
          : (() => {
              const evidence = store.evidenceNotes(priorRun.id).at(-1)?.note;
              const findings = openFindingLines(info.repo.id, priorRun.loop?.prNumber);
              const handoffReason =
                priorRun.ticket === null
                  ? null
                  : (store
                      .flightDecisionsOnTicket(priorRun.ticket, [priorRun.id], 20)
                      .find(
                        (decision) =>
                          decision.kind === "end" && decision.targetRunId === priorRun.id,
                      )?.basis ?? null);
              if (
                priorRun.summary === null &&
                evidence === undefined &&
                findings.length === 0 &&
                handoffReason === null
              )
                return null;
              return [
                ...(handoffReason === null
                  ? []
                  : [`FLIGHT reassigned this ticket: ${handoffReason}`]),
                ...(priorRun.summary === null
                  ? []
                  : [`Earlier summary: ${cleanText(priorRun.summary, 1500)}`]),
                ...(evidence === undefined
                  ? []
                  : [`Earlier evidence: ${cleanText(evidence, 1500)}`]),
                ...findings,
              ].join("\n\n");
            })();
      const run: Run = {
        id: runId,
        agentId: seatId,
        repoId: info.repo.id,
        seq,
        startedAt,
        endedAt: null,
        status: "running",
        sessionId: cliSessionId,
        vendor: isCodex(info) ? "codex" : "claude",
        model: stepSet.model ?? info.seat.model,
        accountId: info.seat.accountId,
        effort: stepSet.effort ?? info.seat.effort ?? null,
        loopKind: def.loop,
        ...on,
        branch: planner || readOnly ? null : checkout.branch,
        ticket:
          planner || readOnly
            ? `${info.repo.id}#${issue}`
            : (inferTicket(checkout.branch, info.repo.id) ?? `${info.repo.id}#${issue}`),
        ticketTitle: title,
        costUsd: null,
        tokens: null,
        transcriptPath: crewTranscriptPath(deps.dbPath, runId),
        prs: [],
        summary: null,
        ...(continuedLoop
          ? {
              loop: {
                ...continuedLoop,
                // a ticket that lists a controller check needs the controller's pass, whatever it says later
                ...(ticketControllerCheck(ticket) === null
                  ? {}
                  : { controllerCheckRequired: true }),
              },
            }
          : {}),
        profile: { ...chosen, hash: profileHash(chosen.profile) },
        ...(plan === undefined ? {} : { plan }),
        ...(advice === null ? {} : { advice }),
      };
      if (opts?.override) store.setProfileOverride(info.repo.id, issue, opts.override, startedAt);
      store.upsertRun(run);
      let startFailed = false;
      let l: Live | undefined;
      const failStartedRun = (error: unknown) => {
        if (startFailed || store.run(runId)?.endedAt != null) return;
        // a hub stop leaves a run its seat row holds for the next hub to resume; one no row holds
        // could not be taken back, so it ends here
        if (stopping && store.seatSession(seatId)?.runId === runId) return;
        startFailed = true;
        log(`${seatId}: could not start: ${errText(error)}`);
        const at = now();
        store.upsertRun({ ...run, endedAt: at, status: "failed" });
        recordEnded(runId, at, "failed", "exit");
        removeRunFiles(runId);
        setSeat(seatId, {
          runId,
          cliSessionId,
          vendor: run.vendor,
          state: "error",
          reason:
            error instanceof SeatGitError || error instanceof DirectionContextError
              ? `${CANNOT_START}: ${error.message}`
              : CANNOT_START,
          worktree: checkout.path,
        });
        void l?.session.close();
        emit({ kind: "run-ended", seatId, runId, endedBy: "exit" });
      };
      try {
        if (priorRun !== undefined && checkout.branch) {
          const cloneGit = await cloneGitDir(info.session.checkout);
          for (const { sha, at } of store.commitsOnBranch(info.repo.id, checkout.branch)) {
            const isAncestor = await inClone(checkout.path, async () =>
              crewGit(checkout.path, ["merge-base", "--is-ancestor", sha, "HEAD"], cloneGit, {
                gitDir: checkout.gitDir,
              })
                .then(() => true)
                .catch(() => false),
            );
            if (isAncestor)
              store.addRunCommit({ runId, repoId: info.repo.id, branch: checkout.branch, sha, at });
          }
        }
        // the worktree may be one another seat left when its run stopped: that seat no longer holds it
        if (!planner && !readOnly) {
          const seatIds = (crew?.sessions ?? []).flatMap((x) => x.seats.map((m) => m.id));
          for (const other of store.seatSessions(seatIds).values()) {
            if (
              other.seatId !== seatId &&
              other.worktree === checkout.path &&
              (other.runId === null || store.run(other.runId)?.endedAt !== null)
            )
              store.setSeatSession({ ...other, worktree: null, updatedAt: startedAt });
          }
        }
        setRunPathGrants(store, runId, grants);
        claimApprovals(store, ref, grants, runId);
        // the lines report_evidence will hold the seat to, as the ticket words them now
        if (def.loop === "build" && !readOnly)
          store.setRunDoneWhen(runId, doneWhenItems(ticket.body));
        if ((checkout.leftoverChanges?.length ?? 0) > 0) {
          store.addLoopEvent(
            `${runId}:leftover-changes`,
            runId,
            `started on a worktree with ${checkout.leftoverChanges?.length} uncommitted files`,
            startedAt,
          );
        }
        let installNote: string | undefined;
        const synced = await inClone(info.session.checkout, async () => {
          const result = await syncReusedWorktree(info.session.checkout, checkout, {
            syncMain: opts?.loop !== undefined,
          });
          if (result?.kind === "merged") {
            store.addRunCommit({
              runId,
              repoId: info.repo.id,
              branch: checkout.branch,
              sha: result.sha,
              at: startedAt,
            });
            store.addLoopEvent(
              `${runId}:update:${result.sha}`,
              runId,
              mergedMainText(checkout.baseSha),
              startedAt,
            );
            installNote = await installAfterSync(
              info.session.checkout,
              checkout,
              result.before,
              crew?.worktrees ?? "",
            );
            if (installNote) {
              log(`${seatId}: ${installNote}`);
              store.addLoopEvent(
                `${runId}:update-install:${result.sha}`,
                runId,
                installNote,
                startedAt,
              );
            }
          } else if (result?.kind === "conflict") {
            const loop = store.run(runId)?.loop;
            if (loop) {
              run.loop = { ...loop, mainMerge: { mainSha: result.mainSha, files: result.files } };
              store.setRunLoop(runId, run.loop);
            }
            store.claimLine(conflictKey(runId, result.mainSha), {
              runId,
              seatId,
              origin: "engine",
              text: conflictText(result.files),
              at: startedAt,
            });
            store.addLoopEvent(
              `${runId}:update-conflict:${result.mainSha}`,
              runId,
              mainConflictText(result.mainSha, result.files.length),
              startedAt,
            );
          } else if (result?.kind === "skipped") {
            log(`${seatId}: main not brought into the reused worktree (${result.why})`);
          }
          return result;
        });
        let brief = ticketBrief({
          call: call(info),
          role: info.seat.role,
          mode: def.mode,
          loop: def.loop,
          here: def.here,
          repo: info.repo.github,
          issue,
          title,
          body: ticket.body,
          bodyTruncated: ticket.bodyTruncated,
          bodyLength: ticket.bodyLength ?? ticket.body.length,
          branch: readOnly && checkout.branch === "" ? NO_BRANCH_YET : checkout.branch,
          area: info.seat.area,
          granted: grants,
          workflowsOpen: info.repo.flightPowers === "superuser",
          commands: def.mode === "writer" ? (commands.writer ?? []) : (commands.review ?? []),
          fullSuite: info.repo.fullSuite ?? [],
          ...(info.repo.review !== undefined ? { repoBot: true } : {}),
          leftoverChanges: checkout.leftoverChanges,
          ...(run.profile ? { profile: run.profile } : {}),
          ...(def.loop === "build" && plan === undefined ? { planless: true } : {}),
          ...(def.loop === "plan"
            ? { planNote: store.plans.get(info.repo.id, issue)?.note ?? null }
            : {}),
          decisions: store.answeredQuestionsOn(
            run.ticket ?? `${info.repo.id}#${issue}`,
            BRIEF_DECISIONS_MAX,
          ),
          ...(Array.isArray(profiles) ? { profileNames: profiles.map((p) => p.name) } : {}),
          continuation,
          ...(def.loop === "build" && !readOnly
            ? {
                lessons: store.seatMemory.acceptedLessons(info.repo.id),
                // only notes an earlier run on the ticket saved: this run's own start events are no news
                runNotes:
                  run.ticket === null ||
                  store.seatMemory.runNotes(info.repo.id, run.ticket) === null
                    ? null
                    : ticketNotes(info.repo.id, run.ticket),
              }
            : {}),
        });
        if (installNote) brief += `\n\n${installNote}`;
        if (synced?.kind === "conflict") brief += `\n\n${conflictText(synced.files)}`;
        const briefPieces = [
          ticketPiece(
            ticket.body,
            cutNoteText(ticket.body, ticket.bodyTruncated, ticket.bodyLength ?? ticket.body.length),
          ),
        ];
        const inbox = withInbox(seatId, runId, brief);
        brief = inbox.text;
        try {
          l = await checkedLaunch(
            info,
            run,
            cliSessionId,
            checkout,
            false,
            repoDocs,
            references,
            false,
            () => {
              opts?.beforeLaunch?.(run);
              return undefined;
            },
            (system) => recordPromptVersion(run, def.prompt, brief, briefPieces, system),
          );
        } catch (e) {
          failStartedRun(e);
          if (e instanceof SupervisorError && e.status === 409) {
            setSeat(seatId, {
              runId: null,
              cliSessionId: null,
              state: "idle",
              reason: e.message,
              worktree: null,
            });
            throw e;
          }
          throw new SupervisorError(
            500,
            e instanceof SeatGitError || e instanceof DirectionContextError
              ? `${CANNOT_START}: ${e.message}`
              : CANNOT_START,
            { cause: e },
          );
        }
        const session = l.session;
        setSeat(seatId, {
          runId,
          cliSessionId,
          vendor: run.vendor,
          state: "starting",
          reason: null,
          worktree: checkout.path,
        });
        // The keeper starts the CLI and reports a failure (no such command, a bad cwd) once it has
        // answered. The Codex handshake also confirms its seat floor: do not even put a brief in
        // its outbox until that confirmation has succeeded.
        await session.ready;
        if (!session.alive) {
          await session.close();
          throw new SupervisorError(500, CANNOT_START);
        }
        // The CLI prints nothing (not even init) until its first line: the brief goes at once.
        await deliverFirstLine(l, brief, () => markInboxRead(seatId, inbox));
        return { runId, branch: checkout.branch };
      } catch (e) {
        if (store.run(runId)?.endedAt != null) throw e;
        failStartedRun(e);
        throw e;
      }
    } finally {
      timings.step("launch");
      timings.done();
      starting.delete(seatId);
      if (reservesTicket) startingTickets.delete(ref);
      if (startedWorktree !== null) startingWorktrees.delete(startedWorktree);
    }
  }

  async function startWatch(
    seatId: string,
    opts?: { first?: string; firstPieces?: readonly PromptPiece[]; operator?: boolean },
  ): Promise<{ runId: string }> {
    const { runId } = await startDetached(seatId, opts ?? {});
    return { runId };
  }

  async function startAudit(seatId: string, opts?: { first?: string }): Promise<{ runId: string }> {
    const { runId } = await startDetached(seatId, { ...(opts ?? {}), audit: true });
    return { runId };
  }

  /**
   * A run in a detached checkout of the default branch, started through `checkedLaunch`. The watch
   * seat's start, and (`opts.check`, which gets the checkout's path and returns the one line to
   * send) the live check of a CLI update on a build seat: that one is not stopped by the CLI hold
   * and is not given the watch brief, an inbox or a prompt version. A check start that fails takes
   * its worktree with it and leaves the seat idle.
   */
  async function startDetached(
    seatId: string,
    opts: {
      first?: string;
      firstPieces?: readonly PromptPiece[];
      check?: (checkout: string) => string;
      /** The AUDIT seat's start: its loop is `audit`, and its brief carries the pack. */
      audit?: boolean;
      operator?: boolean;
      /** Set once the check has got as far as invoking the new CLI (before that, a failure is not its). */
      stage?: { cli: boolean };
    },
  ): Promise<{ runId: string; worktree: string }> {
    const info = need(seatId);
    const def = seatDef(info.seat);
    const check = opts.check;
    const unavailable = seatUnavailable(info.seat);
    if (unavailable) throw new SupervisorError(409, unavailable);
    if (check === undefined) refuseWhileHeld();
    if (check === undefined && def.loop !== (opts.audit === true ? "audit" : "watch")) {
      throw new SupervisorError(
        409,
        opts.audit === true ? notAuditSeatText(call(info)) : notWatchSeatText(call(info)),
      );
    }
    if (info.seat.retiring) throw new SupervisorError(409, retiringText(call(info)));
    if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
    if (starting.has(seatId) || live.has(seatId) || isActive(store.seatSession(seatId))) {
      throw new SupervisorError(409, `${call(info)} already has a run`);
    }
    starting.add(seatId);
    let prepared: string | null = null;
    try {
      // No ticket and no branch: a detached checkout of the default branch, for reading only.
      const { checkout, repoDocs, references } = await inClone(info.session.checkout, async () => {
        const c = await prepareDetachedCheckout({
          checkout: info.session.checkout,
          worktreesRoot: crew?.worktrees ?? "",
          sessionId: info.session.id,
          name: check === undefined ? watchCheckoutName(seatId) : cliCheckCheckoutName(seatId),
          peers: clonePeers(deps.config, deps.hubRoot),
        });
        return {
          checkout: c,
          repoDocs: await readDocs(info.session.checkout, c.baseSha, info.repo.id),
          references: await repoReferenceIndex(info.session.checkout, c.baseSha),
        };
      });
      prepared = checkout.path;
      // read before the run row exists: a slow or failed pack never leaves a run "running"
      const pack = opts.audit === true ? ((await deps.auditPack?.(seatId)) ?? "{}") : "{}";
      if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);

      const on = await startedOn(info, check !== undefined);
      const startedAt = now();
      const last = store.runs(seatId, 1)[0];
      const seq = (last?.seq ?? 0) + 1;
      let runId = `${seatId}:${compactUtc(startedAt)}`;
      if (store.run(runId) !== null) runId = `${runId}-${seq}`;
      const cliSessionId = randomUUID();
      const run: Run = {
        id: runId,
        agentId: seatId,
        repoId: info.repo.id,
        seq,
        startedAt,
        endedAt: null,
        status: "running",
        sessionId: cliSessionId,
        vendor: isCodex(info) ? "codex" : "claude",
        model: info.seat.model,
        accountId: info.seat.accountId,
        effort: info.seat.effort ?? null,
        ...on,
        branch: null,
        ticket: null,
        costUsd: null,
        tokens: null,
        transcriptPath: crewTranscriptPath(deps.dbPath, runId),
        prs: [],
        summary: null,
      };
      if (check !== undefined) {
        checkRuns.set(runId, { stderr: null });
        // a restart in the middle ends this run (it is nobody's to adopt); see endStaleChecks
        store.setSetting(cliCheckRunKey(seatId), runId);
      }
      store.upsertRun(run);
      const first = opts.first;
      const brief =
        check !== undefined
          ? check(checkout.path)
          : opts.audit === true
            ? auditBrief({ call: call(info), repo: info.repo.github, pack })
            : watchBrief({
                call: call(info),
                repo: info.repo.github,
                seats: info.session.seats
                  .filter((s) => seatDef(s).mode === "writer")
                  .map((s) => ({ call: seatCallSign(s.id), area: s.area })),
                fullSuite: info.repo.fullSuite ?? [],
              });
      const inbox =
        check !== undefined
          ? { text: brief, messageIds: [] as readonly string[] }
          : withInbox(
              seatId,
              runId,
              first !== undefined && first.trim() !== "" ? `${brief}\n\n${first}` : brief,
            );
      const firstBrief = inbox.text;
      let l: Live;
      try {
        l = await checkedLaunch(
          info,
          run,
          cliSessionId,
          { path: checkout.path, branch: "", gitDir: checkout.gitDir },
          false,
          repoDocs,
          references,
          false,
          undefined,
          check !== undefined
            ? undefined
            : (system) =>
                recordPromptVersion(run, def.prompt, firstBrief, opts.firstPieces ?? [], system),
          opts.stage,
        );
      } catch (e) {
        log(`${seatId}: could not start: ${errText(e)}`);
        const at = now();
        store.upsertRun({ ...run, endedAt: at, status: "failed" });
        recordEnded(runId, at, "failed", "exit");
        removeRunFiles(runId);
        setSeat(seatId, {
          runId,
          cliSessionId,
          vendor: run.vendor,
          state: check === undefined ? "error" : "idle",
          reason:
            check === undefined && (e instanceof SeatGitError || e instanceof DirectionContextError)
              ? `${CANNOT_START}: ${e.message}`
              : check === undefined
                ? CANNOT_START
                : null,
          worktree: check === undefined ? checkout.path : null,
        });
        emit({ kind: "run-ended", seatId, runId, endedBy: "exit" });
        if (e instanceof SupervisorError && e.status === 409) {
          setSeat(seatId, {
            runId: null,
            cliSessionId: null,
            state: "idle",
            reason: e.message,
            worktree: null,
          });
          throw e;
        }
        throw new SupervisorError(
          500,
          e instanceof SeatGitError || e instanceof DirectionContextError || check !== undefined
            ? `${CANNOT_START}: ${errText(e)}`
            : CANNOT_START,
          { cause: e },
        );
      }
      const session = l.session;
      setSeat(seatId, {
        runId,
        cliSessionId,
        vendor: run.vendor,
        state: "starting",
        reason: null,
        worktree: checkout.path,
      });
      await session.ready;
      if (!session.alive) {
        await session.close();
        throw new SupervisorError(
          500,
          check !== undefined && l.lastStderr !== null
            ? `${CANNOT_START}: ${l.lastStderr}`
            : CANNOT_START,
        );
      }
      await deliverFirstLine(l, firstBrief, () => markInboxRead(seatId, inbox));
      return { runId, worktree: checkout.path };
    } catch (e) {
      // a check leaves nothing behind: its worktree goes with a start that failed
      if (check !== undefined) {
        store.deleteSetting(cliCheckRunKey(seatId));
        if (prepared !== null) await dropCheckWorktree(info, prepared);
      }
      throw e;
    } finally {
      starting.delete(seatId);
    }
  }

  /** Removes a check's throwaway worktree (force: nothing in it matters). A failure is logged. */
  async function dropCheckWorktree(info: SeatInfo, path: string): Promise<void> {
    try {
      await inClone(info.session.checkout, () =>
        removeCheckout(info.session.checkout, path, { force: true }),
      );
    } catch (e) {
      log(`${info.seat.id}: could not remove ${path}: ${errText(e)}`);
    }
  }

  /** The build seats of `vendor`, in config order, that a check may use now: nothing on them at all. */
  function freeCheckSeats(vendor: CrewVendor): { runBusy: number; free: SeatInfo[] } {
    let runBusy = 0;
    const free: SeatInfo[] = [];
    for (const session of crew?.sessions ?? []) {
      for (const seat of session.seats) {
        const info = findSeat(seat.id);
        if (info === undefined || seatDef(seat).loop !== "build" || seat.retiring) continue;
        if (config.accounts.find((a) => a.id === seat.accountId)?.vendor !== vendor) continue;
        if (pausedSeat(store, seat.id) || seatUnavailable(seat)) continue;
        if (starting.has(seat.id) || live.has(seat.id) || isActive(store.seatSession(seat.id))) {
          runBusy++;
          continue;
        }
        free.push(info);
      }
    }
    return { runBusy, free };
  }

  /**
   * A check run a restart cut off (its seat row still names it) is ended like any engine end: no
   * note, the seat idle, its CLI and throwaway worktree gone. Before the reattach, which would
   * otherwise take it back as the seat's own run.
   */
  const staleChecks = (): boolean =>
    (crew?.sessions ?? []).some((session) =>
      session.seats.some((seat) => store.getSetting(cliCheckRunKey(seat.id)) !== null),
    );

  async function endStaleChecks(): Promise<void> {
    for (const session of crew?.sessions ?? []) {
      for (const seat of session.seats) {
        const runId = store.getSetting(cliCheckRunKey(seat.id));
        if (runId === null) continue;
        try {
          await endRunByEngine(runId);
        } catch (e) {
          log(`${seat.id}: could not end a check run left by a restart: ${errText(e)}`);
        }
        store.deleteSetting(cliCheckRunKey(seat.id));
      }
    }
  }

  async function checkCli(vendor: CrewVendor): Promise<CliCheckResult> {
    if (!mayAct() || stopping) return { kind: "no-seat" };
    // a check that failed to start left its mark behind: the exit it caused is long handled
    for (const id of [...checkRuns.keys()]) {
      if (store.run(id)?.endedAt != null) checkRuns.delete(id);
    }
    const { runBusy, free } = freeCheckSeats(vendor);
    // a seat that is paused or unavailable frees no time soon: waiting on it would never end
    if (runBusy === 0 && free.length === 0) return { kind: "no-seat" };
    for (const info of free) {
      const seatId = info.seat.id;
      let nonce = "";
      let seen: SupervisorEvent[] = [];
      let wake: () => void = () => {};
      const heard = (e: SupervisorEvent) => {
        if (e.seatId !== seatId) return;
        seen.push(e);
        wake();
      };
      listeners.add(heard);
      const off = () => listeners.delete(heard);
      let started: { runId: string; worktree: string };
      const stage = { cli: false };
      try {
        started = await startDetached(seatId, {
          stage,
          check: (dir) => {
            const task = writeCliCheckTask(dir);
            nonce = task.nonce;
            return task.prompt;
          },
        });
      } catch (e) {
        off();
        // another start took the seat first: try the next
        if (e instanceof SupervisorError && e.status === 409) continue;
        // git, the checkout or the pnpm store failed before the new CLI was invoked: it says nothing of the CLI
        if (!stage.cli) return { kind: "unproven", detail: errText(e) };
        return { kind: "ran", ok: false, detail: errText(e) };
      }
      const { runId, worktree } = started;
      try {
        const deadline = Date.now() + (deps.cliCheckTimeoutMs ?? CLI_CHECK_TIMEOUT_MS);
        let ended: "idle" | "exit" | null = null;
        while (ended === null && Date.now() < deadline) {
          const mine = seen.filter((e) => e.runId === runId);
          if (mine.some((e) => e.kind === "run-ended")) ended = "exit";
          else if (mine.some((e) => e.kind === "idle")) ended = "idle";
          else
            await new Promise<void>((resolve) => {
              wake = resolve;
              setTimeout(resolve, 200).unref();
            });
        }
        const run = store.run(runId);
        if (ended === null) {
          return { kind: "ran", ok: false, detail: "the seat did not answer in time" };
        }
        const read = () => {
          try {
            return readFileSync(run?.transcriptPath ?? "", "utf8");
          } catch {
            return "";
          }
        };
        // the keeper writes a line before the hub hears of it, but a late flush is waited for
        let verdict = judgeCliCheck(read(), nonce);
        for (let i = 0; !verdict.ok && ended === "idle" && i < 10; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          verdict = judgeCliCheck(read(), nonce);
        }
        if (!verdict.ok && ended === "exit") {
          const said = checkRuns.get(runId)?.stderr;
          return {
            kind: "ran",
            ok: false,
            detail: `the seat's CLI exited${said ? `: ${said}` : ""}`,
          };
        }
        return { kind: "ran", ...verdict };
      } finally {
        off();
        seen = [];
        try {
          await endRunByEngine(runId);
        } finally {
          checkRuns.delete(runId);
          store.deleteSetting(cliCheckRunKey(seatId));
        }
        // a run that ended by itself left its worktree and maybe its seat row behind
        const row = store.seatSession(seatId);
        if (row?.runId === runId || row?.worktree === worktree) {
          setSeat(seatId, { state: "idle", reason: null, runId: null, worktree: null });
        }
        if (existsSync(worktree)) await dropCheckWorktree(info, worktree);
      }
    }
    return { kind: "busy" };
  }

  async function startReview(seatId: string, reviewId: number): Promise<{ runId: string }> {
    const info = need(seatId);
    const def = seatDef(info.seat);
    const unavailable = seatUnavailable(info.seat);
    if (unavailable) throw new SupervisorError(409, unavailable);
    refuseWhileHeld();
    if (info.seat.retiring) throw new SupervisorError(409, retiringText(call(info)));
    if (modeOfSeat(info.seat) !== "scratch") {
      throw new SupervisorError(409, notReviewSeatText(call(info)));
    }
    if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
    if (starting.has(seatId) || live.has(seatId) || isActive(store.seatSession(seatId))) {
      throw new SupervisorError(409, `${call(info)} already has a run`);
    }
    starting.add(seatId);
    try {
      const notWanted = new SupervisorError(409, REVIEW_NOT_WANTED);
      const review = store.review(reviewId);
      const author = review === null ? null : store.run(review.authorRunId);
      if (review?.state !== "starting" || review.repoId !== info.repo.id) {
        throw notWanted;
      }
      const external = isExternalReview(review);
      const readSubject = async () => {
        try {
          return await deps.externalReviewSubject?.(info.repo, review);
        } catch (error) {
          throw new SupervisorError(502, "The PR review context could not be read.", {
            cause: error,
          });
        }
      };
      const subject = external ? await readSubject() : null;
      if (external ? !subject : author === null || author.endedAt !== null) throw notWanted;
      const issue = subject ? subject.ticket.number : author === null ? null : issueOf(author);
      const head = subject
        ? subject.sha
        : author === null
          ? null
          : (store.runPush(author.id)?.sha ?? null);
      if (
        (!external && author?.repoId !== info.repo.id) ||
        issue === null ||
        (head !== review.sha &&
          (head === null ||
            carriedFrom(author?.loop?.carry, author?.loop?.reviewWaivedSha, head) !== review.sha))
      ) {
        throw notWanted;
      }
      try {
        assertScratchStorage(
          join(crew?.worktrees ?? "", info.session.id, scratchName(seatId, reviewId)),
          dirname(deps.dbPath),
        );
      } catch (e) {
        throw new SupervisorError(409, (e as Error).message, { cause: e });
      }
      let ticket: TicketView | null;
      try {
        ticket = subject ? subject.ticket : await deps.fetchTicket(info.repo, issue);
      } catch (e) {
        throw new SupervisorError(502, `could not read ${info.repo.github}#${issue} from GitHub`, {
          cause: e,
        });
      }
      if (ticket === null) throw new SupervisorError(404, "unknown issue");
      const card = store.boardItem(info.repo.id, issue);
      // FLIGHT's second review of a blocking floor review: the most capable model, and it reads
      // the first review's findings and FLIGHT's reason
      const secondOf = author?.loop?.flightSecondReview?.[review.sha];
      const second = secondOf?.epoch === review.epoch ? secondOf : null;
      const touches = author?.loop?.touches;
      const hardRuleReview = touches?.sha === review.sha && touches.paths.length > 0;
      // a Claude full-depth profile wins; a Codex seat always keeps its configured model
      const model =
        external ||
        second !== null ||
        hardRuleReview ||
        author?.profile?.profile.reviewer.depth === "full"
          ? isCodex(info)
            ? info.seat.model
            : REVIEW_FULL_MODEL
          : info.seat.lightModel !== undefined &&
              reviewDepth({ labels: ticket.labels, size: card?.size ?? null }) === "light"
            ? info.seat.lightModel
            : info.seat.model;

      const checkout = info.session.checkout;
      const prev =
        store
          .reviewsOfRun(review.authorRunId)
          .filter((r) => r.id < reviewId && r.state === "reported")
          .at(-1) ?? null;
      // A CheckoutError goes out as it is: the route answers it with its own status.
      const { scratch, inputs, repoDocs, references, screenshots, signedPlan, planMockupFiles } =
        await inClone(checkout, async () => {
          const s = await prepareScratch({
            checkout,
            worktreesRoot: crew?.worktrees ?? "",
            sessionId: info.session.id,
            seatId,
            reviewId,
            sha: review.sha,
            peers: clonePeers(deps.config, deps.hubRoot),
          });
          try {
            const inputs = await writeReviewInputs(checkout, s, review.sha, prev?.sha ?? null);
            const screenshots = await stageReviewEvidence(
              deps.evidence?.store,
              info.repo.id,
              review.prNumber,
              review.sha,
              s.path,
            ).catch((e) => {
              throw new SupervisorError(
                409,
                `screenshot evidence cannot be staged: ${errText(e)}`,
                { cause: e },
              );
            });
            if (screenshots === undefined && deps.evidence?.repoId === info.repo.id) {
              const pages = await deps.evidence.pages({
                repoId: info.repo.id,
                pr: review.prNumber,
                sha: review.sha,
                paths: store.prFilePaths(info.repo.id, review.prNumber),
              });
              if (pages.length > 0)
                throw new SupervisorError(
                  409,
                  "screenshot evidence is not ready for this review head",
                );
            }
            // review must not start without the signed-off mockups it has to compare
            const signedPlan = signedOffQaPlan(store.plans.get(info.repo.id, issue));
            const planMockupFiles =
              signedPlan === null
                ? []
                : await stageReviewMockups(store.path, s.path, signedPlan.mockups).catch((e) => {
                    throw new SupervisorError(
                      409,
                      `the signed-off mockups cannot be staged: ${errText(e)}`,
                      { cause: e },
                    );
                  });
            return {
              scratch: s,
              inputs,
              screenshots,
              signedPlan,
              planMockupFiles,
              repoDocs: await readDocs(checkout, s.baseSha, info.repo.id),
              references: await repoReferenceIndex(checkout, s.baseSha),
            };
          } catch (e) {
            await removeCheckout(checkout, s.path, { force: true }).catch(() => {});
            throw e;
          }
        });
      // Read before the run is stored: a throw between storing it and the launch would leave it active.
      let reviewCommands: SeatCommands["review"];
      try {
        if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
        if (external && !(await readSubject())) throw notWanted;
        reviewCommands = (await commandsOf(info.repo)).review;
      } catch (error) {
        await inClone(checkout, () =>
          removeCheckout(checkout, scratch.path, { force: true }),
        ).catch(() => {});
        throw error;
      }

      const on = await startedOn(info);
      const startedAt = now();
      const seq = (store.runs(seatId, 1)[0]?.seq ?? 0) + 1;
      let runId = `${seatId}:${compactUtc(startedAt)}`;
      if (store.run(runId) !== null) runId = `${runId}-${seq}`;
      const cliSessionId = randomUUID();
      const advice =
        issue === null ? null : adviceFor(info.repo.id, issue, def.loop, info.seat, startedAt);
      const run: Run = {
        id: runId,
        agentId: seatId,
        repoId: info.repo.id,
        seq,
        startedAt,
        endedAt: null,
        status: "running",
        sessionId: cliSessionId,
        vendor: isCodex(info) ? "codex" : "claude",
        model,
        accountId: info.seat.accountId,
        effort: info.seat.effort ?? null,
        ...on,
        branch: null,
        ticket: author?.ticket ?? null,
        ticketTitle: author?.ticketTitle ?? ticket.title,
        costUsd: null,
        tokens: null,
        transcriptPath: crewTranscriptPath(deps.dbPath, runId),
        prs: [],
        summary: null,
        reviewId,
        loopKind: def.loop,
        ...(advice === null ? {} : { advice }),
      };
      store.upsertRun(run);
      if (scratch.installNote !== undefined) {
        store.setReviewInstallNote(reviewId, scratch.installNote);
        const flight = flightSeat(config)?.seat;
        if (flight !== undefined)
          store.addComms({
            at: now(),
            from: COMMS_MC,
            senderKind: "hub",
            to: flight.id,
            ticket: run.ticket,
            ref: run.ticket,
            text: `PR #${review.prNumber} is reviewed without an install. ${scratch.installNote}`,
          });
      }
      if (inputs.changedSince !== null) store.setReviewChangedSince(reviewId, inputs.changedSince);
      // A web PR's review gets a preview of its head, built in the background: the review does not
      // wait for it, and one that cannot start does not stop the review.
      // A read-only review installs nothing from the PR, and a preview would install its packages.
      const previewStarting =
        deps.reviewPreviews === undefined || scratch.installNote !== undefined
          ? false
          : await deps.reviewPreviews
              .open({
                runId,
                repoId: info.repo.id,
                pr: review.prNumber,
                branch: author?.branch ?? subject?.branch ?? "",
                sha: review.sha,
              })
              .catch((e) => {
                log(`${seatId}: no review preview: ${errText(e)}`);
                return false;
              });
      const evidence = author ? store.evidenceNotes(author.id) : [];
      const prevReply =
        prev === null
          ? null
          : (evidence.filter((e) => e.at >= (prev.endedAt ?? 0)).at(-1)?.note ?? null);
      // An ended run's PR: its earlier heads' reviews belong to the crew run, so the findings still
      // open there are not in `prev`.
      const olderFindings = external ? openOlderFindings(store, review, prev?.id ?? null) : [];
      let brief = reviewBrief({
        call: call(info),
        repo: info.repo.github,
        issue,
        title: ticket.title,
        prNumber: review.prNumber,
        external,
        sha: review.sha,
        mergeBase: scratch.mergeBase,
        round: review.round,
        body: ticket.body,
        bodyTruncated: ticket.bodyTruncated,
        bodyLength: ticket.bodyLength ?? ticket.body.length,
        notes: evidence.map((e) => e.note),
        decisions: run.ticket ? store.answeredQuestionsOn(run.ticket, BRIEF_DECISIONS_MAX) : [],
        doneWhen: evidence.at(-1)?.doneWhen ?? [],
        prevSha: prev?.sha ?? null,
        prevReviewId: prev?.id ?? null,
        prevFindings: prev
          ? store.findingsOf(prev.id).filter((f) => BLOCKING_SEVERITIES.includes(f.severity))
          : [],
        prevReply,
        signedOffPlan: signedPlan,
        planMockupFiles,
        ...(olderFindings.length > 0 ? { olderFindings } : {}),
        diffCut: inputs.diffCut,
        since: inputs.since,
        touches: touches?.sha === review.sha ? touches.paths : [],
        ...(screenshots === undefined ? {} : { evidence: screenshots }),
        ...(scratch.installNote === undefined ? {} : { installNote: scratch.installNote }),
        commands: reviewCommands,
        fullSuite: info.repo.fullSuite ?? [],
        ...(previewStarting ? { preview: true } : {}),
        ...(second === null
          ? {}
          : {
              second: {
                reason: second.reason,
                findings: store
                  .findingsOf(second.firstReviewId)
                  .filter((f) => BLOCKING_SEVERITIES.includes(f.severity)),
              },
            }),
      });
      const briefPieces = [
        ticketPiece(
          ticket.body,
          cutNoteText(ticket.body, ticket.bodyTruncated, ticket.bodyLength ?? ticket.body.length),
        ),
      ];
      const inbox = withInbox(seatId, runId, brief);
      brief = inbox.text;
      let l: Live;
      try {
        l = await checkedLaunch(
          info,
          run,
          cliSessionId,
          { path: scratch.path, branch: "", gitDir: scratch.gitDir },
          false,
          repoDocs,
          references,
          false,
          undefined,
          (system) => recordPromptVersion(run, def.prompt, brief, briefPieces, system),
        );
      } catch (e) {
        log(`${seatId}: could not start: ${errText(e)}`);
        const at = now();
        store.upsertRun({ ...run, endedAt: at, status: "failed" });
        recordEnded(runId, at, "failed", "exit");
        removeRunFiles(runId);
        setSeat(seatId, {
          runId,
          cliSessionId,
          vendor: run.vendor,
          state: "error",
          reason:
            e instanceof SeatGitError || e instanceof DirectionContextError
              ? `${CANNOT_START}: ${e.message}`
              : CANNOT_START,
          worktree: scratch.path,
        });
        emit({ kind: "run-ended", seatId, runId, endedBy: "exit" });
        await dropScratch(info, runId, seq, scratch.path);
        if (e instanceof SupervisorError && e.status === 409) {
          setSeat(seatId, {
            runId: null,
            cliSessionId: null,
            state: "idle",
            reason: e.message,
            worktree: null,
          });
          throw e;
        }
        throw new SupervisorError(
          500,
          e instanceof SeatGitError || e instanceof DirectionContextError
            ? `${CANNOT_START}: ${e.message}`
            : CANNOT_START,
          { cause: e },
        );
      }
      const session = l.session;
      setSeat(seatId, {
        runId,
        cliSessionId,
        vendor: run.vendor,
        state: "starting",
        reason: null,
        worktree: scratch.path,
      });
      await session.ready;
      if (!session.alive) {
        await session.close();
        throw new SupervisorError(500, CANNOT_START);
      }
      await deliverFirstLine(l, brief, () => markInboxRead(seatId, inbox));
      return { runId };
    } finally {
      starting.delete(seatId);
    }
  }

  async function endRun(seatId: string, opts: { hold?: boolean } = {}): Promise<void> {
    if (transfers.has(seatId)) await transfers.get(seatId);
    const info = need(seatId);
    // FLIGHT's seat is never dealt a ticket: ending it always benches it, or the watch restarts it
    const hold = opts.hold ?? seatDef(info.seat).loop === "watch";
    const l = live.get(seatId);
    if (l) {
      if (hold) l.hold = true;
      if (l.ending === null) {
        l.endedBy = "operator";
        l.ending = closeLive(l);
      }
      return l.ending;
    }
    // No process: a run left active by a hub that stopped (before it is resumed), or none.
    const row = store.seatSession(seatId);
    if (!isActive(row) || row?.runId == null) {
      throw new SupervisorError(409, `${call(info)} has no run`);
    }
    const run = store.run(row.runId);
    const open = run !== null && run.endedAt === null;
    if (open) {
      const at = now();
      // The transcript's last word, so a summary folded before summaries described the work
      // ("DONE.") is replaced; a transcript that cannot be read leaves the row as it is.
      const ended: Run = { ...run, endedAt: at, status: "ok" };
      let facts: ReturnType<typeof foldPath> = null;
      try {
        facts = foldPath(new Map(), run.transcriptPath, undefined, run.vendor);
        if (facts) applyFacts(ended, facts);
      } catch {
        facts = null;
      }
      store.upsertRun(ended, facts !== null);
      if (facts) persistDigest(store, digests, run.id, facts.digest);
      recordEnded(run.id, at, "ok", "operator");
      removeRunFiles(run.id);
    }
    setSeat(seatId, { state: hold ? "stopped" : "idle", reason: null, runId: null });
    closeRunItems(info, run?.id ?? null);
    if (open) emit({ kind: "run-ended", seatId, runId: run.id, endedBy: "operator" });
    if (run !== null) void dropScratch(info, run.id, run.seq, row.worktree);
  }

  /** Interrupts a turn in flight, then closes the process; the exit handler records the end. */
  function closeLive(l: Live): Promise<void> {
    return enqueue(l, async () => {
      if (l.inTurn) await sendInterrupt(l).catch(() => {});
      await l.session.close();
    });
  }

  /** Ends a run set aside in review: no process, no seat; its worktree is all it holds. */
  async function endAside(
    run: Run,
    info: SeatInfo,
    worktree: string,
    endedBy: Exclude<EndedBy, "exit">,
  ): Promise<void> {
    const at = now();
    store.upsertRun({ ...run, endedAt: at, status: "ok" });
    recordEnded(run.id, at, "ok", endedBy);
    removeRunFiles(run.id);
    transcripts.delete(run.transcriptPath);
    digests.delete(run.id);
    // a run set aside on the operator's question leaves no one to answer it
    store.endRunQuestions(run.id, at);
    bus.emit("attention");
    emit({ kind: "run-ended", seatId: run.agentId, runId: run.id, endedBy });
    await dropScratch(info, run.id, run.seq, worktree);
  }

  async function endRunByEngine(runId: string, reason?: "superseded"): Promise<void> {
    if (!mayAct()) return;
    const moving = transfers.get(store.run(runId)?.agentId ?? "");
    if (moving) await moving;
    if (!mayAct()) return;
    const run = store.run(runId);
    if (run === null || run.endedAt !== null) return;
    const seatId = run.agentId;
    const info = findSeat(seatId);
    const row = store.seatSession(seatId);
    if (info === undefined) return;
    if (row?.runId !== runId) {
      // a run set aside in review: no process, no seat; its worktree is all it holds
      const aside = offSeatHold(run);
      if (aside && live.get(seatId)?.run.id !== runId) {
        await endAside(run, info, aside.worktree, reason ?? "engine");
      }
      return;
    }
    const worktree = row.worktree;
    const l = live.get(seatId);
    if (l && l.run.id === runId && l.ending !== null) {
      // The operator's Stop is already ending it (the seat ends stopped, endedBy operator)
      await l.ending;
      return;
    }
    // Recorded first, so nothing after it can end the run twice.
    const at = now();
    store.upsertRun({ ...run, endedAt: at, status: "ok" });
    recordEnded(runId, at, "ok", reason ?? "engine");
    removeRunFiles(runId);
    let closing: Promise<void> | null = null;
    if (l && l.run.id === runId) {
      l.endedBy = "engine";
      l.run = { ...l.run, endedAt: at, status: "ok" };
      closing = l.ending ??= closeLive(l);
    } else {
      // No process here (a take-back that left the run with no session, #798): the run's token
      // is revoked and a keeper that lives on is ended before the seat is freed. A keeper that
      // will not end is said in a blocked note: its CLI may still be running beside the seat's
      // next run. (A take-back finishing now may end the same folder too: the same pids, and
      // the folder's removal is forced, so the second does nothing.)
      dropGrant(seatId, runId);
      if (!(await endAndRemoveKeeper(seatId, runId))) {
        try {
          store.raiseNote({
            key: `cleanup-keeper:${runId}`,
            kind: "blocked",
            runId,
            seatId,
            repoId: info.repo.id,
            text: `${call(info)}'s run #${run.seq} was ended, but its CLI could not be stopped and may still be running; stop it by hand (its keeper folder is ${crewKeeperDir(deps.dbPath, runId)}).`,
            at: now(),
          });
          bus.emit("attention");
        } catch (e) {
          log(`${seatId}: could not record the cleanup note: ${errText(e)}`);
        }
      }
      removeRunFiles(runId);
    }
    setSeat(seatId, { state: "idle", reason: null, runId: null });
    closeRunItems(info, runId);
    await closing;
    if (l && live.get(seatId) === l) live.delete(seatId);
    // Closing can replay late turn events; the engine's final seat state must stand.
    setSeat(seatId, { state: "idle", reason: null, runId: null });
    emit({ kind: "run-ended", seatId, runId, endedBy: "engine" });
    if (worktree === null) return;
    // an unfinished ticket run keeps its worktree: the next run on the ticket carries on in it
    if (keepsWorktree(run)) return;
    try {
      await inClone(info.session.checkout, () =>
        removeCheckout(info.session.checkout, worktree, { force: true, ...branchToDrop(run) }),
      );
    } catch (e) {
      log(`${seatId}: could not remove ${worktree}: ${errText(e)}`);
      try {
        store.raiseNote({
          key: `cleanup:${runId}`,
          kind: "blocked",
          runId,
          seatId,
          repoId: info.repo.id,
          text: `${call(info)}'s worktree for run #${run.seq} could not be removed; remove ${worktree} by hand.`,
          at: now(),
        });
        bus.emit("attention");
      } catch (err) {
        log(`${seatId}: could not record the cleanup note: ${errText(err)}`);
      }
    }
  }

  async function setAside(runId: string): Promise<{ worktree: string } | null> {
    if (!mayAct()) return null;
    const run = store.run(runId);
    if (run === null || run.endedAt !== null) return null;
    const seatId = run.agentId;
    const row = store.seatSession(seatId);
    const l = live.get(seatId);
    if (row?.runId !== runId || row.worktree === null || starting.has(seatId)) return null;
    if (l === undefined) {
      // its Claude exited after its report and push (#2371): nothing to close, the seat is freed.
      // Not while a restart's recovery may yet take the run back, or a keeper still runs it.
      if (
        reattaching !== null ||
        deferredRecoveries.has(runId) ||
        keeperAlive(crewKeeperDir(deps.dbPath, runId))
      )
        return null;
      setSeat(seatId, {
        runId: null,
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
      });
      writeSeatSidebarStatus(seatId, "Idle");
      return { worktree: row.worktree };
    }
    if (l.run.id !== runId || !l.session.alive) return null;
    if (l.inTurn || l.ending !== null) return null;
    const worktree = row.worktree;
    // In the seat's chain, behind any line already queued for it.
    return enqueue(l, async () => {
      // that line may have started a turn, or the run may be ending: it is not set aside then
      if (l.inTurn || l.ending !== null || live.get(seatId) !== l || !l.session.alive) return null;
      fold(l, true);
      l.off();
      live.delete(seatId);
      // the process's exit takes its token and files (`release`); the run goes on
      setSeat(seatId, {
        runId: null,
        cliSessionId: null,
        state: "idle",
        reason: null,
        worktree: null,
      });
      try {
        await l.session.close();
      } catch (e) {
        log(`${seatId}: could not close the set-aside process: ${errText(e)}`);
      }
      writeSeatSidebarStatus(seatId, "Idle");
      return { worktree };
    });
  }

  /** The operator ends a run set aside in review: no CLI is woken, the seat is left as it is. */
  async function endAsideRun(runId: string): Promise<void> {
    const run = store.run(runId);
    const aside = offSeatHold(run);
    if (run === null || !aside) throw new SupervisorError(409, NOT_ASIDE);
    const info = need(run.agentId);
    if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
    // a wake, or another run starting, holds the seat
    if (starting.has(run.agentId)) throw new SupervisorError(409, seatBusyText(call(info)));
    if (
      live.get(run.agentId)?.run.id === runId ||
      store.seatSession(run.agentId)?.runId === runId
    ) {
      throw new SupervisorError(409, NOT_ASIDE);
    }
    await endAside(run, info, aside.worktree, "operator");
  }

  async function wakeRun(runId: string, options: { reviewResume?: boolean } = {}): Promise<void> {
    const run = store.run(runId);
    const aside = offSeatHold(run);
    if (run === null || !aside) throw new SupervisorError(409, NOT_ASIDE);
    const seatId = run.agentId;
    const info = need(seatId);
    const unavailable = seatUnavailable(info.seat, run.model ?? undefined, run.vendor ?? "claude");
    if (unavailable) throw new SupervisorError(409, unavailable);
    refuseWhileHeld();
    if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
    if (starting.has(seatId) || live.has(seatId) || isActive(store.seatSession(seatId))) {
      throw new SupervisorError(409, `${call(info)} already has a run`);
    }
    starting.add(seatId);
    try {
      /** The run cannot go back: it ends `failed`, the seat (another run's now) untouched. */
      const fail = (reason: string, cause?: unknown): never => {
        // its worktree is no one's now (a failed removal raises its own cleanup note)
        if (existsSync(aside.worktree)) void dropScratch(info, runId, run.seq, aside.worktree);
        const at = now();
        store.upsertRun({ ...run, endedAt: at, status: "failed" });
        recordEnded(runId, at, "failed", "exit");
        removeRunFiles(runId);
        store.endRunQuestions(runId, at);
        bus.emit("attention");
        emit({ kind: "run-ended", seatId, runId, endedBy: "exit" });
        throw new SupervisorError(500, reason, { cause });
      };
      if (run.branch === null) return fail(`${RESUME_FAILED}: no branch recorded for the run`);
      if (run.sessionId === null) return fail(`${RESUME_FAILED}: CLI session ID missing`);
      // a seat changed to scratch mode, or off the build loop, cannot take a writer run back
      if (modeOfSeat(info.seat) === "scratch" || seatDef(info.seat).loop !== "build") {
        return fail(RESUME_MODE_CHANGED);
      }
      let checkout: { path: string; branch: string; gitDir: string };
      /** Set when the dependencies could not come back: a blip the engine retries, not a lost run. */
      const reinstall: { failed: boolean; cause: unknown } = { failed: false, cause: null };
      try {
        const branch = run.branch;
        // Under the clone lock, as the crew tidy is: the worktree is marked in use before the lock
        // lets go, and its dependencies are back (the tidy trims a set-aside run's) before launch.
        checkout = await inClone(info.session.checkout, async () => {
          const c = await existingCheckout(info.session.checkout, aside.worktree, branch);
          startingWorktrees.add(aside.worktree);
          try {
            await reinstallTrimmed(
              {
                checkout: info.session.checkout,
                worktreesRoot: crew?.worktrees ?? "",
                sessionId: info.session.id,
                peers: clonePeers(deps.config, deps.hubRoot),
              },
              aside.worktree,
              branch,
            );
          } catch (e) {
            reinstall.failed = true;
            reinstall.cause = e;
          }
          return c;
        });
      } catch (e) {
        return fail("could not resume: checkout missing", e);
      }
      if (reinstall.failed) {
        // the run, its session and its worktree stay: the engine's next pass tries again
        log(`${seatId}: could not reinstall dependencies: ${errText(reinstall.cause)}`);
        throw new SupervisorError(502, "could not resume: dependencies could not be reinstalled", {
          cause: reinstall.cause,
        });
      }
      if (stopping) throw new SupervisorError(409, SHUTTING_DOWN);
      // the check awaited: the engine may have ended the run meanwhile
      if (store.run(runId)?.endedAt !== null) throw new SupervisorError(409, NOT_ASIDE);
      const reviewResumeStillAllowed = (): Run | null => {
        const current = store.run(runId);
        const loop = current?.loop;
        if (
          current === null ||
          current.endedAt !== null ||
          loop?.phase !== "review" ||
          loop.hold?.kind != null ||
          loop.hold?.worktree !== aside.worktree ||
          loop.hold.wake !== aside.wake
        )
          return null;
        return current;
      };
      let reviewResumeBlocked = false;
      const beforeLaunch = options.reviewResume
        ? () => {
            const current = reviewResumeStillAllowed();
            if (current === null) {
              reviewResumeBlocked = true;
              throw new SupervisorError(409, NOT_ASIDE);
            }
            // the seat's last turn was another run's
            store.setSeatTurnEnded(seatId, null);
            return current;
          }
        : () => {
            // the seat's last turn was another run's
            store.setSeatTurnEnded(seatId, null);
            return undefined;
          };
      let l: Live;
      try {
        l = await checkedLaunch(
          info,
          run,
          run.sessionId,
          checkout,
          true,
          null,
          "",
          false,
          beforeLaunch,
        );
      } catch (e) {
        log(`${seatId}: could not start: ${errText(e)}`);
        if (reviewResumeBlocked) throw e;
        if (e instanceof SupervisorError && e.status === 409 && pausedSeat(store, seatId)) throw e;
        return fail(CANNOT_START, e);
      }
      // no "carry on" line goes ahead of the fix the engine is about to send
      l.resumedAt = null;
      // the seat's last word (a crash, a stop) is overwritten below: keep it as an Activity row
      const prev = store.seatSession(seatId);
      if (prev?.state === "error" || prev?.state === "stopped") {
        const why = prev.reason ? `: ${prev.reason}` : "";
        try {
          store.addAgentEvent({
            agentId: seatId,
            at: now(),
            from: prev.state,
            to: "idle",
            text: `${HUD_STATE_LABEL[prev.state]} → ${HUD_STATE_LABEL.idle}${why} (run #${run.seq} woken)`,
          });
        } catch (e) {
          log(`${seatId}: could not record its previous state: ${errText(e)}`);
        }
      }
      try {
        setSeat(seatId, {
          runId,
          cliSessionId: run.sessionId,
          vendor: run.vendor,
          state: "idle",
          reason: null,
          worktree: checkout.path,
        });
      } catch (e) {
        // not recorded on the seat: discard the process rather than leave one nobody can see
        l.off();
        if (live.get(seatId) === l) live.delete(seatId);
        void l.session.close();
        if (e instanceof SupervisorError && e.status === 409 && pausedSeat(store, seatId)) throw e;
        return fail(CANNOT_START, e);
      }
      if (options.reviewResume) {
        const current = store.run(runId)?.loop;
        if (current !== null && current !== undefined)
          store.setRunLoop(runId, { ...current, hold: rejoinSeat(current.hold) });
      }
    } finally {
      starting.delete(seatId);
      startingWorktrees.delete(aside.worktree);
    }
  }

  async function send(
    runId: string,
    key: string,
    text: string,
    cost?: { wake: number; pieces: readonly PromptPiece[] },
  ): Promise<SendResult> {
    const beforeWrite = boundBriefGuard();
    const identity = boundBriefIdentity();
    const deliveryKey = identity ? `${key}:brief:${identity}` : key;
    if (!mayAct() || stopping) return "busy";
    const run = store.run(runId);
    if (run === null) return "gone";
    const seatId = run.agentId;
    if (runGone(runId, seatId)) return "gone";
    const l = live.get(seatId);
    if (starting.has(seatId) || l?.ending != null) return "busy";
    if (!l?.session.alive) return "no-session";
    if (l.run.id !== runId || l.attaching) return "busy";
    return enqueue(l, (): SendResult => {
      // the run may have ended while this waited its turn in the chain
      if (runGone(runId, seatId)) return "gone";
      if (l.ending !== null) return "busy";
      if (!l.session.alive) return "no-session";
      if (l.inTurn) return "busy";
      beforeWrite?.();
      const claimed = store.claimLine(deliveryKey, {
        runId,
        seatId,
        origin: "engine",
        text,
        at: now(),
      });
      if (!claimed) return "dup";
      try {
        // a handover turn ends the session: what waits in the inbox is the fresh session's to read
        const inbox = isHandoverKey(key)
          ? { text, messageIds: [] }
          : withInbox(seatId, runId, text, isResumeLineKey(key));
        const envelope = writeLine(l, inbox.text, beforeWrite);
        whenTyped(seatId, envelope.typed, () => markInboxRead(seatId, inbox));
        if (cost !== undefined) {
          try {
            store.recordPromptSections(
              runId,
              cost.wake,
              now(),
              promptSections(envelope.text, [...envelope.pieces, ...cost.pieces], "orders"),
            );
          } catch (e) {
            log(`${seatId}: could not record the wake's sections: ${errText(e)}`);
          }
        }
      } catch (error) {
        store.dropLine(deliveryKey);
        if (beforeWrite) throw error;
        return l.session.alive ? "busy" : "no-session";
      }
      return "sent";
    });
  }

  /** Revokes the token and frees the test-lock holds `restoreRuns` put back, for every active run. */
  function dropRestored(): void {
    try {
      for (const row of heldSessions()) {
        if (row.runId === null) continue;
        deps.tokens.revoke(row.runId);
        deps.lock.releaseRun(row.runId);
      }
    } catch (e) {
      log(`could not drop restored runs: ${errText(e)}`);
    }
  }

  return {
    withAccountUpdate,
    reconcileCmuxWorkspaces,
    start() {
      if (!deps.enabled || !crew || started) return;
      started = true;
      // a crew.node that failed its check at load: crew stays off with the reason, the hub runs on
      if (crew.nodeNote !== undefined) {
        lockNote = crew.nodeNote;
        log(crew.nodeNote);
        dropRestored();
        return;
      }
      // Never throws: an unwritable crew dir (EACCES, EROFS, ENOSPC…) leaves crew off with a note,
      // not the hub crash-looping under launchd.
      const cannot = (e: unknown) => {
        lockNote = `crew lock could not be taken: ${(e as NodeJS.ErrnoException).code ?? errText(e)}`;
      };
      try {
        mkdirSync(crew.worktrees, { recursive: true });
        for (const s of crew.sessions) {
          mkdirSync(join(crew.worktrees, s.id), { recursive: true, mode: 0o700 });
        }
      } catch (e) {
        cannot(e);
        dropRestored();
        return;
      }
      noteFlatWorktrees();
      for (const k of keptLoopRepos(deps.config)) {
        log(
          `crew: loop ${k.loopId}'s repo ${k.repo} stays readable to seats: it holds ${k.folder}`,
        );
      }
      for (let attempt = 0; attempt < 2 && !holdsLock; attempt++) {
        try {
          writeFileSync(lockPath(), `${process.pid}\n`, { flag: "wx", mode: 0o600 });
          holdsLock = true;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
            cannot(e);
            dropRestored();
            return;
          }
          let pid: number;
          let checked: ReturnType<typeof statSync>;
          try {
            checked = statSync(lockPath());
            pid = Number.parseInt(readFileSync(lockPath(), "utf8"), 10);
          } catch {
            continue; // No reliable snapshot: never unlink.
          }
          // This process's own pid is from an earlier run (one supervisor per process).
          if (pid !== process.pid && pidAlive(pid)) {
            let reused = false;
            try {
              const info = (deps.processStart ?? processInfo)(pid);
              reused =
                info !== null &&
                Number.isFinite(info.startedAt) &&
                info.startedAt > checked.mtimeMs + LOCK_REUSE_MARGIN_MS &&
                !info.command.includes("apps/server/src/main.ts");
            } catch {
              // Every lookup failure keeps the lock (fail closed): an uncertain pid may be a
              // live hub. The margin tolerates clock skew and coarse filesystem timestamps.
            }
            if (!reused) {
              lockNote = `crew lock held by pid ${pid}`;
              dropRestored();
              return;
            }
          }
          try {
            const current = statSync(lockPath());
            if (
              current.ino !== checked.ino ||
              current.mtimeMs !== checked.mtimeMs ||
              Number.parseInt(readFileSync(lockPath(), "utf8"), 10) !== pid
            )
              continue;
            unlinkSync(lockPath()); // The checked lock still belongs to the stale process.
          } catch {
            // removed meanwhile
          }
        }
      }
      if (!holdsLock) {
        lockNote = "crew lock could not be taken";
        dropRestored();
        return;
      }
      sweepRunFiles();
      // each run's restored token and holds are kept for a seat that is attached to, and dropped
      // (`dropGrant`) for every run that is not
      void sweepScratch();
      // runs whose resume was held back go once the CLI passes its smoke test again
      unholdResume = deps.cliHold?.onRelease(() => {
        if (!stopping) {
          // a pass still running has already skipped the held runs: take them back after it
          (reattaching ?? Promise.resolve())
            .then(() => (stopping ? undefined : reattach()))
            .catch((e: unknown) => log(`could not resume crew runs: ${errText(e)}`));
        }
      });
      unpauseResume = bus.subscribe((topic) => {
        if (topic === "settings")
          void resumeDeferredRuns().catch((e: unknown) =>
            log(`could not resume paused crew runs: ${errText(e)}`),
          );
      });
      reattach().catch((e: unknown) => log(`could not resume crew runs: ${errText(e)}`));
    },

    async stopAll() {
      if (!holdsLock) return;
      stopping = true;
      unholdResume?.();
      unpauseResume?.();
      // The seats and their keepers keep running: the hub lets go of their sockets, with the lines
      // it has acted on stored, and keeps their tokens, files and holds for the next hub.
      // A seat whose Stop or engine end is under way finishes it first, so `onExit` records the end
      // as it always did: a detach would cut its close off. The wait is bounded.
      const endingSeats = [...live.values()].filter((l) => l.ending !== null);
      // The close goes first, not after the interrupt the Stop waits on (up to the control timeout):
      // a hub that exits before that must not leave the seat running.
      for (const l of endingSeats) void l.session.close();
      const ending = endingSeats.map((l) => (l.ending as Promise<void>).catch(() => {}));
      if (ending.length > 0) {
        let t: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.all(ending),
          new Promise<void>((r) => {
            t = setTimeout(r, SHUTDOWN_TIMEOUT_MS / 2);
          }),
        ]);
        clearTimeout(t);
        // whatever the race left: the close is on the socket before the hub's exit
        let c: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.all(endingSeats.map((l) => l.session.closeSent)),
          new Promise<void>((r) => {
            c = setTimeout(r, CLOSE_SENT_WAIT_MS);
          }),
        ]);
        clearTimeout(c);
      }
      for (const l of [...live.values()]) {
        if (l.ending !== null) continue; // still ending: its socket stays, so the close goes through
        fold(l);
        saveCursor(l);
        l.off();
        await l.session.detach();
      }
      live.clear();
      try {
        if (readFileSync(lockPath(), "utf8").trim() === String(process.pid)) unlinkSync(lockPath());
      } catch {
        // already gone
      }
      holdsLock = false;
    },

    startRun,

    startWatch,
    startAudit,

    checkCli,

    startReview,

    transferAccount,

    async message(seatId, text, opts) {
      const moving = transfers.get(seatId);
      if (moving) await moving;
      const l = liveOrRefuse(need(seatId));
      const checkBinding = () => {
        if (
          opts.expectedRunId !== undefined &&
          (l.run.id !== opts.expectedRunId ||
            store.seatSession(seatId)?.runId !== opts.expectedRunId ||
            store.run(opts.expectedRunId)?.endedAt !== null)
        )
          throw new SupervisorError(
            409,
            "The intended run changed or ended before message delivery.",
          );
        // the line goes only to the run that holds the seat's workspace, never a run set aside
        if (store.seatSession(seatId)?.runId !== l.run.id)
          throw new SupervisorError(
            409,
            `${call(l.info)}'s session is not the run on its seat; the message stays stored.`,
          );
        opts.beforeWrite?.();
      };
      checkBinding();
      // wrapped: an async step returning the promise itself would wait for the typing
      const { typed } = await enqueue(l, async () => {
        const carried = l.inTurn ? { text, messageIds: [] } : withInbox(seatId, l.run.id, text);
        const inbox = {
          ...carried,
          messageIds: [...carried.messageIds, ...(opts.commsIds ?? [])],
        };
        if (opts.interrupt && l.inTurn) {
          if (l.run.vendor === "codex") await sendInterrupt(l);
          else await sendInterrupt(l).catch(rethrowIfDead);
        }
        if (opts.enforcePause) {
          const pause = pausedSeat(store, seatId);
          if (pause) throw new SupervisorError(409, `Paused: ${pause.reason}`);
        }
        checkBinding();
        const line = writeLine(l, inbox.text, checkBinding);
        whenTyped(seatId, line.typed, () => markInboxRead(seatId, inbox));
        // A message answers the seat's open ask_flight questions (FLIGHT's answer, or the operator's
        // reply to FLIGHT's brief)
        try {
          if (opts.questions !== "none") {
            store.answerRunQuestions(l.run.id, now(), opts.questions === "unpassed");
            bus.emit("attention");
          }
        } catch (e) {
          log(`${seatId}: could not mark its questions answered: ${errText(e)}`);
        }
        return { typed: line.typed };
      });
      if (typed === null) {
        opts.onTyped?.(true);
        return "delivered";
      }
      if (opts.onTyped) void typed.then(opts.onTyped, () => opts.onTyped?.(false));
      // cmux types the line when the seat's prompt is free: delivered only once it has
      let timer: NodeJS.Timeout | undefined;
      const ok = await Promise.race([
        typed,
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), deps.messageTypedWaitMs ?? MESSAGE_TYPED_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (ok === false) throw noLive(l.info);
      return ok === true ? "delivered" : "queued";
    },

    async answerDialog(seatId, answer) {
      const l = live.get(seatId);
      if (l === undefined || store.seatSession(seatId)?.state !== "needs-input")
        throw new SupervisorError(409, CMUX_DIALOG_NOT_WAITING);
      const saved = viaCmux(l.run) ? savedWorkspace(l.run.id) : null;
      if (saved === null || cmux === null) throw new SupervisorError(409, CMUX_DIALOG_NOT_WAITING);
      const picked = await answerCmuxDialog(cmux, saved.workspace, answer);
      log(`${seatId}: FLIGHT answered its cmux dialog with option ${answer.option}`);
      return picked;
    },

    async interrupt(seatId) {
      if (transfers.has(seatId)) await transfers.get(seatId);
      const l = liveOrRefuse(need(seatId));
      return enqueue(l, async () => {
        if (l.inTurn) await sendInterrupt(l);
      });
    },

    endRun,

    endRunByEngine,
    mcpToolsListed,

    setAside,

    wakeRun,

    endAsideRun,

    send,

    resumeRun,

    resumeDeferredRuns,

    on(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    emitEvidence(seatId, runId) {
      emit({ kind: "evidence", seatId, runId });
    },

    emitFindings(seatId, runId) {
      emit({ kind: "findings", seatId, runId });
    },

    seatFacts(seatId) {
      const l = live.get(seatId);
      if (!l?.session.alive) return null;
      return { inTurn: l.inTurn, resumedAt: l.resumedAt, rateLimitedUntil: l.rateLimitedUntil };
    },

    async strandedWorktree(runId) {
      if (!mayAct() || stopping) return null;
      const run = store.run(runId);
      if (run === null || run.endedAt !== null || run.branch === null) return null;
      const info = findSeat(run.agentId);
      if (!info) return null;
      const row = store.seatSession(run.agentId);
      if (row?.runId === runId || live.get(run.agentId)?.run.id === runId) return null;
      try {
        const path = await branchWorktree(
          {
            checkout: info.session.checkout,
            worktreesRoot: crew?.worktrees ?? "",
            peers: clonePeers(deps.config, deps.hubRoot),
          },
          run.branch,
        );
        // the seat's own worktree is the other run's now
        return path === null || path === row?.worktree ? null : path;
      } catch (e) {
        log(`${runId}: could not find its worktree: ${errText(e)}`);
        return null;
      }
    },

    async recoverRelay(seatId, runId, before) {
      if (
        !mayAct() ||
        stopping ||
        reattaching !== null ||
        starting.has(seatId) ||
        transfers.has(seatId)
      )
        return null;
      const l = live.get(seatId);
      // only the process that runs this run, alive and not being ended, is put right
      const ours = (x: Live) =>
        live.get(seatId) === x &&
        x.session.alive &&
        x.run.id === runId &&
        x.ending === null &&
        store.run(runId)?.endedAt === null;
      if (l === undefined || !ours(l)) return null;
      const row = store.seatSession(seatId);
      if (row === null || row.state === "needs-input" || row.state === "starting") return null;
      if (row.runId !== runId) {
        // a row left naming no run, or one that has ended: the live process is the truth. A row
        // naming another live run is that run's, not this one's to take.
        const holder = row.runId === null ? null : store.run(row.runId);
        if (holder !== null && holder.endedAt === null) return null;
        setSeat(seatId, { runId, cliSessionId: l.run.sessionId ?? row.cliSessionId });
        log(`${seatId}: its row named ${row.runId ?? "no run"}; set back to ${runId}`);
        return "owner";
      }
      if (l.attaching) {
        // by how long it has gone unfinished: an attach begun after the line was owed can stick too
        if (l.attachStartedAt === null || now() - l.attachStartedAt < RELAY_ATTACH_STUCK_MS)
          return null;
        // the keeper's own word on an open turn (taken at the attach) stands
        onAttached(l, false);
        log(
          `${seatId}: an attach begun ${new Date(l.attachStartedAt).toISOString()} never finished; finished it`,
        );
        return "attach";
      }
      if (!l.inTurn || (row.lastTurnStartedAt ?? 0) >= before) return null;
      return enqueue(l, async (): Promise<RelayRecovery | null> => {
        const now_ = store.seatSession(seatId);
        if (!ours(l) || !l.inTurn || now_?.runId !== runId || now_.state === "needs-input")
          return null;
        try {
          await sendInterrupt(l);
        } catch (e) {
          // refused or unanswered: the turn may well be going, so it is left as it is
          log(`${seatId}: stale turn interrupt failed: ${errText(e)}`);
          return null;
        }
        // confirmed: a turn really going ends with its own result; one whose end was missed is
        // ended here, as that result would have
        if (l.inTurn) {
          l.inTurn = false;
          setState(l, "idle", null);
          emit({ kind: "idle", seatId, runId: l.run.id, resumed: false });
        }
        return "turn";
      });
    },

    sessionAlive(seatId) {
      if (
        !mayAct() ||
        stopping ||
        reattaching !== null ||
        starting.has(seatId) ||
        transfers.has(seatId)
      )
        return null;
      const l = live.get(seatId);
      // a process for another run than the row's (one being ended) is not this run's session
      return l?.session.alive === true && l.run.id === store.seatSession(seatId)?.runId;
    },

    async contextUsage(seatId) {
      need(seatId);
      const l = live.get(seatId);
      if (!l?.session.alive) return null;
      // Codex answers from its own live token counts: nothing to ask, nothing written
      if (l.run.vendor === "codex") {
        try {
          return toContextUsage(await l.session.control("get_context_usage"));
        } catch {
          return null;
        }
      }
      // from the cache; the CLI is asked once per turn (when a turn has ended since it last was),
      // and again after a failed ask once CONTEXT_RETRY_MS has passed
      const cache = contextCaches.get(l);
      if (!cache || (cache.stale && now() >= cache.retryAt)) await refreshContext(l);
      else if (cache.inflight) await cache.inflight;
      return contextCaches.get(l)?.usage ?? null;
    },

    seat(seatId) {
      need(seatId);
      return store.seatSession(seatId);
    },

    holdsCrewLock: mayAct,

    endRemovedAside(runId, endedBy = "operator") {
      if (!mayAct()) return false;
      const run = store.run(runId);
      if (!run || run.endedAt !== null || !run.loop?.hold?.worktree) return false;
      if (config.loops.some((loop) => loop.id === run.agentId)) return false;
      if (starting.has(run.agentId) || live.has(run.agentId)) return false;
      if (
        store
          .runsActiveSince(Number.MAX_SAFE_INTEGER)
          .some((r) => r.agentId === run.agentId && r.endedAt === null && !r.loop?.hold?.worktree)
      )
        return false;
      recordEnded(run.id, now(), "ok", endedBy);
      removeRunFiles(run.id);
      transcripts.delete(run.transcriptPath);
      digests.delete(run.id);
      emit({ kind: "run-ended", seatId: run.agentId, runId, endedBy });
      return true;
    },

    seatBusy(seatId) {
      if (starting.has(seatId) || live.has(seatId)) return true;
      try {
        return isActive(store.seatSession(seatId));
      } catch {
        return true;
      }
    },

    busy() {
      const out: SeatBusy[] = [...starting].map((seatId) => ({ seatId, state: "starting" }));
      for (const [seatId, l] of live) {
        if (l.inTurn && !starting.has(seatId)) out.push({ seatId, state: "running" });
      }
      return out;
    },

    status() {
      return { enabled: holdsLock, note: lockNote };
    },

    inClone,

    isStartingWorktree: (path) => startingWorktrees.has(path),
  };
}

/** Interrupt-and-send: a refused or timed-out interrupt still lets the line through. */
function rethrowIfDead(e: unknown): void {
  if (e instanceof SupervisorError && e.deadSession) throw e;
}

function recentStderr(
  exit: { lastStderr: string | null; lastStderrAt?: number | null; endReason?: string | null },
  at: number,
): string | null {
  const text =
    exit.endReason ??
    (exit.lastStderrAt != null && at - exit.lastStderrAt <= STDERR_RECENT_MS
      ? exit.lastStderr
      : null);
  return text === null ? null : cleanText(text, STDERR_TEXT_MAX);
}
