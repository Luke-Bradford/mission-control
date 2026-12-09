/** MCP protocol versions the hub's `/mcp` endpoint speaks, newest first (spike 2026-10-21). */
export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18"] as const;
/** The MCP server key in the seat's `--mcp-config`; its tools reach the model as `mcp__mc__<tool>`. */
export const MC_MCP_SERVER = "mc";
/** The `_meta` key the CLI puts the model's tool_use id under on a `tools/call`. */
export const TOOL_USE_ID_META = "claudecode/toolUseId";

/** The mc tools as the hub's `/mcp` endpoint serves them; the CLI prefixes each (`MC_TOOLS`). */
export const MC_TOOL_NAMES = {
  commit: "commit",
  syncMain: "sync_main",
  prBody: "pr_body",
  push: "push",
  draftPr: "draft_pr",
  askFlight: "ask_flight",
  callFlight: "call_flight",
  runNotes: "run_notes",
  proposeLesson: "propose_lesson",
  decideLesson: "decide_lesson",
  reportEvidence: "report_evidence",
  reportFindings: "report_findings",
  restoreFile: "restore_file",
  reportPlan: "report_plan",
  reportAudit: "report_audit",
  logDecision: "log_decision",
  readTicket: "read_ticket",
  answerQuestion: "answer_question",
  startSeat: "start_seat",
  appStart: "app_start",
  appRestart: "app_restart",
  appStatus: "app_status",
  terminalRun: "terminal_run",
  messageSeat: "message_seat",
  instructSeat: "instruct_seat",
  revokeInstruction: "revoke_instruction",
  commsRead: "comms_read",
  commsInbox: "comms_inbox",
  commsSend: "comms_send",
  commsReact: "comms_react",
  commsPin: "comms_pin",
  flightState: "flight_state",
  promote: "promote",
  sendToPlanner: "send_to_planner",
  endRun: "end_run",
  resumeSeat: "resume_seat",
  moveReview: "move_review",
  acceptRuling: "accept_ruling",
  mergePr: "merge_pr",
  settlePark: "settle_park",
  holdPr: "hold_pr",
  rerunCi: "rerun_ci",
  editCard: "edit_card",
  dismissItem: "dismiss_item",

  createTicket: "create_ticket",
  commentTicket: "comment_ticket",
  closeTicket: "close_ticket",
  addControllerCheck: "add_controller_check",
  briefItem: "brief_item",
  readPr: "read_pr",
  readCiLog: "read_ci_log",
  ghRead: "gh_read",
  listTickets: "list_tickets",
  updateBrief: "update_brief",
  draftReply: "draft_reply",
  track: "track",
  untrack: "untrack",
  ledger: "ledger",
  remember: "remember",
  forget: "forget",
  recall: "recall",
  holdItem: "hold_item",
  releaseHold: "release_hold",
  returnQuestion: "return_question",
  withdrawQuestion: "withdraw_question",
  attachMaterials: "attach_materials",
  screenshotHud: "screenshot_hud",
  addReviewEvidence: "add_review_evidence",
  previewBrowser: "preview_browser",
  editIssue: "edit_issue",
  setFields: "set_fields",
  operator: "operator",
  ghWrite: "gh_write",
  crewTidy: "crew_tidy",
  cmuxSessions: "cmux_sessions",
  cmuxSend: "cmux_send",
  cmuxOpen: "cmux_open",
  answerDialog: "answer_dialog",
  setFlightMode: "set_flight_mode",
  allowDependency: "allow_dependency",
  clearPush: "clear_push",
} as const;

export type McToolName = (typeof MC_TOOL_NAMES)[keyof typeof MC_TOOL_NAMES];

/** The name the CLI gives one mc tool. */
export const mcTool = <T extends McToolName>(name: T) => `mcp__${MC_MCP_SERVER}__${name}` as const;

