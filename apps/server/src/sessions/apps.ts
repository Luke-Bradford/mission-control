/** Keeps a live seat's development app in panes of that seat's cmux workspace. */
import {
  APP_PORT_BLOCK,
  PNPM_STORE_ENV,
  renderAppPorts,
  SESSION_APP_HEALTH_STATUS_KEY,
  SESSION_APP_STATUS_KEY,
} from "@mc/core";
import type { Cmux } from "../runtime/cmux.ts";
import { probeLocal } from "./sessions.ts";

/** A crew app action the hub refuses, with the reason the operator or seat reads. */
export class CrewAppError extends Error {}

export const APP_RESTART_MS = 5 * 60_000;
export const APP_PORT_START = 5173;
export const CREW_APP_STATE_SETTING = "crew-app-panes";
const PORT_BLOCK = APP_PORT_BLOCK;
/** Each seat's backend listens on the last port of its block; its panes take the first ones. */
const BACKEND_OFFSET = PORT_BLOCK - 1;
export const CREW_APP_DEFAULTS: Readonly<Record<string, readonly CrewAppCommand[]>> = {
  "autonomy-engine": [
    {
      // vite.config.ts sends /api and /health to SERVER_PORT; it retries until the server is up.
      // The server pane owns the one install: this pane waits for it, and pnpm's own pre-run
      // dependency check is off so it never starts a second install
      command:
        "cd studio && until [ -e node_modules/.mc-installed-$MC_APP_START ]; do sleep 2; done && pnpm_config_verify_deps_before_run=false SERVER_PORT=$BACKEND_PORT pnpm --filter @autonomy-studio/web exec vite --host 127.0.0.1 --port $PORT --strictPort",
      url: "http://127.0.0.1:$PORT",
    },
    {
      // the server needs shared built first, as studio's own dev script does
      command:
        "cd studio && rm -f node_modules/.mc-installed-* && pnpm install --frozen-lockfile && touch node_modules/.mc-installed-$MC_APP_START && pnpm --filter @autonomy-studio/shared build && PORT=$BACKEND_PORT pnpm --filter @autonomy-studio/server dev",
      url: "http://127.0.0.1:$BACKEND_PORT/health",
    },
  ],
  // the web app first: the first pane's address is the one the hub shows
  ebull: [
    {
      // vite itself: `pnpm dev` would drop the port flags
      command: "cd frontend && pnpm exec vite --host 127.0.0.1 --port $PORT --strictPort",
      url: "http://127.0.0.1:$PORT",
    },
    {
      command:
        "uv run uvicorn app.main:app --reload --reload-dir app --host 127.0.0.1 --port $BACKEND_PORT",
      url: "http://127.0.0.1:$BACKEND_PORT",
    },
  ],
};
export interface CrewAppCommand {
  command: string;
  url: string;
}
export interface CrewAppRepo {
  id: string;
  commands: readonly CrewAppCommand[];
}
export interface CrewAppSeat {
  id: string;
  /** The live run on the seat: an app and a manual stop belong to one run. */
  runId: string;
  repoId: string;
  worktree: string;
  /** The hub-owned durable cmux workspace for this seat. */
  workspace: string | null;
}
interface CrewAppsDeps {
  cmux: Pick<
    Cmux,
    "closePane" | "newPane" | "setStatus" | "clearStatus" | "readPane" | "workspaces"
  >;
  repos(): readonly CrewAppRepo[];
  seats(): readonly CrewAppSeat[];
  /** The crew's shared pnpm store; the panes' installs use it instead of one per worktree. */
  pnpmStoreDir?: string;
  now?(): number;
  probe?(url: string): Promise<boolean>;
  log?(message: string): void;
  state?: { get(): string | null; set(value: string): void };
}
export interface CrewApps {
  start(seatId: string): Promise<void>;
  restart(seatId: string): Promise<void>;
  stop(seatId: string): Promise<void>;
  /** Stops panes only if they still belong to this worktree. */
  stopWorktree(worktree: string): Promise<void>;
  status(seatId: string): Promise<string>;
  tick(): Promise<void>;
  view(): {
    id: string;
    name: string;
    repo: string;
    seat: string;
    running: boolean;
    apps: { url: string; answers: boolean | null }[];
  }[];
  /** The live panel ids the workspace reconciler is allowed to retain. */
  layout(): CrewAppLayout[];
}
export interface CrewAppLayout {
  seatId: string;
  runId: string | undefined;
  workspace: string;
  worktree: string;
  panes: string[];
  urls: string[];
}

