import type { Poster } from '@/api/types';
import type { Library } from '@/library/store';

/**
 * Taste-based picks, local only: genres from favorites + watched history score the
 * catalogue already loaded on home. Watched/favorited titles are excluded.
 */
export function recommend(catalogue: Poster[], library: Library, limit = 15): Poster[] {
  const genreScore = new Map<string, number>();
  const seen = new Set<string>();
  const bump = (genres: { title: string }[] | undefined, weight: number) => {
    for (const g of genres ?? []) genreScore.set(g.title, (genreScore.get(g.title) ?? 0) + weight);
  };
  for (const f of library.favorites) {
    seen.add(`${f.poster.type}:${f.poster.id}`);
    bump(f.poster.genres, 3);
  }
  for (const p of Object.values(library.progress)) {
    seen.add(`${p.poster.type}:${p.poster.id}`);
    bump(p.poster.genres, p.duration && p.position / p.duration > 0.5 ? 2 : 1);
  }
  if (!genreScore.size) return [];
  return catalogue
    .filter((p) => !seen.has(`${p.type}:${p.id}`))
    .map((p) => ({ p, score: (p.genres ?? []).reduce((s, g) => s + (genreScore.get(g.title) ?? 0), 0) + (p.imdb || 0) / 10 }))
    .filter((x) => x.score > 1)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.p);
}
