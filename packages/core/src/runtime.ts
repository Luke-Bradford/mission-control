import type { CrewMode, LoopKind } from "./runtime-model.ts";

export {
  CMUX_NEEDS_INPUT_TEXT,
  CODEX_SHELL,
  CREW_MODES,
  type CrewMode,
  type CrewRole,
  type CrewVendor,
  LOOP_KINDS,
  type LoopKind,
  SEAT_STATES,
  type SeatState,
} from "./runtime-model.ts";

import { GUARD_HOOK_EVENTS, type GuardHookEvent } from "./guard.ts";
import {
  CHECK_BASH_TIMEOUT_MS,
  MC_MCP_SERVER,
  MC_TOOL_NAMES,
  MC_TOOLS,
  type McToolName,
} from "./mcp.ts";
import { ROLES } from "./roles.ts";
import { TOOL_OUTPUT_DIR } from "./tool-trim.ts";
import type { AgentId } from "./types.ts";
/** What a role's name looks like: 2–16 capital letters or digits, starting with a letter. */
export const ROLE_NAME = /^[A-Z][A-Z0-9]{1,15}$/;
/** A role's prompt file, relative to the hub checkout. */
export const ROLE_PROMPT = /^roles\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/;
export const ROLE_PROMPT_DIR = "roles";

/** Claude's `--effort` values. Codex advertises its model-specific values through `model/list`. */
export const CREW_EFFORTS = ["low", "medium", "high", "max"] as const;
/** Codex 0.154's ReasoningEffort is a nonempty string, validated against the model's catalog. */
export type CrewEffort = string;
/** The controller-equivalent execution profile reserved for FLIGHT's watch run: no sandbox and listed tools with no path or command limits. */
export const CREW_PROFILES = ["standard", "flight-full"] as const;
export type CrewProfile = (typeof CREW_PROFILES)[number];
/** The profile a seat runs under: only FLIGHT's watch run has the controller-equivalent one. */
export const crewProfileOf = (role: string, loop: string): CrewProfile =>
  role === "FLIGHT" && loop === "watch" ? "flight-full" : "standard";

/** The modes a seat's config may name; every other mode comes from the role. */
export const CONFIG_SEAT_MODES = ["scratch"] as const;
export type ConfigSeatMode = (typeof CONFIG_SEAT_MODES)[number];
/** The loops each mode may have. */
export const MODE_LOOPS: Readonly<Record<CrewMode, readonly LoopKind[]>> = {
  writer: ["build"],
  "read-only": ["none", "plan", "watch", "audit"],
  scratch: ["review"],
};

/** The mc tools FLIGHT holds by grant; writers have a separate sync_main tool of their own. */
export const FLIGHT_TOOLS: readonly McToolName[] = [
  MC_TOOL_NAMES.logDecision,
  MC_TOOL_NAMES.readTicket,
  MC_TOOL_NAMES.answerQuestion,
  MC_TOOL_NAMES.startSeat,
  MC_TOOL_NAMES.messageSeat,
  MC_TOOL_NAMES.instructSeat,
  MC_TOOL_NAMES.revokeInstruction,
  MC_TOOL_NAMES.commsPin,
  MC_TOOL_NAMES.flightState,
  MC_TOOL_NAMES.screenshotHud,
  MC_TOOL_NAMES.promote,
  MC_TOOL_NAMES.sendToPlanner,
  MC_TOOL_NAMES.endRun,
  MC_TOOL_NAMES.resumeSeat,
  MC_TOOL_NAMES.acceptRuling,
  MC_TOOL_NAMES.mergePr,
  MC_TOOL_NAMES.settlePark,
  MC_TOOL_NAMES.holdPr,
  MC_TOOL_NAMES.rerunCi,
  MC_TOOL_NAMES.editCard,
  MC_TOOL_NAMES.dismissItem,
  MC_TOOL_NAMES.syncMain,
  MC_TOOL_NAMES.createTicket,
  MC_TOOL_NAMES.commentTicket,
  MC_TOOL_NAMES.closeTicket,
  MC_TOOL_NAMES.addControllerCheck,
  MC_TOOL_NAMES.briefItem,
  MC_TOOL_NAMES.readPr,
  MC_TOOL_NAMES.readCiLog,
  MC_TOOL_NAMES.ghRead,
  MC_TOOL_NAMES.listTickets,
  MC_TOOL_NAMES.updateBrief,
  MC_TOOL_NAMES.draftReply,
  MC_TOOL_NAMES.track,
  MC_TOOL_NAMES.untrack,
  MC_TOOL_NAMES.ledger,
  MC_TOOL_NAMES.remember,
  MC_TOOL_NAMES.forget,
  MC_TOOL_NAMES.recall,
  MC_TOOL_NAMES.decideLesson,
  MC_TOOL_NAMES.holdItem,
  MC_TOOL_NAMES.releaseHold,
  MC_TOOL_NAMES.returnQuestion,
  MC_TOOL_NAMES.withdrawQuestion,
  MC_TOOL_NAMES.attachMaterials,
  MC_TOOL_NAMES.editIssue,
  MC_TOOL_NAMES.setFields,
  MC_TOOL_NAMES.operator,
  MC_TOOL_NAMES.ghWrite,
  MC_TOOL_NAMES.crewTidy,
  MC_TOOL_NAMES.cmuxSessions,
  MC_TOOL_NAMES.cmuxSend,
  MC_TOOL_NAMES.cmuxOpen,
  MC_TOOL_NAMES.setFlightMode,
  MC_TOOL_NAMES.answerDialog,
  MC_TOOL_NAMES.allowDependency,
  MC_TOOL_NAMES.clearPush,
];

/**
 * The mc tools each mode has. `base`: every seat of the mode (`*_TOOLS` below lists the same);
 * `grantable`: a role may add. Writers commit and sync main; `push` and `draft_pr` are the hub's
 * own and never appear. A seat asks FLIGHT (`ask_flight`), never the operator: only FLIGHT's
 * brief (`brief_item { for: "operator" }`) puts a decision in the operator's Needs you, and the hub
 * does not offer `ask_flight` to FLIGHT itself (#758).
 */
export const MC_TOOL_GRANTS: Readonly<
  Record<CrewMode, { base: readonly McToolName[]; grantable: readonly McToolName[] }>
> = {
  writer: {
    base: [
      "commit",
      "sync_main",
      MC_TOOL_NAMES.prBody,
      MC_TOOL_NAMES.askFlight,
      MC_TOOL_NAMES.callFlight,
      MC_TOOL_NAMES.runNotes,
      MC_TOOL_NAMES.proposeLesson,
      "report_evidence",
      MC_TOOL_NAMES.appStart,
      MC_TOOL_NAMES.appRestart,
      MC_TOOL_NAMES.appStatus,
      MC_TOOL_NAMES.terminalRun,
      MC_TOOL_NAMES.commsRead,
      MC_TOOL_NAMES.commsInbox,
      MC_TOOL_NAMES.commsSend,
      MC_TOOL_NAMES.commsReact,
    ],
    grantable: [],
  },
  "read-only": {
    base: [
      MC_TOOL_NAMES.askFlight,
      MC_TOOL_NAMES.callFlight,
      MC_TOOL_NAMES.runNotes,
      MC_TOOL_NAMES.proposeLesson,
      "report_evidence",
      MC_TOOL_NAMES.commsRead,
      MC_TOOL_NAMES.commsInbox,
      MC_TOOL_NAMES.commsSend,
      MC_TOOL_NAMES.commsReact,
    ],
    grantable: [MC_TOOL_NAMES.reportPlan, MC_TOOL_NAMES.reportAudit, ...FLIGHT_TOOLS],
  },
  scratch: {
    base: [
      MC_TOOL_NAMES.callFlight,
      MC_TOOL_NAMES.reportFindings,
      MC_TOOL_NAMES.restoreFile,
      MC_TOOL_NAMES.previewBrowser,
      MC_TOOL_NAMES.commsRead,
      MC_TOOL_NAMES.commsInbox,
      MC_TOOL_NAMES.commsSend,
      MC_TOOL_NAMES.commsReact,
    ],
    grantable: [],
  },
};

