import type { Poster } from '@/api/types';
import { downloadProgress, type DownloadItem, type DownloadStatus } from '@/downloads/queue';

/**
 * "One app, two screens" UI sync: the owner phone sends a light descriptor of what it is
 * showing, and the TV renders the same content natively from that state (no video mirror,
 * so no lag). Payloads stay small for the TV (Android 9, 1.5 GB RAM): posters only, capped
 * counts and string lengths, no sources/URLs beyond artwork.
 *
 * Everything arriving over the LAN is untrusted: `sanitizeSyncUi` validates and caps any
 * network payload before the TV stores or renders it, so a malformed message can at worst
 * clear the synced screen, never crash it. The phone builders run through the same
 * sanitizer, so what is sent is exactly what the TV would accept.
 */

export type SyncItem = {
  type: 'movie' | 'serie';
  id: number;
  title: string;
  image: string;
  year: number;
  imdb: number;
};

export type SyncDetailItem = SyncItem & {
  cover: string;
  description: string;
  genres: string;
  country: string;
  duration: string;
};

/** One phone download, mirrored to the TV. No URL/local path ever crosses: the file
 *  stays on the phone; `playable` only says a finished file exists there. */
export type SyncDownloadItem = {
  id: string;
  title: string;
  quality: string;
  status: DownloadStatus;
  /** 0..1, or null when the total size is unknown. */
  progress: number | null;
  playable: boolean;
  hasSubtitle: boolean;
};

export type SyncUi =
  | { kind: 'home'; rails: { title: string; items: SyncItem[] }[]; selectedId?: string }
  | { kind: 'grid'; title: string; query?: string; items: SyncItem[]; selectedId?: string }
  | {
      kind: 'detail';
      item: SyncDetailItem;
      qualities: string[];
      episodes?: { season: number; titles: string[] }[];
      selectedSeason?: number;
      selectedEpisode?: number;
      selectedId?: string;
    }
  | { kind: 'downloads'; items: SyncDownloadItem[] };

/**
 * Scroll position of the mirrored screen, as fractions (0..1) so phone and TV can
 * have different content/viewport sizes: `y` is the vertical fraction
 * offset/(contentHeight-viewportHeight); `rails[i]` is the same for home rail i
 * (descriptor rail order). Sent as its own lightweight `{t:'scroll', y, rails?}`
 * message, far more often than descriptors.
 */
export type SyncScroll = { y: number; rails: number[] };

export const SYNC_CAPS = {
  rails: 8,
  railItems: 20,
  gridItems: 120,
  qualities: 12,
  seasons: 10,
  episodeTitlesPerSeason: 40,
  episodeTitlesTotal: 400,
  title: 160,
  railTitle: 80,
  gridTitle: 80,
  query: 120,
  image: 500,
  description: 1200,
  genres: 200,
  country: 120,
  duration: 40,
  quality: 40,
  episodeTitle: 120,
  downloadItems: 50,
  downloadId: 80,
  scrollRails: 8,
} as const;

export const selectedIdOf = (item: Pick<SyncItem, 'type' | 'id'>) => `${item.type}:${item.id}`;

type PosterLike = Pick<Poster, 'type' | 'id' | 'title' | 'image' | 'year' | 'imdb'>;

export function toSyncItem(p: PosterLike): SyncItem {
  return { type: p.type, id: p.id, title: p.title, image: p.image, year: p.year, imdb: p.imdb };
}

// ---------- sanitizing untrusted input ----------

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** Scroll offset as a 0..1 fraction of the scrollable range; 0 when nothing can scroll. */
export function scrollFraction(offset: number, content: number, viewport: number): number {
  const range = content - viewport;
  if (!Number.isFinite(offset) || !Number.isFinite(range) || range <= 0) return 0;
  return clamp01(offset / range);
}

/**
 * Horizontal fraction-from-start. In RTL Android, scrollX starts at max (the start
 * edge) and decreases to 0 at the far end, so raw offset/range would report an
 * untouched rail as fully scrolled. Normalize so 0 always means "at the start".
 */
export function horizontalScrollFraction(offset: number, content: number, viewport: number, rtl: boolean): number {
  const f = scrollFraction(offset, content, viewport);
  return rtl ? 1 - f : f;
}

/**
 * Validate + clamp a `{t:'scroll'}` payload from the network. Returns null when `y`
 * is not a finite number (the TV then keeps its current position). Rail entries keep
 * their index: a garbage entry becomes 0 rather than shifting later rails.
 */
