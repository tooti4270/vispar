import { ungzip } from 'pako';

import { decodeSubtitleBytes } from './encoding';
import { MAX_SUBTITLE_BYTES, parseSubtitles, type Cue } from './parse';

/**
 * Persian subtitle search on OpenSubtitles' legacy REST API.
 *
 * It needs no API key and no account (verified live 2026-12-16: search returns Persian results
 * and the .gz download inflates to a normal .srt). The newer api.opensubtitles.com requires a
 * key, and SubDL — the other big Farsi archive — requires one too, so this is the only source
 * that works out of the box. Downloads are gzip files; `pako` inflates them, then the existing
 * encoding sniffer handles the many Windows-1256 Persian files.
 */

export type OnlineSubtitle = {
  id: string;
  fileName: string;
  downloads: number;
  downloadUrl: string;
  movieName: string;
};

const BASE = 'https://rest.opensubtitles.org/search';
const TIMEOUT_MS = 12_000;

/** The legacy API rejects requests without a user agent it recognises. */
const HEADERS = { 'User-Agent': 'TemporaryUserAgent', 'X-User-Agent': 'TemporaryUserAgent' };

async function fetchWithTimeout(url: string): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { headers: HEADERS, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Search path for a title; episode searches narrow by season/episode when known. */
export function subtitleSearchUrl(title: string, year?: number, season?: number, episode?: number): string {
  const query = [title.trim(), season === undefined && year ? String(year) : ''].filter(Boolean).join(' ');
  const parts: string[] = [];
  if (episode !== undefined) parts.push(`episode-${episode}`);
  parts.push(`query-${encodeURIComponent(query)}`);
  if (season !== undefined) parts.push(`season-${season}`);
  parts.push('sublanguageid-per');
  // The legacy API wants the path segments in alphabetical order.
  return `${BASE}/${parts.sort().join('/')}`;
}

type RawResult = {
  IDSubtitleFile?: string;
  SubFileName?: string;
  SubDownloadsCnt?: string;
  SubDownloadLink?: string;
  MovieName?: string;
  SubFormat?: string;
};

/** Keeps usable .srt results, most-downloaded first, de-duplicated by file name. */
export function parseSubtitleResults(raw: unknown, limit = 12): OnlineSubtitle[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: OnlineSubtitle[] = [];
  for (const r of raw as RawResult[]) {
    const fileName = r.SubFileName ?? '';
    const downloadUrl = r.SubDownloadLink ?? '';
    if (!fileName || !downloadUrl || seen.has(fileName.toLowerCase())) continue;
    if (r.SubFormat && r.SubFormat.toLowerCase() !== 'srt') continue;
    seen.add(fileName.toLowerCase());
    out.push({
      id: r.IDSubtitleFile ?? downloadUrl,
      fileName,
      downloads: Number(r.SubDownloadsCnt ?? 0) || 0,
      downloadUrl,
      movieName: r.MovieName ?? '',
    });
  }
  return out.sort((a, b) => b.downloads - a.downloads).slice(0, limit);
}

/** Searches Persian subtitles for a title. Returns [] on any failure — never throws. */
export async function searchPersianSubtitles(title: string, year?: number, season?: number, episode?: number): Promise<OnlineSubtitle[]> {
  if (!title.trim()) return [];
  try {
    const res = await fetchWithTimeout(subtitleSearchUrl(title, year, season, episode));
    if (!res.ok) return [];
    return parseSubtitleResults(await res.json());
  } catch {
    return [];
  }
}

/** Downloads one result (.gz), inflates and parses it. Returns null on any failure. */
export async function downloadOnlineSubtitle(sub: OnlineSubtitle): Promise<Cue[] | null> {
  try {
    const res = await fetchWithTimeout(sub.downloadUrl);
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_SUBTITLE_BYTES) return null;
    const plain = bytes[0] === 0x1f && bytes[1] === 0x8b ? ungzip(bytes) : bytes;
    if (plain.length > MAX_SUBTITLE_BYTES) return null;
    const cues = parseSubtitles(decodeSubtitleBytes(plain));
    return cues.length ? cues : null;
  } catch {
    return null;
  }
}
