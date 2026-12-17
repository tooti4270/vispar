import type { Poster } from '@/api/types';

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

export type SyncUi =
  | { kind: 'home'; rails: { title: string; items: SyncItem[] }[]; selectedId?: string }
  | { kind: 'grid'; title: string; query?: string; items: SyncItem[]; selectedId?: string }
  | {
      kind: 'detail';
      item: SyncDetailItem;
      qualities: string[];
      episodes?: { season: number; titles: string[] }[];
      selectedSeason?: number;
      selectedId?: string;
    };

export const SYNC_CAPS = {
  rails: 5,
  railItems: 12,
  gridItems: 36,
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
    const sel = selectedId(raw.selectedId) ?? selectedIdOf(base);
    return {
      kind: 'detail',
      item,
      qualities,
      ...(episodes ? { episodes } : {}),
      ...(selectedSeason !== undefined ? { selectedSeason } : {}),
      selectedId: sel,
    };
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
  opts: { qualities?: string[]; episodes?: { season: number; titles: string[] }[]; selectedSeason?: number } = {},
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
  })!;
}
