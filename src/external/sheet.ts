import type { ExternalKind } from './apps';

export type SheetRequest = {
  kind: ExternalKind;
  url: string;
  title: string;
  /** Present for players: play in Vispar's own player. */
  playInternal?: () => void;
  /** Shown under the title, e.g. why the built-in player is not offered for this file. */
  note?: string;
  /** Multi-episode download: every item is handed to the chosen downloader, one after another. */
  batch?: { url: string; title: string }[];
  /** Files the internal downloader can queue, with the metadata it needs. */
  internalItems?: { url: string; title: string; quality: string; type: string; ctx?: { type: 'movie' | 'serie'; id: number; seasonIndex?: number; episodeIndex?: number } }[];
};

type Listener = (r: SheetRequest | null) => void;
let listener: Listener | null = null;

export function openExternalSheet(r: SheetRequest) {
  listener?.(r);
}
export function closeExternalSheet() {
  listener?.(null);
}
export function setSheetListener(l: Listener | null) {
  listener = l;
}
