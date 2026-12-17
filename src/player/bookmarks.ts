import { createPersistedStore } from '@/lib/persist';

/** A saved moment inside a title: «اینجا رو نشون کن». Local only. */
export type Bookmark = {
  id: string;
  /** progressKey() of the title/episode. */
  key: string;
  title: string;
  episodeLabel?: string;
  position: number;
  note: string;
  createdAt: number;
};

export const bookmarksStore = createPersistedStore<{ items: Bookmark[] }>('vispar.bookmarks', { items: [] }, (saved) => {
  const s = (saved ?? {}) as { items?: unknown };
  return { items: Array.isArray(s.items) ? (s.items as Bookmark[]).filter((b) => b && typeof b.position === 'number' && typeof b.key === 'string') : [] };
});

export function addBookmark(b: Omit<Bookmark, 'id' | 'createdAt'>): Bookmark {
  const item: Bookmark = { ...b, id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, createdAt: Date.now() };
  bookmarksStore.set((s) => ({ items: [item, ...s.items].slice(0, 500) }));
  return item;
}

export function removeBookmark(id: string) {
  bookmarksStore.set((s) => ({ items: s.items.filter((b) => b.id !== id) }));
}

const EMPTY: Bookmark[] = Object.freeze([]) as unknown as Bookmark[];
/** Bookmarks for one title/episode, oldest position first. Stable empty array (see AGENTS.md). */
export function bookmarksFor(items: Bookmark[], key: string | null): Bookmark[] {
  if (!key) return EMPTY;
  const mine = items.filter((b) => b.key === key).sort((a, b) => a.position - b.position);
  return mine.length ? mine : EMPTY;
}
export const useBookmarks = () => bookmarksStore.use((s) => s.items);