/** The mc tools as the model, the allowlist and the guard name them: `mcp__mc__<tool>`. */
export const MC_TOOLS = {
  commit: mcTool(MC_TOOL_NAMES.commit),
  syncMain: mcTool(MC_TOOL_NAMES.syncMain),
  prBody: mcTool(MC_TOOL_NAMES.prBody),
  push: mcTool(MC_TOOL_NAMES.push),
  draftPr: mcTool(MC_TOOL_NAMES.draftPr),
  askFlight: mcTool(MC_TOOL_NAMES.askFlight),
  callFlight: mcTool(MC_TOOL_NAMES.callFlight),
  runNotes: mcTool(MC_TOOL_NAMES.runNotes),
  proposeLesson: mcTool(MC_TOOL_NAMES.proposeLesson),
  decideLesson: mcTool(MC_TOOL_NAMES.decideLesson),
  reportEvidence: mcTool(MC_TOOL_NAMES.reportEvidence),
  reportFindings: mcTool(MC_TOOL_NAMES.reportFindings),
  restoreFile: mcTool(MC_TOOL_NAMES.restoreFile),
  reportPlan: mcTool(MC_TOOL_NAMES.reportPlan),
  reportAudit: mcTool(MC_TOOL_NAMES.reportAudit),
  logDecision: mcTool(MC_TOOL_NAMES.logDecision),
  readTicket: mcTool(MC_TOOL_NAMES.readTicket),
  answerQuestion: mcTool(MC_TOOL_NAMES.answerQuestion),
  startSeat: mcTool(MC_TOOL_NAMES.startSeat),
  appStart: mcTool(MC_TOOL_NAMES.appStart),
  appRestart: mcTool(MC_TOOL_NAMES.appRestart),
  appStatus: mcTool(MC_TOOL_NAMES.appStatus),
  terminalRun: mcTool(MC_TOOL_NAMES.terminalRun),
  messageSeat: mcTool(MC_TOOL_NAMES.messageSeat),
  instructSeat: mcTool(MC_TOOL_NAMES.instructSeat),
  revokeInstruction: mcTool(MC_TOOL_NAMES.revokeInstruction),
  commsRead: mcTool(MC_TOOL_NAMES.commsRead),
  commsInbox: mcTool(MC_TOOL_NAMES.commsInbox),
  commsSend: mcTool(MC_TOOL_NAMES.commsSend),
  commsReact: mcTool(MC_TOOL_NAMES.commsReact),
  commsPin: mcTool(MC_TOOL_NAMES.commsPin),
  flightState: mcTool(MC_TOOL_NAMES.flightState),
  promote: mcTool(MC_TOOL_NAMES.promote),
  sendToPlanner: mcTool(MC_TOOL_NAMES.sendToPlanner),
  endRun: mcTool(MC_TOOL_NAMES.endRun),
  resumeSeat: mcTool(MC_TOOL_NAMES.resumeSeat),
  moveReview: mcTool(MC_TOOL_NAMES.moveReview),
  acceptRuling: mcTool(MC_TOOL_NAMES.acceptRuling),
  mergePr: mcTool(MC_TOOL_NAMES.mergePr),
  settlePark: mcTool(MC_TOOL_NAMES.settlePark),
  holdPr: mcTool(MC_TOOL_NAMES.holdPr),
  rerunCi: mcTool(MC_TOOL_NAMES.rerunCi),
  editCard: mcTool(MC_TOOL_NAMES.editCard),
  dismissItem: mcTool(MC_TOOL_NAMES.dismissItem),

  createTicket: mcTool(MC_TOOL_NAMES.createTicket),
  commentTicket: mcTool(MC_TOOL_NAMES.commentTicket),
  closeTicket: mcTool(MC_TOOL_NAMES.closeTicket),
  addControllerCheck: mcTool(MC_TOOL_NAMES.addControllerCheck),
  briefItem: mcTool(MC_TOOL_NAMES.briefItem),
  readPr: mcTool(MC_TOOL_NAMES.readPr),
  readCiLog: mcTool(MC_TOOL_NAMES.readCiLog),
  ghRead: mcTool(MC_TOOL_NAMES.ghRead),
  listTickets: mcTool(MC_TOOL_NAMES.listTickets),
  updateBrief: mcTool(MC_TOOL_NAMES.updateBrief),
  draftReply: mcTool(MC_TOOL_NAMES.draftReply),
  track: mcTool(MC_TOOL_NAMES.track),
  untrack: mcTool(MC_TOOL_NAMES.untrack),
  ledger: mcTool(MC_TOOL_NAMES.ledger),
  remember: mcTool(MC_TOOL_NAMES.remember),
  forget: mcTool(MC_TOOL_NAMES.forget),
  recall: mcTool(MC_TOOL_NAMES.recall),
  holdItem: mcTool(MC_TOOL_NAMES.holdItem),
  releaseHold: mcTool(MC_TOOL_NAMES.releaseHold),
  returnQuestion: mcTool(MC_TOOL_NAMES.returnQuestion),
  withdrawQuestion: mcTool(MC_TOOL_NAMES.withdrawQuestion),
  attachMaterials: mcTool(MC_TOOL_NAMES.attachMaterials),
  screenshotHud: mcTool(MC_TOOL_NAMES.screenshotHud),
  addReviewEvidence: mcTool(MC_TOOL_NAMES.addReviewEvidence),
  previewBrowser: mcTool(MC_TOOL_NAMES.previewBrowser),
  editIssue: mcTool(MC_TOOL_NAMES.editIssue),
  setFields: mcTool(MC_TOOL_NAMES.setFields),
  operator: mcTool(MC_TOOL_NAMES.operator),
  ghWrite: mcTool(MC_TOOL_NAMES.ghWrite),
  crewTidy: mcTool(MC_TOOL_NAMES.crewTidy),
  cmuxSessions: mcTool(MC_TOOL_NAMES.cmuxSessions),
  cmuxSend: mcTool(MC_TOOL_NAMES.cmuxSend),
  cmuxOpen: mcTool(MC_TOOL_NAMES.cmuxOpen),
  answerDialog: mcTool(MC_TOOL_NAMES.answerDialog),
  setFlightMode: mcTool(MC_TOOL_NAMES.setFlightMode),
  allowDependency: mcTool(MC_TOOL_NAMES.allowDependency),
  clearPush: mcTool(MC_TOOL_NAMES.clearPush),
} as const;

/** The longest commit message and operator question the mc tools take. */
export const MC_TEXT_MAX = 2000;
/**
 * The most JSON `comms_read` returns, the same bound as FLIGHT's gh_read response
 * (`FLIGHT_GH_READ_MAX`): past it the oldest messages are left out, and the result says how many.
 */
export const MC_COMMS_READ_MAX = 20_000;
/** The longest note `report_evidence` takes. */
export const MC_EVIDENCE_MAX = 4000;
/** An mc tool call whose arguments fail validation: this, then the first problem. */
export const MC_BAD_ARGS = "Invalid arguments: ";
/** A call from a run that is no longer the seat's live one (it ended, or the seat moved on). */
export const MC_RUN_ENDED = "This run has ended.";

export const SYNC_MAIN_GAP_MIN = 10;
export const SYNC_MAIN_GAP_MS = SYNC_MAIN_GAP_MIN * 60_000;
export const MC_SYNC_UP_TO_DATE = "Already up to date: your branch contains main.";
export const syncMergedText = (mainSha: string, sha: string): string =>
  `Merged main ${mainSha.slice(0, 7)} into your branch as ${sha.slice(0, 7)}.`;
export const writerSyncConflictText = (files: readonly string[]): string =>
  `Conflicts in: ${files.join(", ")}. Resolve the conflict markers in those files, keeping what both sides meant, then call mc commit.`;
export const MC_SYNC_DIRTY =
  "Not merged: your worktree has uncommitted changes. Commit them with mc commit, then call mc sync_main again.";
export const MC_SYNC_NOT_WORKING =
  "Not merged: your run is waiting for CI or review, and Mission Control brings main into the branch itself then.";
export const MC_SYNC_OFF =
  "Not merged: Mission Control's engine is off, so main cannot be brought into your branch now. Ask FLIGHT with mc ask_flight.";
