// A stand-in for the `cmux` command. Tests run it as `node fake-cmux.mjs --state <file> <command...>`.
// All its state lives in the JSON <file>, which a test reads and changes to play cmux and Claude:
//   workspaces  [{id, ref, name, cwd, command, window}]  made by `new-workspace`; `window` defaults to
//                                               the current one, CURRENT_WINDOW; `ref` is the
//                                               `workspace:<n>` handle, printed by `list-workspaces`
//                                               only under `--id-format both`
//   sessions    [{session_id, lifecycle, pid, workspace_id, transcript_path}]   kept here; `sessions` prints `lifecycle` as real cmux does, under `agent_lifecycle`
//   sent        [{ws, text, paste}]             every `send`
//   keys        [{ws, key, force}]              every `send-key`
//   closed      [ws]                            every `close-workspace`
//   closeAttempts [ws]                          every `close-workspace`, including one that refuses
//   sameName    [ws]                            every listed workspace a `new-workspace` shared its name with
//   screens     {ws: text}                      what `read-screen` prints
//   calls       [[argv...]]                     every call that changes something
//   statuses    {ws: {key: value}}              what `list-status` prints, one `key=value` a line
//   selected    [ws]                            every `select-workspace`
//   inbox       [{workspace_id, text, state}]   what `agent inbox` prints, in real cmux's shape
//                                               (`recipient_workspace_id`, `body`, `state`, `read_at`)
//   messages    [{to, from, text}]              every `agent message`
//   panes       [{ws, type, url}]               every `new-pane`; it prints `paneSays`, else `OK surface:9`
//   closedSurfaces [surface]                    every `close-surface`
//   `send`, `send-key` and `read-screen` take `--surface` where they take `--workspace`
// `new-workspace` prints, as real cmux 0.65.2 does, an alias notice (unless CMUX_QUIET=1) and then
// `OK workspace:<n>` for the workspace it made: a fresh <n> each time.
// Every call, read-only ones included, is also appended to `<file>.log`, one JSON argv a line.
// `list-workspaces` names only one window's workspaces, as real cmux does: the current one, or the
// one after `--window`. `list-windows` names every window a workspace is in, the current one first.
// `workspaces` rows may carry `cwd`, and `sessions` rows `cwd`: both are printed as given.
// Switches a test sets: `down` (no socket until `open` is run), `denied` (access denied), `busy`
// (`send` refuses: a dialog is open), `draft` (`send` refuses without --force: a draft is typed), `noForce` (close-workspace refuses --force), `noClose` (close-workspace
// refuses, the workspace stays), `linger` (ms a closed workspace is still listed, as real cmux's can be
// for a few seconds), `listWorkspacesFails` (workspace listing refuses), `sessionsFailUntil` (`sessions`
// refuses until this epoch ms), `hideWorkspaces`
// (new-workspace makes none), `autoClaude` (new-workspace also starts a Claude: a session record for
// the id after `--session-id` / `--resume` in the launcher it was given, its pid `claudePid`, its
// transcript in `transcriptDir`).
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lockCmuxState, unlockCmuxState } from "../fake-cmux-lock.ts";