/** Keeps only app surfaces that still belong to the seat's current run and worktree. */
export function liveCmuxAppLayout(
  liveRuns: readonly { seatId: string; runId: string; worktree: string | null }[],
  apps: readonly CrewAppLayout[],
): Record<string, { panes: string[]; urls: string[] }> {
  const current = new Map(liveRuns.map((run) => [run.seatId, run]));
  return Object.fromEntries(
    apps.flatMap((app) => {
      const live = current.get(app.seatId);
      if (live === undefined || live.runId !== app.runId || live.worktree !== app.worktree)
        return [];
      return [[app.seatId, { panes: app.panes, urls: app.urls }]];
    }),
  );
}
/** The id of the seat's own cmux workspace (named `<seat> · …`), or null when none is open. */
export async function seatWorkspace(
  cmux: Pick<Cmux, "workspaces">,
  workspace: string | null,
): Promise<string | null> {
  if (workspace === null) return null;
  return (await cmux.workspaces()).some((entry) => entry.id === workspace) ? workspace : null;
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\\"'\\\"'")}'`;
const SHELL_SAFE = /^[\w@%+=:,./-]+$/;
export function appCommand(
  repo: string,
  command: string,
  port: number,
  backendPort: number,
  pnpmStoreDir?: string,
  startId?: string,
) {
  const rendered = renderAppPorts(command, port, backendPort);
  const proxy =
    repo.toLowerCase() === "ebull" && /cd frontend &&/.test(rendered)
      ? ` VITE_API_PROXY_TARGET=http://127.0.0.1:${backendPort}`
      : "";
  // the crew's shared store, so a new worktree downloads nothing the store already holds
  const store =
    pnpmStoreDir === undefined
      ? ""
      : ` ${PNPM_STORE_ENV}=${SHELL_SAFE.test(pnpmStoreDir) ? pnpmStoreDir : quote(pnpmStoreDir)}`;
  return `exec env PORT=${port} BACKEND_PORT=${backendPort}${store}${proxy}${startId === undefined ? "" : ` MC_APP_START=${startId}`} sh -lc ${quote(rendered)}`;
}
export function createCrewApps(deps: CrewAppsDeps): CrewApps {
  const now = deps.now ?? Date.now;
  const probe = deps.probe ?? probeLocal;
  const running = new Map<
    string,
    {
      /** The run that started it; undefined for a record an earlier hub saved (adopted as is). */
      runId?: string;
      workspace: string;
      worktree: string;
      repo: CrewAppRepo;
      portStart: number;
      apps: { pane: string; url: string; answers: boolean | null }[];
      restartedAt?: number;
    }
  >();
  /** A pane becomes visible before a start finishes. Reconciliation must retain it meanwhile. */
  const starting = new Map<
    string,
    {
      runId: string;
      workspace: string;
      worktree: string;
      apps: { pane: string; url: string; answers: boolean | null }[];
    }
  >();
  let startCount = 0;
  const repoOf = (id: string) => deps.repos().find((repo) => repo.id === id);
  const seatOf = (id: string) => deps.seats().find((seat) => seat.id === id);
  const reservedPorts = new Map<string, number>();
  /** Seat to run whose app the operator stopped: left stopped until a start or the seat's next run. */
  const stopped = new Map<string, string>();
  /** The start failures logged for each seat's run and worktree: the tick retries every minute but logs a cause once. */
  const startFailures = new Map<string, { run: string; causes: Set<string> }>();
  const save = () =>
    deps.state?.set(
      JSON.stringify({
        apps: [...running].map(([seat, app]) => ({
          seat,
          run: app.runId,
          workspace: app.workspace,
          worktree: app.worktree,
          repo: app.repo.id,
          portStart: app.portStart,
          apps: app.apps,
          restartedAt: app.restartedAt,
        })),
        stopped: [...stopped].map(([seat, run]) => ({ seat, run })),
      }),
    );
  /** The seat's port block: its reserved one, else the first free one (not reserved by a look). */
  const freePortStart = (seatId: string) => {
    const reserved = reservedPorts.get(seatId);
    if (reserved !== undefined) return reserved;
    const occupied = new Set(reservedPorts.values());
    let next = APP_PORT_START;
    while (occupied.has(next)) next += PORT_BLOCK;
    return next;
  };
  const portStart = (seatId: string) => {
    const next = freePortStart(seatId);
    reservedPorts.set(seatId, next);
    return next;
  };
  const portOf = (seatId: string, index: number) => freePortStart(seatId) + index;
  try {
    const record = JSON.parse(deps.state?.get() ?? "[]") as unknown;
    // an earlier hub saved the bare list of running apps
    const saved = Array.isArray(record)
      ? record
      : typeof record === "object" && record !== null
        ? (record as Record<string, unknown>).apps
        : [];
    const manual =
      typeof record === "object" && record !== null && !Array.isArray(record)
        ? (record as Record<string, unknown>).stopped
        : [];
    if (Array.isArray(manual))
      for (const entry of manual) {
        const { seat, run } = (entry ?? {}) as Record<string, unknown>;
        if (typeof seat === "string" && typeof run === "string") stopped.set(seat, run);
      }
    if (Array.isArray(saved))
      for (const entry of saved) {
        if (typeof entry !== "object" || entry === null) continue;
        const value = entry as Record<string, unknown>;
        const repo = typeof value.repo === "string" ? repoOf(value.repo) : undefined;
        if (
          !repo ||
          typeof value.seat !== "string" ||
          typeof value.workspace !== "string" ||
          typeof value.worktree !== "string" ||
          typeof value.portStart !== "number" ||
          !Array.isArray(value.apps)
        )
          continue;
        const apps = value.apps.flatMap((app) => {
          if (typeof app !== "object" || app === null) return [];
          const pane = (app as Record<string, unknown>).pane;
          const url = (app as Record<string, unknown>).url;
          const answers = (app as Record<string, unknown>).answers;
          return typeof pane === "string" &&
            typeof url === "string" &&
            (answers === true || answers === false || answers === null)
            ? [{ pane, url, answers }]
            : [];
        });
        if (apps.length !== repo.commands.length) continue;
        running.set(value.seat, {
          runId: typeof value.run === "string" ? value.run : undefined,
          workspace: value.workspace,
          worktree: value.worktree,
          repo,
          portStart: value.portStart,
          apps,
          restartedAt: typeof value.restartedAt === "number" ? value.restartedAt : undefined,
        });
        reservedPorts.set(value.seat, value.portStart);
      }
  } catch {
    // A malformed prior record must never prevent a seat from opening its app panes.
  }
  const checkJobs = (repo: CrewAppRepo) => {
    if (
      repo.id.toLowerCase() === "ebull" &&
      repo.commands.some((entry) => /app\.jobs/.test(entry.command))
    )
      throw new CrewAppError("eBull jobs is owned by launchd and cannot be an app command");
  };
  /** Clears both app statuses, each on its own: a failed clear never stops a teardown. */
  const clearStatuses = async (workspace: string) => {
    for (const key of [SESSION_APP_STATUS_KEY, SESSION_APP_HEALTH_STATUS_KEY])
      try {
        await deps.cmux.clearStatus(workspace, key);
      } catch (error) {
        deps.log?.(`Could not clear the ${key} status of ${workspace}: ${String(error)}`);
      }
  };
  const close = async (seatId: string) => {
    const app = running.get(seatId);
    if (!app) return;
    await Promise.all(
      app.apps.map((entry) => deps.cmux.closePane(app.workspace, entry.pane).catch(() => {})),
    );
    await clearStatuses(app.workspace);
    running.delete(seatId);
    reservedPorts.delete(seatId);
    save();
    deps.log?.(`Stopped ${seatId}'s ${app.repo.id} app panes.`);
  };
  /** Worktree removal must not claim success while a pane can still write into it. */
  const closeForWorktreeRemoval = async (seatId: string) => {
    const app = running.get(seatId);
    if (!app) return;
    const outcomes = await Promise.allSettled(
      app.apps.map((entry) => deps.cmux.closePane(app.workspace, entry.pane)),
    );
    const failed = outcomes.flatMap((outcome, index) =>
      outcome.status === "rejected" ? [app.apps[index]] : [],
    );
    if (failed.length > 0) {
      app.apps = failed;
      save();
      const error = outcomes.find((outcome) => outcome.status === "rejected");
      throw error?.status === "rejected" ? error.reason : new Error("Could not close app panes.");
    }
    await clearStatuses(app.workspace);
    running.delete(seatId);
    reservedPorts.delete(seatId);
    save();
    deps.log?.(`Stopped ${seatId}'s ${app.repo.id} app panes.`);
  };
  const startNow = async (seatId: string, restartedAt?: number) => {
    const seat = seatOf(seatId);
    if (!seat) throw new CrewAppError("No live cmux workspace for this seat.");
    const workspace = await seatWorkspace(deps.cmux, seat.workspace);
    if (!workspace) throw new CrewAppError("No live cmux workspace for this seat.");
    const repo = repoOf(seat.repoId);
    if (!repo || repo.commands.length === 0)
      throw new CrewAppError("This seat's repository has no app commands.");
    checkJobs(repo);
    stopped.delete(seatId);
    if (running.has(seatId)) await close(seatId);
    const startPort = portStart(seat.id);
    const backendPort = startPort + BACKEND_OFFSET;
    // names this start's install marker: a marker an earlier start left never lets a pane run early
    const startId = `${now().toString(36)}-${(startCount++).toString(36)}`;
    const apps: { pane: string; url: string; answers: boolean | null }[] = [];
    starting.set(seatId, { runId: seat.runId, workspace, worktree: seat.worktree, apps });
    // panes and both statuses are one start: any failure undoes all of it
    try {
      for (const [index, entry] of repo.commands.entries()) {
        const port = startPort + index;
        const pane = await deps.cmux.newPane(
          workspace,
          seat.worktree,
          appCommand(repo.id, entry.command, port, backendPort, deps.pnpmStoreDir, startId),
        );
        apps.push({ pane, url: renderAppPorts(entry.url, port, backendPort), answers: null });
      }
      await deps.cmux.setStatus(workspace, SESSION_APP_STATUS_KEY, apps[0]?.url ?? "");
      await deps.cmux.setStatus(workspace, SESSION_APP_HEALTH_STATUS_KEY, appStatus(apps));
    } catch (error) {
      // a half-started app holds no panes, no statuses and no ports; the next tick tries again
      await Promise.all(
        apps.map((entry) => deps.cmux.closePane(workspace, entry.pane).catch(() => {})),
      );
      await clearStatuses(workspace);
      reservedPorts.delete(seatId);
      starting.delete(seatId);
      save();
      throw error;
    }
    running.set(seatId, {
      runId: seat.runId,
      workspace,
      worktree: seat.worktree,
      repo,
      portStart: startPort,
      apps,
      restartedAt,
    });
    starting.delete(seatId);
    save();
    deps.log?.(`Started ${seatId}'s ${repo.id} app panes.`);
  };
  /** One start at a time per seat: a second caller (a tick, a manual start) shares the first's result. */
  const startsInFlight = new Map<string, Promise<void>>();
  /** When a restart's start failed, by seat: the retry keeps that restart's five-minute window. */
  const failedRestarts = new Map<string, number>();
  const start = (seatId: string, restartedAt?: number): Promise<void> => {
    const inFlight = startsInFlight.get(seatId);
    if (inFlight) return inFlight;
    const next = startNow(seatId, restartedAt).finally(() => startsInFlight.delete(seatId));
    startsInFlight.set(seatId, next);
    return next;
  };
  const stop = async (seatId: string) => {
    await close(seatId);
    const seat = seatOf(seatId);
    if (seat) stopped.set(seatId, seat.runId);
    save();
  };
  return {
    start: (seatId) => start(seatId),
    async restart(seatId) {
      await close(seatId);
      await start(seatId);
    },
    stop,
    async stopWorktree(worktree) {
      const outcomes = await Promise.allSettled(
        [...running]
          .filter(([, app]) => app.worktree === worktree)
          .map(([seatId]) => closeForWorktreeRemoval(seatId)),
      );
      const error = outcomes.find((outcome) => outcome.status === "rejected");
      if (error?.status === "rejected") throw error.reason;
    },
    async status(seatId) {
      const app = running.get(seatId);
      if (!app) return "No app panes are running for this seat.";
      return (
        await Promise.all(
          app.apps.map(
            async (entry, index) =>
              `App ${index + 1} (${entry.url}):\n${await deps.cmux.readPane(entry.pane, 40)}`,
          ),
        )
      ).join("\n\n");
    },
    async tick() {
      // an app belongs to the run that started it: a seat's next run, or a new worktree, gets its own
      for (const [seatId, app] of running) {
        const seat = seatOf(seatId);
        if (!seat || seat.worktree !== app.worktree) await close(seatId);
        else if (app.runId === undefined) app.runId = seat.runId;
        else if (app.runId !== seat.runId) await close(seatId);
      }
      // a stop lasts for the seat's run: its next run starts its app again
      for (const [seatId, runId] of stopped)
        if (seatOf(seatId)?.runId !== runId) stopped.delete(seatId);
      // one seat's app that cannot start never holds up another's
      // a seat's next run or worktree is a new workspace: its failures are news again
      const runOf = (seatId: string) => {
        const seat = seatOf(seatId);
        return seat ? `${seat.runId}\0${seat.worktree}` : null;
      };
      for (const [seatId, logged] of startFailures)
        if (runOf(seatId) !== logged.run) startFailures.delete(seatId);
      const tryStart = (seatId: string, restartedAt?: number) =>
        start(seatId, restartedAt)
          .then(() => {
            failedRestarts.delete(seatId);
          })
          .catch((error) => {
            // a restart that failed to start keeps its time: the next start is still inside the window
            if (restartedAt !== undefined) failedRestarts.set(seatId, restartedAt);
            const said = `Could not start ${seatId}'s app panes: ${String(error)}`;
            const run = runOf(seatId) ?? "";
            const logged = startFailures.get(seatId) ?? { run, causes: new Set<string>() };
            if (!logged.causes.has(said)) deps.log?.(said);
            logged.causes.add(said);
            startFailures.set(seatId, logged);
          });
      for (const seat of deps.seats()) {
        // a repository with no app commands has nothing to start
        if (!repoOf(seat.repoId)?.commands.length) continue;
        if (!running.has(seat.id) && !stopped.has(seat.id))
          await tryStart(seat.id, failedRestarts.get(seat.id));
      }
      // a snapshot: a restart adds a new entry, which waits for the next tick
      for (const [seatId, app] of [...running]) {
        if (running.get(seatId) !== app) continue;
        const answers = await Promise.all(
          app.apps.map((entry) => probe(entry.url).catch(() => false)),
        );
        app.apps.forEach((entry, index) => {
          entry.answers = answers[index] ?? false;
        });
        // the sidebar's health line is a courtesy: a failed write never stops the liveness check
        try {
          await deps.cmux.setStatus(
            app.workspace,
            SESSION_APP_HEALTH_STATUS_KEY,
            appStatus(app.apps),
          );
        } catch (error) {
          deps.log?.(`Could not write ${seatId}'s app health status: ${String(error)}`);
        }
        const alive = await Promise.all(
          app.apps.map((entry) =>
            deps.cmux
              .readPane(entry.pane, 1)
              .then(() => true)
              .catch(() => false),
          ),
        );
        if (alive.every(Boolean)) continue;
        // a dead pane's id may now name another pane (a terminal command's): close only the live ones
        app.apps = app.apps.filter((_, index) => alive[index]);
        // an app that dies again inside the window after its restart cannot run: leave it stopped
        if (app.restartedAt !== undefined && now() - app.restartedAt < APP_RESTART_MS) {
          deps.log?.(
            `Not restarting ${seatId}'s ${app.repo.id} app panes: an app stopped again right after a restart. Start them from the app page once it can run.`,
          );
          await stop(seatId);
          continue;
        }
        deps.log?.(`Restarting ${seatId}'s ${app.repo.id} app panes because an app stopped.`);
        // saved with the new panes, so a hub restart inside the window keeps the throttle
        await tryStart(seatId, now());
      }
    },
    view() {
      return deps.seats().flatMap((seat) => {
        const repo = repoOf(seat.repoId);
        if (!repo) return [];
        const app = running.get(seat.id);
        return [
          {
            id: seat.id,
            name: `${seat.id} · ${repo.id}`,
            repo: repo.id,
            seat: seat.id,
            running: app !== undefined,
            apps:
              app?.apps.map(({ url, answers }) => ({ url, answers })) ??
              repo.commands.map((entry, index) => ({
                url: renderAppPorts(
                  entry.url,
                  portOf(seat.id, index),
                  portOf(seat.id, BACKEND_OFFSET),
                ),
                answers: null,
              })),
          },
        ];
      });
    },
    layout() {
      return [...running, ...starting].map(([seatId, app]) => ({
        seatId,
        runId: app.runId,
        workspace: app.workspace,
        worktree: app.worktree,
        panes: app.apps.map((entry) => entry.pane),
        urls: app.apps.map((entry) => entry.url),
      }));
    },
  };
}
function appStatus(apps: { url: string; answers: boolean | null }[]) {
  return apps
    .map(
      ({ url, answers }) =>
        `${url} ${answers === true ? "answers" : answers === false ? "not answering" : "starting"}`,
    )
    .join(" · ");
}