export const syncTooSoonText = (minutes: number): string =>
  `Not merged: main was brought into your branch less than ${SYNC_MAIN_GAP_MIN} minutes ago. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
export const syncFailedText = (why: string): string =>
  `Not merged: ${why}. Ask FLIGHT with mc ask_flight if it keeps happening.`;

export const NOTHING_TO_COMMIT = "Nothing to commit.";
/** The last line of every refused commit that names paths. */
export const REVERT_STRAYS = "Revert what you didn't mean to change.";
/** A refused commit names at most this many paths per group, then "and {n} more". */
export const COMMIT_PATHS_NAMED = 10;

export const notOnBranchText = (branch: string): string =>
  `Not committed: your worktree is not on ${branch}.`;

export const committedText = (sha: string, branch: string, subject: string): string =>
  `Committed ${sha.slice(0, 7)} on ${branch}: ${subject}`;

/** `a`, `a and b`, `a, b and c`; past COMMIT_PATHS_NAMED, the first ten then `and {n} more`. */
function pathList(paths: readonly string[]): string {
  if (paths.length > COMMIT_PATHS_NAMED) {
    const rest = paths.length - COMMIT_PATHS_NAMED;
    return `${paths.slice(0, COMMIT_PATHS_NAMED).join(", ")} and ${rest} more`;
  }
  if (paths.length <= 1) return paths.join("");
  return `${paths.slice(0, -1).join(", ")} and ${paths[paths.length - 1]}`;
}

const isAre = (paths: readonly string[]) => (paths.length === 1 ? "is" : "are");

export const clashText = (paths: readonly string[], call: string, ticket: string): string =>
  `Note: ${pathList(paths)} ${isAre(paths)} also changed by ${call} on ${ticket}, which is still open; the two PRs may conflict when the second one is merged, and FLIGHT will sort out the order.`;

/** The most paths one commit may remove, and the longest path. */
export const MC_REMOVE_MAX = 50;
export const MC_REMOVE_PATH_MAX = 1024;
export const removedText = (paths: readonly string[]): string => `Removed ${pathList(paths)}.`;
export const removeNotFileText = (paths: readonly string[]): string =>
  `Not removed: ${pathList(paths)} ${isAre(paths)} a folder or a nested repository; remove takes files only.`;
export const removeLinkedText = (paths: readonly string[]): string =>
  `Not removed: ${pathList(paths)} ${isAre(paths)} inside a symlinked folder in your worktree; Mission Control removes nothing through a symlink.`;
export const removeMissingText = (paths: readonly string[]): string =>
  `Not removed: ${pathList(paths)} ${isAre(paths)} neither in your worktree nor on your branch.`;
/** The last line of a refused remove: nothing was deleted. */
export const MC_REMOVE_REFUSED =
  "Nothing was removed. Take those paths out of remove, then commit again.";
export const MC_REMOVE_FAILED =
  "Not committed: a file to remove changed while Mission Control was removing it, so some files may already be removed. Check git status, then commit again.";

export const outsideAreaText = (paths: readonly string[], globs: readonly string[]): string =>
  `Not committed: ${pathList(paths)} ${isAre(paths)} outside your area (${globs.join(", ")}).`;

export const otherAreaText = (paths: readonly string[], call: string): string =>
  `Not committed: ${pathList(paths)} ${isAre(paths)} in ${call}'s area.`;

/** A package.json or pnpm-lock.yaml, which FLIGHT can allow for one run (`allow_dependency`). */
const INSTALL_FILE = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml)$/;

export const protectedPathsText = (paths: readonly string[]): string =>
  `Not committed: ${pathList(paths)} ${isAre(paths)} protected (build, install and CI files); ask FLIGHT with mc ask_flight if the ticket needs ${paths.length === 1 ? "it" : "them"}.${
    paths.some((p) => INSTALL_FILE.test(p))
      ? ` For a new package, ask FLIGHT to allow it with ${MC_TOOL_NAMES.allowDependency} (name each package and version); this commit tool then takes the package.json and pnpm-lock.yaml change.`
      : ""
  }`;

/** New or changed symlinks (mode 120000) and gitlinks (160000), which the commit tool refuses. */
export const specialPathsText = (paths: readonly string[]): string =>
  `Not committed: ${pathList(paths)} ${isAre(paths)} a symlink or a nested repository; the crew commits plain files only.`;

/** `git add` or `git commit` passed the commit tool's slow timeout. */
export const MC_COMMIT_TOO_SLOW =
  "Not committed: git took too long to stage or commit your changes, so the index was reset. Try again; if it keeps happening, tell FLIGHT with mc ask_flight.";

/** The read-only rule's words: the guard's rule text, and the commit tool's refusal, build on it. */
export const READ_ONLY_CANNOT_WRITE = "Read-only roles cannot write";

/** A read-only seat calling commit (the MCP server hides it from them; this backs that up). */
export const MC_READ_ONLY_COMMIT = `${READ_ONLY_CANNOT_WRITE}: commit is for writer seats.`;

/**
 * Staged paths holding anything but printable ASCII: refused outright (APFS folds some non-ASCII
 * names onto ASCII ones, and control characters would reach the refusal text raw).
 */
export const nonAsciiPathsText = (paths: readonly string[]): string =>
  `Not committed: ${pathList(paths)} ${isAre(paths)} not plain ASCII paths; the crew commits ASCII paths only.`;

/** Folders HEAD holds as a gitlink that the worktree has as a plain folder with files in it. */
export const formerSubmoduleText = (paths: readonly string[]): string =>
  `Not committed: ${pathList(paths)} ${isAre(paths)} a former submodule folder; the files in it cannot be committed here (this check covers the whole repository, not only your paths).`;

/** The index listing the former-submodule check reads passed its own output cap. */
export const MC_INDEX_UNLISTABLE =
  "Not committed: the commit tool could not list the index; ask FLIGHT with mc ask_flight.";

/**
 * A secret in the staged changes (`where` is the file) or the message (`commit message`). Refused
 * before committing, so the seat can take it out; the push's scan is the backstop. Never the secret.
 */
export const commitSecretText = (where: string, line: number, kind: string): string =>
  `Not committed: ${where}:${line} looks like a ${kind}. Take it out, then commit again.`;

/** The staged changes' listing passed the commit tool's output cap. */
export const MC_COMMIT_TOO_BIG =
  "Not committed: the change is too large for the commit tool to check, so the index was reset. Commit fewer files at once; if it keeps happening, tell FLIGHT with mc ask_flight.";

export const ASKED_FLIGHT =
  "Asked FLIGHT. It answers, or takes the question to the operator with its brief; the answer arrives as a message. Carry on with what you can meanwhile.";
export const CALLED_FLIGHT =
  "Called FLIGHT. It wakes within 5 minutes with your reason and decides; an answer arrives as a message. Carry on with what you can meanwhile.";
