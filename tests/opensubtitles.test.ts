import { describe, expect, it } from 'vitest';

import { parseSubtitleResults, subtitleSearchUrl } from '@/lib/subtitles/opensubtitles';

describe('OpenSubtitles Persian search', () => {
  it('builds alphabetical legacy search paths', () => {
    expect(subtitleSearchUrl('Dune Part Two', 2024)).toBe(
      'https://rest.opensubtitles.org/search/query-Dune%20Part%20Two%202024/sublanguageid-per',
    );
    expect(subtitleSearchUrl('Breaking Bad', 2008, 1, 2)).toBe(
      'https://rest.opensubtitles.org/search/episode-2/query-Breaking%20Bad/season-1/sublanguageid-per',
    );
  });
  it('keeps srt results, dedupes and sorts by downloads', () => {
    const raw = [
      { IDSubtitleFile: '1', SubFileName: 'a.srt', SubDownloadsCnt: '10', SubDownloadLink: 'https://x/1.gz', SubFormat: 'srt' },
      { IDSubtitleFile: '2', SubFileName: 'A.srt', SubDownloadsCnt: '99', SubDownloadLink: 'https://x/2.gz', SubFormat: 'srt' },
      { IDSubtitleFile: '3', SubFileName: 'b.sub', SubDownloadsCnt: '50', SubDownloadLink: 'https://x/3.gz', SubFormat: 'sub' },
      { IDSubtitleFile: '4', SubFileName: 'c.srt', SubDownloadsCnt: '30', SubDownloadLink: 'https://x/4.gz', SubFormat: 'srt' },
      { IDSubtitleFile: '5', SubFileName: '', SubDownloadLink: 'https://x/5.gz' },
    ];
    expect(parseSubtitleResults(raw).map((r) => r.id)).toEqual(['4', '1']);
    expect(parseSubtitleResults(null)).toEqual([]);
    expect(parseSubtitleResults({})).toEqual([]);
  });
});
