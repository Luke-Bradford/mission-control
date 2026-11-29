import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { patchCmuxState, STATE_LOCK_WAIT_MS } from "./fake-cmux-lock.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-cmux.mjs", import.meta.url));
// the wait for a live owner runs out first, then the call fails
const OUTWAITS = STATE_LOCK_WAIT_MS + 10_000;

/** A pid no process has any more: a child that has already exited. */
const deadPid = () => {
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  if (!pid) throw new Error("no child pid");
  return pid;
};

let dir: string;
let file: string;
const state = () => JSON.parse(readFileSync(file, "utf8")) as { n: number; calls?: unknown[] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-cmux-lock-"));
  file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify({ n: 0 }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the fake cmux's state lock (#2302)", () => {
  it(
    "a lock held by a live process stops a test's patch, and the state is left as it was",
    () => {
      // this test's own process is alive and named as the owner
      writeFileSync(`${file}.lock`, String(process.pid));
      expect(() =>
        patchCmuxState<{ n: number }>(file, (s) => {
          s.n = 1;
        }),
      ).toThrow(/still locked by process/);
      expect(state().n).toBe(0);
      expect(readFileSync(`${file}.lock`, "utf8")).toBe(String(process.pid));
    },
    OUTWAITS,
  );

  it(
    "a lock held by a live process makes a fake cmux call fail without writing",
    () => {
      writeFileSync(`${file}.lock`, String(process.pid));
      const r = spawnSync(
        process.execPath,
        [FAKE, "--state", file, "send", "--workspace", "w", "hi"],
        {
          encoding: "utf8",
        },
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/still locked by process/);
      expect(state()).toEqual({ n: 0 });
      expect(readFileSync(`${file}.lock`, "utf8")).toBe(String(process.pid));
    },
    OUTWAITS,
  );

  it("a lock left by a dead process is taken over, and the patch is made", () => {
    writeFileSync(`${file}.lock`, String(deadPid()));
    patchCmuxState<{ n: number }>(file, (s) => {
      s.n = 1;
    });
    expect(state().n).toBe(1);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("a lock left by a dead process is taken over by a fake cmux call", () => {
    writeFileSync(`${file}.lock`, String(deadPid()));
    const r = spawnSync(
      process.execPath,
      [FAKE, "--state", file, "select-workspace", "--workspace", "w"],
      {
        encoding: "utf8",
      },
    );
    expect(r.stderr).not.toMatch(/locked/);
    expect(state().calls).toHaveLength(1);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});
