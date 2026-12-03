// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { gzipSync, zipSync, strToU8 } from 'fflate';
import { readBackupMetadata, restoreBackupStream } from './streamBackup';

const json = JSON.stringify({
  version: 2,
  feeds: [{ id: 'f1', url: 'https://example.com/feed', title: 'One' }],
  folders: [],
  readIds: [],
  starredIds: [],
  rules: [],
  preferences: {},
  articles: {
    f1: [
      {
        id: 'f1-a',
        feedId: 'f1',
        title: 'A',
        summary: '',
        contentHtml: '<p>x</p>',
        publishedAt: 1,
      },
    ],
  },
});

describe('zip stream', () => {
  it('reads metadata from a real ZIP', async () => {
    const zip = zipSync({ 'rss-reader-backup.json': strToU8(json) }, { level: 6 });
    const file = new File([zip], 'backup.zip', { type: 'application/zip' });
    const metadata = await readBackupMetadata(file);
    expect((metadata.feeds as Array<{ id: string }>)[0].id).toBe('f1');
  });

  it('streams articles from a real ZIP', async () => {
    const zip = zipSync({ 'rss-reader-backup.json': strToU8(json) }, { level: 6 });
    const file = new File([zip], 'backup.zip', { type: 'application/zip' });
    const seen: string[] = [];
    const result = await restoreBackupStream(file, {
      onBatch: (feedId, articles) => {
        seen.push(`${feedId}:${articles.length}`);
      },
    });
    expect(result.articles).toBe(1);
    expect(seen).toEqual(['f1:1']);
  });

  it('reads a gzip snapshot without materialising the whole JSON', async () => {
    const gz = gzipSync(strToU8(json));
    const file = new File([gz], 'backup.json.gz', { type: 'application/gzip' });
    const metadata = await readBackupMetadata(file);
    expect((metadata.feeds as Array<{ id: string }>)[0].id).toBe('f1');
  });
});
