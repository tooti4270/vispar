import { Platform } from 'react-native';

import type { Source } from '@/api/types';
import { toast } from '@/components/Toast';
import { parseContentRange } from '@/lib/fileSize';
import { createPersistedStore } from '@/lib/persist';
import { getSettings, settingsStore } from '@/settings/store';

import { downloadFileName, isAlreadyDownloaded, nextQueued, type DownloadItem } from './queue';
import {
  planSegments,
  segmentDone,
  segmentLength,
  segmentRemaining,
  segmentsDownloaded,
  shouldSegment,
  SpeedMeter,
  type RangeProbe,
  type SegmentState,
} from './segments';

export type { DownloadItem, DownloadStatus } from './queue';
export { downloadProgress, formatBytes } from './queue';
export { etaSeconds, formatEta, formatSpeed } from './segments';

/**
 * The internal downloader: a sequential queue on top of expo-file-system's resumable downloads.
 *
 * Each file is fetched over several parallel Range-request connections (8 by default, like ADM)
 * when the host honours Range; otherwise it falls back to the classic single connection. Segments
 * land in part files and are merged in bounded chunks, so a multi-GB file never sits in JS memory.
 * Pausing keeps the part files; resuming requests only each segment's missing tail into a new
 * part. Metadata (segment plan, per-part bytes, single-connection resume data) is persisted, so
 * everything survives an app restart.
 *
 * Native only. On web there is no app-private file area a page can keep gigabytes in, so every
 * entry point checks `downloadsSupported()` and the UI hides the option there (and on TV, where
 * the external downloaders were already hidden).
 *
 * Platform split (from the installed expo-file-system native sources): Android writes part files
 * incrementally, so cancelling keeps the partial bytes; iOS downloads to a system temp location
 * and only moves the file into place on completion, so iOS pause goes through pauseAsync and
 * per-segment resume data instead, and an iOS app-kill mid-segment loses that segment's progress.
 *
 * Unverified without a device: Range support against the catalogue's real hosts, iOS resume-data
 * behaviour with custom Range headers, merge speed for GB files, background behaviour, and
 * playing a downloaded MKV from a file:// URI.
 */

type LegacyFS = typeof import('expo-file-system/legacy');
type NewFS = typeof import('expo-file-system');
let fs: LegacyFS | null = null;
let newFs: NewFS | null = null;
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
function loadNewFs(): NewFS | null {
  if (Platform.OS === 'web') return null;
  if (!newFs) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      newFs = require('expo-file-system') as NewFS;
    } catch {
      return null;
    }
  }
  return newFs;
}

export const downloadsSupported = () => Platform.OS !== 'web' && !Platform.isTV;

/** Persisted segment plans are only trusted when every field has the right shape. */
function validSegments(value: unknown): SegmentState[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const ok = value.every(
    (s) =>
      s &&
      Number.isFinite(s.start) &&
      Number.isFinite(s.end) &&
      s.end >= s.start &&
      Array.isArray(s.parts) &&
      s.parts.every((p: unknown) => {
        const part = p as { uri?: unknown; bytes?: unknown };
        return typeof part?.uri === 'string' && Number.isFinite(part?.bytes);
      }),
  );
  return ok ? (value as SegmentState[]) : null;
}

export const downloadsStore = createPersistedStore<{ items: DownloadItem[] }>('vispar.downloads', { items: [] }, (saved) => {
  const s = (saved ?? {}) as { items?: unknown };
  const items = Array.isArray(s.items) ? (s.items as DownloadItem[]).filter((i) => i && typeof i.url === 'string' && typeof i.id === 'string') : [];
  // A download that was running when the app died goes back to the queue; its segment plan (or
  // single-connection resume data) lets the engine continue instead of starting over. Live speed
  // and the merging flag are runtime state and never survive a restart.
  return {
    items: items.map((i) => ({
      ...i,
      speedBps: null,
      merging: false,
      segments: validSegments(i.segments),
      status: i.status === 'downloading' ? ('queued' as const) : i.status,
    })),
  };
});

