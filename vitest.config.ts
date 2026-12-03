import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// The server suites that spawn real keeper and fake-CLI process trees. Run side by side on a
// small CI shard (2 vCPU when #810 was fixed; the CI log now prints the current size), their cleanup waits timed out (#810: 16 of 28 failed runs, 27–28 Oct), so they
// run in their own project, one file at a time.
const PROCESS_SUITES = [
  "apps/server/test/supervisor-*.test.ts",
  "apps/server/test/startup.test.ts",
  "apps/server/test/codex-safety.test.ts",
  "apps/server/test/codex-session.test.ts",
  "apps/server/test/keeper.test.ts",
  "apps/server/test/keeper-process.test.ts",
  "apps/server/test/runtime-session.test.ts",
];

// Every server test file first runs this: no live cmux or browser reachable from a test (#2468).
const SERVER_SETUP = ["apps/server/test/setup-no-live-cmux.ts"];

// CI workers: the smaller of 2 and cores - 1 (Vitest's default), never below 1.
const CI_WORKERS = Math.max(1, Math.min(2, availableParallelism() - 1));
// Logged so the CI log shows the real runner size (#1468): on 2 CPUs the cap equals the default.
if (process.env.CI) console.log(`vitest: ${availableParallelism()} CPUs, maxWorkers ${CI_WORKERS}`);

// Per-project environments: node for the server and core, jsdom for the web app (its own config).
export default defineConfig({
  test: {
    passWithNoTests: true,
    // Several crew seats and the observed loops share one 10-core Mac: unbounded workers (about
    // nine per run) drove its load past 18. Off CI, a run uses at most 3 workers; CI keeps the default.
    //
    // On CI a `server` shard failed with `[vitest-worker]: Timeout calling "onTaskUpdate"` after every
    // test passed (#1468): a loaded runner left a worker's call to the main process unanswered for
    // 60 s. Vitest 3.2.7 hardcodes that 60 s (no setting), so CI caps workers at 2 instead, which
    // leaves the main process CPU to answer. The cap never raises the default (cores - 1), so on a
    // 2-CPU runner (1 worker already) it changes nothing; the CI log line above shows which size ran.
    // Not `dangerouslyIgnoreUnhandledErrors`: a real unhandled error must still fail the job.
    maxWorkers: process.env.CI ? CI_WORKERS : 3,
    projects: [
      {
        test: {
          name: "server",
          environment: "node",
          include: ["apps/server/test/**/*.test.ts"],
          exclude: PROCESS_SUITES,
          setupFiles: SERVER_SETUP,
          // A loaded CI shard ran tests that take 0.1–0.5 s here past vitest's 5 s default (24 Oct).
          testTimeout: 15_000,
        },
      },
      {
        test: {
          name: "server-process",
          environment: "node",
          include: PROCESS_SUITES,
          setupFiles: SERVER_SETUP,
          testTimeout: 15_000,
          // one fork runs the files in turn (a project can't set fileParallelism)
          poolOptions: { forks: { singleFork: true } },
        },
      },
      {
        test: {
          name: "core",
          environment: "node",
          include: ["packages/**/test/**/*.test.ts"],
          // Tests that start processes can pass vitest's 5 s default on a loaded CI runner.
          testTimeout: 15_000,
        },
      },
      "apps/web",
    ],
  },
});
