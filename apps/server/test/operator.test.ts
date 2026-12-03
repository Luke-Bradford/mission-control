import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CREW_MODES, crewSandboxSettings } from "@mc/core";
import { describe, expect, it } from "vitest";
import {
  CONTROLLER_TOKEN_FILE,
  controllerTokenForBoot,
  newOperatorToken,
  OPERATOR_SESSION_FILE,
  OPERATOR_SESSION_MS,
  OPERATOR_TOKEN_FILE,
  operatorTokenForBoot,
  operatorTokenMatches,
  writeOperatorToken,
} from "../src/operator.ts";

describe("operator token", () => {
  it("keeps the controller token across hub boots", () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "mc-controller-")));
    const first = controllerTokenForBoot(dataDir);
    const second = controllerTokenForBoot(dataDir);

    expect(second).toBe(first);
    expect(readFileSync(join(dataDir, CONTROLLER_TOKEN_FILE), "utf8").trim()).toBe(first);
    expect(statSync(join(dataDir, CONTROLLER_TOKEN_FILE)).mode & 0o777).toBe(0o600);
  });

  it("writes the token where every seat's sandbox denies reads", () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "mc-op-")));
    const path = writeOperatorToken(dataDir, "tok-1");
    expect(path).toBe(join(dataDir, OPERATOR_TOKEN_FILE));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8").trim()).toBe("tok-1");
    const input = {
      cwd: "/w/seat",
      gitCommonDir: "/w/clone/.git",
      worktreeGitDir: "/w/clone/.git/worktrees/seat",
      home: "/home/you",
      dataDir,
      denyRead: [],
      pnpmStoreDir: "/w/crew/.mc-pnpm-store/shared",
    };
    for (const mode of CREW_MODES) {
      const text = crewSandboxSettings(input, mode, { command: "/hub/hook", timeoutS: 10 });
      const sandbox = JSON.parse(text).sandbox;
      const denied = (sandbox.filesystem.denyRead as string[]).some((p) =>
        path.startsWith(`${p}/`),
      );
      expect(denied, mode).toBe(true);
      expect(sandbox.network.allowedDomains).toEqual(["*"]);
      expect(sandbox.network.deniedDomains).toContain("127.0.0.0/8");
      expect(text).not.toContain("tok-1");
    }
  });

  it("matches only the exact token", () => {
    expect(operatorTokenMatches("abc", "abc")).toBe(true);
    for (const given of ["abd", "ab", undefined, ["abc"]]) {
      expect(operatorTokenMatches("abc", given)).toBe(false);
    }
    const [a, b] = [newOperatorToken(), newOperatorToken()];
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  describe("operatorTokenForBoot", () => {
    const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "mc-op-boot-")));

    it("mints a token on the first boot and keeps it across restarts", () => {
      const dataDir = dir();
      const first = operatorTokenForBoot(dataDir, 1_000);
      expect(first.reused).toBe(false);
      const second = operatorTokenForBoot(dataDir, 2_000);
      expect(second).toEqual({ token: first.token, reused: true });
      for (const f of [OPERATOR_TOKEN_FILE, OPERATOR_SESSION_FILE])
        expect(statSync(join(dataDir, f)).mode & 0o777).toBe(0o600);
    });

    it("renews the expiry on each boot", () => {
      const dataDir = dir();
      const first = operatorTokenForBoot(dataDir, 0);
      const late = OPERATOR_SESSION_MS - 1;
      expect(operatorTokenForBoot(dataDir, late).token).toBe(first.token);
      // would have expired without the renewal at `late`
      expect(operatorTokenForBoot(dataDir, late + OPERATOR_SESSION_MS - 1).reused).toBe(true);
    });

    it("rotates an expired sign-in", () => {
      const dataDir = dir();
      const first = operatorTokenForBoot(dataDir, 0);
      const next = operatorTokenForBoot(dataDir, OPERATOR_SESSION_MS);
      expect(next.reused).toBe(false);
      expect(next.token).not.toBe(first.token);
    });

    it("rotates when the token or the expiry file is missing or malformed", () => {
      const dataDir = dir();
      const first = operatorTokenForBoot(dataDir, 0);
      writeFileSync(join(dataDir, OPERATOR_SESSION_FILE), "not json");
      const a = operatorTokenForBoot(dataDir, 1);
      expect(a.reused).toBe(false);
      expect(a.token).not.toBe(first.token);
      writeOperatorToken(dataDir, "short");
      const b = operatorTokenForBoot(dataDir, 2);
      expect(b.reused).toBe(false);
      expect(b.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });
  });
});