/** call_flight from FLIGHT itself. */
export const CALL_FLIGHT_SELF = "Not called: you are FLIGHT.";
/** The Comms mirror of an ask_flight question; the full question is kept in the question record. */
export const ASK_FLIGHT_COMMS_POINTER =
  "Question recorded for FLIGHT.\nFull question is in the structured question record.";
/** The Comms mirror of an oversized FLIGHT answer; the full answer is kept in the decision record. */
export const FLIGHT_ANSWER_COMMS_POINTER =
  "FLIGHT answered your question.\nFull answer is in FLIGHT's structured decision record.";
/** A seat's comms_send to CAPCOM labelled `question`: a seat's questions go to FLIGHT (#758). */
export const COMMS_QUESTION_TO_FLIGHT =
  "Not sent: a seat's question goes to FLIGHT, not straight to CAPCOM. Ask it with mc ask_flight; FLIGHT answers, or takes it to the operator with its brief.";
/** ask_flight from FLIGHT itself: it takes decisions to the operator with a brief, never a bare question. */
export const ASK_FLIGHT_SELF =
  'Not asked: you are FLIGHT. Take a decision to the operator with mc brief_item { for: "operator" } on its Needs-you item; for one with no item, ask an @CAPCOM question, then brief the item it raises.';

/** The hub's address: loopback only. The guard hook sends its token nowhere else. */
export const LOOPBACK_HOST = "127.0.0.1";
/** Every API route is under this prefix. */
export const API_PREFIX = "/api";
/** The header carrying the per-boot operator token on every mutating /api request. */
export const OPERATOR_HEADER = "x-mc-operator";
/** The header carrying the per-boot controller token: the controller's own key, labelling what it sends. */
export const CONTROLLER_HEADER = "x-mc-controller";
/** Where the HUD reads the operator token at page load. */
export const OPERATOR_BOOTSTRAP_PATH = "/api/operator/bootstrap";
/** The signed-out page asks the hub here to open one sign-in tab; no token is needed or returned. */
export const OPERATOR_SIGN_IN_TAB_PATH = "/api/operator/sign-in-tab";
/** The one-time capability from the operator page URL that unlocks the bootstrap route. */
export const OPERATOR_BOOTSTRAP_CAPABILITY_HEADER = "x-mc-bootstrap-capability";
/** Set by the HUD screenshot browser on every request; the bootstrap route refuses it. */
export const HUD_RENDERER_HEADER = "x-mc-hud-renderer";
/** The 401 answer to a mutating /api request without the operator token. */
export const OPERATOR_TOKEN_REQUIRED = "operator token required";
/** The hub's MCP endpoint. */
export const MCP_PATH = "/mcp";
/**
 * The CLI's per-server tool-call timeout in the seat's MCP config (ms). Its default is 60 s
 * (spike 2026-10-21), too short for a push or a draft PR.
 */
export const MC_MCP_TIMEOUT_MS = 600_000;

/**
 * A seat's `--mcp-config` file: the mc server over HTTP with the run's bearer token. Written to a
 * 0600 file and passed by path, never inline: inline JSON would put the token in argv.
 */
export function crewMcpConfig(url: string, token: string): string {
  return JSON.stringify({
    mcpServers: {
      [MC_MCP_SERVER]: {
        type: "http",
        url,
        headers: { Authorization: `Bearer ${token}` },
        timeout: MC_MCP_TIMEOUT_MS,
      },
    },
  });
}

/** A read-only seat calling a writer tool other than commit (hidden from them; this backs it up). */
export const readOnlyToolText = (tool: string): string =>
  `${READ_ONLY_CANNOT_WRITE}: ${tool} is for writer seats.`;

// ---------- push ----------

export const pushedText = (sha: string, branch: string): string =>
  `Pushed ${sha.slice(0, 7)} to ${branch}.`;
/** origin's branch is already at the run's tip: a push cut off by a restart, or nothing new. */
export const alreadyOnOriginText = (sha: string): string =>
  `Already on origin: ${sha.slice(0, 7)}.`;
export const NOTHING_TO_PUSH = "Nothing to push.";
/**
 * The push texts below are written for the operator: the engine pushes, and a refusal reaches them as the
 * Blocked note's reason (the one Needs-you item), never the seat. Each says what was refused and
 * what they can do; a message to the seat resumes the run.
 */
export const pushForeignText = (shas: readonly string[]): string =>
  `Not pushed: ${shas.map((s) => s.slice(0, 7)).join(", ")} ${shas.length === 1 ? "was" : "were"} not made by the commit tool, so the branch cannot be pushed. Look at the branch in the seat's worktree, then message the seat.`;
/** origin's branch has commits the local branch lacks; also git's own non-fast-forward refusal. */
export const originMovedText = (branch: string): string =>
  `Not pushed: origin's ${branch} has commits this run doesn't have. If they are not wanted, reset origin's branch to the run's last push, then message the seat; if they are, end the run.`;
/** The run's PR on the branch has merged or closed: nothing more goes to that branch. */
export const pushPrDoneText = (branch: string, pr: number, state: "merged" | "closed"): string =>
  `Not pushed: PR #${pr} on ${branch} is ${state}, so the branch takes no more commits. Start new work on a new branch.`;
export const MC_PUSH_MERGE =
  "Not pushed: the branch has a merge commit Mission Control did not make, so the branch cannot be pushed. Look at the branch in the seat's worktree, then message the seat.";
/** The worktree has a merge in progress that the engine did not start. */
export const MC_COMMIT_MERGE_UNKNOWN =
  "Not committed: your worktree has a merge in progress that Mission Control did not start. Ask FLIGHT with mc ask_flight.";
export const commitUnresolvedText = (paths: readonly string[]): string =>
  `Not committed: ${pathList(paths)} ${isAre(paths)} still unmerged. Resolve the conflict, then commit again.`;
export const commitMarkersText = (paths: readonly string[]): string =>
  `Not committed: ${pathList(paths)} still ${paths.length === 1 ? "has" : "have"} conflict markers (lines starting <<<<<<< or >>>>>>>). Resolve them, then commit again.`;
/** A new commit with no parent (a root commit): never made by the commit tool. */
export const MC_PUSH_ROOT =
  "Not pushed: a new commit has no parent, which the commit tool never makes, so the branch cannot be pushed. Look at the branch in the seat's worktree, then message the seat.";
