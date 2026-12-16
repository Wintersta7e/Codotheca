import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

/**
 * A fresh directory under the OS temp dir, removed when the calling test finishes, pass or fail.
 * Call it inside a test. A removal that fails (a Windows handle still closing) is reported on
 * stderr and never thrown, so it cannot replace the test's own verdict.
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      process.stderr.write(`tempDir: could not remove ${dir}: ${String(error)}\n`);
    }
  });
  return dir;
}