export const useDownloads = () => downloadsStore.use((s) => s.items);

const patch = (id: string, changes: Partial<DownloadItem>) =>
  downloadsStore.set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...changes } : i)) }));

type Task = ReturnType<LegacyFS['createDownloadResumable']>;
type ActiveRun = {
  id: string;
  kind: 'single' | 'segmented';
  tasks: Task[];
  /** Set by pause/remove; the runner checks it after every await and stops cleanly. */
  stop: 'paused' | 'removed' | null;
  /** Latest segment state, so remove can delete part files even mid-run. */
  segments: SegmentState[] | null;
  /** Segment tasks by index, for iOS pauseAsync resume data. */
  segmentTasks: Map<number, Task>;
  /** Set once the run is finishing; late progress callbacks must not resurrect stale state. */
  finished: boolean;
  done: Promise<void>;
};
let active: ActiveRun | null = null;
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

/**
 * Saves the Persian subtitle NEXT TO the finished video as `<name>.fa.srt`.
 * Honest limit: there is no on-device muxer in this app, so the subtitle is not
 * embedded into the video file; players that read sidecars (Vispar included) pick it up.
 * Tries the known URL first, then the conventional names beside the video.
 */
async function fetchSubtitleAlongside(item: DownloadItem, localUri: string): Promise<void> {
  const f = loadFs();
  if (!f) return;
  const base = item.url.split(/[?#]/)[0].replace(/\.[a-z0-9]{2,5}$/i, '');
  const candidates = [item.subtitleUrl, `${base}.fa.srt`, `${base}.srt`, `${base}.fa.vtt`].filter(Boolean) as string[];
  for (const url of candidates) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length < 20 || bytes.length > 5_000_000) continue;
      const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 200));
      if (!head.includes('-->') && !/WEBVTT/i.test(head)) continue;
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const target = localUri.replace(/\.[a-z0-9]{2,5}$/i, '.fa.srt');
      await f.writeAsStringAsync(target, btoa(bin), { encoding: f.EncodingType.Base64 });
      if (downloadsStore.get().items.some((i) => i.id === item.id)) patch(item.id, { subtitleLocalUri: target });
      return;
    } catch {
      // No subtitle beside this file; the download itself is unaffected.
    }
  }
}

async function fileSizeOnDisk(uri: string): Promise<number> {
  const f = loadFs();
  if (!f) return 0;
  try {
    const info = await f.getInfoAsync(uri);
    return info.exists && !info.isDirectory ? (info.size ?? 0) : 0;
  } catch {
    return 0;
  }
}

async function deleteQuietly(uri: string | null | undefined): Promise<void> {
  const f = loadFs();
  if (f && uri) await f.deleteAsync(uri, { idempotent: true }).catch(() => {});
}

const deleteParts = async (segments: SegmentState[] | null | undefined) => {
  for (const seg of segments ?? []) for (const part of seg.parts) await deleteQuietly(part.uri);
};