/** A role: what a seat of it runs as, unless its own config says otherwise. */
export interface RoleDef {
  /** Relative to the hub checkout: `roles/<name>.md`. */
  prompt: string;
  /** A seat's model when it names none. */
  model: string;
  mode: CrewMode;
  loop: LoopKind;
  /** Extra mc tools, from `MC_TOOL_GRANTS[mode].grantable`. */
  tools: readonly McToolName[];
  /** The role's one-line description, shown in Setup › Roles. */
  here: string;
}

/** A role's default `here`: its `ROLES` row's, else "crew member". */
export const hereOf = (callSign: string): string =>
  ROLES.find((r) => r.callSign === callSign)?.here ?? "crew member";

/** The roles every hub has; `crew.roles` adds to them or replaces one whole. */
export const BUILTIN_ROLES: Readonly<Record<string, RoleDef>> = {
  GUIDO: {
    prompt: "roles/GUIDO.md",
    model: "sonnet",
    mode: "writer",
    loop: "build",
    tools: [],
    here: hereOf("GUIDO"),
  },
  INCO: {
    prompt: "roles/INCO.md",
    model: "sonnet",
    mode: "writer",
    loop: "build",
    tools: [],
    here: hereOf("INCO"),
  },
  RETRO: {
    prompt: "roles/RETRO.md",
    model: "opus",
    mode: "read-only",
    loop: "none",
    tools: [],
    here: hereOf("RETRO"),
  },
  FLIGHT: {
    prompt: "roles/FLIGHT.md",
    model: "opus",
    mode: "read-only",
    loop: "watch",
    tools: FLIGHT_TOOLS,
    here: hereOf("FLIGHT"),
  },
  FAO: {
    prompt: "roles/FAO.md",
    model: "opus",
    mode: "read-only",
    loop: "plan",
    tools: [MC_TOOL_NAMES.reportPlan, MC_TOOL_NAMES.readTicket],
    here: hereOf("FAO"),
  },
  AUDIT: {
    prompt: "roles/AUDIT.md",
    model: "opus",
    mode: "read-only",
    loop: "audit",
    tools: [
      MC_TOOL_NAMES.reportAudit,
      MC_TOOL_NAMES.readTicket,
      MC_TOOL_NAMES.listTickets,
      MC_TOOL_NAMES.readPr,
    ],
    here: hereOf("AUDIT"),
  },
};

/** What a seat runs as: its role with its own config applied. */
export interface SeatDef {
  mode: CrewMode;
  loop: LoopKind;
  prompt: string;
  mcTools: readonly McToolName[];
  here: string;
}

/** A read-only role made a scratch reviewer by its seat's `mode`; else the role as is. */
export function resolveSeatDef(role: RoleDef, seatMode: ConfigSeatMode | undefined): SeatDef {
  if (seatMode === "scratch" && role.mode === "read-only") {
    return { mode: "scratch", loop: "review", prompt: role.prompt, mcTools: [], here: role.here };
  }
  return {
    mode: role.mode,
    loop: role.loop,
    prompt: role.prompt,
    mcTools: role.tools,
    here: role.here,
  };
}

/**
 * A seat's resolved role: `seat.def` if set, else the built-in role. An unknown role is read-only
 * with no loop and no tools, and its prompt is the one its name would give.
 */
export function seatDef(seat: { role: string; mode?: ConfigSeatMode; def?: SeatDef }): SeatDef {
  if (seat.def !== undefined) return seat.def;
  const role = BUILTIN_ROLES[seat.role];
  if (role === undefined) {
    return {
      mode: "read-only",
      loop: "none",
      prompt: `${ROLE_PROMPT_DIR}/${seat.role}.md`,
      mcTools: [],
      here: "",
    };
  }
  return resolveSeatDef(role, seat.mode);
}

/** A configured seat's mode: `scratch` when configured so on a read-only role, else the role's. */
export function modeOfSeat(seat: { role: string; mode?: ConfigSeatMode; def?: SeatDef }): CrewMode {
  return seatDef(seat).mode;
}

/**
 * The operator's hooks, MCP servers, skills and CLAUDE.md never reach the crew (spec §8b.1).
 * `--restricted` ignores user, project and local settings and confines the file tools to the
 * working directory, symlinks included (probe 2026-10-20: Read, Grep and Glob are refused outside
 * the worktree and through a symlink pointing out of it); it drops Bash unless `--tools` names it,
 * so every seat's set is explicit. So a `.claude/settings*.json` a seat writes into its worktree
 * with Bash is never loaded: `claude --help` (2.1.312) says `--restricted` "ignores user, project
 * and local settings files (managed settings and --settings still apply)", and
 * docs/spikes/2026-10-22-crewing-other-repos.md found the repo's `.claude` settings and hooks
 * ignored. (`mc commit` refuses `.claude/**` as a protected path either way.)
 *
 * `--disable-slash-commands` is not here: it removes the Skill tool, and a seat needs the repo's
 * skills (docs/spikes/2026-10-29-seat-skills.md). Its job, keeping the operator's own commands out,
 * is done by `--restricted` (no user, project or local settings) and by `--plugin-dir`, whose folder
 * the hub builds from the repo commit with skills only: no hooks, bin or MCP config.
 *
 * FLIGHT's profile drops `--restricted` (it needs Bash and the whole filesystem) and keeps the
 * operator's set-up out with `--setting-sources project,local` instead (`crewCliArgs`).
 */
export const CREW_ISOLATION_FLAGS = ["--restricted", "--strict-mcp-config"] as const;

/** Git reads ignore operator config and disable repo hooks and filesystem monitors. */
export const CREW_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.hooksPath",
  GIT_CONFIG_VALUE_1: "/dev/null",
  GIT_PAGER: "cat",
} as const;

/** The commands a seat may run: a writer's gates, and what a read-only or scratch seat may run. */
export interface SeatCommands {
  writer: readonly string[];
  review: readonly string[];
}

export const DEFAULT_SEAT_COMMANDS: SeatCommands = Object.freeze({
  writer: Object.freeze([
    "pnpm -s lint",
    "pnpm -s typecheck",
    "pnpm -s test",
    "pnpm -s build",
    "pnpm -s vitest",
  ]),
  review: Object.freeze(["pnpm -s vitest"]),
});

/** The same command selection and validation for both crew CLIs. */
export function seatCommands(mode: CrewMode, commands: SeatCommands): readonly string[] {
  const mine = mode === "writer" ? commands.writer : commands.review;
  checkSeatCommands(mine);
  return mine;
}

export const WRITER_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "TodoWrite",
  "Bash",
  "Skill",
  "WebSearch",
  MC_TOOLS.commit,
  MC_TOOLS.syncMain,
  MC_TOOLS.prBody,
  MC_TOOLS.askFlight,
  MC_TOOLS.callFlight,
  MC_TOOLS.runNotes,
  MC_TOOLS.proposeLesson,
  MC_TOOLS.reportEvidence,
  MC_TOOLS.appStart,
  MC_TOOLS.appRestart,
  MC_TOOLS.appStatus,
  MC_TOOLS.terminalRun,
  MC_TOOLS.commsRead,
  MC_TOOLS.commsInbox,
  MC_TOOLS.commsSend,
  MC_TOOLS.commsReact,
] as const;

export const READONLY_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "TodoWrite",
  "Bash",
  "Skill",
  "WebSearch",
  MC_TOOLS.askFlight,
  MC_TOOLS.callFlight,
  MC_TOOLS.runNotes,
  MC_TOOLS.proposeLesson,
  MC_TOOLS.reportEvidence,
  MC_TOOLS.commsRead,
  MC_TOOLS.commsInbox,
  MC_TOOLS.commsSend,
  MC_TOOLS.commsReact,
] as const;

export const SCRATCH_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "TodoWrite",
  "Bash",
  "Skill",
  "WebSearch",
  MC_TOOLS.callFlight,
  MC_TOOLS.reportFindings,
  MC_TOOLS.restoreFile,
  MC_TOOLS.previewBrowser,
  MC_TOOLS.commsRead,
  MC_TOOLS.commsInbox,
  MC_TOOLS.commsSend,
  MC_TOOLS.commsReact,
] as const;

/** A scratch seat starts only on a review Mission Control hands it. */
export const scratchStartRefusedText = (call: string): string =>
  `${call} reviews the PRs Mission Control hands it; it is not started on a ticket.`;

/** A seat removed from config.yaml while busy: it finishes its run and takes no new one. */
export const retiringText = (call: string): string =>
  `${call} is being removed from the crew; it takes no new work`;

