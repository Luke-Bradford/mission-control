/**
 * A seat's sandbox denies `ps`, so the cmux session cases that read a process's start time cannot
 * pass there and must be skipped (#2602). This runs them as a seat does, with a `ps` that refuses,
 * and takes the verdict `pnpm -s test:related` would.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SEAT_SANDBOX_ENV } from "@mc/core";
import { expect, it } from "vitest";
import { readVitestReportTotals, vitestVerdict } from "../src/ci-vitest.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
// the one block of that file whose cases stop or signal a Claude process
const BLOCK = "with no cmux record of the session";
const NESTED_RUN_MS = 300_000;

it(
  "the cmux session cases pass the related-tests check where `ps` is denied",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-no-ps-"));
    try {
      writeFileSync(join(dir, "ps"), "#!/bin/sh\nexit 126\n", { mode: 0o755 });
      const report = join(dir, "report.json");
      const env: NodeJS.ProcessEnv = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
        ),
        [SEAT_SANDBOX_ENV]: "1",
        PATH: `${dir}${delimiter}${process.env.PATH}`,
      };
      let output = "";
      const status = await new Promise<number>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            join(ROOT, "node_modules/vitest/vitest.mjs"),
            "run",
            "apps/server/test/cmux-session.test.ts",
            `--testNamePattern=${BLOCK}`,
            "--reporter=dot",
            "--reporter=json",
            `--outputFile.json=${report}`,
          ],
          { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], timeout: NESTED_RUN_MS },
        );
        for (const stream of [child.stdout, child.stderr])
          stream.on("data", (chunk) => {
            output += chunk;
          });
        child.once("error", reject);
        child.once("close", (code) => resolve(code ?? 1));
      });

      expect(vitestVerdict(status, readVitestReportTotals(report), output), output).toBe(0);
      expect(output).toContain('sandbox-gaps: skipping tests that need "ps"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  NESTED_RUN_MS,
);