/** Asks the host whether it honours Range, without downloading the file. */
async function probeRange(url: string): Promise<RangeProbe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal: ctrl.signal });
    const totalBytes = parseContentRange(res.headers.get('content-range'));
    // Headers are all we need; never let a Range-ignoring host stream the whole file at us.
    ctrl.abort();
    return { rangeSupported: res.status === 206 && totalBytes !== null, totalBytes };
  } catch {
    return { rangeSupported: false, totalBytes: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Re-reads part sizes from disk: the files are the truth, persisted numbers may be stale.
 * Parts are sequential chunks, so a missing or short non-final part invalidates everything
 * after it (later parts would sit at the wrong offset); those files are deleted as orphans.
 * A part carrying iOS resume data has no file yet and is trusted at its recorded byte count.
 */
async function verifySegments(segments: SegmentState[]): Promise<SegmentState[]> {
  const out: SegmentState[] = [];
  for (const seg of segments) {
    const parts: SegmentState['parts'] = [];
    let allocated = 0;
    for (let p = 0; p < seg.parts.length; p++) {
      const part = seg.parts[p] as SegmentState['parts'][number];
      const room = segmentLength(seg) - allocated;
      if (room <= 0) {
        await deleteQuietly(part.uri);
        continue;
      }
      if (part.resumeData) {
        const bytes = Math.min(Math.max(0, part.bytes), room);
        parts.push({ ...part, bytes });
        allocated += bytes;
        continue;
      }
      const actual = Math.min(await fileSizeOnDisk(part.uri), room);
      const isLast = p === seg.parts.length - 1;
      if (actual > 0) {
        parts.push({ uri: part.uri, bytes: actual });
        allocated += actual;
      }
      if (!isLast && actual < Math.min(part.bytes, room)) {
        // A chunk in the middle is gone or truncated: later chunks no longer line up.
        for (const orphan of seg.parts.slice(p + 1)) await deleteQuietly(orphan.uri);
        break;
      }
    }
    out.push({ ...seg, parts });
  }
  return out;
}

/** True when there is room for `bytes` more on disk (unknown free space never blocks). */
async function hasFreeSpace(bytes: number): Promise<boolean> {
  const f = loadFs();
  if (!f) return true;
  try {
    return (await f.getFreeDiskStorageAsync()) >= bytes;
  } catch {
    return true;
  }
}

const MERGE_CHUNK = 4 * 1024 * 1024;

/**
 * Concatenates part files into the final file in bounded chunks (never whole-file in memory).
 * Returns false when a stop was requested mid-merge; the partial destination is removed.
 */
async function mergeSegments(item: DownloadItem, segments: SegmentState[], localUri: string, run: ActiveRun): Promise<boolean> {
  const nfs = loadNewFs();
  if (!nfs) throw new Error('file system unavailable');
  const dest = new nfs.File(localUri);
  dest.create({ overwrite: true });
  const out = dest.open(nfs.FileMode.WriteOnly);
  try {
    for (const seg of segments) {
      for (const part of seg.parts) {
        const input = new nfs.File(part.uri).open(nfs.FileMode.ReadOnly);
        try {
          let left = part.bytes;
          while (left > 0) {
            if (run.stop) return false;
            const chunk = await input.readBytes(Math.min(MERGE_CHUNK, left));
            if (!chunk.length) throw new Error('part file shorter than recorded');
            await out.writeBytes(chunk);
            left -= chunk.length;
          }
        } finally {
          input.close();
        }
      }
    }
    return !run.stop;
  } catch (e) {
    out.close();
    await deleteQuietly(localUri);
    throw e;
  } finally {
    try {
      out.close();
    } catch {
      // Already closed on the error path.
    }
    if (run.stop) await deleteQuietly(localUri);
  }
}

type SegmentOutcome = 'done' | 'stopped' | 'fallback' | 'error';

async function runSegmented(item: DownloadItem, dir: string, localUri: string, run: ActiveRun, initial: SegmentState[]): Promise<SegmentOutcome> {
  const f = loadFs();
  if (!f) return 'error';
  let segments = await verifySegments(initial);
  run.segments = segments;
  const totalBytes = segments.reduce((sum, s) => sum + segmentLength(s), 0);
  if (run.stop) return 'stopped';

  // A previous run may have finished merging but died before recording it.
  if (segments.every(segmentDone) && (await fileSizeOnDisk(localUri)) === totalBytes && totalBytes > 0) {
    patch(item.id, { status: 'done', localUri, downloadedBytes: totalBytes, totalBytes, segments: null, merging: false, speedBps: null, resumeData: null });
    void fetchSubtitleAlongside(item, localUri);
    await deleteParts(segments);
    run.segments = null;
    return 'done';
  }

  // Parts plus the merged file coexist, so the merge needs another file-size of free space.
  const alreadyHave = segmentsDownloaded(segments);
  if (!(await hasFreeSpace(totalBytes - alreadyHave + totalBytes))) {
    toast(`فضای خالی برای دانلود «${item.title}» کافی نیست`, 'alert');
    return 'error';
  }
  if (run.stop) return 'stopped';
  patch(item.id, { status: 'downloading', localUri, totalBytes, downloadedBytes: alreadyHave, segments, merging: false });

  const incomplete = segments.map((seg, i) => ({ seg, i })).filter(({ seg }) => !segmentDone(seg));
  if (incomplete.length) {
    // Live per-segment byte counts for the progress/speed reporter.
    const live = new Map<number, number>();
    const started = new Set<number>();
    const partUris = new Map<number, string>();
    const base = alreadyHave;
    const meter = new SpeedMeter();
    meter.sample(base, Date.now());
    let lastReport = 0;
    let rangeIgnored = false;

    const snapshot = () =>
      segments.map((seg, i) =>
        started.has(i)
          ? { ...seg, parts: [...seg.parts.filter((part) => !part.resumeData), { uri: partUris.get(i) ?? '', bytes: live.get(i) ?? 0 }] }
          : seg,
      );
    const report = (force = false) => {
      if (run.finished || run.stop) return;
      const now = Date.now();
      if (!force && now - lastReport < 500) return;
      lastReport = now;
      const downloaded = base + [...live.values()].reduce((a, b) => a + b, 0);
      const speedBps = meter.sample(downloaded, now);
      // Persist in-flight part sizes too, so an app kill mid-segment loses at most half a second.
      const snap = snapshot();
      run.segments = snap;
      patch(item.id, { downloadedBytes: Math.min(downloaded, totalBytes), speedBps, segments: snap });
    };
    // Keeps speed/ETA honest when every connection stalls and no progress events arrive.
    const ticker = setInterval(() => report(true), 1000);
    const cancelAll = () => {
      for (const t of run.tasks) void t.cancelAsync().catch(() => {});
    };

    const jobs = incomplete.map(async ({ seg, i }) => {
      const remaining = segmentRemaining(seg);
      if (!remaining) return 'ok' as const;
      const expected = remaining.end - remaining.start + 1;
      const resumePart = seg.parts.find((part) => part.resumeData);
      const partUri = resumePart?.uri ?? `${dir}${item.id}.seg${i}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.part`;
      partUris.set(i, partUri);
      started.add(i);
      live.set(i, 0);
      const task = f.createDownloadResumable(
        item.url,
        partUri,
        { headers: { Range: `bytes=${remaining.start}-${remaining.end}` } },
        (p) => {
          live.set(i, Math.min(p.totalBytesWritten, expected));
          if (p.totalBytesWritten > expected) {
            // The host ignored Range and is streaming the whole file into this part.
            rangeIgnored = true;
            cancelAll();
            return;
          }
          report();
        },
        resumePart?.resumeData,
      );
      run.tasks.push(task);
      run.segmentTasks.set(i, task);
      try {
        const result = resumePart ? await task.resumeAsync() : await task.downloadAsync();
        if (!result) return 'stopped' as const;
        if (result.status === 200 || result.status === 416) {
          // Range ignored, or the file changed under the plan: start over single-connection.
          rangeIgnored = true;
          cancelAll();
          return 'fallback' as const;
        }
        if (result.status !== 206) {
          cancelAll();
          return 'error' as const;
        }
        const range = result.headers?.['content-range'] ?? result.headers?.['Content-Range'];
        if (range && range !== `bytes ${remaining.start}-${remaining.end}/${totalBytes}`) {
          // Right length, wrong bytes would merge into a corrupt file of exactly the right size.
          cancelAll();
          return 'error' as const;
        }
        live.set(i, expected);
        report();
        return 'ok' as const;
      } catch {
        if (!run.stop && !rangeIgnored) cancelAll();
        return run.stop || rangeIgnored ? ('stopped' as const) : ('error' as const);
      }
    });
    const outcomes = await Promise.all(jobs);
    clearInterval(ticker);
    run.finished = true;
    run.tasks = [];
    run.segmentTasks.clear();
    // Whatever landed on disk is the resume point, success or not. iOS pause data, when the
    // pause path stored it on run.segments, replaces the (nonexistent) partial file.
    const pausedParts = new Map<number, SegmentState['parts'][number]>();
    (run.segments ?? []).forEach((seg, i) => {
      const part = seg.parts.find((p) => p.resumeData);
      if (part) pausedParts.set(i, part);
    });
    segments = await verifySegments(
      segments.map((seg, i) => {
        if (!started.has(i)) return seg;
        const paused = pausedParts.get(i);
        const kept = seg.parts.filter((part) => !part.resumeData);
        return { ...seg, parts: [...kept, paused ?? { uri: partUris.get(i) ?? '', bytes: live.get(i) ?? 0 }] };
      }),
    );
    run.segments = segments;
    run.finished = false;
    patch(item.id, { downloadedBytes: segmentsDownloaded(segments), speedBps: null, segments });

    if (run.stop) return 'stopped';
    if (rangeIgnored || outcomes.includes('fallback')) return 'fallback';
    if (outcomes.includes('error') || !segments.every(segmentDone)) return 'error';
  }

  if (run.stop) return 'stopped';
  patch(item.id, { merging: true, speedBps: null, downloadedBytes: totalBytes, totalBytes });
  try {
    const merged = await mergeSegments(item, segments, localUri, run);
    if (!merged) {
      patch(item.id, { merging: false });
      return 'stopped';
    }
  } catch {
    patch(item.id, { merging: false });
    return run.stop ? 'stopped' : 'error';
  }
  const size = await fileSizeOnDisk(localUri);
  if (size !== totalBytes) {
    await deleteQuietly(localUri);
    patch(item.id, { merging: false });
    return 'error';
  }
  if (run.stop === 'removed') return 'stopped';
  // Record done before deleting parts: a kill in between then leaves only orphan part files,
  // never a completed download that looks unfinished.
  patch(item.id, { status: 'done', localUri, downloadedBytes: size, totalBytes: size, segments: null, merging: false, speedBps: null, resumeData: null });
    void fetchSubtitleAlongside(item, localUri);
  toast(`دانلود «${item.title}» تمام شد`, 'download');
  await deleteParts(segments);
  run.segments = null;
  return 'done';
}

async function runSingle(item: DownloadItem, localUri: string, run: ActiveRun): Promise<void> {
  const f = loadFs();
  if (!f) {
    patch(item.id, { status: 'error', speedBps: null });
    return;
  }
  if (run.stop) return;
  // Clear persisted resume data up front: if the app dies mid-download, the stale offset must
  // not be replayed against a longer file on restart (that duplicates bytes and corrupts it).
  patch(item.id, { status: 'downloading', localUri, merging: false, resumeData: null });
  const meter = new SpeedMeter();
  let lastReport = 0;
  const task = f.createDownloadResumable(
    item.url,
    localUri,
    {},
    (p) => {
      const now = Date.now();
      if (now - lastReport < 500 && p.totalBytesWritten < p.totalBytesExpectedToWrite) return;
      lastReport = now;
      patch(item.id, {
        downloadedBytes: p.totalBytesWritten,
        totalBytes: Math.max(0, p.totalBytesExpectedToWrite),
        speedBps: meter.sample(p.totalBytesWritten, now),
      });
    },
    item.resumeData ?? undefined,
  );
  run.tasks = [task];
  let expectedTotal = 0;
  const ticker = setInterval(() => {
    if (!run.finished && !run.stop) {
      const current = downloadsStore.get().items.find((i) => i.id === item.id);
      if (current) patch(item.id, { speedBps: meter.sample(current.downloadedBytes, Date.now()) });
    }
  }, 1000);
  try {
    const result = item.resumeData ? await task.resumeAsync() : await task.downloadAsync();
    if (!result || run.stop) return; // Paused or removed: that action owns the status.
    if (result.status >= 400) {
      patch(item.id, { status: 'error', resumeData: null, speedBps: null });
      toast(`دانلود «${item.title}» ناموفق بود`, 'alert');
      return;
    }
    const size = await fileSizeOnDisk(result.uri);
    expectedTotal = downloadsStore.get().items.find((i) => i.id === item.id)?.totalBytes ?? 0;
    if (expectedTotal > 0 && size !== expectedTotal) {
      patch(item.id, { status: 'error', resumeData: null, speedBps: null });
      toast(`دانلود «${item.title}» ناموفق بود`, 'alert');
      return;
    }
    patch(item.id, { status: 'done', localUri: result.uri, downloadedBytes: size, totalBytes: size, resumeData: null, speedBps: null, segments: null });
    void fetchSubtitleAlongside(item, result.uri);
    toast(`دانلود «${item.title}» تمام شد`, 'download');
  } catch {
    if (!run.stop) {
      patch(item.id, { status: 'error', speedBps: null });
      toast(`دانلود «${item.title}» ناموفق بود`, 'alert');
    }
  } finally {
    clearInterval(ticker);
    run.finished = true;
  }
}

async function runOne(item: DownloadItem, run: ActiveRun): Promise<void> {
  const dir = await downloadsDir();
  if (run.stop) return;
  if (!dir || !loadFs()) {
    patch(item.id, { status: 'error', speedBps: null });
    return;
  }
  const localUri = item.localUri ?? `${dir}${item.fileName}`;

  // A segmented download already in flight always resumes segmented; a paused single-connection
  // download (resume data present) stays single so its partial file is reused.
  let segments = item.segments?.length ? item.segments : null;
  if (!segments && !item.resumeData) {
    const connections = getSettings().downloadConnections;
    if (connections > 1) {
      patch(item.id, { status: 'downloading', localUri });
      const probe = await probeRange(item.url);
      if (run.stop) return;
      if (shouldSegment(probe, connections) && probe.totalBytes) segments = planSegments(probe.totalBytes, connections);
    }
  }

  if (segments) {
    run.kind = 'segmented';
    const outcome = await runSegmented(item, dir, localUri, run, segments);
    if (outcome === 'fallback' && !run.stop) {
      // Host claimed Range support, then ignored it: clean up and go single-connection.
      await deleteParts(run.segments);
      run.segments = null;
      run.kind = 'single';
      patch(item.id, { segments: null, downloadedBytes: 0, resumeData: null });
      await deleteQuietly(localUri);
      if (!run.stop) await runSingle({ ...item, resumeData: null, segments: null }, localUri, run);
    } else if (outcome === 'error' && !run.stop) {
      patch(item.id, { status: 'error', speedBps: null, merging: false });
      toast(`دانلود «${item.title}» ناموفق بود`, 'alert');
    }
    return;
  }
  await runSingle(item, localUri, run);
}

/** Starts the next queued download when nothing is running. Safe to call any time. */
export async function pumpDownloads(): Promise<void> {
  if (pumping || active || !downloadsSupported()) return;
  pumping = true;
  try {
    for (;;) {
      const next = nextQueued(downloadsStore.get().items);
      if (!next) break;
      const run: ActiveRun = {
        id: next.id,
        kind: 'single',
        tasks: [],
        stop: null,
        segments: next.segments ?? null,
        segmentTasks: new Map(),
        finished: false,
        done: Promise.resolve(),
      };
      active = run;
      run.done = runOne(next, run).catch(() => {
        if (!run.stop) patch(next.id, { status: 'error', speedBps: null, merging: false });
      });
      await run.done;
      if (active === run) active = null;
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
  // Settings too: a queued download must not read the default connection count before load.
  void Promise.all([downloadsStore.ready, settingsStore.ready]).then(() => pumpDownloads());
}

export type EnqueueInput = { source: Source; title: string; ctx?: DownloadItem['ctx']; subtitleUrl?: string };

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
      segments: null,
      speedBps: null,
      merging: false,
      createdAt: Date.now() + fresh.length,
      ctx: input.ctx,
      subtitleUrl: input.subtitleUrl,
      subtitleLocalUri: null,
    });
  }
  if (fresh.length) {
    downloadsStore.set((s) => ({ items: [...fresh, ...s.items] }));
    void pumpDownloads();
  }
  return fresh.length;
}

