import { describe, expect, it } from 'vitest';

import {
  etaSeconds,
  formatEta,
  formatSpeed,
  planSegments,
  segmentDone,
  segmentDownloaded,
  segmentRemaining,
  segmentsDownloaded,
  shouldSegment,
  SpeedMeter,
  SEGMENTED_MIN_BYTES,
  type SegmentState,
} from '@/downloads/segments';
import { migrateSettings } from '@/settings/store';

const seg = (start: number, end: number, parts: SegmentState['parts'] = []): SegmentState => ({ start, end, parts });

describe('segment planning', () => {
  it('splits evenly and covers the whole file without gaps or overlaps', () => {
    const plan = planSegments(1000, 8);
    expect(plan).toHaveLength(8);
    expect(plan[0]).toEqual(seg(0, 124));
    expect(plan[7]?.end).toBe(999);
    for (let i = 1; i < plan.length; i++) expect(plan[i]?.start).toBe((plan[i - 1]?.end ?? 0) + 1);
    expect(plan.reduce((sum, s) => sum + (s.end - s.start + 1), 0)).toBe(1000);
  });

  it('gives the remainder bytes to the earliest segments', () => {
    const plan = planSegments(10, 4);
    expect(plan.map((s) => s.end - s.start + 1)).toEqual([3, 3, 2, 2]);
    expect(plan.map((s) => [s.start, s.end])).toEqual([
      [0, 2],
      [3, 5],
      [6, 7],
      [8, 9],
    ]);
  });

  it('never plans more segments than bytes, and handles degenerate input', () => {
    expect(planSegments(3, 16)).toHaveLength(3);
    expect(planSegments(0, 8)).toEqual([]);
    expect(planSegments(100, 1)).toEqual([seg(0, 99)]);
    expect(planSegments(100, 0)).toEqual([seg(0, 99)]);
  });
});

describe('segment resume math', () => {
  it('requests only the missing tail after a pause', () => {
    const s = seg(100, 199, [{ uri: 'p0', bytes: 40 }]);
    expect(segmentDownloaded(s)).toBe(40);
    expect(segmentRemaining(s)).toEqual({ start: 140, end: 199 });
    expect(segmentDone(s)).toBe(false);
  });

  it('sums multiple parts from repeated pauses', () => {
    const s = seg(0, 99, [
      { uri: 'p0', bytes: 30 },
      { uri: 'p1', bytes: 25 },
    ]);
    expect(segmentRemaining(s)).toEqual({ start: 55, end: 99 });
  });

  it('is done exactly at the segment length and never over-counts', () => {
    const done = seg(0, 99, [{ uri: 'p0', bytes: 100 }]);
    expect(segmentDone(done)).toBe(true);
    expect(segmentRemaining(done)).toBeNull();
    const over = seg(0, 99, [{ uri: 'p0', bytes: 5000 }]);
    expect(segmentDownloaded(over)).toBe(100);
    expect(segmentsDownloaded([done, seg(100, 149, [{ uri: 'p1', bytes: 10 }])])).toBe(110);
  });
});

describe('fallback decision', () => {
  const big = SEGMENTED_MIN_BYTES * 4;
  it('segments only with range support, known size, big file and >1 connection', () => {
    expect(shouldSegment({ rangeSupported: true, totalBytes: big }, 8)).toBe(true);
    expect(shouldSegment({ rangeSupported: true, totalBytes: big }, 1)).toBe(false);
    expect(shouldSegment({ rangeSupported: false, totalBytes: big }, 8)).toBe(false);
    expect(shouldSegment({ rangeSupported: true, totalBytes: null }, 8)).toBe(false);
    expect(shouldSegment({ rangeSupported: true, totalBytes: SEGMENTED_MIN_BYTES - 1 }, 8)).toBe(false);
    expect(shouldSegment({ rangeSupported: true, totalBytes: SEGMENTED_MIN_BYTES }, 4)).toBe(true);
  });
});

describe('speed and ETA', () => {
  it('needs two samples, then smooths', () => {
    const meter = new SpeedMeter();
    expect(meter.sample(0, 0)).toBeNull();
    expect(meter.sample(1024 * 1024, 1000)).toBe(1024 * 1024);
    const next = meter.sample(1024 * 1024 + 512 * 1024, 2000);
    expect(next).toBeCloseTo(1024 * 1024 * 0.7 + 512 * 1024 * 0.3);
  });

  it('ignores samples that are too close together and never goes negative', () => {
    const meter = new SpeedMeter();
    meter.sample(1000, 0);
    expect(meter.sample(2000, 100)).toBeNull();
    expect(meter.sample(500, 2000)).toBe(0);
  });

  it('estimates remaining time only when it can', () => {
    expect(etaSeconds(0, 1000, 100)).toBe(10);
    expect(etaSeconds(1000, 1000, 100)).toBeNull();
    expect(etaSeconds(0, 1000, null)).toBeNull();
    expect(etaSeconds(0, 0, 100)).toBeNull();
  });

  it('formats speed and ETA in Persian units', () => {
    expect(formatSpeed(12.5 * 1024 * 1024)).toBe('12.5 مگابایت بر ثانیه');
    expect(formatSpeed(850 * 1024)).toBe('850 کیلوبایت بر ثانیه');
    expect(formatSpeed(0)).toBe('');
    expect(formatEta(45)).toBe('حدود 45 ثانیه مانده');
    expect(formatEta(180)).toBe('حدود 3 دقیقه مانده');
    expect(formatEta(3900)).toBe('حدود 1 ساعت و 5 دقیقه مانده');
    expect(formatEta(null)).toBe('');
  });
});

describe('download connections setting', () => {
  it('defaults to 8 and rejects corrupt values', () => {
    expect(migrateSettings({}).downloadConnections).toBe(8);
    expect(migrateSettings({ downloadConnections: 16 }).downloadConnections).toBe(16);
    expect(migrateSettings({ downloadConnections: 1 }).downloadConnections).toBe(1);
    expect(migrateSettings({ downloadConnections: 7 }).downloadConnections).toBe(8);
    expect(migrateSettings({ downloadConnections: 'fast' }).downloadConnections).toBe(8);
  });
});
