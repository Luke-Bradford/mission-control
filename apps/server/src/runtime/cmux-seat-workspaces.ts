import { CREW_TERMINAL_STATE_SETTING } from "../sessions/terminal.ts";
import type { Cmux } from "./cmux.ts";

export const MISSION_CONTROL_GROUP_ID = "mission-control";
export const MISSION_CONTROL_GROUP_NAME = "Mission Control";
const MISSION_CONTROL_GROUP_COLOR = "#3b82f6";
const MISSION_CONTROL_GROUP_ICON = "satellite";
export const cmuxSeatWorkspaceKey = (seatId: string) => `cmux.seat-workspace:${seatId}`;
const seatWorkspaceRegistryKey = "cmux.seat-workspaces";
const anchorWorkspaceKey = "cmux.mission-control-anchor";
const browserAnchorWorkspaceKey = "cmux.mission-control-browser-anchor";

type Settings = Pick<
  import("../store.ts").Store,
  "getSetting" | "setSetting" | "deleteSetting" | "addHubEvent"
>;

export type CmuxSeatWorkspace = { id: string; repo: string; cwd: string };

/** One reconciliation at a time per hub store: startup and a first run can overlap. */
const reconciliationTails = new WeakMap<object, Promise<void>>();

/** Closes every panel outside a workspace's recorded one-panel layout. */
async function tidyPanels(
  input: { cmux: Cmux; store: Settings; hubUrl: string },
  workspace: string,
  keep: (panel: Awaited<ReturnType<Cmux["panels"]>>[number], index: number) => boolean,
): Promise<boolean> {
  const panels = await input.cmux.panels(workspace);
  let kept = false;
  for (const [index, panel] of panels.entries()) {
    if (keep(panel, index)) {
      kept = true;
      continue;
    }
    await input.cmux.closePane(workspace, panel.id);
    input.store.addHubEvent(
      `Closed leftover cmux panel ${panel.id} in hub workspace ${workspace}.`,
      Date.now(),
    );
  }
  return kept;
}

/** The terminal panes terminal_run commands live in, by workspace: closing one kills its command. */
const recordedTerminalPanes = (store: Settings, workspace: string): Set<string> => {
  const panes = new Set<string>();
  try {
    const saved = JSON.parse(store.getSetting(CREW_TERMINAL_STATE_SETTING) ?? "[]") as unknown;
    if (Array.isArray(saved))
      for (const entry of saved) {
        if (typeof entry !== "object" || entry === null) continue;
        const { surface, workspace: owner } = entry as Record<string, unknown>;
        if (typeof surface === "string" && owner === workspace) panes.add(surface);
      }
  } catch {
    // A malformed record keeps nothing extra; the terminal reopens its pane when it next runs.
  }
  return panes;
};

const sameOrigin = (left: string | null, right: string): boolean => {
  if (left === null) return false;
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
};

export type CmuxSeatAppLayout = Readonly<{
  panes: readonly string[];
  urls: readonly string[];
}>;

/** Reconciles only workspace ids previously written by the hub; operator workspaces are not touched. */
export async function reconcileCmuxSeatWorkspaces(input: {
  cmux: Cmux;
  store: Settings;
  seats: readonly { id: string; repo: string; cwd: string }[];
  hubUrl: string;
  /** Reads live app panes inside the serialized reconciliation, after any app start. */
  appLayout?: () => Readonly<Record<string, CmuxSeatAppLayout>>;
}): Promise<Record<string, string>> {
  const key = input.store as object;
  const previous = reconciliationTails.get(key) ?? Promise.resolve();
  const work = previous.catch(() => {}).then(() => reconcile(input));
  const tail = work.then(
    () => undefined,
    () => undefined,
  );
  reconciliationTails.set(key, tail);
  try {
    return await work;
  } finally {
    if (reconciliationTails.get(key) === tail) reconciliationTails.delete(key);
  }
}

