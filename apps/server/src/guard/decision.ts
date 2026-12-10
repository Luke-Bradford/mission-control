/** The guard reads repo powers and tool restrictions here, on every call. */

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  type CrewMode,
  DETACHED_HEAD,
  type GuardEvent,
  type GuardVerdict,
  guardDecision,
  MC_SUPERUSER_TOOLS,
  type McToolName,
} from "@mc/core";
import { type CcConfig, flightPowersOf } from "../config.ts";
import { mcSection } from "../engine/rules.ts";
import { GIT_TIMEOUT_MS, gitEnv } from "../repo/files.ts";
import { codexReadAllowed, realPathOrParent } from "../runtime/codex-floor.ts";

export function crewGuardDecision(
  config: CcConfig,
  repoId: string,
  mode: CrewMode,
  event: GuardEvent,
  superuserTools: readonly McToolName[] = MC_SUPERUSER_TOOLS,
  mcTools: readonly string[] = [],
  worktree?: string,
  commandCwd?: string,
  fullAccess = false,
): GuardVerdict {
  return guardDecision(
    event,
    {
      mode,
      fullAccess,
      flightFilePath: (path) =>
        realPathOrParent(resolve(commandCwd ?? worktree ?? ".", path)) ?? path,
      flightGitAlias: (name, directories, global) => {
        try {
          let cwd = commandCwd ?? worktree;
          if (!cwd) return null;
          for (const directory of directories) cwd = resolve(cwd, directory);
          return (
            execFileSync("git", [...global, "config", "--get", `alias.${name}`], {
              cwd,
              encoding: "utf8",
              timeout: GIT_TIMEOUT_MS,
              env: gitEnv(process.env),
            }).trim() || null
          );
        } catch {
          return null;
        }
      },
      flightGitBranch: (directories, global) => {
        try {
          let cwd = commandCwd ?? worktree;
          if (!cwd) return null;
          for (const directory of directories) cwd = resolve(cwd, directory);
          return execFileSync("git", [...global, "symbolic-ref", "--quiet", "--short", "HEAD"], {
            cwd,
            encoding: "utf8",
            timeout: GIT_TIMEOUT_MS,
            env: gitEnv(process.env),
          }).trim();
        } catch (e) {
          // `symbolic-ref --quiet` exits 1 on a detached HEAD: a readable checkout whose commits
          // move no branch (FLIGHT merges main into a PR branch from one). Anything else is unreadable.
          return (e as { status?: unknown }).status === 1 ? DETACHED_HEAD : null;
        }
      },
      flightFileAllowed: ({ tool, input }) => {
        try {
          const path = resolve(commandCwd ?? worktree ?? ".", input.file_path ?? "");
          const before = readFileSync(path, "utf8");
          let after: string;
          if (tool === "Write" && input.content !== undefined) after = input.content;
          else if (
            tool === "Edit" &&
            input.old_string &&
            input.new_string !== undefined &&
            before.includes(input.old_string)
          )
            after = input.replace_all
              ? before.replaceAll(input.old_string, input.new_string)
              : before.replace(input.old_string, input.new_string);
          else return false;
          return mcSection(before) === mcSection(after);
        } catch {
          return false;
        }
      },
      gitDirectoryAllowed:
        worktree === undefined
          ? undefined
          : (directories) => {
              try {
                const identity = (cwd: string) =>
                  execFileSync("git", ["rev-parse", "--absolute-git-dir", "--git-common-dir"], {
                    cwd,
                    encoding: "utf8",
                    timeout: GIT_TIMEOUT_MS,
                    env: {
                      ...gitEnv(process.env),
                      GIT_CONFIG_NOSYSTEM: "1",
                      GIT_CONFIG_GLOBAL: "/dev/null",
                    },
                  })
                    .trim()
                    .split("\n")
                    .map((path) => realpathSync(resolve(cwd, path)))
                    .join("\n");
                let cwd = commandCwd ?? worktree;
                if (!codexReadAllowed(cwd, worktree)) return false;
                cwd = realpathSync.native(cwd);
                for (const directory of directories) {
                  cwd = realpathSync.native(
                    isAbsolute(directory) ? directory : `${cwd}/${directory}`,
                  );
                }
                return identity(cwd) === identity(worktree);
              } catch {
                return false;
              }
            },
      gitPathAllowed:
        worktree === undefined
          ? undefined
          : (path, directories) => {
              let cwd = commandCwd ?? worktree;
              for (const directory of directories) {
                const real = realPathOrParent(
                  isAbsolute(directory) ? directory : `${cwd}/${directory}`,
                );
                if (real === null || !codexReadAllowed(real, worktree)) return false;
                cwd = real;
              }
              return codexReadAllowed(isAbsolute(path) ? path : `${cwd}/${path}`, worktree);
            },
      gitCdStays:
        worktree === undefined
          ? undefined
          : (path) => {
              // `..` is refused: the shell follows it by name, `realpath` through symlinks.
              if (path !== "." && (!isAbsolute(path) || path.split("/").includes("..")))
                return false;
              try {
                const cwd = commandCwd ?? worktree;
                return realpathSync.native(resolve(cwd, path)) === realpathSync.native(cwd);
              } catch {
                return false;
              }
            },
      mcTools,
      repo: "dev",
      flightPowers: flightPowersOf(config, repoId),
      fullSuite: config.repos.find((r) => r.id === repoId)?.fullSuite ?? [],
    },
    superuserTools,
  );
}