/** The built-in tools a seat has at all (`--tools`); `*_TOOLS` then narrow Bash by pattern. */
export const WRITER_BUILTINS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "TodoWrite",
  "Bash",
  "Skill",
  "WebSearch",
] as const;
export const READONLY_BUILTINS = [
  "Read",
  "Grep",
  "Glob",
  "TodoWrite",
  "Bash",
  "Skill",
  "WebSearch",
] as const;

/** Where a repo keeps its skills; the hub builds a seat's plugin folder from this path at the run's commit. */
export const SKILLS_DIR = ".claude/skills";

/** The biggest file a seat's skill folder may carry. */
export const SKILL_FILE_MAX = 256 * 1024;

/** The plain text a skill folder may hold besides its SKILL.md. */
const SKILL_TEXT_EXT = /\.(md|txt|json|ya?ml|toml|csv)$/i;

/**
 * Why a file in the repo's skills folder may not reach a seat's plugin, or null. A skill is prompt
 * text: `SKILL.md` and plain text files only, regular and not executable, never a script, binary or
 * link. `path` is repo-relative (`.claude/skills/<skill>/...`), `mode` the git tree mode.
 */
export function skillFileProblem(path: string, mode: string, body: Buffer): string | null {
  const rel = path.startsWith(`${SKILLS_DIR}/`) ? path.slice(SKILLS_DIR.length + 1) : null;
  const parts = rel?.split("/") ?? [];
  if (parts.length < 2 || parts.some((p) => p === "" || p === ".." || p.startsWith("."))) {
    return `${path} is not inside a skill folder`;
  }
  if (mode !== "100644") return `${path} is not a plain file (mode ${mode})`;
  if (path.split("/").at(-1) !== "SKILL.md" && !SKILL_TEXT_EXT.test(path)) {
    return `${path} is not SKILL.md or a plain text file`;
  }
  if (body.length > SKILL_FILE_MAX) return `${path} is too big (over ${SKILL_FILE_MAX} bytes)`;
  if (body.includes(0)) return `${path} holds binary data`;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body);
  } catch {
    return `${path} is not UTF-8 text`;
  }
  return null;
}

/** The plugin manifest of a seat's skills folder: a name and a description, no hooks, bin or MCP. */
export function skillPluginManifest(repoName: string): string {
  const slug =
    (repoName.split("/").at(-1) ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "repo";
  return `${JSON.stringify({ name: slug, description: `Skills from ${repoName}'s ${SKILLS_DIR}` }, null, 2)}\n`;
}

/** The CI workflow folder: protected for a seat, except on a superuser repo (`workflowsOpen`). */
export const WORKFLOW_GLOB = ".github/**";
/** A `.github` folder below the top: never opened with the root one. */
const NESTED_WORKFLOW_GLOB = "*/**/.github/**";

/**
 * Files the Edit and Write tools may not touch: build, install and CI config, git's own pointer,
 * and `.gitattributes` (a `-diff` there would hide a file's content from the hub's diff reads).
 * This stops the tools only; code a seat does get to run (a test it wrote) is contained by the
 * sandbox, not by this list. So `.gitattributes` is guarded here against Edit and Write only; a
 * Bash write to it relies on the commit tool's scan (Tasks 3 and 8). Each entry is denied at the
 * worktree top and at any depth below it (`protectedFileRules`), anchored to the worktree.
 */
export const PROTECTED_FILES = [
  "**/package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "**/vite.config.*",
  "**/vitest.config.*",
  "biome.json",
  "biome.jsonc",
  "**/tsconfig*.json",
  WORKFLOW_GLOB,
  ".husky/**",
  ".claude/**",
  ".codex/**",
  ".git",
  "**/.git",
  ".npmrc",
  "**/.npmrc",
  ".pnpmfile.cjs",
  "**/.pnpmfile.cjs",
  ".gitattributes",
  // its `ignore =` hides a staged gitlink from a plain diff, and its `url` repoints a submodule
  ".gitmodules",
] as const;

/**
 * The built-ins FLIGHT's role uses, with no path or command limits. Protected-path writes (`.git`,
 * `.claude` and the like) stay refused: under `default` mode the CLI prompts for them, and a `-p`
 * run has nobody to approve.
 */
export const FLIGHT_FULL_BUILTINS = [
  "Bash",
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "NotebookEdit",
  "TodoWrite",
  "Skill",
  "ToolSearch",
  "Agent",
  "WebFetch",
  "WebSearch",
] as const;

/**
 * No git writes and no GitHub writes from a crew process: commits, pushes and PRs go
 * through the mc tools. Network is open through the sandbox: curl, wget and WebSearch work; WebFetch does not. `git add` and `git commit` could only fail in the sandbox now; denying
 * them by name says so before they run.
 */
export const DENIED_TOOLS = [
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(git push:*)",
  "Bash(gh:*)",
  "Bash(git -c:*)",
  "Bash(git config:*)",
  // `--output=<file>` makes these write a file; the guard (2b) parses argv for the rest.
  "Bash(git diff --output*)",
  "Bash(git log --output*)",
  "Bash(git show --output*)",
  // typed calls only; code a seat writes and runs is kept off the login keychain file by the
  // sandbox's denyRead on Library/Keychains
  "Bash(security:*)",
  "Bash(/usr/bin/security:*)",
  // runs outside the sandbox's proxy, so it could reach the hub on loopback; curl and wget go
  // through the sandbox and cover a page fetch. WebSearch runs at Anthropic and stays allowed.
  "WebFetch",
  "Task",
] as const;

/** Characters with a meaning in permission-rule paths, which the CLI will not scope. */
const RULE_SYNTAX = /[()[\]{}*?!#\\]/;

/**
 * A rule path anchored to the worktree (`//` + absolute path). A relative rule would follow a `cd`
 * in Bash: the CLI resolves it against its current directory (#41, probe 2026-10-20). Throws for a
 * relative worktree, or one whose path has rule syntax or a segment with edge whitespace.
 */
export function anchoredGlob(cwd: string, glob: string): string {
  const root = cwd.replace(/\/+$/, "");
  if (!cwd.startsWith("/")) throw new Error(`crew rules: ${cwd} is not an absolute path`);
  if (RULE_SYNTAX.test(root) || root.split("/").some((s) => s !== s.trim())) {
    throw new Error(`crew rules: ${cwd} has characters a permission rule cannot hold`);
  }
  return `/${root}/${glob}`;
}

/** Plain words with single spaces; the program word has no `/`. */
const SEAT_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._=+,@-]*( [A-Za-z0-9._/=+,@-]+)*$/;

/** Words that run whatever follows them when they END an entry (the guard does not look through them). */
const SEAT_RUNNER_WORDS: ReadonlySet<string> = new Set([
  "run",
  "exec",
  "dlx",
  "x",
  "-m",
  "-c",
  "-e",
  "uvx",
  "npx",
  "bunx",
  "python",
  "python3",
  "node",
  "just",
  "make",
  "sh",
  "bash",
  "zsh",
  "dash",
  "env",
  "xargs",
  "eval",
  "sudo",
  "timeout",
  "nice",
  "nohup",
  "command",
]);
/** Flags that take code (or a module to load) as their value: refused as ANY word of an entry. */
const SEAT_CODE_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "-e",
  "-E",
  "-p",
  "-r",
  "--eval",
  "--print",
  "--require",
  "--import",
  "--loader",
]);
/**
 * Programs no seat command may start with: shells, interpreters, launchers, and IPC or network
 * tools (all lowercase: a word is lowercased before the lookup, as macOS runs `GIT` as git).
 * `python*` is the one exception, with `-m <module>` (see `seatWordsProblem`).
 */