/** The run's branch has no commit in the session clone. */
export const MC_PUSH_NO_COMMIT =
  "Not pushed: the run's branch has no commit in the session clone. Look at the branch in the seat's worktree, then message the seat.";
export const MC_PUSH_FSCK =
  "Not pushed: the session clone failed git fsck. Check the clone's health, then message the seat.";
/**
 * A secret in what the push would send. The commit is already made and a seat cannot rewrite
 * history (no git writes; the commit tool only adds commits), so only the operator can fix it. Never the
 * secret.
 */
export const pushSecretText = (where: string, line: number, kind: string): string =>
  `Not pushed: ${where}:${line} looks like a ${kind}. The commit is already made and the seat cannot rewrite history, so only you can take it out of the branch; then message the seat to carry on.`;
/**
 * How to word text the hub posts to GitHub so it notifies no one: backticks hide nothing there,
 * so a package scope and another issue's number are written without their `@` and `#`.
 */
export const REFERENCE_ADVICE =
  "Write package names without the @ (mc/core, not @mc/core) and describe other issues in words, without # or links.";
/**
 * A message names something GitHub would notify or close (a closing keyword, another issue,
 * another repo's issue, a mention). The commit tool refuses it before committing, so the seat can
 * reword it.
 */
/** Why a named character reference outside the short allow-list refuses, and the way out. */
const NAMED_REF_ADVICE = "is an HTML character reference GitHub would turn into another character";
/** A commit message holds a named reference such as `&sol;`: the seat writes the character. */
export const commitNamedRefText = (ref: string): string =>
  `Not committed: ${ref} ${NAMED_REF_ADVICE}; write the character itself, then commit again.`;
export const commitReferenceText = (what: string): string =>
  `Not committed: the message would notify or close something on GitHub (${what}); reword it, then commit again. ${REFERENCE_ADVICE}`;
/**
 * The push's backstop for the same check, on a commit already made (before the commit tool checked
 * messages). The seat cannot rewrite a commit, so only the operator can reword it.
 */
export const pushReferenceText = (sha: string, what: string): string =>
  `Not pushed: commit ${sha.slice(0, 7)}'s message would notify or close something on GitHub (${what}). The seat cannot rewrite a commit, so only you can reword it; then message the seat to carry on.`;
/** The refusal's lead: a configured check has not passed on the head being pushed. */
export const MC_PUSH_CHECKS =
  "Not pushed: the repo's checks have not all passed on this exact commit in the seat's clone.";
/** The refusal's lead: a push changes .github/** on a superuser repo and waits for FLIGHT's clearance. */
export const MC_PUSH_HOLD =
  "Not pushed yet: the push changes .github/** and waits for FLIGHT's clearance.";
export const pushHoldText = (sha: string, files: readonly string[]): string =>
  `${MC_PUSH_HOLD} Commit ${sha.slice(0, 7)} changes ${files.join(", ")}. FLIGHT has the diff and releases it with ${MC_TOOL_NAMES.clearPush}; nothing reaches GitHub until then. The push is tried again on its own.`;
/** The message FLIGHT gets for a held push: the diff it is asked to clear. */
/** A value as one shell word: single-quoted, so a space or a quote in a path stays in it. */
export const shellWord = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
export const pushHoldFlightText = (
  call: string,
  sha: string,
  runId: string,
  clone: string,
  files: readonly string[],
  base: readonly string[],
): string =>
  `${call}'s push of ${sha.slice(0, 7)} changes workflow files (${files.join(", ")}) and is held. Read every workflow change that would leave, from all the unpushed commits and not only the head, with git -C ${shellWord(clone)} log -p --remerge-diff --no-renames ${sha} --not ${base.join(" ")} -- .github, then clear it with ${MC_TOOL_NAMES.clearPush} { runId: "${runId}", sha: "${sha}" } or send the seat a fix. Refuse a change that adds secrets.*, writes permissions or adds triggers unless the ticket asks for it.`;
/** A push changes .github/** on a repo whose seats may not: refused, never held. */
export const pushWorkflowRefusedText = (sha: string, files: readonly string[]): string =>
  `Not pushed: commit ${sha.slice(0, 7)} changes ${files.join(", ")}, and a seat on this repo may not change .github/**. Take the change out of the branch and push again; the operator makes workflow changes here.`;
export const pushClearedText = (call: string, sha: string): string =>
  `Cleared ${call}'s push of ${sha.slice(0, 7)} to change workflow files; the engine pushes it on its next pass. Recorded in Decided without you.`;
export const pushClearedDecision = (call: string, sha: string): string =>
  `Cleared ${call}'s push of ${sha.slice(0, 7)} changing .github/**`;
/** What `mc push` found for one configured check on the pushed head. */
export type CheckState = "missing" | "failed";
const CHECKS_ADVICE =
  "Run each command exactly as written, alone or joined with && (no pipe, ||, ; or extra lines), with no uncommitted or untracked files (commit or delete scratch files), at this commit, then push again. If the run has since parked because the push never appeared, report_evidence refuses the same commit: make one small real commit with mc commit (an empty commit is refused), run the checks on it, then report again.";

/** Claude's Bash tool kills a call at this many ms when the call names no `timeout`. */
export const CHECK_BASH_TIMEOUT_DEFAULT_MS = 120_000;
/**
 * The `timeout` a seat gives a check call, and the most the CLI lets a call ask for
 * (`BASH_MAX_TIMEOUT_MS` in `CREW_CLI_ENV`). Without that variable the CLI's limit is 600 s, which a
 * suite a ticket asks for can pass (#1398). 45 minutes covers a full local suite, and on a healthy
 * Claude CLI a hung check holds the test lock for no longer than that. A wait for the test lock does not
 * count: it happens in the PreToolUse hook, before the CLI starts the command's clock.
 */
export const CHECK_BASH_TIMEOUT_MS = 45 * 60_000;
/** Why the hub did not count a started check call. */
export const CHECK_DROP_REASONS = [
  "not-plain",
  "dirty-start",
  "dirty-end",
  "head-moved",
  "turn-ended",
  "session-lost",
  "background",
  "timeout",
  "unreadable",
] as const;
export type CheckDropReason = (typeof CHECK_DROP_REASONS)[number];
/** A check call the hub saw start and did not count: which check, on which commit, and why. */
export interface CheckDrop {
  reason: CheckDropReason;
  /** The configured check the call ran. */
  command: string;
  /** The commit the call started on; null when the clone could not be read. */
  head: string | null;
  /** The shell command the seat ran. */
  invoked: string;
  at: number;
}
const sha7 = (sha: string | null): string =>
  sha === null ? "an unreadable commit" : sha.slice(0, 7);
