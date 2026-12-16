import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const made: string[] = [];

/**
 * A fresh directory under the OS temp dir, kept until `removeTempDirs` runs. A spec handing it to
 * Electron or the core removes it only once that process has exited, so every spec that calls
 * this registers `test.afterAll(removeTempDirs)` at file level, after its apps are closed.
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/**
 * Removes every directory `tempDir` made. A profile Windows has not yet released is retried, and
 * one that still will not go is reported on stderr rather than thrown, so teardown never turns a
 * test's own result into a cleanup failure.
 */
export function removeTempDirs(): void {
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      process.stderr.write(`removeTempDirs: could not remove ${dir}: ${String(error)}\n`);
    }
  }
}
