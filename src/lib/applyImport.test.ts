import { describe, expect, it, vi } from 'vitest';
import type { ImportResult } from './portability';

const mocks = vi.hoisted(() => {
  const store = {
    getSnapshot: vi.fn(() => ({ feeds: [], folders: [] })),
    importFeeds: vi.fn(() => ({ added: 0, updated: 0, removed: 0, skipped: 0 })),
    replaceReadIds: vi.fn(() => 0),
    mergeReadIds: vi.fn(() => 0),
    replaceStarredIds: vi.fn(() => 0),
    mergeStarredIds: vi.fn(() => 0),
    replaceRules: vi.fn(() => 0),
    mergeRules: vi.fn(() => 0),
    restoreArticles: vi.fn(async () => 9),
    commitStagedRestore: vi.fn(async () => 5),
    setPreferences: vi.fn(),
  };
  return { store };
});

vi.mock('../store/store', () => ({ store: mocks.store }));

import { applyImport } from './applyImport';

const pending: ImportResult = {
  feeds: [],
  folders: [],
  format: 'json',
  warnings: [],
  readIds: {},
  starredIds: {},
  rules: [],
  articles: {},
  preferences: {},
  full: true,
};

describe('applyImport staged restore', () => {
  it('commits the native staging table instead of restoring articles over IPC', async () => {
    const result = await applyImport(pending, { replace: true, staged: true });

    expect(mocks.store.importFeeds).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ replace: true, preserveIds: true })
    );
    expect(mocks.store.commitStagedRestore).toHaveBeenCalledTimes(1);
    expect(mocks.store.restoreArticles).not.toHaveBeenCalled();
    expect(result.articleCount).toBe(5);
  });

  it('uses the regular article path when the snapshot was not staged', async () => {
    const result = await applyImport(pending, { replace: true });

    expect(mocks.store.commitStagedRestore).not.toHaveBeenCalled();
    expect(mocks.store.restoreArticles).toHaveBeenCalledWith(
      {},
      { replace: true }
    );
    expect(result.articleCount).toBe(9);
  });
});
