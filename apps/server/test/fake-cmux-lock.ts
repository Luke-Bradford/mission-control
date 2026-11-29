// One lock for the fake cmux's state file, shared by fixtures/fake-cmux.mjs (each of its calls is a
// process that reads the whole file and writes it back) and by the tests that change the file.
// Real cmux is one server and never loses a change; without the lock a `send` racing
// `close-workspace` wrote back the closed workspace (#2302). Nothing reads-to-write the state
// without holding it: a live owner is waited for, then the caller fails; only a lock whose owner's
// pid is dead (a call killed mid-change) is taken over. Plain TypeScript only: node runs the fake.
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

/** How long a caller waits for a live owner before it fails. */
export const STATE_LOCK_WAIT_MS = 5000;

const lockOf = (file: string) => `${file}.lock`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists under another user
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid a lock file names, or null if it cannot be read (gone, or not a pid). */
function ownerOf(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Takes the lock for this process, or throws: after STATE_LOCK_WAIT_MS while a live process holds
 * it, or at once when the lock cannot be made (the test's folder is gone, say).
 */
export function lockCmuxState(file: string): void {
  const lock = lockOf(file);
  // written whole, then linked into place: a lock never exists without its owner's pid
  const mine = `${lock}.${process.pid}`;
  writeFileSync(mine, String(process.pid));
  try {
    for (const t0 = Date.now(); ; ) {
      try {
        linkSync(mine, lock);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const owner = ownerOf(lock);
      if (owner !== null && !alive(owner)) {
        reclaim(lock, owner);
        continue;
      }
      if (Date.now() - t0 >= STATE_LOCK_WAIT_MS)
        throw new Error(`fake cmux state ${file} is still locked by process ${owner}`);
      pause(5);
    }
  } finally {
    unlinkSync(mine);
  }
}

/**
 * Removes a lock whose owner `dead` has exited. It is moved aside first (one atomic step) and its
 * pid read again: if a live caller took the lock in between, that lock goes back, or this throws.
 */
function reclaim(lock: string, dead: number): void {
  const aside = `${lock}.stale.${process.pid}`;
  try {
    renameSync(lock, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // another caller reclaimed it
    throw e;
  }
  if (ownerOf(aside) !== dead) {
    try {
      linkSync(aside, lock);
    } catch {
      unlinkSync(aside);
      throw new Error(`fake cmux state lock ${lock} changed owner while being reclaimed`);
    }
  }
  unlinkSync(aside);
}

/** Lets the lock go, if this process holds it. */
export function unlockCmuxState(file: string): void {
  const lock = lockOf(file);
  if (ownerOf(lock) === process.pid) unlinkSync(lock);
}

/** Reads the state file, applies `fn` and writes it back whole, holding the lock throughout. */
export function patchCmuxState<S>(file: string, fn: (s: S) => void): void {
  lockCmuxState(file);
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as S;
    fn(s);
    // whole, then renamed: the fake never reads it half written
    writeFileSync(`${file}.t`, JSON.stringify(s));
    renameSync(`${file}.t`, file);
  } finally {
    unlockCmuxState(file);
  }
}
