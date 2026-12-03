import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The operator token's file in the hub's data dir, which every seat's sandbox denies reads of. */
export const OPERATOR_TOKEN_FILE = "operator-token";
/** The controller's own token file, beside the operator's. Its messages are recorded as the controller's. */
export const CONTROLLER_TOKEN_FILE = "controller-token";
/** When the operator's sign-in lapses, beside the token file. Deleting either file signs out everywhere. */
export const OPERATOR_SESSION_FILE = "operator-session";
/** A sign-in lasts a week, renewed at every hub start. */
export const OPERATOR_SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const BOOTSTRAP_REFUSED = "the operator token is for the HUD page only";

export function newOperatorToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Overwrites the token file (0600) and returns its path. */
export function writeOperatorToken(dataDir: string, token: string): string {
  const path = join(dataDir, OPERATOR_TOKEN_FILE);
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600); // tighten a file an earlier boot left behind, too
  return path;
}

/**
 * The operator's token for this boot. A restart keeps a well-formed token whose sign-in has not
 * lapsed (so open tabs stay signed in and the hub opens no new one); otherwise it mints a new one.
 * `reused` is false exactly when no valid sign-in existed.
 */
export function operatorTokenForBoot(
  dataDir: string,
  now: number,
): { token: string; reused: boolean } {
  const sessionPath = join(dataDir, OPERATOR_SESSION_FILE);
  let token: string | undefined;
  try {
    const held = readFileSync(join(dataDir, OPERATOR_TOKEN_FILE), "utf8").trim();
    const { expiresAt } = JSON.parse(readFileSync(sessionPath, "utf8")) as { expiresAt?: unknown };
    if (/^[A-Za-z0-9_-]{43}$/.test(held) && typeof expiresAt === "number" && expiresAt > now)
      token = held;
  } catch {
    // The first start, or a file that cannot be read: sign in again.
  }
  const reused = token !== undefined;
  const fresh = token ?? newOperatorToken();
  writeOperatorToken(dataDir, fresh);
  writeFileSync(sessionPath, JSON.stringify({ expiresAt: now + OPERATOR_SESSION_MS }), {
    mode: 0o600,
  });
  chmodSync(sessionPath, 0o600);
  return { token: fresh, reused };
}

/** Overwrites the controller token file (0600) and returns its path. */
export function writeControllerToken(dataDir: string, token: string): string {
  const path = join(dataDir, CONTROLLER_TOKEN_FILE);
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/** The controller keeps this credential across hub restarts, unlike the HUD's per-boot token. */
export function controllerTokenForBoot(dataDir: string): string {
  try {
    const path = join(dataDir, CONTROLLER_TOKEN_FILE);
    const token = readFileSync(path, "utf8").trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(token)) {
      chmodSync(path, 0o600);
      return token;
    }
  } catch {
    // The first hub start has no controller credential yet.
  }
  const token = newOperatorToken();
  writeControllerToken(dataDir, token);
  return token;
}

export function operatorTokenMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
