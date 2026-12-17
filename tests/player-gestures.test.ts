import { describe, expect, it } from 'vitest';

import { gestureMode, seekTarget, verticalValue } from '@/player/gestures';
import { shouldShowSkipIntro, SKIP_INTRO_SECONDS } from '@/player/skipIntro';

describe('player gestures', () => {
  it('ignores small movements (taps and long-press)', () => {
    expect(gestureMode(5, 5, 100, 800)).toBe('none');
    expect(gestureMode(23, 0, 100, 800)).toBe('none');
  });
  it('horizontal drag seeks, either direction', () => {
    expect(gestureMode(60, 10, 100, 800)).toBe('seek');
    expect(gestureMode(-60, 10, 700, 800)).toBe('seek');
  });
  it('vertical drag: right side volume, left side brightness', () => {
    expect(gestureMode(5, -60, 700, 800)).toBe('volume');
    expect(gestureMode(5, 60, 100, 800)).toBe('brightness');
  });
  it('seek target is MX-style: full width ~100s whatever the duration', () => {
    // Ali: the old half-duration mapping jumped minutes per centimetre on long films.
    expect(seekTarget(3600, 800, 800, 7200) - 3600).toBeCloseTo(100, -1);
    expect(seekTarget(900, 800, 800, 1800) - 900).toBeCloseTo(100, -1);
    const quarter = seekTarget(3600, 200, 800, 7200) - 3600;
    expect(quarter).toBeGreaterThan(15);
    expect(quarter).toBeLessThan(30);
    // No leap when the gesture locks in at the threshold.
    expect(seekTarget(3600, 24, 800, 7200)).toBe(3600);
    expect(seekTarget(50, -800, 800, 3600)).toBe(0);
    expect(seekTarget(3590, 800, 800, 3600)).toBe(3599);
    expect(seekTarget(600, 400, 800, 0)).toBe(600);
  });
  it('vertical value clamps 0..1, up increases', () => {
    expect(verticalValue(0.5, -150)).toBe(1);
    expect(verticalValue(0.5, 150)).toBe(0);
    expect(verticalValue(0.5, -75)).toBe(0.75);
  });
});

describe('skip intro seconds', () => {
  it('defaults to 60s, not 85', () => {
    expect(SKIP_INTRO_SECONDS).toBe(60);
  });
  it('honours a chosen length near the end of the window', () => {
    expect(shouldShowSkipIntro(170, 2700, 90)).toBe(true);
    expect(shouldShowSkipIntro(170, 240, 90)).toBe(false);
  });
});
