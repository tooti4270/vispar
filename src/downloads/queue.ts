import type { SegmentState } from './segments';

export type { SegmentState } from './segments';

/** Pure helpers for the internal download queue (unit-testable, no React Native). */

export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'done' | 'error';

export type DownloadItem = {
  id: string;
  url: string;
  title: string;
  quality: string;
  fileName: string;
  localUri: string | null;
  status: DownloadStatus;
  downloadedBytes: number;
  totalBytes: number;
  /** expo-file-system resume data, so a paused download survives an app restart. */
  resumeData: string | null;
  /** Multi-connection plan + per-segment progress; null/absent = single-connection download. */
  segments?: SegmentState[] | null;
  /** Smoothed live speed while downloading; cleared when paused, done or failed. */
  speedBps?: number | null;
  /** True while downloaded segments are being merged into the final file. */
  merging?: boolean;
  createdAt: number;
  /** Playback context, so a finished download opens in the player with progress/next-episode. */
  ctx?: { type: 'movie' | 'serie'; id: number; seasonIndex?: number; episodeIndex?: number };
  /** Persian subtitle URL to save next to the video (no on-device muxer exists). */
  subtitleUrl?: string;
  /** Local .fa.srt saved beside the finished video, when one was found. */
  subtitleLocalUri?: string | null;
};

/** Extension for the saved file, from the URL first and the API type second. */
export function downloadExtension(url: string, type?: string): string {
  const path = url.split(/[?#]/)[0] ?? url;
  const dot = path.lastIndexOf('.');
  const slash = path.lastIndexOf('/');
  const ext = dot > slash ? path.slice(dot + 1).toLowerCase() : '';
  if (/^[a-z0-9]{2,5}$/.test(ext)) return ext;
  const t = (type ?? '').toLowerCase().trim();
  return /^[a-z0-9]{2,5}$/.test(t) ? t : 'mp4';
}

export const downloadFileName = (id: string, url: string, type?: string) => `${id}.${downloadExtension(url, type)}`;

/** 0..1, or null when the server never said how big the file is. */
export function downloadProgress(item: Pick<DownloadItem, 'downloadedBytes' | 'totalBytes' | 'status'>): number | null {
  if (item.status === 'done') return 1;
  if (!item.totalBytes || item.totalBytes <= 0) return null;
  return Math.max(0, Math.min(1, item.downloadedBytes / item.totalBytes));
}

/** The oldest queued item, or null. The queue is strictly sequential. */
export function nextQueued(items: DownloadItem[]): DownloadItem | null {
  return items.filter((i) => i.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)[0] ?? null;
}

/** True when this URL is already queued, downloading, paused or finished. */
export const isAlreadyDownloaded = (items: DownloadItem[], url: string) =>
  items.some((i) => i.url === url && i.status !== 'error');

/** Human size in Persian units: «۸۵۰ مگابایت», «۱٫۴ گیگابایت». Digits are converted by the caller. */
export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} کیلوبایت`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} مگابایت`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} گیگابایت`;
}
