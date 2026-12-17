import { describe, expect, it } from 'vitest';
import { IR_BRANDS, necPattern, sircPattern } from '@/cast/irCodes';

describe('IR patterns', () => {
  it('NEC frame: leader + 32 bits + stop', () => {
    const p = necPattern(0xe0e040bf);
    expect(p[0]).toBe(9000); expect(p[1]).toBe(4500);
    expect(p.length).toBe(2 + 64 + 1);
    expect(p[p.length - 1]).toBe(560);
  });
  it('NEC bit encoding LSB first', () => {
    const p = necPattern(1);
    expect(p[3]).toBe(1690); // first bit 1 = long space
    expect(p[5]).toBe(560);
  });
  it('Sony SIRC repeats 3 frames', () => {
    const p = sircPattern(0xa90, 12);
    expect(p.filter((v) => v === 2400).length).toBe(3);
  });
  it('every brand has power + volume codes', () => {
    for (const b of IR_BRANDS) {
      expect(b.codes.power, b.id).toBeDefined();
      expect(b.codes.volUp, b.id).toBeDefined();
      expect(b.pattern(b.codes.power!).length).toBeGreaterThan(10);
    }
  });
});