const CURRENT_WINDOW = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const argv = process.argv.slice(2);
const stateAt = argv[argv.indexOf("--state") + 1];
let args = argv.slice(argv.indexOf("--state") + 2);
const read = () => JSON.parse(readFileSync(stateAt, "utf8"));
// Read-only commands write nothing back, so a test's own change to the file is never lost to them
// (they are polled every second). `calls` lists only the commands that change something.
const READ_ONLY = new Set([
  "sessions",
  "list-workspaces",
  "read-screen",
  "surface-health",
  "ping",
  "list-status",
  "list-windows",
  "list-panes",
  "list-panels",
  "browser url",
  "agent inbox",
  "workspace-group list",
]);
// written whole and renamed into place: a test reading the file never meets it half written
const save = (s) => {
  if (READ_ONLY.has(cmd) || READ_ONLY.has(`${cmd} ${rest[0]}`)) return;
  const tmp = `${stateAt}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, stateAt);
};
// Every call that changes something holds the state's lock from its read to its write, as a test's
// own patch does: one policy for both, in fake-cmux-lock.ts (#2302). A call that cannot get it fails
// as cmux does, and writes nothing. Two `new-workspace` calls at once each make their own workspace
// and ref, as in real cmux.
let at = 0;
while (args[at]?.startsWith("--")) at += args[at] === "--json" ? 1 : 2;
if (!READ_ONLY.has(args[at]) && !READ_ONLY.has(`${args[at]} ${args[at + 1]}`)) {
  try {
    lockCmuxState(stateAt);
  } catch (e) {
    process.stderr.write(`Error: ${e instanceof Error ? e.message : e}\n`);
    process.exit(1);
  }
  process.on("exit", () => unlockCmuxState(stateAt));
  // a call ended by a signal (the hub's call timeout) lets the lock go too
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(1));
}
const state = read();
state.calls ??= [];
state.calls.push(args);
appendFileSync(`${stateAt}.log`, `${JSON.stringify(args)}\n`);

/** A run either creates a workspace with its launcher, or sends that launcher into a durable shell. */
const launchClaude = (workspace, command) => {
  if (!state.autoClaude || !command.startsWith("'")) return;
  const script = readFileSync(command.replace(/^'|'$/g, "").replaceAll("'\\''", "'"), "utf8");
  const m = script.match(/'--(?:session-id|resume)' '([^']+)'/);
  if (!m) return;
  // one terminal runs one Claude: a new one replaces the record of the one before it there
  state.sessions = (state.sessions ?? []).filter((r) => r.workspace_id !== workspace);
  const dir = state.transcriptDir ?? "/tmp";
  state.sessions.push({
    session_id: m[1],
    lifecycle: "idle",
    pid: state.claudePid ?? process.ppid,
    workspace_id: workspace,
    transcript_path: join(dir, `${m[1]}.jsonl`),
  });
};

// global options before the command
let idFormat = "refs";
while (args[0]?.startsWith("--")) {
  if (args[0] === "--id-format") idFormat = args[1];
  args = args.slice(args[0] === "--json" ? 1 : 2);
}
const [cmd, ...rest] = args;
const flag = (name) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const fail = (text, code = 1) => {
  save(state);
  process.stderr.write(`Error: ${text}\n`);
  process.exit(code);
};
const ok = (text = "") => {
  save(state);
  if (text !== "") process.stdout.write(`${text}\n`);
  process.exit(0);
};

if (cmd === "open") {
  state.down = false;
  ok();
}
if (state.down) fail("No live cmux socket found. Tried:\n  /tmp/cmux.sock");
if (state.denied && cmd !== "sessions") fail("Access denied");
// a workspace closed under `linger` is listed until its `goneAt`
state.workspaces = (state.workspaces ?? []).filter(
  (w) => w.goneAt === undefined || Date.now() < w.goneAt,
);

switch (cmd) {
  case "workspace-group": {
    const [sub, ...more] = rest;
    if (sub === "list") ok(JSON.stringify({ groups: state.groups ?? [] }));
    if (sub === "create") {
      state.groups ??= [];
      const externalId = more[more.indexOf("--external-id") + 1];
      const anchor = randomUUID();
      state.workspaces ??= [];
      state.workspaces.push({
        id: anchor,
        ref: `workspace:${state.nextRef ?? 1}`,
        name: more[more.indexOf("--name") + 1],
        cwd: process.cwd(),
        command: "zsh",
      });
      state.nextRef = (state.nextRef ?? 1) + 1;
      state.groups.push({
        ref: `workspace_group:${state.nextGroupRef ?? 1}`,
        external_id: externalId,
        name: more[more.indexOf("--name") + 1],
        anchor_workspace_ref: `workspace:${(state.nextRef ?? 1) - 1}`,
        member_workspace_refs: [`workspace:${(state.nextRef ?? 1) - 1}`],
        anchor_workspace_is_generated: true,
      });
      state.nextGroupRef = (state.nextGroupRef ?? 1) + 1;
      ok("OK");
    }
    if (sub === "add") {
      const group = more[more.indexOf("--group") + 1];
      const workspace = more[more.indexOf("--workspace") + 1];
      const row = (state.groups ?? []).find(
        (candidate) => (candidate.ref ?? candidate.id) === group,
      );
      if (!row) fail("unknown group");
      row.member_workspace_refs ??= [];
      const workspaceRef = (state.workspaces ?? []).find(
        (candidate) => candidate.id === workspace,
      )?.ref;
      if (workspaceRef === undefined) fail("unknown workspace");
      if (state.failGroupAddOnce) {
        state.failGroupAddOnce = false;
        fail("temporary workspace-group add failure");
      }
      if (!row.member_workspace_refs.includes(workspaceRef))
        row.member_workspace_refs.push(workspaceRef);
      ok("OK");
    }
    if (sub === "pin") {
      if (more.length !== 1 || more[0]?.startsWith("--")) fail("pin expects a group id");
      ok("OK");
    }
    if (sub === "set-color") {
      if (more.length !== 3 || more[1] !== "--hex" || !/^#[0-9a-f]{6}$/i.test(more[2] ?? ""))
        fail("set-color expects <group> --hex <hex>");
      ok("OK");
    }
    if (sub === "set-icon") {
      if (more.length !== 3 || more[1] !== "--symbol")
        fail("set-icon expects <group> --symbol <symbol>");
      ok("OK");
    }
    fail(`unknown workspace-group command ${sub}`);
    break;
  }
  case "ping":
    ok("PONG");
    break;
  case "new-workspace": {
    state.workspaces ??= [];
    const refs = state.workspaces.map((w) =>
      Number(/^workspace:(\d+)$/.exec(w.ref ?? "")?.[1] ?? 0),
    );
    state.nextRef = Math.max(state.nextRef ?? 1, ...refs.map((n) => n + 1));
    const ref = `workspace:${state.nextRef++}`;
    const ws = {
      id: randomUUID(),
      ref,
      name: flag("--name"),
      cwd: flag("--cwd"),
      command: flag("--command"),
    };
    const twins = state.workspaces.filter((w) => w.name === ws.name).map((w) => w.id);
    state.sameName = [...(state.sameName ?? []), ...twins];
    if (!state.hideWorkspaces) state.workspaces.push(ws);
    // Seat workspaces start a shell and become Claude launchers only when a run begins. The
    // per-run driver passes its generated launcher as a quoted path; do not try to read `zsh`.
    launchClaude(ws.id, ws.command);
    if (process.env.CMUX_QUIET !== "1")
      process.stdout.write("Note: new-workspace is now an alias of `cmux workspace create`.\n");
    ok(`OK ${ref}`);
    break;
  }
  case "list-windows": {
    const ids = new Set([
      CURRENT_WINDOW,
      ...(state.workspaces ?? []).map((w) => w.window ?? CURRENT_WINDOW),
    ]);
    ok(JSON.stringify({ windows: [...ids].map((id, index) => ({ id, index })) }));
    break;
  }
  case "list-workspaces": {
    if (state.listWorkspacesFails) fail("could not list workspaces");
    const window = flag("--window") ?? CURRENT_WINDOW;
    ok(
      JSON.stringify({
        window_id: window,
        workspaces: (state.workspaces ?? [])
          .filter((w) => (w.window ?? CURRENT_WINDOW) === window)
          .map((w) => ({
            id: w.id,
            ...(idFormat === "both" && w.ref ? { ref: w.ref } : {}),
            title: w.name,
            ...(w.cwd ? { cwd: w.cwd } : {}),
          })),
      }),
    );
    break;
  }
  case "sessions": {
    if (state.sessionsFailUntil !== undefined && Date.now() < state.sessionsFailUntil)
      fail("could not list sessions");
    const workspace = flag("--workspace");
    const limit = Number(flag("--limit"));
    const records = (state.sessions ?? [])
      .filter((session) => workspace === undefined || session.workspace_id === workspace)
      .slice(0, Number.isSafeInteger(limit) && limit >= 0 ? limit : undefined);
    // the shape real cmux prints (0.65.2): the state is `agent_lifecycle`, with `runtime_status` beside it
    ok(
      JSON.stringify({
        sessions: records.map(({ lifecycle, ...r }) => ({
          ...r,
          agent: "claude",
          agent_lifecycle: lifecycle,
          // real cmux does not mirror the two: a record can be needsInput here and idle there
          runtime_status: "idle",
        })),
      }),
    );
    break;
  }
  case "send": {
    if (state.busy) fail("a question dialog is open; nothing sent");
    if (state.draft && !rest.includes("--force")) fail("the prompt holds a draft; nothing sent");
    const text = rest.at(-1);
    state.sent ??= [];
    const workspace = flag("--workspace");
    state.sent.push({
      ws: workspace ?? flag("--surface"),
      text,
      paste: rest.includes("--paste"),
    });
    if (workspace !== undefined) launchClaude(workspace, text.slice(text.lastIndexOf(" && ") + 4));
    ok();
    break;
  }
  case "send-key":
    state.keys ??= [];
    state.keys.push({
      ws: flag("--workspace") ?? flag("--surface"),
      key: rest.at(-1),
      force: rest.includes("--force"),
    });
    ok();
    break;
  case "read-screen": {
    if (state.readScreenFails) fail("read-screen refused");
    const screen = state.screens?.[flag("--workspace") ?? flag("--surface")] ?? state.screen ?? "";
    const lines = flag("--lines");
    ok(lines === undefined ? screen : screen.split("\n").slice(-Number(lines)).join("\n"));
    break;
  }
  case "surface-health":
    ok(state.surfaceHealth ?? "");
    break;
  case "select-workspace":
    state.selected ??= [];
    state.selected.push(flag("--workspace"));
    ok("OK");
    break;
  case "list-status": {
    const entries = Object.entries(state.statuses?.[flag("--workspace")] ?? {});
    ok(entries.map(([k, v]) => `${k}=${v}`).join("\n"));
    break;
  }
  case "set-status": {
    const ws = flag("--workspace");
    state.statuses ??= {};
    state.statuses[ws] ??= {};
    state.statuses[ws][rest[0]] = rest[1];
    ok();
    break;
  }
  case "clear-status": {
    const ws = flag("--workspace");
    delete state.statuses?.[ws]?.[rest[0]];
    ok();
    break;
  }
  case "pr": {
    const ws = flag("--workspace");
    state.prs ??= {};
    if (rest[0] === "clear") delete state.prs[ws];
    else state.prs[ws] = rest[0];
    ok();
    break;
  }
  case "notify": {
    state.notifications ??= [];
    state.notifications.push({
      ws: flag("--workspace"),
      title: flag("--title"),
      body: flag("--body"),
    });
    ok();
    break;
  }
  case "agent": {
    const [sub, ...more] = rest;
    if (sub === "inbox")
      ok(
        JSON.stringify({
          messages: (state.inbox ?? []).map((m, i) => ({
            id: `m${i}`,
            recipient_workspace_id: m.workspace_id,
            body: m.text,
            state: m.state,
            read_at: m.state === "read" ? "2026-11-25T10:00:00Z" : null,
          })),
        }),
      );
    if (sub === "message") {
      const from = more[more.indexOf("--from") + 1];
      state.messages ??= [];
      state.messages.push({ to: more[0], from, text: more.at(-1) });
      ok("OK");
    }
    fail(`unknown agent command ${sub}`);
    break;
  }
  case "new-pane":
    if (flag("--type") === "browser" && state.failBrowserOnce) {
      state.failBrowserOnce = false;
      fail("temporary browser open failure");
    }
    if (state.noSpace) fail("no_space");
    state.panes ??= [];
    state.panes.push({ ws: flag("--workspace"), type: flag("--type"), url: flag("--url") });
    ok(state.paneSays ?? "OK surface:9");
    break;
  case "list-panes":
    ok(JSON.stringify({ panes: (state.paneIds ?? ["pane:1"]).map((id) => ({ id })) }));
    break;
  case "list-panels":
    ok(
      JSON.stringify({
        // the real shape: `surfaces`, a `ref` per row, and no url in the list
        surfaces: (state.panels ?? [])
          .filter((panel) => panel.workspace_id === flag("--workspace"))
          .map((panel) => ({ ref: panel.id, type: panel.type ?? "terminal", title: "" })),
      }),
    );
    break;
  case "browser": {
    if (rest[0] !== "url") fail(`unknown browser command ${rest[0]}`);
    const panel = (state.panels ?? []).find((p) => p.id === flag("--surface"));
    if (panel?.url === undefined) fail("not a browser surface");
    ok(panel.url);
    break;
  }
  case "new-surface":
    state.panes ??= [];
    state.panes.push({ ws: flag("--workspace"), type: flag("--type"), pane: flag("--pane") });
    ok(state.surfaceSays ?? "OK surface:10");
    break;
  case "close-surface":
    // cmux 0.65 refuses an explicit surface with no workspace or window
    if (flag("--workspace") === undefined && flag("--window") === undefined)
      fail("close-surface requires --workspace or --window with explicit --surface");
    state.closedSurfaces ??= [];
    state.closedSurfaces.push(flag("--surface"));
    ok();
    break;
  case "close-workspace": {
    const id = flag("--workspace");
    state.closeAttempts ??= [];
    state.closeAttempts.push(id);
    if (state.noForce && rest.includes("--force")) fail("unknown flag --force");
    if (state.noClose) fail("could not close the workspace");
    state.closed ??= [];
    state.closed.push(id);
    if (state.linger)
      for (const w of state.workspaces) {
        if (w.id === id) w.goneAt ??= Date.now() + state.linger;
      }
    else state.workspaces = state.workspaces.filter((w) => w.id !== id);
    for (const group of state.groups ?? [])
      group.workspace_ids = (group.workspace_ids ?? []).filter((workspace) => workspace !== id);
    state.sessions = (state.sessions ?? []).filter((r) => r.workspace_id !== id);
    ok();
    break;
  }
  default:
    fail(`unknown command ${cmd}`);
}