/** One sentence on why a check call was not counted, for the push refusal. */
export const checkDropText = (d: CheckDrop): string => {
  switch (d.reason) {
    case "not-plain":
      return `the call \`${d.invoked}\` was not counted: it chains the check with a pipe, ||, ;, a line break or another command. Run the check alone from the worktree root, with no cd, sleep or pipe in front of or behind it (a cd into your own worktree is the one thing allowed).`;
    case "dirty-start":
      return `the call started on ${sha7(d.head)} with uncommitted or untracked files in the tree, so it was not counted. Commit or delete them, then run the check again.`;
    case "dirty-end":
      return `the call left uncommitted or untracked files in the tree (on ${sha7(d.head)}), so it was not counted. Commit or delete them, then run the check again.`;
    case "head-moved":
      return `a commit moved the head during the call (it started on ${sha7(d.head)}), so it was not counted. Run the check again at this commit.`;
    case "turn-ended":
      return `the turn ended before the call reported its end (it started on ${sha7(d.head)}), so it was not counted. Run the check again and wait for it.`;
    case "session-lost":
      return `the earlier check session disappeared before it reported an exit code (it started on ${sha7(d.head)}), so it was not counted. Run the check again; do not keep polling the lost session.`;
    case "background":
      return `the call went to the background (on ${sha7(d.head)}), so its result was not counted. Run it in the foreground.`;
    case "timeout":
      return `the call ran past its Bash timeout and was killed (on ${sha7(d.head)}). Run it again with the Bash timeout parameter set to ${CHECK_BASH_TIMEOUT_MS}, the longest the hub allows.`;
    case "unreadable":
      return "the hub could not read the seat's clone when the call started, so it was not counted. Run the check again.";
  }
};
/** The line for a check the hub never saw start: the hub restarted, or the call never reached it. */
export const CHECK_NO_START_TEXT = `the hub saw no start of this check on this run (it may have restarted, or the call never reached it). Run it again in the foreground with the Bash timeout parameter set to ${CHECK_BASH_TIMEOUT_MS}.`;
/** The checks refusal: each check that is missing or failed, with the exact command to run. */
export const pushChecksText = (
  head: string,
  found: readonly {
    command: string;
    state: CheckState;
    recorded?: {
      headSha: string;
      invokedCommand: string;
      ok: boolean;
      exitCode: number | null;
      at: number;
    } | null;
    /** The newest call of this check the hub saw start and did not count, if any. */
    dropped?: CheckDrop | null;
  }[],
): string => {
  const lines = found.map((c) => {
    const result = c.state === "failed" ? "failed" : "not run";
    const recorded =
      c.recorded == null
        ? null
        : `recorded: ${c.recorded.invokedCommand} exited ${c.recorded.exitCode ?? "unknown"} on ${c.recorded.headSha.slice(0, 7)} at ${new Date(c.recorded.at).toISOString()}`;
    const why = c.dropped == null ? null : checkDropText(c.dropped);
    const detail = [
      recorded,
      why !== null
        ? `not counted: ${why}`
        : c.state === "missing"
          ? `nothing recorded on ${head.slice(0, 7)}: ${CHECK_NO_START_TEXT}`
          : null,
    ].filter((l): l is string => l !== null);
    return `- ${result}: ${c.command}\n  ${detail.join("\n  ")}`;
  });
  return `${MC_PUSH_CHECKS} Commit ${head.slice(0, 7)}:\n${lines.join("\n")}\n${CHECKS_ADVICE}`;
};
/** The secret scan's log passed its output cap: nothing is pushed unread. */
export const MC_PUSH_TOO_BIG =
  "Not pushed: the new commits are too large for the secret scan to read, so nothing was pushed unread. Push them yourself if they are fine, then message the seat.";
/** git could not reach origin, or origin refused the push for a reason of its own. */
export const MC_PUSH_FAILED =
  "Not pushed: git could not push to origin. Check the connection and your GitHub access, then message the seat to try again.";
/** The secret scan's log and git's own diff output cap (64 MiB). */
export const PUSH_SCAN_MAX_BUFFER = 64 * 1024 * 1024;

// ---------- the draft PR ----------

export const MC_PR_TITLE_MAX = 200;
export const MC_PR_BODY_MAX = 20_000;
export const MC_PUSH_FIRST = "Push first: the PR shows what is on origin.";
export const prSecretText = (where: string, line: number, kind: string): string =>
  `Not opened: ${where}:${line} looks like a ${kind}. The PR is made from the ticket's title and the seat's evidence note: take it out of the ticket, or message the seat to report its evidence again without it.`;
/** PR text holds a named reference such as `&sol;`: the seat writes the character. */
export const prNamedRefText = (ref: string): string =>
  `Not opened: ${ref} ${NAMED_REF_ADVICE}. The PR is made from the ticket's title and the seat's evidence note: edit the ticket, or message the seat to report its evidence again with the character itself.`;
/** PR text names someone or another item; backticks, code blocks and HTML hide nothing. */
export const prNotifyText = (first: string): string =>
  `Not opened: mentions and references to other issues notify people, inside backticks too, and the PR would hold ${first}. The PR is made from the ticket's title and the seat's evidence note: edit the ticket, or message the seat to report its evidence again without it.`;
/** A body ending in an open code or HTML block would swallow the closing and signature lines. */
export const MC_PR_UNCLOSED =
  "Not opened: the PR body would end inside an unclosed code block or HTML block. Message the seat to report its evidence again with every block closed.";
export const prAlreadyOpenText = (url: string): string => `A PR is already open: ${url}`;
/** Added to a PR body that does not name the run's issue. */
export const prClosesLine = (issue: number): string => `Closes #${issue}.`;
/** Ends a PR body whose report leaves its ticket open: GitHub and the merge step leave the ticket open. */
export const prRefsLine = (issue: number): string => `Refs #${issue}.`;
/** Whether `line` is the hub's non-closing line for `issue`: "Refs #n.", or "Part of #n." in older PRs. */
export const isPrRefsLine = (line: string, issue: number): boolean =>
  line.trim() === prRefsLine(issue) || line.trim() === `Part of #${issue}.`;
