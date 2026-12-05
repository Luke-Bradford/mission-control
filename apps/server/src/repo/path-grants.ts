import { approvedGrantPaths } from "@mc/core";
import { parseJson, rethrowJson } from "../json.ts";
import type { Store } from "../store.ts";

const RUN_GRANT_KEY = (runId: string): string => `run-path-grant:${runId}`;

/** Files outside the seat's area that FLIGHT approved for this run alone; empty for every other run. */
export function runPathGrants(store: Pick<Store, "getSetting">, runId: string): string[] {
  const raw = store.getSetting(RUN_GRANT_KEY(runId));
  if (raw === null) return [];
  try {
    const parsed: unknown = parseJson<unknown>(raw, undefined, rethrowJson);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** Fixes the run's grant at its start; a ticket edited later does not change it. */
export function setRunPathGrants(
  store: Pick<Store, "setSetting">,
  runId: string,
  paths: readonly string[],
): void {
  if (paths.length > 0) store.setSetting(RUN_GRANT_KEY(runId), JSON.stringify(paths));
}

/** Grant decisions up to this id predate the one-shot rule; the store seals them at its first open. */
const SEALED_KEY = "grant-claims-since";
const CLAIM_KEY = (decisionId: number): string => `grant-claimed:${decisionId}`;

/** Grant decisions for `ref` that no run has used yet; a decision approves one start. */
function unclaimedGrants(store: Pick<Store, "flightDecisionsAbout" | "getSetting">, ref: string) {
  return store
    .flightDecisionsAbout("grant", ref)
    .filter(
      (d) =>
        d.id > Number(store.getSetting(SEALED_KEY) ?? 0) &&
        store.getSetting(CLAIM_KEY(d.id)) === null,
    );
}

/** The paths FLIGHT's grant decisions for `ref` have approved and no run has used yet. */
export function approvedPaths(
  store: Pick<Store, "flightDecisionsAbout" | "getSetting">,
  ref: string,
): string[] {
  return unclaimedGrants(store, ref).flatMap((d) => approvedGrantPaths(ref, d.decision));
}

/** Binds the unused decisions that approved any of `paths` to `runId`; the decisions stay logged for audit. */
export function claimApprovals(
  store: Pick<Store, "flightDecisionsAbout" | "getSetting" | "setSetting">,
  ref: string,
  paths: readonly string[],
  runId: string,
): void {
  for (const d of unclaimedGrants(store, ref))
    if (approvedGrantPaths(ref, d.decision).some((p) => paths.includes(p)))
      store.setSetting(CLAIM_KEY(d.id), runId);
}