async function reconcile(input: {
  cmux: Cmux;
  store: Settings;
  seats: readonly { id: string; repo: string; cwd: string }[];
  hubUrl: string;
  appLayout?: () => Readonly<Record<string, CmuxSeatAppLayout>>;
}): Promise<Record<string, string>> {
  const group = await input.cmux.ensureWorkspaceGroup({
    name: MISSION_CONTROL_GROUP_NAME,
    externalId: MISSION_CONTROL_GROUP_ID,
    color: MISSION_CONTROL_GROUP_COLOR,
    icon: MISSION_CONTROL_GROUP_ICON,
  });
  const known = JSON.parse(input.store.getSetting(seatWorkspaceRegistryKey) ?? "{}") as Record<
    string,
    string
  >;
  const present = new Map(
    (await input.cmux.workspaces()).map((workspace) => [workspace.id, workspace]),
  );
  const wanted = new Set(input.seats.map((seat) => seat.id));
  for (const [seatId, workspace] of Object.entries(known)) {
    if (!wanted.has(seatId) && present.has(workspace)) await input.cmux.close(workspace);
    if (!wanted.has(seatId)) delete known[seatId];
  }
  const savedAnchor = input.store.getSetting(anchorWorkspaceKey);
  let anchor = savedAnchor;
  if (group.anchorWorkspaceId !== null && present.has(group.anchorWorkspaceId)) {
    anchor = group.anchorWorkspaceId;
  }
  if (anchor === null || !present.has(anchor)) {
    anchor = await input.cmux.newWorkspace({
      name: MISSION_CONTROL_GROUP_NAME,
      cwd: process.cwd(),
      command: "zsh",
    });
    present.set(anchor, { id: anchor, name: MISSION_CONTROL_GROUP_NAME, cwd: process.cwd() });
  }
  // A hub which ran before we learned cmux creates its own anchor left a second, stored workspace.
  // It is hub-owned by that setting, so only that superseded workspace is safe to close.
  if (savedAnchor !== null && savedAnchor !== anchor && present.has(savedAnchor)) {
    await input.cmux.close(savedAnchor);
    present.delete(savedAnchor);
  }
  if (savedAnchor !== anchor) input.store.setSetting(anchorWorkspaceKey, anchor);
  // The anchor is hub-owned: its one browser tab is the live hub page. Restored tabs have new ids,
  // so select by origin, not a persisted surface id or the current route.
  // Open it before closing anything: a newly created anchor starts with one zsh surface, and cmux
  // can remove a workspace whose final surface closes.
  const anchorPanels = await input.cmux.panels(anchor);
  const openedHubPage = !anchorPanels.some((panel) => sameOrigin(panel.url, input.hubUrl));
  if (openedHubPage) {
    await input.cmux.openBrowser(anchor, input.hubUrl);
    input.store.setSetting(browserAnchorWorkspaceKey, anchor);
  }
  let keptHubPage = false;
  await tidyPanels(input, anchor, (panel) => {
    if (!sameOrigin(panel.url, input.hubUrl) || keptHubPage) return false;
    keptHubPage = true;
    return true;
  });
  // A restored browser may be gone even though the old setup marker remains. Reopen it now,
  // rather than leaving the anchor blank until another start.
  if (!keptHubPage && !openedHubPage) {
    await input.cmux.openBrowser(anchor, input.hubUrl);
    input.store.setSetting(browserAnchorWorkspaceKey, anchor);
  }
  if (!group.workspaceIds.includes(anchor)) await input.cmux.addToWorkspaceGroup(group.id, anchor);
  for (const seat of input.seats) {
    let workspace = known[seat.id];
    if (workspace === undefined || !present.has(workspace)) {
      workspace = await input.cmux.newWorkspace({
        name: `${seat.id} · ${seat.repo}`,
        cwd: seat.cwd,
        command: "zsh",
      });
      known[seat.id] = workspace;
      present.set(workspace, { id: workspace, name: `${seat.id} · ${seat.repo}`, cwd: seat.cwd });
      // Save ownership before adding the workspace to the group. A failed add must be retried on
      // this workspace, never create an untracked same-named one on the next startup.
      input.store.setSetting(cmuxSeatWorkspaceKey(seat.id), workspace);
      input.store.setSetting(seatWorkspaceRegistryKey, JSON.stringify(known));
    }
    // Pane ids change when cmux restores a workspace. The first panel is its session pane; no
    // other terminal or browser pane exists without a live app record, which a later app start
    // recreates. This deliberately does not inspect any unregistered operator workspace.
    const app = input.appLayout?.()[seat.id];
    const appPanels = new Set([
      ...(app?.panes ?? []),
      ...recordedTerminalPanes(input.store, workspace),
    ]);
    let keptAppBrowser = false;
    await tidyPanels(input, workspace, (panel, index) => {
      if (index === 0 || appPanels.has(panel.id)) return true;
      if (keptAppBrowser || !app?.urls.some((url) => sameOrigin(panel.url, url))) return false;
      keptAppBrowser = true;
      return true;
    });
    if (!group.workspaceIds.includes(workspace))
      await input.cmux.addToWorkspaceGroup(group.id, workspace);
    const status = await input.cmux.statuses(workspace);
    if (status["mc-seat"] === undefined) {
      const ticket = input.store.getSetting(`cmux.seat-ticket:${seat.id}`);
      await input.cmux.setStatus(
        workspace,
        "mc-seat",
        `Idle${ticket === null ? "" : ` · ${ticket}`}`,
      );
    }
    input.store.setSetting(cmuxSeatWorkspaceKey(seat.id), workspace);
  }
  input.store.setSetting(seatWorkspaceRegistryKey, JSON.stringify(known));
  return known;
}
