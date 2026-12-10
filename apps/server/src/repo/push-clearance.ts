import { parseJson, rethrowJson } from "../json.ts";
import type { Store } from "../store.ts";

// Why a push is held and not only the merge: a pushed workflow runs with the repo's token and secrets
// before any merge gate.
const KEY = (runId: string): string => `run-push-clearance:${runId}`;
const ASKED = (runId: string, sha: string): string => `run-push-asked:${runId}:${sha}`;

/** The heads FLIGHT cleared to push with `.github/**` changes (`clear_push`) for this run. */
export function clearedPushes(store: Pick<Store, "getSetting">, runId: string): string[] {
  const raw = store.getSetting(KEY(runId));
  if (raw === null) return [];
  try {
    const parsed: unknown = parseJson<unknown>(raw, undefined, rethrowJson);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** Clears one exact head; a later commit is a new head and waits again. */
export function clearPush(
  store: Pick<Store, "getSetting" | "setSetting">,
  runId: string,
  sha: string,
): void {
  const now = clearedPushes(store, runId);
  if (!now.includes(sha)) store.setSetting(KEY(runId), JSON.stringify([...now, sha]));
}

/** A held push is raised with FLIGHT again after this long without a clearance. */
export const PUSH_REASK_MS = 30 * 60 * 1000;

/** True the first time a head is asked about, then again once `PUSH_REASK_MS` passes without clearance. */
export function askDue(
  store: Pick<Store, "getSetting" | "setSetting">,
  runId: string,
  sha: string,
  at: number,
): boolean {
  const last = Number(store.getSetting(ASKED(runId, sha)));
  if (Number.isFinite(last) && last > 0 && at - last < PUSH_REASK_MS) return false;
  store.setSetting(ASKED(runId, sha), String(at));
  return true;
}
