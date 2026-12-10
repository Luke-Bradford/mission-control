/** The same Codex approval path for supervisor runs and the controller's live check. */
import { realpathSync } from "node:fs";
import {
  CODEX_LOCK_WAIT_MS,
  type CrewMode,
  checkRunningText,
  codexCommand,
  GUARD_RULES,
  type GuardEvent,
  type GuardRule,
  type GuardVerdict,
  isObj,
  lockBusyText,
  MC_MCP_SERVER,
  MC_TOOL_GRANTS,
  MC_TOOL_NAMES,
  type McToolName,
  mcTool,
  redactSecrets,
  runsInBackground,
  seatCallSign,
} from "@mc/core";
import { type CcConfig, crewSeatGrants } from "../config.ts";
import type { CheckRecorder } from "../guard/check-runs.ts";
import { crewGuardDecision } from "../guard/decision.ts";
import { LockStoreError, type TestLock } from "../guard/lock.ts";
import { codexApproval, codexEditAllowed } from "./codex-floor.ts";
import { CODEX_MCP_ELICITATION, type CodexSessionInput } from "./codex-session.ts";

const REFUSAL_DETAIL_MAX = 200;

/** Whether `a` and `b` are the same folder once symlinks are resolved. */
function sameDir(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

/**
 * Codex's request to run a command outside the seat's sandbox. On codex-cli 0.154.0 the command
 * approval params (`codex app-server generate-ts`: `CommandExecutionRequestApprovalParams`) carry
 * no sandbox or escalation field. Probed through app-server with a local fake model
 * (docs/spikes/2026-10-24-codex-seat-confinement.md, "Escalation probe"): an ordinary command's
 * approval has no `reason`; a model call with `sandbox_permissions: "require_escalated"` arrives as
 * an otherwise identical first approval whose `reason` is the model's own free-text justification;
 * and the binary holds a sandbox-retry prompt, "command failed; retry without sandbox?", for a
 * further approval of the same item (the probe's denied commands never raised one). The only other
 * source of a reason is an execpolicy prompt rule ("`…` requires
 * approval by policy"), and a seat's CODEX_HOME has no rules. So the hub refuses any command
 * approval that carries a reason, and any second command approval for an item (or zsh-exec-bridge
 * callback) it was already asked about.
 */
const CODEX_COMMAND_APPROVAL = "item/commandExecution/requestApproval";
export const CODEX_ESCALATION_TEXT = "Codex asked to run a command outside the seat's sandbox";

export function createCodexApprover(i: {
  config: CcConfig;
  repoId: string;
  seatId: string;
  runId: string;
  mode: CrewMode;
  fullAccess?: boolean;
  floor?: (event: GuardEvent, verdict: GuardVerdict, cwd?: string) => Promise<GuardVerdict>;
  area: readonly string[];
  /** Files outside the area that FLIGHT approved for this run alone. */
  granted?: readonly string[];
  cwd: string;
  lock: TestLock;
  record: (rule: GuardRule, text: string) => void;
  /** Secrets with no known pattern, to redact from a recorded command. */
  knownSecrets?: () => Promise<readonly string[]>;
  superuserTools?: readonly McToolName[];
  seatGrants?: (seatId: string) => readonly string[];
  runGrants?: () => readonly string[];
  /** Notes the clone a shell command starts on, for the push gate's check record. */
  checks?: CheckRecorder;
  /** Puts a note in front of the seat (its next turn): a decline carries no text of its own. */
  tell?: (text: string) => void;
}): CodexSessionInput["approve"] {
  // Command approvals (approvalId, else itemId) this approver was asked about: a second request
  // for one is a sandbox retry.
  const commandItems = new Set<string>();
  return async (req, paths, signal) => {
    const params = isObj(req.params) ? req.params : {};
    const detail =
      typeof params.command === "string"
        ? (codexCommand(params.command, null) ?? params.command)
        : (paths?.join(", ") ??
          (req.mcpCall ? `${req.mcpCall.server} ${req.mcpCall.tool}` : req.method));
    // null when the secrets cannot be read: a command that cannot be redacted is not recorded
    const excerpt = async (): Promise<string | null> => {
      try {
        const known = (await i.knownSecrets?.()) ?? [];
        return [...redactSecrets(detail, known)]
          .filter((c) => c.charCodeAt(0) >= 32 && (c.charCodeAt(0) < 127 || c.charCodeAt(0) > 159))
          .join("")
          .slice(0, REFUSAL_DETAIL_MAX);
      } catch {
        return null;
      }
    };
    const callId = params.approvalId ?? params.itemId;
    const callKey =
      typeof callId === "string" || typeof callId === "number"
        ? { runId: i.runId, toolUseId: String(callId) }
        : null;
    const refuse = async (
      rule: GuardRule,
      text: string = GUARD_RULES[rule],
    ): Promise<"decline"> => {
      // a declined command never runs: it frees the checkout it reserved
      if (callKey !== null) i.checks?.release?.(callKey);
      // a declined command shows the seat only `rejected by user`: say why, unless the seat is stopping
      if (!signal.aborted) i.tell?.(text);
      const shown = await excerpt();
      i.record(rule, shown === null ? text : `${text}: ${shown}`);
      return "decline";
    };
    // The driver also calls here with an already-aborted signal to audit forced refusals.
    if (signal.aborted) return refuse("codex-allowlist");
    if (req.method === CODEX_COMMAND_APPROVAL) {
      // zsh-exec-bridge callbacks share one itemId and differ by approvalId (the generated
      // CommandExecutionRequestApprovalParams); the seat config also pins shell_zsh_fork off
      const key = params.approvalId ?? params.itemId;
      const item = typeof key === "string" ? key : null;
      const again = item !== null && commandItems.has(item);
      if (item !== null) commandItems.add(item);
      if (!i.fullAccess && (again || params.reason != null))
        return refuse("codex-allowlist", CODEX_ESCALATION_TEXT);
    }
    const repo = i.config.repos.find((r) => r.id === i.repoId);
    const seatGrants =
      i.runGrants?.() ?? i.seatGrants?.(i.seatId) ?? crewSeatGrants(i.config, i.seatId);
    if (req.method === CODEX_MCP_ELICITATION) {
      const call = req.mcpCall;
      const grants = MC_TOOL_GRANTS[i.mode];
      const schema = params.requestedSchema;
      // The CLI's tool approval is an empty form. Never invent answers for server forms.
      if (
        !repo ||
        call?.server !== MC_MCP_SERVER ||
        params.serverName !== MC_MCP_SERVER ||
        params.mode !== "form" ||
        !isObj(schema) ||
        schema.type !== "object" ||
        !isObj(schema.properties) ||
        Object.keys(schema.properties).length !== 0 ||
        (schema.required != null &&
          (!Array.isArray(schema.required) || schema.required.length !== 0)) ||
        !(
          i.fullAccess ||
          grants.base.some((tool) => tool === call.tool) ||
          (grants.grantable.some((tool) => tool === call.tool) && seatGrants.includes(call.tool)) ||
          (i.runGrants !== undefined &&
            call.tool === MC_TOOL_NAMES.reportPlan &&
            seatGrants.includes(call.tool))
        )
      )
        return refuse("codex-allowlist");
      const verdict = crewGuardDecision(
        i.config,
        i.repoId,
        i.mode,
        { tool: mcTool(call.tool as McToolName), input: {} },
        i.superuserTools,
        seatGrants,
        i.cwd,
        undefined,
        i.fullAccess,
      );
      return verdict.kind === "deny" ? refuse(verdict.rule, verdict.text) : "accept";
    }
    const events: GuardEvent[] | null = i.fullAccess
      ? req.method === "item/fileChange/requestApproval" && paths?.length
        ? paths.map((file_path) => ({ tool: "Edit", input: { file_path } }))
        : req.method === CODEX_COMMAND_APPROVAL &&
            typeof params.command === "string" &&
            typeof params.cwd === "string"
          ? [
              {
                tool: "Bash",
                input: { command: codexCommand(params.command, null) ?? params.command },
              },
            ]
          : null
      : codexApproval(req, paths, { cwd: i.cwd });
    if (!repo || events === null) return refuse("codex-allowlist");
    for (const event of events) {
      if (
        !i.fullAccess &&
        event.tool === "Edit" &&
        !codexEditAllowed(
          event.input.file_path ?? "",
          i.cwd,
          i.area,
          repo.protectedFiles ?? [],
          i.granted,
          repo.flightPowers === "superuser",
        )
      )
        return refuse("codex-allowlist");
    }
    for (const event of events) {
      let verdict = crewGuardDecision(
        i.config,
        i.repoId,
        i.mode,
        event,
        i.superuserTools,
        seatGrants,
        i.cwd,
        typeof params.cwd === "string" ? params.cwd : undefined,
        i.fullAccess,
      );
      if (i.fullAccess && i.floor)
        verdict = await i.floor(
          event,
          verdict,
          typeof params.cwd === "string" ? params.cwd : undefined,
        );
      // the related-tests check can run the whole suite: it takes the lock too
      if (verdict.kind === "allow" && event.tool === "Bash" && event.input.command !== undefined) {
        const related = i.checks?.lockedBy(event.input.command);
        if (related)
          verdict = runsInBackground(event.input.command, event.input.run_in_background === true)
            ? { kind: "lock", command: related, background: true }
            : { kind: "lock", command: related };
      }
      if (
        (verdict.kind === "allow" || verdict.kind === "lock") &&
        event.tool === "Bash" &&
        event.input.command !== undefined
      ) {
        const busy =
          callKey === null ? null : await i.checks?.admit?.(callKey, event.input.command);
        if (busy) return refuse("full-suite", checkRunningText(busy));
      }
      if (verdict.kind === "deny") return refuse(verdict.rule, verdict.text);
      if (verdict.kind === "lock") {
        const id = params.approvalId ?? params.itemId;
        if (typeof id !== "string" && typeof id !== "number") return refuse("codex-allowlist");
        const key = { runId: i.runId, toolUseId: String(id) };
        let granted: boolean;
        try {
          granted = await i.lock.acquire(
            key,
            i.seatId,
            verdict.command,
            CODEX_LOCK_WAIT_MS,
            signal,
          );
        } catch (e) {
          if (e instanceof LockStoreError) return refuse("full-suite", e.message);
          throw e;
        }
        if (!granted || signal.aborted) {
          if (granted) i.lock.release(key);
          const h = i.lock.state().holder;
          const busy = lockBusyText(
            h === null ? "another seat" : seatCallSign(h.seatId),
            h?.command ?? "a full suite",
          );
          return refuse("full-suite", busy);
        }
        // a suite left running in the background holds the lock until the turn ends
        if (verdict.background) i.lock.pin(key);
      }
    }
    if (signal.aborted) return refuse("codex-allowlist");
    // the lock's key: the completion event names the same one (see codex-session's tool-result)
    const id = params.approvalId ?? params.itemId;
    // only a command run at the worktree root is a check: from a subfolder it checks something else
    if (
      i.checks !== undefined &&
      (typeof id === "string" || typeof id === "number") &&
      sameDir(params.cwd, i.cwd)
    ) {
      for (const event of events) {
        if (event.tool === "Bash" && event.input.command !== undefined) {
          const itemId = typeof params.itemId === "string" ? params.itemId : null;
          await i.checks.begin(
            { runId: i.runId, toolUseId: String(id) },
            event.input.command,
            itemId === null || itemId === String(id) ? [] : [{ runId: i.runId, toolUseId: itemId }],
          );
        }
      }
    }
    return signal.aborted ? refuse("codex-allowlist") : "accept";
  };
}
