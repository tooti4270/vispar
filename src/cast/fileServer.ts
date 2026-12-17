import { toast } from '@/components/Toast';
import type { DownloadItem } from '@/downloads/queue';

import { castNative } from './native';
import { castPlay, castSnapshot, type CastSnapshot } from './store';

/**
 * Play a file downloaded on this phone on the TV: the native module serves it over
 * the home Wi-Fi (HTTP + Range, so the TV player can seek) and the owner phone
 * tells the TV to play that URL. The Persian subtitle saved beside the download
 * is served the same way. Only the owner phone may do this, same as 'play'.
 */

export type DownloadPlayRequest = {
  type: 'movie' | 'serie';
  id: number;
  title: string;
  s?: number;
  e?: number;
  streamUrl: string;
  subtitleUrl?: string;
};

/** Why this device cannot send a download to the TV right now, or null when it can. */
export function ownerBlockReason(
  snap: Pick<CastSnapshot, 'role' | 'connectedTo' | 'isOwner'>,
): string | null {
  if (snap.role === 'tv') return 'این دستگاه خودش تلویزیون است';
  if (!snap.connectedTo) return 'اول به تلویزیون وصل شوید (بخش ریموت)';
  if (!snap.isOwner) return 'فقط صاحب ریموت می‌تواند روی تلویزیون پخش کند';
  return null;
}

export function downloadPlayRequest(
  item: DownloadItem,
  streamUrl: string,
  subtitleUrl?: string | null,
): DownloadPlayRequest {
  return {
    type: item.ctx?.type ?? 'movie',
    id: item.ctx?.id ?? 0,
    title: item.title,
    ...(item.ctx?.seasonIndex !== undefined ? { s: item.ctx.seasonIndex } : {}),
    ...(item.ctx?.episodeIndex !== undefined ? { e: item.ctx.episodeIndex } : {}),
    streamUrl,
    ...(subtitleUrl ? { subtitleUrl } : {}),
  };
}

/** Serve a finished download from this phone and start it on the connected TV. */
export async function playDownloadOnTv(item: DownloadItem): Promise<boolean> {
  const blocked = ownerBlockReason(castSnapshot());
  if (blocked) {
    toast(blocked, 'alert');
    return false;
  }
  if (item.status !== 'done' || !item.localUri) {
    toast('فایل دانلود روی گوشی پیدا نشد', 'alert');
    return false;
  }
  const n = castNative();
  // An older native build has the module but not serveFile: say so instead of crashing.
  if (!n || typeof n.serveFile !== 'function') {
    toast('پخش دانلود روی تلویزیون به نسخه‌ی جدید برنامه نیاز دارد', 'alert');
    return false;
  }
  let streamUrl: string | null = null;
  try {
    streamUrl = await n.serveFile(item.localUri, castSnapshot().connectedTo?.host ?? null);
  } catch {
    streamUrl = null;
  }
  if (!streamUrl) {
    toast('فایل روی شبکه‌ی خانه پخش نشد؛ وای‌فای گوشی و تلویزیون یکی باشد', 'alert');
    return false;
  }
  // The subtitle is a bonus: if it cannot be served, the film still plays.
  let subtitleUrl: string | null = null;
  if (item.subtitleLocalUri) {
    try {
      subtitleUrl = await n.serveFile(item.subtitleLocalUri, castSnapshot().connectedTo?.host ?? null);
    } catch {
      subtitleUrl = null;
    }
  }
  // Connection may have dropped during the awaits: recheck before claiming success.
  const blockedNow = ownerBlockReason(castSnapshot());
  if (blockedNow) {
    toast(blockedNow, 'alert');
    return false;
  }
  castPlay(downloadPlayRequest(item, streamUrl, subtitleUrl));
  return true;
}
