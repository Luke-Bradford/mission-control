/** The read-only cmux view for a headless Codex run. */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { codexTool } from "../transcript/codex-transcript.ts";
import { type Cmux, shellQuote } from "./cmux.ts";

type CmuxView = Pick<Cmux, "panels" | "sendPane">;

export const codexCmuxViewKey = (runId: string) => `cmux.codex-view:${runId}`;

const clipped = (value: string, max = 240) =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

/** Converts the hub's Codex JSON-RPC record to short, readable lines for a terminal pane. */
export function renderCodexCmuxView(transcript: string): string {
  const lines: string[] = [];
  for (const line of transcript.split("\n")) {
    try {
      const event: unknown = JSON.parse(line);
      if (typeof event !== "object" || event === null) continue;
      const params = (event as { params?: unknown }).params;
      if (typeof params !== "object" || params === null) continue;
      const item = (params as { item?: unknown }).item;
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      if (record.type === "agentMessage" && typeof record.text === "string") {
        lines.push(`Codex: ${clipped(record.text)}`);
        continue;
      }
      const tool = codexTool(record);
      if (tool !== null) lines.push(`Tool: ${tool.name} ${clipped(tool.input)}`);
    } catch {
      // The keeper can be writing this line. The next refresh reads the completed record.
    }
  }
  return lines.slice(-80).join("\n");
}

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
  const entry = shellQuote(fileURLToPath(import.meta.url));
  const node = shellQuote(process.execPath);
  // This pane reads the hub record only. It has no socket or credentials for the Codex thread.
  const command = `while :; do clear; ${node} --experimental-strip-types ${entry} ${transcript}; view=$(cat ${state}); [ "$view" = running ] || { printf '\\n%s\\n' "$view"; break; }; sleep 1; done`;
  await input.cmux.sendPane(panel.id, command);
}

/** Ends the read-only renderer without sending anything to the Codex app-server thread. */
export function endCodexCmuxView(state: string, at: Date): void {
  writeFileSync(state, `idle since ${at.toISOString()}\n`, { mode: 0o600 });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const transcript = process.argv[2];
  if (transcript !== undefined) {
    try {
      process.stdout.write(`${renderCodexCmuxView(readFileSync(transcript, "utf8"))}\n`);
    } catch {
      // A transcript does not exist until the keeper writes its first record.
    }
  }
}
