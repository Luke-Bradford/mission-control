/** The fake `cmux` (fixtures/fake-cmux.mjs) with its state file, for the Sessions tests. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Cmux, type CmuxOptions, createCmux } from "../src/runtime/cmux.ts";
import { patchCmuxState } from "./fake-cmux-lock.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-cmux.mjs", import.meta.url));

/** What fake-cmux.mjs keeps (see its header). */
export interface FakeState {
  workspaces?: { id: string; ref?: string; name: string; cwd?: string; window?: string }[];
  sessions?: {
    session_id: string;
    lifecycle: string;
    pid: number | null;
    workspace_id: string;
    transcript_path: string | null;
    cwd?: string;
  }[];
  sent?: { ws: string; text: string; paste: boolean }[];
  keys?: { ws: string; key: string; force: boolean }[];
  closed?: string[];
  screens?: Record<string, string>;
  statuses?: Record<string, Record<string, string>>;
  selected?: string[];
  inbox?: { workspace_id: string; text: string; state: string }[];
  messages?: { to: string; from: string; text: string }[];
  panes?: { ws: string; type: string; url: string }[];
  /** The panels cmux reports for each workspace, including restored panels with new ids. */
  panels?: { id: string; workspace_id: string; type?: string; url?: string }[];
  closedSurfaces?: string[];
  failBrowserOnce?: boolean;
  failGroupAddOnce?: boolean;
  groups?: {
    id?: string;
    ref?: string;
    external_id?: string;
    name: string;
    anchor_workspace_id?: string;
    workspace_ids?: string[];
    anchor_workspace_ref?: string;
    member_workspace_refs?: string[];
  }[];
  surfaceHealth?: string;
  [k: string]: unknown;
}

export interface FakeCmux {
  cmux: Cmux;
  state(): FakeState;
  patch(fn: (s: FakeState) => void): void;
  /** Every call's argv, read-only ones included, global options left in. */
  log(): string[][];
}

export function fakeCmux(
  dir: string,
  initial: FakeState,
  /** What brings cmux to the front; `true` by default, `false` for a failed activation. */
  activate: readonly string[] = ["/usr/bin/true"],
  options: CmuxOptions = {},
): FakeCmux {
  const file = join(dir, "cmux-state.json");
  writeFileSync(file, JSON.stringify(initial));
  const state = (): FakeState => JSON.parse(readFileSync(file, "utf8"));
  return {
    cmux: createCmux([process.execPath, FAKE, "--state", file], () => {}, {
      ...options,
      activate,
      hookSessionsFile: options.hookSessionsFile ?? join(dir, "claude-hook-sessions.json"),
    }),
    state,
    patch: (fn) => patchCmuxState(file, fn),
    log: () =>
      existsSync(`${file}.log`)
        ? readFileSync(`${file}.log`, "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => JSON.parse(l) as string[])
        : [],
  };
}

/** The cmux command of a logged argv: its global options skipped (`agent inbox` for a sub-command). */
export function commandOf(argv: readonly string[]): string {
  let i = 0;
  while (argv[i]?.startsWith("--")) i += argv[i] === "--json" ? 1 : 2;
  return argv[i] === "agent" ? `agent ${argv[i + 1]}` : (argv[i] ?? "");
}
