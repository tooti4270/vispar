import { describe, expect, it, vi } from 'vitest';

// store.ts pulls in native/router modules at import time; the pure play-request
// helpers under test need none of them.
vi.mock('expo-router', () => ({ router: { push: vi.fn(), replace: vi.fn(), navigate: vi.fn() } }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('@/components/Toast', () => ({ toast: vi.fn() }));
vi.mock('@/lock/store', () => ({ isAppLocked: () => false }));
vi.mock('@/lib/persist', () => ({
  createPersistedStore: (_key: string, initial: unknown) => ({
    ready: Promise.resolve(),
    get: () => initial,
    set: vi.fn(),
    use: () => initial,
  }),
}));
vi.mock('@/cast/native', () => ({ CAST_PORT: 0, castNative: () => null }));

import { castSources, sanitizePlayRequest, validPlayRequest } from '@/cast/store';

const src = (n: number, quality = '720p') => ({ url: `https://cdn.example/f${n}.mp4`, quality, type: 'mp4' });

describe('sanitizePlayRequest', () => {
  it('keeps a normal movie request with sources', () => {
    const req = sanitizePlayRequest({ type: 'movie', id: 7, title: 'Film', sources: [src(1)], position: 42 });
    expect(req).toEqual({ type: 'movie', id: 7, title: 'Film', position: 42, sources: [src(1)] });
  });

  it('caps sources at 12 and de-duplicates by url', () => {
    const many = Array.from({ length: 20 }, (_, i) => src(i));
    const req = sanitizePlayRequest({ type: 'movie', id: 1, title: 'F', sources: [...many, src(0)] });
    expect(req?.sources).toHaveLength(12);
    expect(new Set(req?.sources?.map((s) => s.url)).size).toBe(12);
  });

  it('drops non-http(s) sources, streamUrl and subtitleUrl', () => {
    const req = sanitizePlayRequest({
      type: 'movie', id: 1, title: 'F',
      sources: [{ url: 'file:///etc/passwd', quality: '720p' }, { url: 'javascript:alert(1)', quality: '' }, src(2)],
      streamUrl: 'ftp://phone/file.mp4',
      subtitleUrl: 'data:text/plain;base64,AAAA',
    });
    expect(req?.sources).toEqual([src(2)]);
    expect(req?.streamUrl).toBeUndefined();
    expect(req?.subtitleUrl).toBeUndefined();
  });

  it('allows a LAN http streamUrl with id 0 (phone-download streaming)', () => {
    const req = sanitizePlayRequest({ type: 'movie', id: 0, title: 'Local', streamUrl: 'http://192.168.1.5:8080/movie.mp4' });
    expect(req?.streamUrl).toBe('http://192.168.1.5:8080/movie.mp4');
    expect(req?.id).toBe(0);
  });

  it('rejects id 0 without a streamUrl, and other invalid cores', () => {
    expect(sanitizePlayRequest({ type: 'movie', id: 0, title: 'F' })).toBeNull();
    expect(sanitizePlayRequest({ type: 'movie', id: 0, title: 'F', streamUrl: 'file:///x' })).toBeNull();
    expect(sanitizePlayRequest({ type: 'book', id: 1, title: 'F' })).toBeNull();
    expect(sanitizePlayRequest({ type: 'movie', id: -1, title: 'F' })).toBeNull();
    expect(sanitizePlayRequest({ type: 'movie', id: Number.NaN, title: 'F' })).toBeNull();
    expect(sanitizePlayRequest({ type: 'movie', id: 1, title: '  ' })).toBeNull();
    expect(sanitizePlayRequest(null)).toBeNull();
    expect(sanitizePlayRequest('play')).toBeNull();
    expect(validPlayRequest({ type: 'serie', id: 3, title: 'S', s: 0, e: 0 })).toBe(true);
    expect(validPlayRequest({ type: 'serie', id: 0, title: 'S' })).toBe(false);
  });

  it('strips unknown fields and bad indices, caps strings', () => {
    const req = sanitizePlayRequest({
      type: 'serie', id: 3.9, title: `  ${'x'.repeat(300)}  `, s: -1, e: 2.7, position: -5,
      evil: 'payload', sources: [{ url: 'https://a/b.mp4', quality: 'q'.repeat(80) }],
    } as never);
    expect(req?.id).toBe(3);
    expect(req?.title).toHaveLength(200);
    expect(req?.s).toBeUndefined();
    expect(req?.e).toBe(2);
    expect(req?.position).toBeUndefined();
    expect(req).not.toHaveProperty('evil');
    expect(req?.sources?.[0]?.quality).toHaveLength(40);
  });

  it('omits empty sources so the TV falls back to its own lookup', () => {
    expect(sanitizePlayRequest({ type: 'serie', id: 3, title: 'S', s: 0, e: 0, sources: [] })?.sources).toBeUndefined();
  });
});

describe('castSources', () => {
  it('puts the picked source first, then highest quality, http(s) only, capped', () => {
    const list = [src(1, '480p'), src(2, '1080p'), src(3, '720p'), { url: 'file:///x', quality: '2160p', type: '' }];
    expect(castSources(list, src(3).url).map((s) => s.quality)).toEqual(['720p', '1080p', '480p']);
    expect(castSources(list).map((s) => s.quality)).toEqual(['1080p', '720p', '480p']);
    expect(castSources(Array.from({ length: 20 }, (_, i) => src(i)))).toHaveLength(12);
    expect(castSources(undefined)).toEqual([]);
  });
});