/** Whether a report note says the PR is a stage of ticket `issue`, optionally in `repo`. */
export const noteIsPartOf = (note: string, issue: number, repo?: string): boolean =>
  new RegExp(
    `\\b(?:part\\s+of|refs?)\\s+(?:#${issue}(?!\\d)${
      repo === undefined
        ? ""
        : `|${repo.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}#${issue}(?!\\d)`
    })|\\bslice\\s+\\d+\\s+of\\s+\\d+\\b|\\brefs?\\s*,?\\s+not\\s+closes?\\b`,
    "i",
  ).test(note);
/**
 * Whether a run's report leaves ticket `issue` open: its note says the PR is part of it, or it
 * leaves a Done-when line not met. Its PR then says "Refs #n.", never "Closes #n.".
 */
export const reportIsPartOf = (
  report: { note: string; doneWhen?: readonly { status: DoneWhenStatus }[] } | null,
  issue: number,
): boolean =>
  report !== null &&
  (noteIsPartOf(report.note, issue) || (report.doneWhen ?? []).some((d) => d.status === "not_met"));
/** The last line of every PR body the hub opens. */
export const prOpenedByLine = (call: string): string => `Opened by ${call} (Mission Control).`;
/** gh failed (or timed out) listing or opening the PR. */
export const MC_PR_FAILED =
  "Not opened: GitHub could not be reached through gh. Check the connection and your GitHub access, then message the seat to try again.";

// ---------- the plan ----------

/** The longest plan `report_plan` takes. */
export const MC_PLAN_MAX = 12_000;
/** The heading `report_plan` appends to the issue body. */
export const PLAN_HEADING = "## Plan";
/** The last line of every plan the hub writes into a ticket. */
export const planByLine = (call: string): string => `Planned by ${call} (Mission Control).`;
export const MC_PLAN_WRITTEN =
  "Written to the ticket under ## Plan. Mission Control ends this run now; stop.";
export const MC_PLAN_WRITTEN_CONTINUE =
  "Written to the ticket under ## Plan. Continue this build run now.";
export const MC_PLAN_NOT_FAO = "Not written: report_plan is for planner or build seats.";
export const MC_PLAN_PROFILE_ONLY =
  "Not written: profile and profile_reason are for planner seats.";
export const MC_PLAN_STEPS_ONCE = "each step may appear once";
export const MC_PLAN_STEPS_PLANNER_ONLY = "Only the planner records model advice; leave steps out.";
export const MC_PLAN_STEPS_HINT =
  "Recommend a model and effort per step with the reason only when Audit's model table or a trial result supports it.";
export const MC_PLAN_ALREADY =
  "Not written: the ticket already has a ## Plan section. Ask FLIGHT with mc ask_flight if it needs replacing.";
export const MC_PLAN_ISSUE_CLOSED = "Not written: the ticket is closed.";
export const MC_PLAN_BODY_UNCLOSED =
  "Not written: the ticket body ends inside an unclosed code or HTML block, which would swallow the plan. Ask FLIGHT with mc ask_flight to have it closed.";
export const planTooLongText = (max: number, room: number): string =>
  `Not written: the ticket and the plan together would pass ${max.toLocaleString("en-US")} characters, so the developer's brief would be cut. Shorten the plan to ${room.toLocaleString("en-US")} characters or fewer, then call mc report_plan again.`;
export const MC_PLAN_NO_ROOM =
  "Not written: the ticket is already too long for a plan to fit the developer's brief. Ask FLIGHT with mc ask_flight.";
export const planTextText = (what: string): string =>
  `Not written: the plan is posted to GitHub and must not notify anyone, reference another item or hold a secret (${what}); reword it, then call mc report_plan again. ${REFERENCE_ADVICE}`;
export const MC_PLAN_GH_FAILED =
  "Not written: GitHub could not be reached through gh. Try again in a minute; if it keeps failing, ask FLIGHT with mc ask_flight.";
export const planWrittenText = (ref: string): string => `plan written to ${ref}`;

/** The most missing paths a refusal lists. */
export const PLAN_PATHS_LISTED = 5;
export const MC_PLAN_NO_TESTS =
  "Not added: the plan has no ### Tests part; name the test to write first for each Done when item.";
export const planFewTestsText = (tests: number, doneWhen: number): string =>
  `Not added: the plan's ### Tests part has ${tests} ${tests === 1 ? "entry" : "entries"} but the ticket's ## Done when has ${doneWhen} ${doneWhen === 1 ? "item" : "items"}; name the test to write first, and the file it goes in, for each Done when item.`;
export const planMissingPathsText = (paths: readonly string[]): string =>
  `Not added: these paths are not in the checkout: ${paths.slice(0, PLAN_PATHS_LISTED).join(", ")}${paths.length > PLAN_PATHS_LISTED ? ` (and ${paths.length - PLAN_PATHS_LISTED} more)` : ""}. Fix them, or say the plan creates them.`;

/** A top-level list item: it starts at column 0 or 1, so nested detail lines are not counted. */
const LIST_ITEM = /^ {0,1}(?:[-*+]|\d+[.)])[ \t]+\S/;

/** The lines under the first heading `title` (at `level`), up to the next heading of that level or higher. */
function sectionLines(text: string, level: number, title: RegExp): string[] | null {
  const out: string[] = [];
  let inside = false;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const h = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line);
    if (h !== null) {
      if (inside && (h[1] ?? "").length <= level) break;
      if (!inside && (h[1] ?? "").length === level && title.test(h[2] ?? "")) {
        inside = true;
        continue;
      }
    }
    if (inside) out.push(line);
  }
  return inside ? out : null;
}

/** The ticket's `## Done when` bullets, each with its list marker and checkbox cut off. */
export function doneWhenItems(body: string): string[] {
  return (sectionLines(body, 2, /^done when$/i) ?? [])
    .filter((l) => LIST_ITEM.test(l))
    .map((l) =>
      l
        .replace(/^ {0,1}(?:[-*+]|\d+[.)])[ \t]+/, "")
        .replace(/^\[[ xX]\][ \t]*/, "")
        .trim(),
    );
}

