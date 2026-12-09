import { parseJson, rethrowJson } from "../json.ts";
import type { Store } from "../store.ts";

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

/** True the first time it is asked for a head, so FLIGHT hears of a held push once. */
export function firstAsk(
  store: Pick<Store, "getSetting" | "setSetting">,
  runId: string,
  sha: string,
): boolean {
  if (store.getSetting(ASKED(runId, sha)) !== null) return false;
  store.setSetting(ASKED(runId, sha), "1");
  return true;
}
