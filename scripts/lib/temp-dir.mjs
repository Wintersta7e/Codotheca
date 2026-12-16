import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const made = [];

// Registered while the importing test file loads, so it hangs off that file's root and runs once
// its last test is done, pass or fail. `node --test` runs each file in its own process.
after(() => {
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      process.stderr.write(`tempDir: could not remove ${dir}: ${String(error)}\n`);
    }
  }
});

/** A fresh directory under the OS temp dir, removed after the importing file's tests. */
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
