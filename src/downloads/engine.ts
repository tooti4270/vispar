import { Platform } from 'react-native';

import type { Source } from '@/api/types';
import { toast } from '@/components/Toast';
import { createPersistedStore } from '@/lib/persist';

import { downloadFileName, isAlreadyDownloaded, nextQueued, type DownloadItem } from './queue';

export type { DownloadItem, DownloadStatus } from './queue';
export { downloadProgress, formatBytes } from './queue';

/**
 * The internal downloader: a sequential queue on top of expo-file-system's resumable downloads.
 *
 * Native only. On web there is no app-private file area a page can keep gigabytes in, so every
 * entry point checks `downloadsSupported()` and the UI hides the option there (and on TV, where
 * the external downloaders were already hidden). Metadata (including resume data) is persisted,
 * so a paused or interrupted download can continue after the app restarts.
 *
 * Unverified without a device: actual pause/resume against the catalogue's hosts, background
 * behaviour, and playing a downloaded MKV from a file:// URI.
 */

type LegacyFS = typeof import('expo-file-system/legacy');
let fs: LegacyFS | null = null;
function loadFs(): LegacyFS | null {
  if (Platform.OS === 'web') return null;
  if (!fs) {
    try {
      // Required lazily so the web bundle never evaluates the native module.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      fs = require('expo-file-system/legacy') as LegacyFS;
    } catch {
      return null;
    }
  }
  return fs;
}

export const downloadsSupported = () => Platform.OS !== 'web' && !Platform.isTV;

export const downloadsStore = createPersistedStore<{ items: DownloadItem[] }>('vispar.downloads', { items: [] }, (saved) => {
  const s = (saved ?? {}) as { items?: unknown };
  const items = Array.isArray(s.items) ? (s.items as DownloadItem[]).filter((i) => i && typeof i.url === 'string' && typeof i.id === 'string') : [];
  // A download that was running when the app died goes back to the queue; its resume data (if the
  // pause path stored any) lets the engine continue instead of starting over.
  return { items: items.map((i) => (i.status === 'downloading' ? { ...i, status: 'queued' as const } : i)) };
});

export const useDownloads = () => downloadsStore.use((s) => s.items);

const patch = (id: string, changes: Partial<DownloadItem>) =>
  downloadsStore.set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...changes } : i)) }));

type Task = ReturnType<LegacyFS['createDownloadResumable']>;
let active: { id: string; task: Task } | null = null;
let pumping = false;

async function downloadsDir(): Promise<string | null> {
  const f = loadFs();
  if (!f?.documentDirectory) return null;
  const dir = `${f.documentDirectory}downloads/`;
  try {
    await f.makeDirectoryAsync(dir, { intermediates: true });
  } catch {
    // Already exists.
  }
  return dir;
}

async function runOne(item: DownloadItem): Promise<void> {
  const f = loadFs();
  const dir = await downloadsDir();
  if (!f || !dir) {
    patch(item.id, { status: 'error' });
    return;
  }
  const localUri = item.localUri ?? `${dir}${item.fileName}`;
  patch(item.id, { status: 'downloading', localUri });
  let lastReport = 0;
  const task = f.createDownloadResumable(
    item.url,
    localUri,
    {},
    (p) => {
      const now = Date.now();
      if (now - lastReport < 500 && p.totalBytesWritten < p.totalBytesExpectedToWrite) return;
      lastReport = now;
      patch(item.id, { downloadedBytes: p.totalBytesWritten, totalBytes: Math.max(0, p.totalBytesExpectedToWrite) });
    },
    item.resumeData ?? undefined,
  );
  active = { id: item.id, task };
  try {
    const result = item.resumeData ? await task.resumeAsync() : await task.downloadAsync();
    if (!result) {
      // Cancelled or paused: the pause/cancel actions already set the status.
      return;
    }
    if (result.status >= 400) {
      patch(item.id, { status: 'error', resumeData: null });
      toast(`دانلود «${item.title}» ناموفق بود`, 'alert');
      return;
    }
    let size = 0;
    try {
      const info = await f.getInfoAsync(result.uri);
      if (info.exists && !info.isDirectory) size = info.size ?? 0;
    } catch {
      // Size is cosmetic; the file is what matters.
    }
    patch(item.id, { status: 'done', localUri: result.uri, downloadedBytes: size, totalBytes: size, resumeData: null });
    toast(`دانلود «${item.title}» تمام شد`, 'download');
  } catch {
    const current = downloadsStore.get().items.find((i) => i.id === item.id);
    if (current?.status === 'downloading') {
      patch(item.id, { status: 'error' });
      toast(`دانلود «${item.title}» ناموفق بود`, 'alert');
    }
  } finally {
    if (active?.id === item.id) active = null;
  }
}

/** Starts the next queued download when nothing is running. Safe to call any time. */
export async function pumpDownloads(): Promise<void> {
  if (pumping || active || !downloadsSupported()) return;
  pumping = true;
  try {
    for (;;) {
      const next = nextQueued(downloadsStore.get().items);
      if (!next) break;
      await runOne(next);
    }
  } finally {
    pumping = false;
  }
}

let started = false;
/** Restores the queue at launch: interrupted downloads continue on their own. */
export function initDownloads() {
  if (started || !downloadsSupported()) return;
  started = true;
  void downloadsStore.ready.then(() => pumpDownloads());
}

export type EnqueueInput = { source: Source; title: string; ctx?: DownloadItem['ctx'] };

/** Adds files to the queue. Returns how many were actually added (duplicates are skipped). */
export function enqueueDownloads(inputs: EnqueueInput[]): number {
  if (!downloadsSupported()) return 0;
  const existing = downloadsStore.get().items;
  const fresh: DownloadItem[] = [];
  for (const input of inputs) {
    if (isAlreadyDownloaded([...existing, ...fresh], input.source.url)) continue;
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    fresh.push({
      id,
      url: input.source.url,
      title: input.title,
      quality: input.source.quality,
      fileName: downloadFileName(id, input.source.url, input.source.type),
      localUri: null,
      status: 'queued',
      downloadedBytes: 0,
      totalBytes: 0,
      resumeData: null,
      createdAt: Date.now() + fresh.length,
      ctx: input.ctx,
    });
  }
  if (fresh.length) {
    downloadsStore.set((s) => ({ items: [...fresh, ...s.items] }));
    void pumpDownloads();
  }
  return fresh.length;
}

export async function pauseDownload(id: string): Promise<void> {
  if (active?.id === id) {
    try {
      const state = await active.task.pauseAsync();
      patch(id, { status: 'paused', resumeData: state.resumeData ?? null });
    } catch {
      patch(id, { status: 'paused' });
    }
    active = null;
    void pumpDownloads();
  } else {
    patch(id, { status: 'paused' });
  }
}

export function resumeDownload(id: string) {
  patch(id, { status: 'queued' });
  void pumpDownloads();
}

/** Cancels and removes the item and its partial file. */
export async function removeDownload(id: string): Promise<void> {
  const item = downloadsStore.get().items.find((i) => i.id === id);
  if (active?.id === id) {
    try {
      await active.task.cancelAsync();
    } catch {
      // Already gone.
    }
    active = null;
  }
  downloadsStore.set((s) => ({ items: s.items.filter((i) => i.id !== id) }));
  const f = loadFs();
  if (f && item?.localUri) await f.deleteAsync(item.localUri, { idempotent: true }).catch(() => {});
  void pumpDownloads();
}
