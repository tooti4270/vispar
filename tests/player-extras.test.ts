import { describe, expect, it } from 'vitest';

import type { Poster } from '@/api/types';
import type { Library } from '@/library/store';
import { recommend } from '@/lib/recommend';
import { bookmarksFor, type Bookmark } from '@/player/bookmarks';

const poster = (id: number, genres: string[], imdb = 7): Poster =>
  ({ id, type: 'movie', title: `t${id}`, image: '', cover: '', year: 2020, imdb, genres: genres.map((title, i) => ({ id: i, title })) }) as Poster;

describe('recommendations', () => {
  it('scores by watched genres and excludes seen titles', () => {
    const library: Library = {
      favorites: [{ poster: poster(1, ['درام']), addedAt: 1 }],
      progress: {},
    };
    const out = recommend([poster(1, ['درام']), poster(2, ['درام'], 8), poster(3, ['کمدی'], 9)], library);
    expect(out.map((p) => p.id)).toEqual([2]);
  });
  it('empty history means no row', () => {
    expect(recommend([poster(2, ['درام'])], { favorites: [], progress: {} })).toEqual([]);
  });
});

describe('bookmarks', () => {
  const b = (id: string, key: string, position: number): Bookmark => ({ id, key, title: 'x', position, note: '', createdAt: 0 });
  it('filters by title and sorts by position', () => {
    expect(bookmarksFor([b('a', 'movie:1', 300), b('b', 'movie:2', 10), b('c', 'movie:1', 60)], 'movie:1').map((x) => x.id)).toEqual(['c', 'a']);
  });
  it('returns a stable empty array', () => {
    expect(bookmarksFor([], 'movie:1')).toBe(bookmarksFor([], 'movie:2'));
  });
});
