import { describe, expect, it } from 'vitest';

import { downloadExtension, downloadFileName, downloadProgress, formatBytes, isAlreadyDownloaded, nextQueued, type DownloadItem } from '@/downloads/queue';

const item = (o: Partial<DownloadItem>): DownloadItem => ({
  id: 'x', url: 'https://h/a.mkv', title: 'A', quality: '720', fileName: 'x.mkv', localUri: null,
  status: 'queued', downloadedBytes: 0, totalBytes: 0, resumeData: null, createdAt: 0, ...o,
});

describe('internal download queue helpers', () => {
  it('picks the extension from the URL, then the API type', () => {
    expect(downloadExtension('https://h/Movie.2024.mkv?token=1')).toBe('mkv');
    expect(downloadExtension('https://h/download/123', 'mp4')).toBe('mp4');
    expect(downloadExtension('https://h/download/123')).toBe('mp4');
    expect(downloadFileName('abc', 'https://h/a.MKV')).toBe('abc.mkv');
  });
  it('reports progress only when the size is known', () => {
    expect(downloadProgress(item({ downloadedBytes: 50, totalBytes: 200 }))).toBe(0.25);
    expect(downloadProgress(item({ downloadedBytes: 50, totalBytes: 0 }))).toBeNull();
    expect(downloadProgress(item({ status: 'done' }))).toBe(1);
  });
  it('runs the queue oldest-first and skips duplicates', () => {
    const items = [item({ id: 'b', createdAt: 2 }), item({ id: 'a', createdAt: 1 }), item({ id: 'c', status: 'paused', createdAt: 0 })];
    expect(nextQueued(items)?.id).toBe('a');
    expect(isAlreadyDownloaded(items, 'https://h/a.mkv')).toBe(true);
    expect(isAlreadyDownloaded([item({ status: 'error' })], 'https://h/a.mkv')).toBe(false);
  });
  it('formats sizes in Persian units', () => {
    expect(formatBytes(850 * 1024 * 1024)).toBe('850 مگابایت');
    expect(formatBytes(1.4 * 1024 ** 3)).toBe('1.4 گیگابایت');
    expect(formatBytes(0)).toBe('');
  });
});