export async function pauseDownload(id: string): Promise<void> {
  const item = downloadsStore.get().items.find((i) => i.id === id);
  if (!item || item.status === 'done' || item.status === 'paused') return;
  if (active?.id === id) {
    const run = active;
    run.stop = 'paused';
    if (run.kind === 'single' && run.tasks[0]) {
      try {
        const state = await run.tasks[0].pauseAsync();
        patch(id, { status: 'paused', resumeData: state.resumeData ?? null, speedBps: null });
      } catch {
        patch(id, { status: 'paused', speedBps: null });
      }
    } else if (Platform.OS === 'ios' && run.segmentTasks.size) {
      // iOS keeps partial downloads in a system temp location, not at the part URI: pause each
      // connection and stash its resume data on the segment for the next run.
      const states = await Promise.all(
        [...run.segmentTasks.entries()].map(async ([i, task]) => {
          try {
            const state = await task.pauseAsync();
            return { i, resumeData: state.resumeData ?? undefined };
          } catch {
            return { i, resumeData: undefined };
          }
        }),
      );
      if (run.segments) {
        run.segments = run.segments.map((seg, i) => {
          const state = states.find((s) => s.i === i);
          if (!state?.resumeData) return seg;
          const parts = [...seg.parts];
          const last = parts[parts.length - 1];
          if (last) parts[parts.length - 1] = { ...last, resumeData: state.resumeData };
          return { ...seg, parts };
        });
      }
      await run.done;
      const current = downloadsStore.get().items.find((i) => i.id === id);
      if (current?.status !== 'done') patch(id, { status: 'paused', speedBps: null, merging: false });
    } else {
      // Segmented on Android: cancel the connections; part files on disk are the resume point.
      await Promise.all(run.tasks.map((t) => t.cancelAsync().catch(() => {})));
      await run.done;
      const current = downloadsStore.get().items.find((i) => i.id === id);
      if (current?.status !== 'done') patch(id, { status: 'paused', speedBps: null, merging: false });
    }
    if (active === run) active = null;
    void pumpDownloads();
  } else {
    patch(id, { status: 'paused', speedBps: null });
  }
}

export function resumeDownload(id: string) {
  const item = downloadsStore.get().items.find((i) => i.id === id);
  if (!item || (item.status !== 'paused' && item.status !== 'error')) return;
  patch(id, { status: 'queued' });
  void pumpDownloads();
}

/** Cancels and removes the item, its partial file and any segment part files. */
export async function removeDownload(id: string): Promise<void> {
  const item = downloadsStore.get().items.find((i) => i.id === id);
  let segments = item?.segments ?? null;
  if (active?.id === id) {
    const run = active;
    run.stop = 'removed';
    await Promise.all(run.tasks.map((t) => t.cancelAsync().catch(() => {})));
    await run.done;
    segments = run.segments ?? segments;
    if (active === run) active = null;
  }
  downloadsStore.set((s) => ({ items: s.items.filter((i) => i.id !== id) }));
  await deleteParts(segments);
  await deleteQuietly(item?.localUri);
  await deleteQuietly(item?.subtitleLocalUri);
  void pumpDownloads();
}
