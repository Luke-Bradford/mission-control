import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { CMUX_COMMAND, createCmux } from "../src/runtime/cmux.ts";
import { mayOpenBrowser, OPEN_STUBBED_ENV, refusedCmuxCall } from "../src/runtime/test-floor.ts";

// The floor in runtime/test-floor.ts: with no stand-in, nothing a test runs reaches the operator's
// live cmux or browser.

it("the real cmux client refuses to list, make or activate anything", async () => {
  const cmux = createCmux([CMUX_COMMAND]);
  await expect(cmux.workspaces()).rejects.toThrow(/refused/);
  await expect(cmux.newWorkspace({ name: "leak", cwd: "/var/empty" } as never)).rejects.toThrow(
    /refused/,
  );
  await expect(cmux.focus("11111111-1111-4111-8111-111111111111")).rejects.toThrow();
  expect(cmux.events("/var/empty/none", () => {}).stop).toBeTypeOf("function");
});

it("a stand-in cmux command is not refused", () => {
  expect(refusedCmuxCall("/usr/bin/true", ["list-workspaces"])).toBe(false);
  expect(refusedCmuxCall(CMUX_COMMAND, ["list-workspaces"])).toBe(true);
  expect(refusedCmuxCall("/usr/bin/env", ["-i", "/usr/bin/open", "-a", "cmux"])).toBe(true);
});

it("the hub opens no browser tab unless the test stubbed open", () => {
  vi.stubEnv(OPEN_STUBBED_ENV, "");
  expect(mayOpenBrowser()).toBe(false);
  vi.stubEnv(OPEN_STUBBED_ENV, "1");
  expect(mayOpenBrowser()).toBe(true);
  vi.unstubAllEnvs();
});

it("VITEST reaches child processes, so a spawned hub keeps the floor", async () => {
  const seen = await new Promise<string>((resolve) =>
    execFile(
      process.execPath,
      ["-e", "process.stdout.write(process.env.VITEST ?? '')"],
      (_e, out) => resolve(out),
    ),
  );
  expect(seen).not.toBe("");
});

it("the setup file strips CMUX_*, aims the socket nowhere and puts failing cmux and open first", async () => {
  expect(Object.keys(process.env).filter((k) => k.startsWith("CMUX_"))).toEqual([
    "CMUX_SOCKET_PATH",
  ]);
  expect(existsSync(process.env.CMUX_SOCKET_PATH ?? "")).toBe(false);
  for (const name of ["cmux", "open"]) {
    const code = await new Promise<number | null>((resolve) =>
      execFile(name, ["-a", "cmux"], (e) =>
        resolve(e === null ? 0 : typeof e.code === "number" ? e.code : -1),
      ),
    );
    expect(code).toBe(1);
  }
});
