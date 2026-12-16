/** Pure helpers for the multi-connection (segmented) downloader: planning, resume math, speed. */

/**
 * One downloaded chunk of a segment, kept as its own part file until the final merge.
 * On iOS a paused connection has no partial file (URLSession keeps it in a temp location), so
 * `resumeData` carries the system resume blob instead and `bytes` is what it had fetched.
 */
export type SegmentPart = { uri: string; bytes: number; resumeData?: string };

/**
 * A byte range [start, end] (inclusive) of the file, downloaded over one connection.
 * `parts` grows on every resume: pausing keeps the partial part file, resuming requests only
 * the missing tail into a new part, and the merge concatenates parts in order.
 */
export type SegmentState = {
  start: number;
  end: number;
  parts: SegmentPart[];
};

export const segmentLength = (s: Pick<SegmentState, 'start' | 'end'>) => s.end - s.start + 1;

export const segmentDownloaded = (s: SegmentState) =>
  Math.min(segmentLength(s), s.parts.reduce((sum, p) => sum + Math.max(0, p.bytes), 0));

export const segmentDone = (s: SegmentState) => segmentDownloaded(s) >= segmentLength(s);

/** The range still missing from a segment, or null when it is complete. */
export function segmentRemaining(s: SegmentState): { start: number; end: number } | null {
  const have = segmentDownloaded(s);
  if (have >= segmentLength(s)) return null;
  return { start: s.start + have, end: s.end };
}

export const segmentsDownloaded = (segments: SegmentState[]) => segments.reduce((sum, s) => sum + segmentDownloaded(s), 0);

/**
 * Splits `totalBytes` into at most `connections` contiguous ranges covering the whole file.
 * Ranges differ by at most one byte; the remainder goes to the earliest segments.
 */
export function planSegments(totalBytes: number, connections: number): SegmentState[] {
  const total = Math.floor(totalBytes);
  const count = Math.max(1, Math.min(Math.floor(connections) || 1, total));
  if (total <= 0) return [];
  const base = Math.floor(total / count);
  const remainder = total % count;
  const segments: SegmentState[] = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const length = base + (i < remainder ? 1 : 0);
    segments.push({ start, end: start + length - 1, parts: [] });
    start += length;
  }
  return segments;
}

/** Files smaller than this gain nothing from splitting and stay on the single-connection path. */
export const SEGMENTED_MIN_BYTES = 8 * 1024 * 1024;

export type RangeProbe = {
  /** True only when the host answered a Range request with 206 Partial Content. */
  rangeSupported: boolean;
  totalBytes: number | null;
};

/** Segmented only when the user asked for >1 connection, the host honours Range, and it pays off. */
export function shouldSegment(probe: RangeProbe, connections: number): boolean {
  return connections > 1 && probe.rangeSupported && probe.totalBytes !== null && probe.totalBytes >= SEGMENTED_MIN_BYTES;
}

/**
 * Exponentially-smoothed download speed. Feed it cumulative byte counts with timestamps;
 * it returns bytes/second, or null until two samples span enough time to mean anything.
 */
export class SpeedMeter {
  private lastBytes: number | null = null;
  private lastAt = 0;
  private smoothed: number | null = null;

  sample(downloadedBytes: number, nowMs: number): number | null {
    if (this.lastBytes === null) {
      this.lastBytes = downloadedBytes;
      this.lastAt = nowMs;
      return null;
    }
    const dt = (nowMs - this.lastAt) / 1000;
    if (dt < 0.25) return this.smoothed;
    const instant = Math.max(0, (downloadedBytes - this.lastBytes) / dt);
    this.smoothed = this.smoothed === null ? instant : this.smoothed * 0.7 + instant * 0.3;
    this.lastBytes = downloadedBytes;
    this.lastAt = nowMs;
    return this.smoothed;
  }
}

/** Seconds left at the current speed, or null when it cannot be estimated yet. */
export function etaSeconds(downloadedBytes: number, totalBytes: number, speedBps: number | null): number | null {
  if (!speedBps || speedBps <= 0 || totalBytes <= 0 || downloadedBytes >= totalBytes) return null;
  return (totalBytes - downloadedBytes) / speedBps;
}

/** «۱۲٫۵ مگابایت بر ثانیه» / «۸۵۰ کیلوبایت بر ثانیه». Digits are converted by the caller. */
export function formatSpeed(bytesPerSecond: number): string {
  if (!bytesPerSecond || bytesPerSecond <= 0) return '';
  if (bytesPerSecond < 1024 * 1024) return `${Math.max(1, Math.round(bytesPerSecond / 1024))} کیلوبایت بر ثانیه`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} مگابایت بر ثانیه`;
}

/** «حدود ۳ دقیقه مانده» / «حدود ۴۵ ثانیه مانده» / «حدود ۱ ساعت و ۵ دقیقه مانده». */
export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return `حدود ${Math.min(59, Math.max(1, Math.ceil(seconds)))} ثانیه مانده`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `حدود ${minutes} دقیقه مانده`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `حدود ${hours} ساعت و ${rest} دقیقه مانده` : `حدود ${hours} ساعت مانده`;
}
