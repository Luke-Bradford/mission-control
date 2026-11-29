// A test's change to the fake cmux's state file (fixtures/fake-cmux.mjs), made under the lock the
// fake's own changing calls hold, so neither writes back over the other (#2302).
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** Reads the state file, applies `fn` and writes it back whole, holding `<file>.lock` throughout. */
export function patchCmuxState<S>(file: string, fn: (s: S) => void): void {
  const lock = `${file}.lock`;
  let held = false;
  // given up after 5 s, as the fake does, so a crashed call never stops the test
  for (const t0 = Date.now(); !held && Date.now() - t0 < 5000; ) {
    try {
      closeSync(openSync(lock, "wx"));
      held = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as S;
    fn(s);
    // whole, then renamed: the fake never reads it half written
    writeFileSync(`${file}.t`, JSON.stringify(s));
    renameSync(`${file}.t`, file);
  } finally {
    if (held) rmSync(lock, { force: true });
  }
}
