import { describe, expect, it } from 'vitest';

import { shouldShowSkipIntro } from '@/player/skipIntro';

describe('skip intro', () => {
  it('shows during the opening minutes of a long video', () => {
    expect(shouldShowSkipIntro(30, 2700)).toBe(true);
    expect(shouldShowSkipIntro(179, 2700)).toBe(true);
  });
  it('hides later, at the very start, and for short clips', () => {
    expect(shouldShowSkipIntro(180, 2700)).toBe(false);
    expect(shouldShowSkipIntro(1, 2700)).toBe(false);
    expect(shouldShowSkipIntro(30, 300)).toBe(false);
    expect(shouldShowSkipIntro(30, 0)).toBe(false);
  });
});
