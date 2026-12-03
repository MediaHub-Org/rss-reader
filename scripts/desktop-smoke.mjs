/**
 * Desktop storage smoke test.
 *
 * Launches the built Tauri executable with a throwaway APPDATA/LOCALAPPDATA and
 * a CDP port, then drives the native commands the UI uses: upsert, list, read
 * state, auto backup and staged restore. The real user library is never touched.
 *
 *   npx tauri build --bundles nsis
 *   npm run test:desktop
 *
 * Windows/WebView2 only; other platforms skip with a message.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const exe = path.resolve(
  process.env.RSS_READER_EXE ?? 'src-tauri/target/release/rss-reader.exe'
);
const port = Number(process.env.RSS_READER_CDP_PORT ?? 9333);
const results = [];

const check = (name, condition, detail = '') => {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

if (process.platform !== 'win32') {
  console.log('Desktop smoke test currently targets Windows/WebView2 only. Skipped.');
  process.exit(0);
}
if (!existsSync(exe)) {
  console.error(`Desktop binary not found: ${exe}`);
  console.error('Build it first with: npx tauri build --bundles nsis');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForPage() {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`);
      const targets = await response.json();
      const page = targets.find(
        (target) => target.type === 'page' && target.url.includes('tauri.localhost')
      );
      if (page) return page;
    } catch {
      /* the app is still starting */
    }
    await sleep(500);
  }
  throw new Error('The WebView2 debug page never appeared.');
}

function evaluate(page, expression) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        })
      );
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      socket.close();
      if (message.result?.exceptionDetails) {
        const detail =
          message.result.exceptionDetails.exception?.description ??
          message.result.exceptionDetails.text;
        reject(new Error(detail));
        return;
      }
      resolve(message.result?.result?.value);
    });
    socket.addEventListener('error', () => reject(new Error('CDP socket failed.')));
  });
}

const root = await mkdtemp(path.join(os.tmpdir(), 'rss-reader-desktop-'));
const roaming = path.join(root, 'Roaming');
const local = path.join(root, 'Local');
const appData = path.join(root, 'appdata');
const webview = path.join(root, 'webview');
await mkdir(roaming, { recursive: true });
await mkdir(local, { recursive: true });
await mkdir(appData, { recursive: true });
await mkdir(webview, { recursive: true });

const child = spawn(exe, [], {
  env: {
    ...process.env,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    RSS_READER_APP_DATA_DIR: appData,
    WEBVIEW2_USER_DATA_FOLDER: webview,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  },
  stdio: 'ignore',
});

try {
  const page = await waitForPage();
  let ready = false;
  for (let attempt = 0; attempt < 40 && !ready; attempt++) {
    try {
      const stats = await evaluate(
        page,
        `window.__TAURI_INTERNALS__?.invoke('store_stats')`
      );
      if (stats && typeof stats.articleCount === 'number') ready = true;
    } catch {
      await sleep(250);
    }
  }
  if (!ready) throw new Error('The native store never became ready.');

  const result = await evaluate(
    page,
    `(async () => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const out = {};
      out.empty = await invoke('store_stats');
      const article = {
        id: 'smoke-1', feedId: 'smoke', title: 'Café Smoke', summary: '',
        contentHtml: '<p>body</p>', publishedAt: Date.now(),
      };
      await invoke('store_upsert', { feedId: 'smoke', articles: [article], mode: 'replace' });
      out.list = await invoke('store_list', { query: { limit: 10 } });
      out.search = await invoke('store_list', {
        query: {
          query: 'cafe',
          search: { fullText: false, caseSensitive: false, regex: false },
          limit: 5,
        },
      });
      await invoke('store_set_read', { ids: ['smoke-1'], read: true });
      out.counts = await invoke('store_counts');
      out.backup = await invoke('store_create_auto_backup', {
        meta: {
          feeds: [{ id: 'smoke', url: 'https://example.com/feed', title: 'Smoke' }],
          folders: [],
          rules: [],
          preferences: {},
        },
      });
      await invoke('store_restore_begin');
      await invoke('store_restore_feed', {
        feedId: 'other',
        articles: [{ ...article, id: 'smoke-2', feedId: 'other' }],
      });
      out.duringRestore = (await invoke('store_list', { query: { limit: 10 } })).total;
      await invoke('store_restore_abort');
      out.afterAbort = (await invoke('store_list', { query: { limit: 10 } })).total;

      await invoke('store_clear', { keepState: false });
      out.cleared = (await invoke('store_list', { query: { limit: 10 } })).total;
      out.meta = await invoke('store_restore_auto_backup', { name: out.backup.name });
      out.metaParsed = JSON.parse(out.meta);
      out.restoredCount = await invoke('store_restore_commit');
      out.afterStreamRestore = (await invoke('store_list', { query: { limit: 10 } })).total;
      return out;
    })()`
  );

  check('Store starts empty', result.empty.articleCount === 0);
  check(
    'Article round-trips through SQLite',
    result.list.total === 1 && result.list.items[0]?.id === 'smoke-1'
  );
  check('Accent-insensitive search works', result.search.total === 1);
  check('Read state writes', result.counts.smoke?.unread === 0);
  check('Auto backup reports bytes', result.backup.bytes > 0);
  check('Staged restore is invisible until commit', result.duringRestore === 1);
  check('Abort keeps the live cache', result.afterAbort === 1);
  check('Streaming restore clears the live cache first', result.cleared === 0);
  check('Streaming restore returns feeds only', result.metaParsed.feeds?.[0]?.id === 'smoke');
  check('Streaming metadata has no article payload', result.metaParsed.articles === undefined);
  check('Streaming metadata keeps read ids', result.metaParsed.readIds?.includes('smoke-1'));
  check('Streaming restore commits the articles', result.restoredCount === 1);
  check('Streaming restore leaves one article', result.afterStreamRestore === 1);

  const backupDir = path.join(appData, 'backups');
  const files = (await readdir(backupDir)).filter((name) => name.endsWith('.json.gz'));
  const raw = gunzipSync(await readFile(path.join(backupDir, result.backup.name))).toString(
    'utf8'
  );
  const parsed = JSON.parse(raw);
  check('Backup file is valid gzip JSON', parsed.version === 2);
  check('Backup contains the article', parsed.articles.smoke?.[0]?.id === 'smoke-1');
  check('Backup contains read state', parsed.readIds.includes('smoke-1'));
  check('Backup rotation kept one snapshot', files.length === 1);
} finally {
  child.kill();
  await sleep(1500);
  await rm(root, { recursive: true, force: true }).catch((error) => {
    console.warn(`Could not remove the temporary profile: ${error.message}`);
  });
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} desktop checks passed`);
if (failed.length) {
  console.error(`Failed:\n${failed.map((entry) => `  - ${entry.name}`).join('\n')}`);
  process.exit(1);
}
