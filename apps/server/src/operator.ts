import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The operator token's file in the hub's data dir, which every seat's sandbox denies reads of. */
export const OPERATOR_TOKEN_FILE = "operator-token";
/** The controller's own token file, beside the operator's. Its messages are recorded as the controller's. */
export const CONTROLLER_TOKEN_FILE = "controller-token";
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
