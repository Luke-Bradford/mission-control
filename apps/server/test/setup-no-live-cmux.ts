import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The floor under every server test file: whatever terminal runs it, a test can't reach the
// operator's live cmux or browser. The inherited CMUX_* variables go, the cmux socket points at a
// path that doesn't exist, and `cmux` and `open` found on PATH exit non-zero and touch nothing.
// Tests that need a stand-in pass their own absolute path or env, so they are unaffected.
for (const key of Object.keys(process.env)) if (key.startsWith("CMUX_")) delete process.env[key];

const bin = mkdtempSync(join(tmpdir(), "mc-no-live-"));
for (const name of ["cmux", "open"]) {
  const file = join(bin, name);
  writeFileSync(file, "#!/bin/sh\nexit 1\n");
  chmodSync(file, 0o755);
}
process.env.CMUX_SOCKET_PATH = join(bin, "no-such-cmux.sock");
process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
