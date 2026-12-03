import { describe, expect, it, vi } from 'vitest';
import { scanBackupStream } from './streamBackup';

const encoder = new TextEncoder();

function chunks(text: string, size = 7): ReadableStream<Uint8Array> {
  const bytes = encoder.encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < bytes.length; index += size) {
        controller.enqueue(bytes.slice(index, index + size));
      }
      controller.close();
    },
  });
}

const backup = JSON.stringify({
  app: 'rss-reader',
  version: 2,
  feeds: [{ id: 'f1', url: 'https://example.com/feed', title: 'One' }],
  folders: ['News'],
  readIds: ['f1-a'],
  starredIds: ['f1-b'],
  rules: [],
  preferences: { theme: 'dark' },
  articles: {
    f1: [
      {
        id: 'f1-a',
        feedId: 'wrong-feed',
        title: 'Café',
        summary: 'S',
        contentHtml: '<p>x</p>',
        publishedAt: 2,
      },
      {
        id: 'f1-b',
        feedId: 'f1',
        title: 'Second',
        summary: '',
        contentHtml: '<p>y</p>',
        publishedAt: 1,
      },
    ],
  },
});

describe('streaming backup reader', () => {
  it('collects metadata without touching the article payload', async () => {
    const onBatch = vi.fn();
    const result = await scanBackupStream(
      chunks(backup),
      { onBatch },
      true
    );

    expect(result.metadata.feeds).toEqual([
      { id: 'f1', url: 'https://example.com/feed', title: 'One' },
    ]);
    expect(result.metadata.folders).toEqual(['News']);
    expect(result.metadata.readIds).toEqual(['f1-a']);
    expect(result.metadata.preferences).toEqual({ theme: 'dark' });
    expect(onBatch).not.toHaveBeenCalled();
  });

  it('streams articles in batches and keeps the feed key authoritative', async () => {
    const batches: Array<{ feedId: string; articles: unknown[] }> = [];
    const result = await scanBackupStream(
      chunks(backup, 3),
      {
        onBatch: (feedId, articles) => {
          batches.push({ feedId, articles });
        },
      },
      false
    );

    expect(result.articles).toBe(2);
    expect(result.metadata.version).toBe(2);
    expect(batches).toHaveLength(1);
    expect(batches[0].feedId).toBe('f1');
    expect(batches[0].articles).toHaveLength(2);
    expect((batches[0].articles[0] as { feedId: string }).feedId).toBe('f1');
    expect((batches[0].articles[0] as { title: string }).title).toBe('Café');
  });

  it('handles a backup with no articles', async () => {
    const empty = JSON.stringify({
      version: 2,
      feeds: [],
      folders: ['Empty'],
      articles: {},
    });
    const result = await scanBackupStream(chunks(empty), {}, false);
    expect(result.articles).toBe(0);
    expect(result.metadata.folders).toEqual(['Empty']);
  });
});
