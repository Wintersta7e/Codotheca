import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { expect, test, type ElectronApplication, type Page } from '@playwright/test';

import { launchApp } from './launchApp.js';
import { FIXTURE_GIT_ENV, homeEnv } from './isolatedHome.js';

// Playwright transpiles specs to CommonJS, so `__dirname` is correct here and `import.meta` is not.
const appDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appDir, '..');

/**
 * GA20 end to end: a project whose folder is excluded draws no CONDITION panel on its page. The
 * core leaves an excluded project's band NULL and the page drops the panel on a NULL band; the
 * unit tests hold each half by the `projects.get` shape, and only a real core and a real page
 * hold the chain. `alpha` stays scanned in the same run, so a panel that never draws at all
 * cannot pass for one the exclusion removed.
 */
const coreBinary = path.join(
  repoRoot,
  'core',
  'target',
  'release',
  process.platform === 'win32' ? 'codotheca-core.exe' : 'codotheca-core',
);

const EMAIL = 'e2e@example.invalid';
const KEPT = 'alpha';
const EXCLUDED = 'beta';

function seedHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), 'codotheca-excluded-'));
  writeFileSync(
    path.join(home, '.gitconfig'),
    `[user]\n\tname = E2E\n\temail = ${EMAIL}\n`,
    'utf8',
  );
  const src = path.join(home, 'src');
  mkdirSync(src);
  for (const name of [KEPT, EXCLUDED]) {
    const dir = path.join(src, name);
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`, 'utf8');
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['add', '.'],
      ['commit', '-qm', 'seed'],
    ]) {
      execFileSync('git', ['-c', 'user.name=E2E', '-c', `user.email=${EMAIL}`, ...args], {
        cwd: dir,
        env: { ...process.env, ...FIXTURE_GIT_ENV },
        stdio: 'ignore',
      });
    }
  }
  return home;
}

function launch(home: string): Promise<ElectronApplication> {
  const userData = mkdtempSync(path.join(tmpdir(), 'codotheca-excluded-data-'));
  return launchApp({
    args: ['.', `--user-data-dir=${userData}`],
    cwd: appDir,
    env: { ...process.env, ...homeEnv(home), CODOTHECA_DATA_DIR: userData },
  });
}

/**
 * Opens a card's page with Shift-click — the card's `onOpen` — and waits for the page to finish
 * switching on: it enters squashed to a CRT line (`cp-crt-on`), and what it draws is read after.
 */
async function openPage(window: Page, name: string): Promise<void> {
  await window
    .locator('.cdt-card')
    .filter({ hasText: name })
    .click({ modifiers: ['Shift'] });
  await window.waitForSelector('[data-testid="cp-tabpanel"]', { timeout: 60_000 });
  await expect(window.locator('[data-testid="cp-page"] h1')).toContainText(name, {
    timeout: 60_000,
  });
  await window
    .locator('[data-testid="cp-page"]')
    .evaluate((page) =>
      Promise.all(page.getAnimations().map((a) => a.finished)).then(() => undefined),
    );
}

async function backToShelf(window: Page): Promise<void> {
  await window.keyboard.press('Escape');
  await expect(window.locator('[data-testid="cp-page"]')).toHaveCount(0, { timeout: 10_000 });
}

test('GA20 an excluded project opens a page with no condition panel while a kept one draws it', async () => {
  test.skip(
    !existsSync(coreBinary),
    'the release core binary is not built, so there is no core to scan with',
  );
  test.setTimeout(240_000);

  const home = seedHome();
  const app = await launch(home);
  try {
    const window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');

    await window.waitForSelector('.cdt-fr-view--roots', { timeout: 60_000 });
    await window.getByRole('button', { name: 'DIG', exact: true }).click();
    const goOn = window.getByRole('button', { name: 'GO ON', exact: true });
    await goOn.waitFor({ state: 'visible', timeout: 150_000 });
    await goOn.click();
    const notNow = window.getByRole('button', { name: 'NOT NOW', exact: true });
    await notNow.waitFor({ state: 'visible', timeout: 60_000 });
    await notNow.click();
    await expect(window.locator('.cdt-card')).toHaveCount(2, { timeout: 60_000 });

    // Before the exclusion both pages draw the panel: the absence below is the exclusion's.
    for (const name of [KEPT, EXCLUDED]) {
      await openPage(window, name);
      await expect(window.getByTestId('cp-condition')).toHaveCount(1, { timeout: 30_000 });
      await backToShelf(window);
    }

    // The product's own command over the real bridge, previewed then applied as a typed name
    // is (§56.6). Nothing here writes the index.
    const added = await window.evaluate(async (name) => {
      const bridge = (
        window as unknown as {
          codotheca: { request: (command: string, args: unknown) => Promise<unknown> };
        }
      ).codotheca;
      const preview = await bridge.request('exclusions.addName', { name, apply: false });
      const apply = await bridge.request('exclusions.addName', { name, apply: true });
      return { preview, apply };
    }, EXCLUDED);
    expect(added.preview).toMatchObject({
      ok: true,
      value: { applied: false, projectsLeaving: 1 },
    });
    expect(added.apply).toMatchObject({
      ok: true,
      value: { applied: true, refusedBecause: null, projectsLeaving: 1 },
    });

    // The excluded project leaves the bare shelf; `is:excluded` is the way back to it.
    await window.reload();
    await window.waitForLoadState('domcontentloaded');
    await expect(window.locator('.cdt-card')).toHaveCount(1, { timeout: 60_000 });
    await expect(window.locator('.cdt-card')).toContainText(KEPT);
    await window.locator('.cdt-shelf-field-input').fill('is:excluded');
    await expect(window.locator('.cdt-card')).toHaveCount(1, { timeout: 30_000 });
    await expect(window.locator('.cdt-card')).toContainText(EXCLUDED);

    await openPage(window, EXCLUDED);
    await expect(window.locator('[data-testid="cp-page"]')).toBeVisible();
    await expect(window.getByTestId('cp-condition')).toHaveCount(0);
    await backToShelf(window);

    // The control, in the same run and after the exclusion: the kept project still draws it.
    await window.locator('.cdt-shelf-field-input').fill('');
    await expect(window.locator('.cdt-card')).toHaveCount(1, { timeout: 30_000 });
    await openPage(window, KEPT);
    await expect(window.getByTestId('cp-condition')).toHaveCount(1, { timeout: 30_000 });
  } finally {
    await app.close();
  }
});