export function sanitizeScroll(raw: unknown): SyncScroll | null {
  if (!isObj(raw)) return null;
  if (typeof raw.y !== 'number' || !Number.isFinite(raw.y)) return null;
  const rails = arr(raw.rails)
    .slice(0, SYNC_CAPS.scrollRails)
    .map((r) => (typeof r === 'number' && Number.isFinite(r) ? round4(clamp01(r)) : 0));
  return { y: round4(clamp01(raw.y)), rails };
}

/** Artwork only over http(s); anything else (data:, file:, garbage) becomes no image. */
function imageUrl(v: unknown): string {
  const s = str(v, SYNC_CAPS.image);
  return /^https?:\/\//i.test(s) ? s : '';
}

function syncItem(v: unknown): SyncItem | null {
  if (!isObj(v)) return null;
  if (v.type !== 'movie' && v.type !== 'serie') return null;
  const id = typeof v.id === 'number' && Number.isFinite(v.id) ? Math.floor(v.id) : 0;
  if (id <= 0) return null;
  const year = typeof v.year === 'number' && Number.isFinite(v.year) ? Math.min(2100, Math.max(0, Math.floor(v.year))) : 0;
  const imdb = typeof v.imdb === 'number' && Number.isFinite(v.imdb) ? Math.min(10, Math.max(0, v.imdb)) : 0;
  return { type: v.type, id, title: str(v.title, SYNC_CAPS.title), image: imageUrl(v.image), year, imdb };
}

function syncItems(v: unknown, cap: number): SyncItem[] {
  const out: SyncItem[] = [];
  for (const raw of arr(v)) {
    if (out.length >= cap) break;
    const item = syncItem(raw);
    if (item) out.push(item);
  }
  return out;
}

function selectedId(v: unknown): string | undefined {
  return typeof v === 'string' && /^(movie|serie):\d{1,12}$/.test(v) ? v : undefined;
}

const DOWNLOAD_STATUSES: readonly DownloadStatus[] = ['queued', 'downloading', 'paused', 'done', 'error'];

function syncDownloadItems(v: unknown): SyncDownloadItem[] {
  const out: SyncDownloadItem[] = [];
  const seen = new Set<string>();
  for (const raw of arr(v)) {
    if (out.length >= SYNC_CAPS.downloadItems) break;
    if (!isObj(raw)) continue;
    const id = str(raw.id, SYNC_CAPS.downloadId);
    if (!id || seen.has(id)) continue;
    if (!DOWNLOAD_STATUSES.includes(raw.status as DownloadStatus)) continue;
    seen.add(id);
    out.push({
      id,
      title: str(raw.title, SYNC_CAPS.title),
      quality: str(raw.quality, SYNC_CAPS.quality),
      status: raw.status as DownloadStatus,
      progress:
        typeof raw.progress === 'number' && Number.isFinite(raw.progress) ? Math.round(clamp01(raw.progress) * 1000) / 1000 : null,
      playable: raw.playable === true,
      hasSubtitle: raw.hasSubtitle === true,
    });
  }
  return out;
}

/**
 * Validate + cap a descriptor from the network (or from a builder below).
 * Returns null for anything malformed, which the TV treats as "clear the synced screen".
 * Field order in the result is fixed, so `syncKey` is a stable dedupe key.
 */