/** How many bullets the ticket's `## Done when` holds. */
export function doneWhenCount(body: string): number {
  return doneWhenItems(body).length;
}

/** The ticket's `## Done when` bullets, each with whether its task-list box is ticked. */
export function doneWhenChecklist(body: string): { text: string; checked: boolean }[] {
  return (sectionLines(body, 2, /^done when$/i) ?? [])
    .filter((l) => LIST_ITEM.test(l))
    .map((l) => {
      const text = l.replace(/^ {0,1}(?:[-*+]|\d+[.)])[ \t]+/, "");
      const box = /^\[([ xX])\][ \t]+(.*)$/.exec(text);
      return box === null
        ? { text: text.trim(), checked: false }
        : { text: (box[2] ?? "").trim(), checked: box[1] !== " " };
    });
}

/** The text under the ticket's `## Outcome` heading, trimmed; null when it has none. */
export function ticketOutcome(body: string): string | null {
  const lines = sectionLines(body, 2, /^outcome$/i);
  const text = lines === null ? "" : lines.join("\n").trim();
  return text === "" ? null : text;
}
/** How a report answers one Done-when line: met with its evidence, or not met with the reason. */
export const DONE_WHEN_STATUSES = ["met", "not_met"] as const;
export type DoneWhenStatus = (typeof DONE_WHEN_STATUSES)[number];

/** One Done-when line as the author answered it; `text` is the ticket's line, set by the hub. */
export interface DoneWhenEntry {
  line: number;
  text: string;
  status: DoneWhenStatus;
  /** For `met`: a test name, a file or a measurement. For `not_met`: why it could not be met. */
  evidence: string;
}

/** The longest quote of a Done-when line in a refusal. */
const DONE_WHEN_QUOTE_MAX = 200;
const quoteLine = (n: number, text: string): string =>
  `${n}. "${text.length > DONE_WHEN_QUOTE_MAX ? `${text.slice(0, DONE_WHEN_QUOTE_MAX)}…` : text}"`;

/** The report leaves these Done-when lines unaddressed. */
export const doneWhenMissingText = (missing: readonly { line: number; text: string }[]): string =>
  `Not recorded: your report leaves ${missing.length === 1 ? "this Done-when line" : `these ${missing.length} Done-when lines`} unaddressed:\n${missing.map((m) => quoteLine(m.line, m.text)).join("\n")}\nAdd a doneWhen entry for each: { line, status: "met", evidence: the test name, file or measurement } or { line, status: "not_met", evidence: why you could not meet it }.`;
/** A doneWhen entry names a line the ticket does not have, or names one twice. */
export const doneWhenBadLineText = (line: number, lines: number): string =>
  `Not recorded: doneWhen line ${line} is not one of the ticket's ${lines} Done-when ${lines === 1 ? "line" : "lines"} (numbered from 1), or is named twice.`;

/** How many entries the plan's `### Tests` part holds, or null when it has no such part. */
export function planTestCount(plan: string): number | null {
  const lines = sectionLines(plan, 3, /^tests$/i);
  return lines === null ? null : lines.filter((l) => LIST_ITEM.test(l)).length;
}

/** A plan path that leaves the checkout: absolute, `~`, or with a `..` segment (the `protected` glob rule). */
const unsafePlanPath = (p: string): boolean =>
  p.startsWith("/") || p.startsWith("~") || p.split("/").includes("..");

/** The inline-code paths of a plan outside fenced blocks, each with whether its line creates it. */
function planPathMentions(plan: string): { path: string; creates: boolean }[] {
  const out: { path: string; creates: boolean }[] = [];
  let fenced = false;
  for (const line of plan.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    for (const m of line.matchAll(/`([^`\s]+)`/g)) {
      const p = (m[1] ?? "").replace(/^\.\//, "").replace(/:\d+(?:-\d+)?$/, "");
      if (!/^[\w.@/~-]*\/[\w.@-]*\.[A-Za-z0-9]+$/.test(p)) continue;
      const before = line.slice(0, m.index);
      out.push({
        path: p,
        creates:
          /\b(?:creat(?:e|es|ed|ing)|new files?)[*_]*\s*:?[*_]*\s*(?:`[^`\s]+`\s*(?:(?:,|and|&)\s*)?)*$/i.test(
            before,
          ),
      });
    }
  }
  return out;
}

/**
 * The repo-relative paths a plan names in inline code (a `/` and a file ending), but those the same
 * line says it creates (`create <path>`, `new file <path>`) and those that leave the checkout.
 */
export function planPaths(plan: string): string[] {
  const mentions = planPathMentions(plan);
  // a path the plan creates on one line is not checked where a later line names it again
  const created = new Set(mentions.filter((m) => m.creates).map((m) => m.path));
  const found = mentions
    .filter((m) => !created.has(m.path) && !unsafePlanPath(m.path))
    .map((m) => m.path);
  return [...new Set(found)];
}

/** The paths a plan names that leave the checkout: absolute, starting `~`, or with a `..` segment. */
export function planUnsafePaths(plan: string): string[] {
  const found = planPathMentions(plan)
    .map((m) => m.path)
    .filter(unsafePlanPath);
  return [...new Set(found)];
}

export const planUnsafePathsText = (paths: readonly string[]): string =>
  `Not added: ${paths.slice(0, PLAN_PATHS_LISTED).join(", ")}${paths.length > PLAN_PATHS_LISTED ? ` (and ${paths.length - PLAN_PATHS_LISTED} more)` : ""} ${isAre(paths)} outside the checkout (absolute, starting ~, or with ..). Name paths relative to the repo root.`;

export const MC_PR_BODY_REFUSED =
  "Not edited: the new PR body would notify someone, reference another item, hold a secret or end inside an open block.";
export const prNotRunsText = (n: number): string =>
  `Not edited: PR #${n} is not this run's open PR.`;
export const MC_PR_EDIT_FAILED =
  "Not edited: GitHub could not be reached through gh. Mission Control tries again on its next pass.";
export const MC_PR_BODY_EMPTY =
  "Not edited: the body is empty once the #<issue> heading is dropped. The PR title already carries it; write what the PR changes.";
export const MC_PR_BODY_NO_PR =
  "Not edited: this run has no open PR yet. The PR opens when you report evidence.";
export const prEditedText = (n: number): string => `Edited PR #${n}.`;