const SEAT_FIRST_WORD_DENIED: ReadonlySet<string> = new Set([
  "git",
  "gh",
  "curl",
  "wget",
  "security",
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "node",
  "bun",
  "deno",
  "perl",
  "ruby",
  "php",
  "osascript",
  "open",
  "launchctl",
  "ssh",
  "scp",
  "rsync",
  "nc",
  "tmux",
  "screen",
  "script",
  "setsid",
  "coproc",
  "watch",
  "find",
  "awk",
  "gawk",
  "xargs",
  "env",
  "sudo",
  "time",
  "stdbuf",
  "builtin",
  "exec",
  "command",
  "eval",
  "timeout",
  "nice",
  "nohup",
  "npx",
  "bunx",
  "uvx",
]);
/** Package managers: an entry of one plus flags alone, or its exec/dlx forms, runs arbitrary programs. */
const SEAT_PACKAGE_MANAGERS: ReadonlySet<string> = new Set([
  "pnpm",
  "npm",
  "yarn",
  "uv",
  "poetry",
  "cargo",
  "go",
  "pip",
  "pipx",
]);
const SEAT_PM_LAUNCH_WORDS: ReadonlySet<string> = new Set(["exec", "dlx", "x"]);
const PYTHON_WORD = /^python[0-9.]*$/;
/** Task runners: the recipe file(s) the entry runs, which must be protected for the entry to load. */
export const SEAT_RECIPE_FILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  just: ["justfile", ".justfile"],
  make: ["Makefile", "GNUmakefile"],
  task: ["Taskfile.yml", "Taskfile.yaml"],
  tox: ["tox.ini"],
  nox: ["noxfile.py"],
});

/**
 * Why the words of a seat command (already plain words) may not be one, or null. Every word is
 * lowercased before a lookup; the first word may not be a shell, interpreter, launcher or
 * network/IPC tool (`python* -m <module>`, also behind `uv run`, is allowed); no word may be a
 * code-taking flag; a package manager must be followed by a named tool, not exec/dlx/x.
 */
export function seatWordsProblem(e: string): string | null {
  const raw = e.split(" ");
  const words = raw.map((w) => w.toLowerCase());
  const first = words[0] ?? "";
  const last = words[words.length - 1] ?? "";
  if (SEAT_RUNNER_WORDS.has(last)) return `"${e}" ends at ${last}, which runs whatever follows it`;
  const bad = raw.find((w) => SEAT_CODE_FLAGS.has(w));
  if (bad !== undefined) return `"${e}" has ${bad}, which runs code given on the command line`;
  // the program that actually starts: `uv run [flags] <prog>` starts <prog>
  const positional = (from: number) => words.slice(from).findIndex((w) => !w.startsWith("-"));
  const sub1 = positional(1);
  const at =
    first === "uv" && sub1 !== -1 && words[1 + sub1] === "run"
      ? 2 + sub1 + positional(2 + sub1)
      : 0;
  const prog = at > 0 ? (words[at] ?? "") : first;
  for (const w of at > 0 ? [first, prog] : [first]) {
    if (SEAT_FIRST_WORD_DENIED.has(w)) return `"${e}" runs ${w}, which seats may never run`;
  }
  if (PYTHON_WORD.test(prog)) {
    if (words[at + 1] !== "-m" || words[at + 2] === undefined) {
      return `"${e}" runs ${prog} without -m <module>, which runs arbitrary code`;
    }
    return null;
  }
  if (SEAT_PACKAGE_MANAGERS.has(first)) {
    const sub = words.slice(1).find((w) => !w.startsWith("-"));
    if (sub === undefined) return `"${e}" names no tool after ${first}`;
    if (SEAT_PM_LAUNCH_WORDS.has(sub)) {
      return `"${e}" runs ${sub}, which runs whatever follows it`;
    }
  }
  return null;
}

/**
 * The recipe file of an entry's task runner (`just`, `make`, `task`, `tox`, `nox`) that
 * `protectedFiles` (the repo's extras, on top of the built-in list) does not cover, or null.
 */
export function unprotectedRecipeFile(
  entry: string,
  protectedFiles: readonly string[],
): string | null {
  const files = SEAT_RECIPE_FILES[(entry.split(" ")[0] ?? "").toLowerCase()];
  return files?.find((f) => !isProtectedPath(f, protectedFiles)) ?? null;
}

/** Why `g` may not be a protected-file glob (no trailing `/`, empty or `.` segments), or null. */
export function protectedGlobShapeProblem(g: string): string | null {
  if (g.endsWith("/")) return "must not end with /";
  const segs = g.split("/");
  if (segs.some((s) => s === "")) return "must not have an empty segment";
  if (segs.includes(".")) return "must not have a . segment";
  return null;
}

function checkSeatCommands(cmds: readonly string[]): void {
  for (const c of cmds) {
    if (!SEAT_COMMAND.test(c)) throw new Error(`crew rules: ${c} is not a seat command`);
    const problem = seatWordsProblem(c);
    if (problem !== null) throw new Error(`crew rules: ${c} is not a seat command: ${problem}`);
  }
}

