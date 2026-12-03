/**
 * Desktop automatic backups.
 *
 * The renderer sends only feeds, folders, rules and preferences. Rust reads
 * articles and read/starred state from one SQLite transaction and writes the
 * gzip snapshot itself, so a long backup neither blocks refreshes nor depends
 * on a consistent page-by-page export.
 */
import { invokeDesktop, isDesktopApp } from './desktop';
import { backupMetadata } from './portability';
import { store } from '../store/store';
import type { SaveOutcome } from './desktop';

export interface AutoBackupInfo {
  name: string;
  bytes: number;
  createdAt: number;
}

export interface AutoBackupList {
  directory: string;
  items: AutoBackupInfo[];
}

export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUTO_BACKUP_CHECK_MS = 6 * 60 * 60 * 1000;

let running = false;

function currentMetadata() {
  const state = store.getSnapshot();
  return backupMetadata(state.feeds, state.folders, state.prefs, state.rules);
}

export function autoBackupsAvailable(): boolean {
  return isDesktopApp();
}

export async function listAutoBackups(): Promise<AutoBackupList> {
  if (!isDesktopApp()) return { directory: '', items: [] };
  return invokeDesktop<AutoBackupList>('list_auto_backups');
}

export async function createAutoBackup(): Promise<AutoBackupInfo> {
  if (!isDesktopApp()) {
    throw new Error('Automatic backups are only available in the desktop app.');
  }
  return invokeDesktop<AutoBackupInfo>('store_create_auto_backup', {
    meta: currentMetadata(),
  });
}

/** Manual full backup: Rust writes the ZIP straight to the chosen file. */
export async function exportFullBackupFile(): Promise<SaveOutcome> {
  try {
    const saved = await invokeDesktop<boolean>('store_export_full_backup', {
      meta: currentMetadata(),
    });
    return saved ? 'saved' : 'cancelled';
  } catch (err) {
    console.error('Could not save the full backup', err);
    return 'error';
  }
}

export async function readAutoBackup(name: string): Promise<string> {
  return invokeDesktop<string>('read_auto_backup', { name });
}

/** Desktop: stream a snapshot into SQLite and return metadata-only JSON. */
export async function restoreAutoBackup(name: string): Promise<string> {
  return invokeDesktop<string>('store_restore_auto_backup', { name });
}

export async function deleteAutoBackup(name: string): Promise<void> {
  await invokeDesktop('delete_auto_backup', { name });
}

/**
 * Create a snapshot when the newest one is older than a day. Called on launch
 * and while the app stays open; silent by design.
 */
export async function maybeAutoBackup(): Promise<AutoBackupInfo | null> {
  if (!isDesktopApp() || running) return null;
  const state = store.getSnapshot();
  if (!state.hydrated || state.feeds.length === 0) return null;
  // Do not snapshot while a feed is being fetched: the cache may still be
  // missing the articles that are about to land.
  if (Object.values(state.feedState).some((status) => status.status === 'loading')) return null;

  running = true;
  try {
    const list = await listAutoBackups();
    const newest = list.items[0]?.createdAt ?? 0;
    if (Date.now() - newest < AUTO_BACKUP_INTERVAL_MS) return null;
    return await createAutoBackup();
  } catch (err) {
    console.warn('Automatic backup failed', err);
    return null;
  } finally {
    running = false;
  }
}