export function sanitizeSyncUi(raw: unknown): SyncUi | null {
  if (!isObj(raw)) return null;
  if (raw.kind === 'home') {
    if (!Array.isArray(raw.rails)) return null;
    const rails = arr(raw.rails)
      .slice(0, SYNC_CAPS.rails)
      .filter(isObj)
      .map((r) => ({ title: str(r.title, SYNC_CAPS.railTitle), items: syncItems(r.items, SYNC_CAPS.railItems) }))
      .filter((r) => r.items.length > 0);
    const sel = selectedId(raw.selectedId);
    return { kind: 'home', rails, ...(sel ? { selectedId: sel } : {}) };
  }
  if (raw.kind === 'grid') {
    if (!Array.isArray(raw.items)) return null;
    const query = str(raw.query, SYNC_CAPS.query);
    const sel = selectedId(raw.selectedId);
    return {
      kind: 'grid',
      title: str(raw.title, SYNC_CAPS.gridTitle),
      ...(query ? { query } : {}),
      items: syncItems(raw.items, SYNC_CAPS.gridItems),
      ...(sel ? { selectedId: sel } : {}),
    };
  }
  if (raw.kind === 'detail') {
    const base = syncItem(raw.item);
    if (!base || !isObj(raw.item)) return null;
    const item: SyncDetailItem = {
      ...base,
      cover: imageUrl(raw.item.cover),
      description: str(raw.item.description, SYNC_CAPS.description),
      genres: str(raw.item.genres, SYNC_CAPS.genres),
      country: str(raw.item.country, SYNC_CAPS.country),
      duration: str(raw.item.duration, SYNC_CAPS.duration),
    };
    const qualities: string[] = [];
    for (const q of arr(raw.qualities)) {
      if (qualities.length >= SYNC_CAPS.qualities) break;
      const s = str(q, SYNC_CAPS.quality).trim();
      if (s && !qualities.includes(s)) qualities.push(s);
    }
    let episodes: { season: number; titles: string[] }[] | undefined;
    if (Array.isArray(raw.episodes)) {
      episodes = [];
      let total = 0;
      for (const s of arr(raw.episodes).slice(0, SYNC_CAPS.seasons)) {
        if (!isObj(s) || total >= SYNC_CAPS.episodeTitlesTotal) continue;
        const season = typeof s.season === 'number' && Number.isFinite(s.season) ? Math.min(99, Math.max(0, Math.floor(s.season))) : episodes.length;
        const titles = arr(s.titles)
          .slice(0, Math.min(SYNC_CAPS.episodeTitlesPerSeason, SYNC_CAPS.episodeTitlesTotal - total))
          .map((t) => str(t, SYNC_CAPS.episodeTitle));
        total += titles.length;
        episodes.push({ season, titles });
      }
      if (!episodes.length) episodes = undefined;
    }
    const selectedSeason =
      typeof raw.selectedSeason === 'number' && Number.isFinite(raw.selectedSeason)
        ? Math.min(99, Math.max(0, Math.floor(raw.selectedSeason)))
        : undefined;
    const selectedEpisode =
      typeof raw.selectedEpisode === 'number' && Number.isFinite(raw.selectedEpisode)
        ? Math.min(999, Math.max(0, Math.floor(raw.selectedEpisode)))
        : undefined;
    const sel = selectedId(raw.selectedId) ?? selectedIdOf(base);
    return {
      kind: 'detail',
      item,
      qualities,
      ...(episodes ? { episodes } : {}),
      ...(selectedSeason !== undefined ? { selectedSeason } : {}),
      ...(selectedEpisode !== undefined ? { selectedEpisode } : {}),
      selectedId: sel,
    };
  }
  if (raw.kind === 'downloads') {
    if (!Array.isArray(raw.items)) return null;
    return { kind: 'downloads', items: syncDownloadItems(raw.items) };
  }
  return null;
}

/** Stable dedupe/equality key. Descriptors from builders/sanitizer have fixed field order. */
export const syncKey = (ui: SyncUi | null): string => (ui ? JSON.stringify(ui) : 'null');

// ---------- phone-side builders (capped by the same sanitizer) ----------

export function homeSyncUi(rails: { title: string; items: PosterLike[] }[]): SyncUi {
  return sanitizeSyncUi({ kind: 'home', rails: rails.map((r) => ({ title: r.title, items: r.items.map(toSyncItem) })) })!;
}

export function gridSyncUi(title: string, items: PosterLike[], query?: string): SyncUi {
  return sanitizeSyncUi({ kind: 'grid', title, query, items: items.map(toSyncItem) })!;
}

export function detailSyncUi(
  poster: Poster,
  opts: { qualities?: string[]; episodes?: { season: number; titles: string[] }[]; selectedSeason?: number; selectedEpisode?: number } = {},
): SyncUi {
  return sanitizeSyncUi({
    kind: 'detail',
    item: {
      ...toSyncItem(poster),
      cover: poster.cover,
      description: poster.description,
      genres: poster.genres.map((g) => g.title).filter(Boolean).join('، '),
      country: poster.country.map((c) => c.title).filter(Boolean).join('، '),
      duration: poster.duration ?? '',
    },
    qualities: opts.qualities ?? [],
    episodes: opts.episodes,
    selectedSeason: opts.selectedSeason,
    selectedEpisode: opts.selectedEpisode,
  })!;
}

/** Mirror the phone's download queue. Progress is rounded by the sanitizer, so the
 *  descriptor only changes when the displayed percent actually moves. */
export function downloadsSyncUi(items: readonly DownloadItem[]): SyncUi {
  return sanitizeSyncUi({
    kind: 'downloads',
    items: items.map((i) => ({
      id: i.id,
      title: i.title,
      quality: i.quality,
      status: i.status,
      progress: downloadProgress(i),
      playable: i.status === 'done' && !!i.localUri,
      hasSubtitle: !!i.subtitleLocalUri,
    })),
  })!;
}
