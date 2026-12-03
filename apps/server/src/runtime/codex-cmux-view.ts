/** The read-only cmux view for a headless Codex run. */
import { writeFileSync } from "node:fs";
import { type Cmux, shellQuote } from "./cmux.ts";

type CmuxView = Pick<Cmux, "panels" | "sendPane">;

export const codexCmuxViewKey = (runId: string) => `cmux.codex-view:${runId}`;

/** Starts a terminal loop which renders only the hub's persisted transcript and state file. */
export async function startCodexCmuxView(input: {
  cmux: CmuxView;
  workspace: string;
  transcript: string;
  state: string;
}): Promise<void> {
  const panel = (await input.cmux.panels(input.workspace)).at(0);
  if (panel === undefined) return;
  writeFileSync(input.state, "running\n", { mode: 0o600 });
  const transcript = shellQuote(input.transcript);
  const state = shellQuote(input.state);
  // This pane reads the hub record only. It has no socket or credentials for the Codex thread.
  const command = `while :; do clear; tail -n 80 ${transcript} 2>/dev/null; view=$(cat ${state}); [ "$view" = running ] || { printf '\\n%s\\n' "$view"; break; }; sleep 1; done`;
  await input.cmux.sendPane(panel.id, command);
}

/** Ends the read-only renderer without sending anything to the Codex app-server thread. */
export function endCodexCmuxView(state: string, at: Date): void {
  writeFileSync(state, `idle since ${at.toISOString()}\n`, { mode: 0o600 });
}
