import { describe, expect, it } from 'vitest';

import type { Poster } from '@/api/types';
import { detailSyncUi, gridSyncUi, homeSyncUi, sanitizeSyncUi, syncKey, SYNC_CAPS, toSyncItem } from '@/cast/sync';

const poster = (id: number, over: Partial<Poster> = {}): Poster => ({
  id,
  type: 'movie',
  title: `Film ${id}`,
  description: 'desc',
  year: 2024,
  imdb: 7.5,
  rating: 0,
  duration: '1h 40m',
  image: 'https://img.example/p.jpg',
  cover: 'https://img.example/c.jpg',
  genres: [{ id: 1, title: 'درام' }],
  country: [{ id: 1, title: 'ایران', image: '' }],
  sources: [],
  ...over,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => poster(i + 1));

describe('sync descriptor builders', () => {
  it('toSyncItem keeps only the light fields', () => {
    expect(toSyncItem(poster(3))).toEqual({ type: 'movie', id: 3, title: 'Film 3', image: 'https://img.example/p.jpg', year: 2024, imdb: 7.5 });
  });

  it('home caps rails and items per rail', () => {
    const ui = homeSyncUi(Array.from({ length: 9 }, (_, i) => ({ title: `rail ${i}`, items: many(30) })));
    if (ui.kind !== 'home') throw new Error('kind');
    expect(ui.rails).toHaveLength(SYNC_CAPS.rails);
    expect(ui.rails[0].items).toHaveLength(SYNC_CAPS.railItems);
  });

  it('grid caps items and carries the live query', () => {
    const ui = gridSyncUi('جستجو', many(100), 'شهر');
    if (ui.kind !== 'grid') throw new Error('kind');
    expect(ui.items).toHaveLength(SYNC_CAPS.gridItems);
    expect(ui.query).toBe('شهر');
  });

  it('detail carries meta, qualities and capped episodes, and selects itself', () => {
    const ui = detailSyncUi(poster(7, { type: 'serie' }), {
      qualities: ['1080p', '1080p', '720p'],
      episodes: Array.from({ length: 20 }, (_, s) => ({ season: s, titles: Array.from({ length: 60 }, (_, e) => `ep ${e}`) })),
      selectedSeason: 2,
    });
    if (ui.kind !== 'detail') throw new Error('kind');
    expect(ui.selectedId).toBe('serie:7');
    expect(ui.item.genres).toBe('درام');
    expect(ui.item.country).toBe('ایران');
    expect(ui.qualities).toEqual(['1080p', '720p']);
    expect(ui.episodes).toHaveLength(SYNC_CAPS.seasons);
    const total = ui.episodes!.reduce((n, s) => n + s.titles.length, 0);
    expect(total).toBeLessThanOrEqual(SYNC_CAPS.episodeTitlesTotal);
    expect(ui.episodes![0].titles).toHaveLength(SYNC_CAPS.episodeTitlesPerSeason);
    expect(ui.selectedSeason).toBe(2);
  });
});

describe('sanitizeSyncUi on untrusted network input', () => {
  it('rejects garbage instead of throwing', () => {
    for (const raw of [null, undefined, 42, 'home', [], {}, { kind: 'nope' }, { kind: 'home' }, { kind: 'grid' }, { kind: 'detail' }, { kind: 'detail', item: { type: 'movie' } }]) {
      expect(sanitizeSyncUi(raw)).toBeNull();
    }
  });

  it('drops invalid items and clamps numbers', () => {
    const ui = sanitizeSyncUi({
      kind: 'grid',
      title: 'x',
      items: [
        { type: 'movie', id: 1, title: 'ok', image: 'https://a/b.jpg', year: 99999, imdb: 42 },
        { type: 'book', id: 2, title: 'bad type' },
        { type: 'serie', id: -3, title: 'bad id' },
        { type: 'serie', id: '4', title: 'string id' },
        null,
        'junk',
        { type: 'serie', id: 5.9, title: 123, image: 'javascript:alert(1)', year: 'x', imdb: NaN },
      ],
    });
    if (ui?.kind !== 'grid') throw new Error('kind');
    expect(ui.items).toHaveLength(2);
    expect(ui.items[0]).toMatchObject({ year: 2100, imdb: 10 });
    expect(ui.items[1]).toEqual({ type: 'serie', id: 5, title: '', image: '', year: 0, imdb: 0 });
  });

  it('caps every string length', () => {
    const long = 'a'.repeat(5000);
    const ui = sanitizeSyncUi({
      kind: 'detail',
      item: { type: 'movie', id: 1, title: long, image: `https://${long}`, cover: long, description: long, genres: long, country: long, duration: long },
      qualities: [long],
      episodes: [{ season: 0, titles: [long] }],
    });
    if (ui?.kind !== 'detail') throw new Error('kind');
    expect(ui.item.title).toHaveLength(SYNC_CAPS.title);
    expect(ui.item.image).toHaveLength(SYNC_CAPS.image);
    expect(ui.item.cover).toBe(''); // not an http(s) URL
    expect(ui.item.description).toHaveLength(SYNC_CAPS.description);
    expect(ui.item.genres).toHaveLength(SYNC_CAPS.genres);
    expect(ui.qualities[0]).toHaveLength(SYNC_CAPS.quality);
    expect(ui.episodes![0].titles[0]).toHaveLength(SYNC_CAPS.episodeTitle);
  });

  it('drops empty rails and a malformed selectedId', () => {
    const ui = sanitizeSyncUi({ kind: 'home', selectedId: 'movie:1;drop', rails: [{ title: 'empty', items: [] }, { title: 'ok', items: [{ type: 'movie', id: 1, title: 'a' }] }] });
    if (ui?.kind !== 'home') throw new Error('kind');
    expect(ui.rails).toHaveLength(1);
    expect(ui.selectedId).toBeUndefined();
  });

  it('syncKey is stable for equal content regardless of input field order', () => {
    const a = sanitizeSyncUi({ kind: 'grid', title: 't', items: [{ type: 'movie', id: 1, title: 'a', image: '', year: 0, imdb: 0 }] });
    const b = sanitizeSyncUi({ items: [{ imdb: 0, year: 0, image: '', title: 'a', id: 1, type: 'movie' }], title: 't', kind: 'grid' });
    expect(syncKey(a)).toBe(syncKey(b));
    expect(syncKey(null)).toBe('null');
    expect(syncKey(gridSyncUi('t', many(1)))).not.toBe(syncKey(gridSyncUi('t', many(2))));
  });
});