/** A repo-relative glob that stays inside the worktree and holds no rule syntax beyond `*`. */
function checkProtectedGlobs(globs: readonly string[]): void {
  for (const g of globs) {
    if (
      g.startsWith("/") ||
      g.startsWith("./") ||
      g.startsWith("~") ||
      g.split("/").includes("..") ||
      !/^[A-Za-z0-9._/*@+-]+$/.test(g) ||
      protectedGlobShapeProblem(g) !== null
    ) {
      throw new Error(`crew rules: ${g} is not a protected-file glob`);
    }
  }
}

/** Every PROTECTED_FILES entry and the repo's extra ones, at the worktree top and at any depth. */
function protectedGlobs(extra: readonly string[], workflowsOpen = false): readonly string[] {
  checkProtectedGlobs(extra);
  return [
    ...new Set(
      [
        // open workflows free the root `.github/**` only; a nested `.github` folder stays protected
        ...PROTECTED_FILES.flatMap((f) =>
          workflowsOpen && f === WORKFLOW_GLOB ? [NESTED_WORKFLOW_GLOB] : [f],
        ),
        ...extra,
      ].flatMap((f) => (f.startsWith("**/") || f === NESTED_WORKFLOW_GLOB ? [f] : [f, `**/${f}`])),
    ),
  ];
}

/**
 * Whether a repo-relative path matches an area glob as the CLI's Edit and Write rules read it,
 * rooted at the worktree top: `*` within one segment, `**` across any number of them (`a/**\/b`
 * includes `a/b`), and a glob that names a folder covers everything in it (`apps` and `apps/**`
 * both cover `apps/x.ts`). Area globs hold no other syntax (the config loader refuses it).
 */
const globPatterns = new Map<string, RegExp>();
export function globMatches(glob: string, path: string, ignoreCase = false): boolean {
  const key = JSON.stringify([glob, ignoreCase]);
  const cached = globPatterns.get(key);
  if (cached) return cached.test(path);
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else {
        re += ".*";
      }
    } else if (c === "*") {
      re += "[^/]*";
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  const compiled = new RegExp(`^${re}(?:/.*)?$`, ignoreCase ? "si" : "s");
  if (globPatterns.size >= 512) globPatterns.delete(globPatterns.keys().next().value as string);
  globPatterns.set(key, compiled);
  return compiled.test(path);
}

/** Whether a writer with this area may change `path`: no area is the whole checkout. */
export function pathInArea(area: readonly string[], path: string): boolean {
  return area.length === 0 || area.some((g) => globMatches(g, path));
}

/**
 * Whether `path` is a PROTECTED_FILES file, at the top or at any depth (as the Edit denies are).
 * A `X/**` entry also covers the bare path `X` (a symlink or file in the folder's place), and the
 * match folds case (`foldForMatch`): APFS reads `Package.json` as the same file a tool would load
 * as `package.json`.
 */
export function isProtectedPath(
  path: string,
  extra: readonly string[] = [],
  workflowsOpen = false,
): boolean {
  const p = foldForMatch(path);
  // open workflows: files under .github/ are free, but a bare `.github` (a symlink in the folder's place) is not
  if (workflowsOpen && p === ".github") return true;
  return protectedGlobs(extra, workflowsOpen).some(
    (g) => globMatches(g, p, true) || (g.endsWith("/**") && globMatches(g.slice(0, -3), p, true)),
  );
}

/**
 * A path folded the way APFS compares names, near enough to match protected names: NFKC, then
 * upper and lower case, so `ſ` reads `s`, Kelvin `K` reads `k`, `ß` reads `ss` and `ﬆ` reads `st`.
 * The commit tool refuses non-ASCII paths outright; this is the second layer.
 */
export function foldForMatch(path: string): string {
  return path.normalize("NFKC").toUpperCase().toLowerCase();
}

/** The author and committer name of every commit the mc commit tool makes for a seat. */
export const crewAuthorName = (call: string): string => `${call} (Mission Control)`;

/**
 * Edit and Write denies for every PROTECTED_FILES entry, at the worktree top and at any depth below
 * it (a nested `biome.json` could switch off lint for its folder), anchored to the worktree.
 */
export function protectedFileRules(
  cwd: string,
  extra: readonly string[] = [],
  granted: readonly string[] = [],
  workflowsOpen = false,
): string[] {
  for (const p of granted) {
    if (p.includes("/") && isProtectedPath(p, extra, workflowsOpen)) {
      throw new Error(`crew rules: ${p} is a protected file in a folder and cannot be granted`);
    }
  }
  return protectedGlobs(extra, workflowsOpen).flatMap((f) => {
    // A granted file at the top leaves the glob that covers it: the top-level entry goes, and an
    // any-depth one narrows to the folders below the top.
    const open = granted.some((p) => !p.includes("/") && globMatches(f, foldForMatch(p), true));
    if (open && !f.startsWith("**/")) return [];
    const g = anchoredGlob(cwd, open ? `*/${f}` : f);
    return [`Edit(${g})`, `Write(${g})`];
  });
}

/**
 * Set to "1" in every crew seat's environment, Claude and Codex alike (#1411). Tests that need
 * what a seat's sandbox denies use it to know they run in a seat; CI and the hub never set it.
 */
export const SEAT_SANDBOX_ENV = "MC_SEAT_SANDBOX";

/**
 * Env every crew process gets:
 * - Bash returns to the worktree after each command, so a `cd` never moves the working directory
 *   the rules and `--restricted` resolve against (#41);
 * - background Bash is allowed (`run_in_background`, a timeout that moves a command to the
 *   background). Such a call fires its PostToolUse at once, so the hub keeps the test lock of a
 *   suite started that way until the seat's turn ends, and never counts it as a passed check;
 * - subprocess credential scrub: Claude removes recognized credentials from Bash, hooks and
 *   MCP subprocess environments; the parent CLI keeps authentication for its own API calls. It
 *   also forces the permission mode to `default`, so a seat's tools must be listed with
 *   `--allowedTools`; `bypassPermissions` has no effect;
 * - no self-update: the hub updates the CLI between runs (`updates.cli`), so a run's CLI never
 *   changes underneath it;
 * - a higher Bash limit: the CLI cuts a call's `timeout` to 600 s unless this says otherwise, and a
 *   long check needs more room (#1398). `seat-floors.test.ts` shows the real CLI reports and enforces it.
 */
export const CREW_CLI_ENV = {
  [SEAT_SANDBOX_ENV]: "1",
  BASH_MAX_TIMEOUT_MS: String(CHECK_BASH_TIMEOUT_MS),
  CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1",
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
  DISABLE_AUTOUPDATER: "1",
} as const;

/**
 * Every crew seat (Claude and Codex): keep pnpm on its installed version when the sandbox cannot
 * fetch the project's `packageManager` pin. Without it, pnpm in a repo whose pin differs from the
 * installed pnpm retries the download with no network and hangs (#953). The cost: a pin
 * mismatch is ignored in every repo a seat works in, so an install there runs on the installed
 * pnpm, not the pinned one.
 */
export const CREW_PNPM_ENV = {
  pnpm_config_pm_on_fail: "ignore",
  npm_config_update_notifier: "false",
} as const;

/** A review with nothing installed: pnpm must not install before a script (the PR's setting wins otherwise). */
export const CREW_PNPM_NO_INSTALL_ENV = {
  npm_config_verify_deps_before_run: "false",
  // pnpm 11 reads the pnpm_config_ spelling and ignores the npm_config_ one
  pnpm_config_verify_deps_before_run: "false",
} as const;

/** pnpm's legacy project-local store directory, excluded from commits as a backstop. */
export const PNPM_STORE_DIR_NAME = ".pnpm-store";
/** The hub-owned pnpm store folder below `crew.worktrees`. */
export const CODEX_PNPM_STORES_DIR = ".mc-pnpm-store";
/** The one pnpm store all crew checkouts and review scratch copies share. */
export const SHARED_PNPM_STORE_NAME = "shared";
/** A Codex seat's private, worktree-local temporary directory. */
export const MC_TMP_DIR_NAME = ".mc-tmp";
/**
 * pnpm 11 reads settings from `pnpm_config_*` variables only: it ignores `npm_config_store_dir`
 * (pnpm 11.0.6's config reader; `pnpm store path` under each, 2026-10-21).
 */
export const PNPM_STORE_ENV = "pnpm_config_store_dir";
/**
 * The CLI's default shared temp root. Crew processes use a private per-run root instead.
 */
export const crewSandboxTmp = (uid: number): string => `/tmp/claude-${uid}`;
/**
 * A seat's pnpm store in its own sandbox temp root. A sandboxed pnpm cannot write the global store
 * in `~/Library`, and each Claude seat must not share its store with another seat.
 */
export const crewPnpmStoreDir = (tempRoot: string, seatId: string): string =>
  `${tempRoot}/mc-pnpm-store/${seatId}`;

/** How long a control request (interrupt, get_context_usage…) may go unanswered. */
export const CONTROL_TIMEOUT_MS = 10_000;
/**
 * After Stop interrupts and closes stdin, how long before the process gets SIGTERM; after a second
 * wait as long, SIGKILL.
 */
export const STOP_GRACE_MS = 10_000;

/** What every crew action answers on a server that runs no crew (`MC_NO_CREW=1`, or no `crew`). */
export const CREW_DISABLED = "crew is disabled on this server";

/** A crew seat's call sign, in every message, refusal and commit: its id upper-cased. */
export const seatCallSign = (seatId: string): string => seatId.toUpperCase();

export interface CrewSandboxInput {
  /** The seat's working directory (its worktree). */
  cwd: string;
  /** The clone's `.git` directory (shared by every worktree). */
  gitCommonDir: string;
  /** This worktree's own git dir, `<gitCommonDir>/worktrees/<name>`. */
  worktreeGitDir: string;
  /** The operator's home directory, for the credential folders a seat may not read. */
  home: string;
  /**
   * The hub's data directory (the DB's): the DB itself and every seat's transcripts and prompt
   * files, which no seat may read.
   */
  dataDir: string;
  /**
   * Further absolute paths no seat's Bash may read, after the credential folders and the data dir:
   * the hub's checkout, every loop's folders, the other crew sessions' checkouts and
   * `crew.deny_read`, in that order (`seatDenyRead`). Repeats are dropped.
   */
  denyRead: string[];
  /** The hub-owned pnpm store seats may read but never write. */
  pnpmStoreDir: string;
  /**
   * The node and pnpm install folders the seat's tools run from, re-allowed for reads inside the
   * home folder's deny. Default [].
   */
  toolchainDirs?: string[];
  /** `crew.allow_read`: further absolute paths re-allowed for reads inside home. Default []. */
  allowRead?: string[];
  /** Private per-run temp directory, outside the operator's Claude session tree. */
  tempRoot?: string;
  /** The hub's own checkout: FLIGHT's full profile may not write it (the hub runs that code). */
  hubRoot?: string;
}

/** Credential files and folders (relative to home) no seat's Bash may read. */
export const SANDBOX_DENY_READ_HOME = [
  ".ssh",
  ".config/gh",
  ".config/mission-control",
  ".aws",
  ".netrc",
  ".gnupg",
  ".git-credentials",
  ".config/git/credentials",
  ".npmrc",
  ".docker",
  ".kube",
  ".claude",
  // the Claude CLI's account and MCP config, a sibling of .claude that the entry above misses
  ".claude.json",
  // the Codex CLI's login (auth.json) and its session transcripts
  ".codex",
  // other CLIs' logins and tokens a dev machine commonly holds
  ".config/gcloud",
  ".azure",
  ".config/op",
  ".pypirc",
  ".cargo/credentials.toml",
  ".gem/credentials",
  ".vault-token",
  ".terraform.d",
  ".copilot",
  // shell history often holds pasted secrets
  ".zsh_history",
  ".bash_history",
  // the login keychain: without this, code a seat runs sees it in `security list-keychains` and
  // opens it; with it, opening fails EPERM and only the System keychain is listed (probe
  // 2026-10-20; no real item was read). The CLI's own login runs outside the sandbox.
  "Library/Keychains",
] as const;

/**
 * What a seat may read in the home folder (relative to home), which the sandbox otherwise denies
 * whole: git's global config. Files, not `.config/git`, so the folder's `credentials` stays denied.
 */
export const SANDBOX_ALLOW_READ_HOME = [
  ".gitconfig",
  ".config/git/config",
  ".config/git/ignore",
  ".config/git/attributes",
] as const;

export const CODEX_MIN_VERSION = "0.154.0";
export const CODEX_COMMAND = "codex";
export const CODEX_SEAT_PROFILE = "mc_seat";
export const CODEX_SEAT_TOKEN_ENV = "MC_SEAT_TOKEN";
/** Apply at thread start/resume too: the run config alone does not exclude project docs. */
export const CODEX_PROJECT_DOC_CONFIG = Object.freeze({ project_doc_max_bytes: 0 });

/** TOML strings in a seat config never need escaping; refuse input that would. */
export function tomlString(value: string): string {
  if (
    [...value].some(
      (c) => c === '"' || c === "\\" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    )
  ) {
    throw new Error("codex seat config: unsafe TOML string");
  }
  return `"${value}"`;
}

/** The guard hook as a seat's settings name it: its command line and the CLI's timeout on it. */
export interface CrewHook {
  /** From `guardHookCommand`: paths only, never the token. */
  command: string;
  /** Seconds; past it the CLI runs the tool, so the hook's own deadline is shorter. */
  timeoutS: number;
  /** The trim hook (#1045): after every tool, a huge result is cut before it enters context. */
  trim?: { command: string; timeoutS: number };
}

/** The tools whose Post events the hook sees: only a Bash call can hold the test lock. */
const POST_HOOK_MATCHER = "Bash";

/**
 * The `hooks` block (spike 2026-10-21): the guard before every tool call
 * (PreToolUse, matcher `*`), after each Bash call ends (PostToolUse, PostToolUseFailure), when
 * a call that holds the test lock releases it, and before any permission dialog opens
 * (PermissionRequest, matcher `*`): the guard answers it, so no dialog waits on a person.
 */
function guardHooks(hook: CrewHook): Record<GuardHookEvent, unknown[]> {
  const run = { type: "command", command: hook.command, timeout: hook.timeoutS };
  const out = {} as Record<GuardHookEvent, unknown[]>;
  for (const e of GUARD_HOOK_EVENTS) {
    const every = e === "PreToolUse" || e === "PermissionRequest";
    out[e] = [{ matcher: every ? "*" : POST_HOOK_MATCHER, hooks: [run] }];
  }
  if (hook.trim !== undefined) {
    out.PostToolUse.push({
      matcher: "*",
      hooks: [{ type: "command", command: hook.trim.command, timeout: hook.trim.timeoutS }],
    });
  }
  return out;
}

/** Absolute sandbox inputs and the shared credential, data and extra read denies. */
export function sandboxReadDenies(i: CrewSandboxInput): string[] {
  // A relative path would be resolved against the CLI's cwd, not mean what the rules below say.
  for (const [k, v] of [
    ["cwd", i.cwd],
    ["home", i.home],
    ["gitCommonDir", i.gitCommonDir],
    ["worktreeGitDir", i.worktreeGitDir],
    ["dataDir", i.dataDir],
  ] as const) {
    if (!v.startsWith("/")) throw new Error(`crew sandbox: ${k} must be absolute`);
  }
  for (const p of i.denyRead) {
    if (!p.startsWith("/")) throw new Error("crew sandbox: denyRead must be absolute");
  }
  return [
    ...new Set([...SANDBOX_DENY_READ_HOME.map((d) => `${i.home}/${d}`), i.dataDir, ...i.denyRead]),
  ];
}

/** The CLI's shared temp folders (`/tmp/claude-<uid>`), denied whole to a seat with its own temp root. */
const TEMP_DENY_GLOBS = ["/tmp/claude-*", "/private/tmp/claude-*"] as const;

const holds = (parent: string, path: string) =>
  path === parent || path.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/**
 * What a seat's sandbox re-allows for reads inside the denied home folder: the seat's own paths,
 * its toolchain, git's global config and `crew.allow_read`. A re-allow beats a deny in the CLI, so
 * one that holds a denied path (a credential folder, the data dir) or home itself is refused.
 */
function sandboxReadAllows(i: CrewSandboxInput, denied: string[]): string[] {
  const own = [
    ...(i.tempRoot === undefined ? [] : [i.tempRoot]),
    i.pnpmStoreDir,
    i.cwd,
    i.gitCommonDir,
    i.worktreeGitDir,
  ];
  // The operator's and the toolchain's entries are refused inside a denied path too; the seat's
  // own paths may sit in a denied parent on purpose.
  const given = [...(i.toolchainDirs ?? []), ...(i.allowRead ?? [])];
  const homeFiles = SANDBOX_ALLOW_READ_HOME.map((d) => `${i.home}/${d}`);
  const allows = [...own, ...(i.toolchainDirs ?? []), ...homeFiles, ...(i.allowRead ?? [])];
  for (const p of allows) {
    if (!p.startsWith("/")) throw new Error(`crew sandbox: allowRead ${p} must be absolute`);
    if (holds(p, i.home)) throw new Error(`crew sandbox: allowRead ${p} holds the home folder`);
    const d = denied.find((x) => holds(p, x));
    if (d !== undefined) throw new Error(`crew sandbox: allowRead ${p} holds denied ${d}`);
  }
  for (const p of given) {
    const d = denied.find((x) => holds(x, p));
    if (d !== undefined) throw new Error(`crew sandbox: allowRead ${p} is inside denied ${d}`);
    // the CLI's shared temp folder is denied by a glob, which `holds` does not read
    if (i.tempRoot !== undefined && TEMP_DENY_GLOBS.some((g) => p.startsWith(g.slice(0, -1))))
      throw new Error(
        `crew sandbox: allowRead ${p} is inside denied ${TEMP_DENY_GLOBS.join(", ")}`,
      );
  }
  return [...new Set(allows)];
}

/**
 * What a seat's network may not reach: the hub and every other service on this Mac's loopback, and
 * the link-local range (cloud metadata). The hub's own routes trust loopback callers more than the
 * open internet, so opening the network does not open these.
 */
export const SEAT_DENIED_HOSTS = [
  "localhost",
  "127.0.0.0/8",
  "::1",
  "0.0.0.0",
  "169.254.0.0/16",
] as const;

/**
 * The `--settings` JSON for a seat: the guard hook, and the sandbox around every Bash it runs. The
 * sandbox writes only inside the working directory (a writer's) and temp dirs, never the clone's
 * or the worktree's git dir; the network is open, and no escape hatch. `failIfUnavailable` stops the seat
 * rather than run unsandboxed.
 */
export function crewSandboxSettings(
  i: CrewSandboxInput,
  mode: CrewMode,
  hook: CrewHook,
  profile: CrewProfile = "standard",
): string {
  if (profile === "flight-full") {
    return JSON.stringify({ hooks: guardHooks(hook), sandbox: { enabled: false } });
  }
  const writes = mode !== "read-only";
  const denyRead = sandboxReadDenies(i);
  const tempDenies = i.tempRoot === undefined ? [] : [...TEMP_DENY_GLOBS];
  if (i.tempRoot !== undefined && !i.tempRoot.startsWith("/"))
    throw new Error("crew sandbox: tempRoot must be absolute");
  if (!i.pnpmStoreDir.startsWith("/"))
    throw new Error("crew sandbox: pnpmStoreDir must be absolute");
  // allowRead is an exception to denies, not an allowlist. Deny the shared parent so
  // same-uid seats cannot read sibling runs without blocking unrelated temp tools.
  // Core also runs in the browser bundle, so no node:path: the root is absolute, so its parent is the text before its last "/".
  const tempReadDenies =
    i.tempRoot === undefined ? [] : [i.tempRoot.slice(0, i.tempRoot.lastIndexOf("/")) || "/"];
  return JSON.stringify({
    hooks: guardHooks(hook),
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      // Defaults to true: every Bash not explicitly denied would be allowed, bypassing the allowlist.
      autoAllowBashIfSandboxed: false,
      // a bare "*" matches every host: seats may reach the network
      network: { allowedDomains: ["*"], deniedDomains: [...SEAT_DENIED_HOSTS] },
      filesystem: {
        // Nothing under a git dir. When the cwd is a linked worktree the CLI itself opens most of
        // the clone's git dir to sandboxed Bash; an explicit denyWrite on the whole
        // of it closes that (spike 2026-10-21: commit, add, update-ref, objects and
        // config.worktree all fail; git reads and the full suite still work). That also covers
        // other seats' refs and objects (#31 R19, R24) and every file inside either git dir.
        allowWrite: i.tempRoot === undefined ? [] : [i.tempRoot],
        // Home is denied whole; the seat's own paths, toolchain and git config are re-allowed in it.
        allowRead: sandboxReadAllows(i, [...denyRead, ...tempReadDenies]),
        // The worktree's `.git` pointer (a writer's worktree is otherwise writable), which
        // rewriting would send the host's own git calls elsewhere; the clone's whole git dir; and
        // the worktree's own git dir (inside it, named so the grant reads plainly). A read-only
        // seat's whole worktree. In every mode the hub's data dir: the default one is outside
        // every write grant, but a DB under a temp dir (a preview's) would not be, and a rewritten
        // token, MCP, prompt or transcript file would reach the hub (a prompt file becomes the
        // system prompt on resume, R28).
        denyWrite: [
          writes ? `${i.cwd}/.git` : i.cwd,
          i.gitCommonDir,
          i.worktreeGitDir,
          i.dataDir,
          i.pnpmStoreDir,
          ...tempDenies,
          // the trim hook writes here outside the sandbox: a seat must not swap it for a symlink
          ...(i.tempRoot === undefined ? [] : [`${i.tempRoot}/${TOOL_OUTPUT_DIR}`]),
        ],
        // Credentials and the hub's data dir, then what else on this Mac agent-run code may not
        // read: the hub, the loops, the other crew clones and the operator's own working folders.
        denyRead: [i.home, ...denyRead, ...tempDenies, ...tempReadDenies],
      },
    },
  });
}

export interface CrewCliInput {
  model: string;
  mode: CrewMode;
  /** FLIGHT's controller-equivalent watch profile; all other seats stay standard. */
  profile?: CrewProfile;
  /** Absolute path of the role brief, `roles/<CALL>.md`. */
  rolePromptFile: string;
  sessionId: string;
  /** Passed as `--effort`; absent or null: the CLI's own default. */
  effort?: CrewEffort | null;
  /** Print mode (`claude -p`, stream-json both ways) for a keeper; absent: interactive, as in cmux. */
  print?: boolean;
  /** Per-run Claude spend cap, passed as `--max-budget-usd` in print mode only; absent: no CLI cap. */
  maxBudgetUsd?: number | null;
  /** true: reattach to `sessionId` with `--resume`; false: start it with `--session-id`. */
  resume: boolean;
  /**
   * A writer's globs; Edit and Write are scoped to them, rooted at the worktree top (a slash-less
   * `apps` is the top-level folder only, as `staticPrefix` in the config loader reads it).
   * [] = the whole checkout.
   */
  area: string[];
  sandbox: CrewSandboxInput;
  /** The 0600 file holding the mc server's config and the run's token (`crewMcpConfig`). */
  mcpConfigFile: string;
  hook: CrewHook;
  /** Extra mc tools the seat's role holds, after the mode's own; each must be grantable. Default []. */
  mcTools?: readonly McToolName[];
  /** Extra tools held only by this authenticated run. Never accepted from role configuration. */
  runTools?: readonly McToolName[];
  /** The repo's own commands; they replace the default pnpm entries. Default DEFAULT_SEAT_COMMANDS. */
  commands?: SeatCommands;
  /** A hub-built plugin folder of the repo's skills (`skillPluginManifest` and `skills/`), read-only to the seat. */
  pluginDir?: string;
  /** Extra Edit and Write denies, on top of PROTECTED_FILES. Default []. */
  protectedFiles?: readonly string[];
  /** Files outside the area that FLIGHT approved for this run (`grantedPath`). Default []. */
  granted?: readonly string[];
  /** A superuser repo's seat may edit `.github/**` (the merge gate, not the write, is the control). Default false. */
  workflowsOpen?: boolean;
}

/** What `guardHookCommand` builds the seat's hook command from. */
export interface GuardHookInput {
  /** `crew.node`: a stable path, never a Cellar one. */
  node: string;
  /** `<hub root>/apps/server/src/guard/hook-cli.ts`. */
  entry: string;
  /** The run's 0600 token file: the hook reads the token from it, so only the path is here. */
  tokenFile: string;
  /** `http://127.0.0.1:<port>/api/guard/check`. */
  url: string;
}

/**
 * The guard hook's command line. The CLI runs it through `/bin/sh`: each part is single-quoted,
 * and `|| exit 2` turns a failure before the hook can answer (node missing, an import that fails,
 * a crash) into exit 2, which blocks the tool (spike 2026-10-21). A part holding a quote or a line
 * break could not be quoted this way: refused, as is a relative path.
 */
export function guardHookCommand(i: GuardHookInput): string {
  for (const [k, v] of Object.entries(i)) {
    if (/['\n\r]/.test(v)) throw new Error(`crew hook: ${k} holds a quote or a line break`);
    if (k !== "url" && !v.startsWith("/")) throw new Error(`crew hook: ${k} must be absolute`);
  }
  const q = (v: string) => `'${v}'`;
  return `${q(i.node)} --experimental-strip-types ${q(i.entry)} ${q(i.tokenFile)} ${q(i.url)} || exit 2`;
}

/** What `trimHookCommand` builds the trim hook's command from. */
export interface TrimHookInput {
  /** `crew.node`: a stable path, never a Cellar one. */
  node: string;
  /** `<hub root>/apps/server/src/guard/trim-cli.ts`. */
  entry: string;
  /** The run's folder for full outputs (under its temp root). */
  dir: string;
}

/** The CLI's `timeout` (s) on the trim hook: it only reads stdin and writes one file. */
export const TRIM_HOOK_TIMEOUT_S = 10;

/**
 * The trim hook's command line, quoted as `guardHookCommand` is. It has no `|| exit 2`: a failure
 * to run it leaves the result whole, and the tool has already run.
 */
export function trimHookCommand(i: TrimHookInput): string {
  for (const [k, v] of Object.entries(i)) {
    if (/['\n\r]/.test(v)) throw new Error(`crew trim hook: ${k} holds a quote or a line break`);
    if (!v.startsWith("/")) throw new Error(`crew trim hook: ${k} must be absolute`);
  }
  const q = (v: string) => `'${v}'`;
  return `${q(i.node)} --experimental-strip-types ${q(i.entry)} ${q(i.dir)}`;
}

/** The argv (after `claude`) for one seat's long-lived stream-json process. */
export function crewCliArgs(i: CrewCliInput): string[] {
  const base: readonly string[] =
    i.mode === "writer" ? WRITER_TOOLS : i.mode === "scratch" ? SCRATCH_TOOLS : READONLY_TOOLS;
  // Validation only: the repo's commands are named in the brief, never a Bash allowlist.
  seatCommands(i.mode, i.commands ?? DEFAULT_SEAT_COMMANDS);
  const granted = i.mcTools ?? [];
  for (const t of granted) {
    if (!MC_TOOL_GRANTS[i.mode].grantable.includes(t)) {
      throw new Error(`crew rules: ${t} cannot be granted to a ${i.mode} seat`);
    }
  }
  const runTools = i.runTools ?? [];
  for (const t of runTools) {
    if (t !== MC_TOOL_NAMES.reportPlan)
      throw new Error(`crew rules: ${t} cannot be granted to a single run`);
  }
  const globs = i.area.length > 0 ? i.area : ["**"];
  const allowed = base.flatMap((t) =>
    t === "Edit" || t === "Write"
      ? [...globs, ...(i.granted ?? []), ...(i.workflowsOpen ? [WORKFLOW_GLOB] : [])].map(
          (g) => `${t}(${anchoredGlob(i.sandbox.cwd, g)})`,
        )
      : [t],
  );
  allowed.push(...new Set([...granted, ...runTools].map((t) => `mcp__${MC_MCP_SERVER}__${t}`)));
  const profile = i.profile ?? "standard";
  const args = [
    ...(i.print
      ? ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
      : []),
    "--model",
    i.model,
    ...(i.effort ? ["--effort", i.effort] : []),
    ...(!i.print || i.maxBudgetUsd == null ? [] : ["--max-budget-usd", String(i.maxBudgetUsd)]),
    ...CREW_ISOLATION_FLAGS.filter((flag) => profile !== "flight-full" || flag !== "--restricted"),
    ...(i.pluginDir === undefined ? [] : ["--plugin-dir", i.pluginDir]),
    "--settings",
    crewSandboxSettings(i.sandbox, i.mode, i.hook, profile),
    "--mcp-config",
    i.mcpConfigFile,
    "--append-system-prompt-file",
    i.rolePromptFile,
    i.resume ? "--resume" : "--session-id",
    i.sessionId,
  ];
  if (profile === "flight-full") {
    // Keep the guard hooks and the whole filesystem. CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
    // (CREW_CLI_ENV, every Claude seat) makes the CLI force the permission mode back to `default`,
    // so bypassPermissions would be ignored and FLIGHT's hub tools refused: list them.
    // Only the built-ins the role uses are defined to the model, and nothing of the operator's own
    // Claude set-up is loaded (user settings and their installed plugins, with those plugins'
    // skills, agents and hooks; user-level skills; the user CLAUDE.md), as for every other seat:
    // all of it was re-read on every model call. The repo's own settings and CLAUDE.md and the
    // hub's `--settings`, `--plugin-dir` and `--mcp-config` still apply. A name in the list the
    // installed CLI does not have (TodoWrite, WebFetch on 2.1.322) defines nothing.
    args.splice(
      args.indexOf("--settings"),
      0,
      "--tools",
      FLIGHT_FULL_BUILTINS.join(","),
      "--setting-sources",
      "project,local",
    );
    args.splice(
      args.indexOf("--append-system-prompt-file"),
      0,
      "--allowedTools",
      ...FLIGHT_FULL_BUILTINS,
      `mcp__${MC_MCP_SERVER}__*`,
    );
    return args;
  }
  const settingsAt = args.indexOf("--settings");
  args.splice(
    settingsAt,
    0,
    "--tools",
    (i.mode === "read-only" ? READONLY_BUILTINS : WRITER_BUILTINS).join(","),
  );
  const promptAt = args.indexOf("--append-system-prompt-file");
  args.splice(
    promptAt,
    0,
    "--allowedTools",
    ...allowed,
    "--disallowedTools",
    ...DENIED_TOOLS,
    ...protectedFileRules(
      i.sandbox.cwd,
      i.protectedFiles ?? [],
      i.granted ?? [],
      i.workflowsOpen ?? false,
    ),
  );
  return args;
}

/**
 * What a crew session's driver reports.
 * - `turn-start`: the first `assistant` line, or `tool_progress` line without `heartbeat: true`,
 *   since the session started, the last `result`, or the last user line written. So a message
 *   written mid-turn gives a second `turn-start` before the turn's one `result`.
 * - `rate-limit`: every `rate_limit_event` (the CLI sends one per turn, usually `allowed`);
 *   `resetsAt` is epoch ms.
 * - `tool-result`: one per `tool_result` in a `user` line: that tool call has ended, however it
 *   ended (done, failed, interrupted, or refused by the CLI after the guard let it through). A Codex
 *   command's also says whether it exited 0.
 * - `output`: any complete stdout line. `stderr`: one cleaned line cut at STDERR_TEXT_MAX.
 * - `exit`: once, after the last line; `close()` resolves with its `code`.
 */
export type SessionEvent =
  | { kind: "init"; sessionId: string; model: string | null }
  /** The stream's init line reports these MCP servers (always including `mc`) as failed to load. */
  | { kind: "mcp-load-failed"; servers: string[] }
  /** The init line lists `mc` as still pending: its tools may never load. */
  | { kind: "mcp-load-pending" }
  | { kind: "turn-start" }
  /** The Claude in cmux waits on the operator: a question or a permission dialog is open. */
  | {
      kind: "needs-input";
      /** The open dialog as the screen shows it: its question and numbered options. */
      dialog?: { question: string; options: string[] };
    }
  /** A rejected request is not evidence that any executing turn has ended. */
  | { kind: "turn-refused"; active: boolean }
  | { kind: "result"; isError: boolean; stopReason: string | null }
  | { kind: "rate-limit"; status: string; resetsAt: number | null }
  /** Codex sends its exit code; the Claude stream carries none and its Post hook does. */
  | {
      kind: "tool-result";
      toolUseId: string;
      ok?: boolean;
      exitCode?: number | null;
      /** The command pipes or chains past its first step, so its exit says little of a check (#1411). */
      wrapped?: boolean;
      /** Exact completed Codex command facts, supplied only for FLIGHT audit. */
      command?: string;
      cwd?: string;
      /** UTF-8 bytes of the result the model reads; Codex events carry none. */
      bytes?: number;
    }
  | { kind: "output"; at: number }
  | { kind: "stderr"; text: string }
  | {
      kind: "exit";
      code: number | null;
      signal: string | null;
      reason?: string;
      /** When the run ended, where earlier than this event: a hub stop made outside its session (#2441). */
      at?: number;
      /** The run did not end on its own (its keeper was lost, or a reattach could not confirm the CLI in time): the supervisor takes it back once instead of failing it. */
      retake?: true;
      /** A Claude in cmux never came up (or quit before it did) and is gone: the run goes on under a keeper. */
      startFailed?: true;
    }
  /** The hub attached to a running keeper and has every line it missed; `awaiting`: a turn is on. */
  | { kind: "attached"; awaiting: boolean };

export const CANNOT_START = "could not start the CLI";

/** Where operator-facing stderr and failure reasons are cut. */
export const STDERR_TEXT_MAX = 2000;

/** The control requests a crew session sends (spike 2026-10-20). */
export type ControlSubtype = "interrupt" | "get_context_usage" | "get_usage";

const BRANCH_SLUG_MAX = 40;

/**
 * `feature/{issue}-{slug}`: the title lower-cased, runs outside `[a-z0-9]` as `-`, trimmed of `-`,
 * cut to 40 characters at a word boundary. An empty slug gives `feature/{issue}`.
 */
export function branchFor(issue: number, title: string): string {
  let slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length > BRANCH_SLUG_MAX) {
    const cut = slug.lastIndexOf("-", BRANCH_SLUG_MAX);
    slug = cut > 0 ? slug.slice(0, cut) : slug.slice(0, BRANCH_SLUG_MAX);
  }
  return slug ? `feature/${issue}-${slug}` : `feature/${issue}`;
}

/**
 * Whether a seat with this area owns a top-level folder (for the Sessions tiles): no area is the
 * whole checkout, else a glob owns the folder its first segment names when that segment is
 * literal (`apps/**` and `apps/web/**` both own `apps`, and so does a slash-less `apps`). A first
 * segment holding a wildcard (`**`, `*.md`, `ap*\/**`) owns no folder. The config loader's overlap
 * check (`staticPrefix`) differs: it roots a wildcard-first glob, and a slash-less one, at the
 * checkout's top, so such a writer overlaps every other.
 */
export function areaOwnsFolder(area: readonly string[], folder: string): boolean {
  if (area.length === 0) return true;
  return area.some((g) => {
    const first = g.split("/")[0] ?? "";
    return !first.includes("*") && first === folder;
  });
}

/**
 * `GET /api/crew/sessions`: one crew session's top-level folders and who owns each. `owners` lists
 * every writer whose area lies under the folder, in config order; empty when the folder is free.
 */
export interface CrewSessionFolders {
  id: string;
  /** false: the checkout could not be read (missing, say), so `folders` is empty for that reason. */
  readable: boolean;
  folders: { name: string; owners: AgentId[] }[];
}

/** `POST /api/crew/sessions`: the name/id is independent of the repo, branch and strategy. */
export const SESSION_CHECKOUT_STRATEGIES = ["shared", "separate"] as const;
export interface NewCrewSession {
  id: string;
  repoId: string;
  source: string;
  branch: string;
  checkoutStrategy: (typeof SESSION_CHECKOUT_STRATEGIES)[number];
}

/** `POST /api/crew/sessions/:id/close`: what happened to the checkout after closing. */
export type SessionCheckoutOutcome =
  | "unmanaged"
  | "removed"
  | "retained-dirty"
  | "retained-unpushed"
  | "retained-unproven"
  | "removal-failed-partway";
