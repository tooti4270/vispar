import { describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {} },
}));
vi.mock('expo-crypto', async () => {
  const { createHash, randomBytes } = await import('node:crypto');
  return {
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    digestStringAsync: async (_a: string, data: string) => createHash('sha256').update(data).digest('hex'),
    getRandomBytes: (n: number) => new Uint8Array(randomBytes(n)),
  };
});

import { hashPin, isAppLocked, isPinSet, isValidPin, removePin, setAppLocked, setPin, verifyPin } from '@/lock/store';

describe('PIN lock', () => {
  it('accepts 4-8 digits only', () => {
    expect(isValidPin('1234')).toBe(true);
    expect(isValidPin('12345678')).toBe(true);
    expect(isValidPin('123')).toBe(false);
    expect(isValidPin('123456789')).toBe(false);
    expect(isValidPin('12a4')).toBe(false);
  });
  it('hashes with the salt and verifies only the right PIN', async () => {
    expect(await hashPin('1234', 'aa')).not.toBe(await hashPin('1234', 'bb'));
    expect(await setPin('4321')).toBe(true);
    expect(isPinSet()).toBe(true);
    expect(await verifyPin('4321')).toBe(true);
    expect(await verifyPin('1234')).toBe(false);
    removePin();
    expect(isPinSet()).toBe(false);
    expect(await verifyPin('4321')).toBe(false);
  });
  it('no PIN configured = never locked, even if the flag was set (cast gate)', async () => {
    removePin();
    setAppLocked(true); // the old LockGate bug set this unconditionally at launch
    expect(isAppLocked()).toBe(false);
    await setPin('4321');
    expect(isAppLocked()).toBe(true);
    setAppLocked(false);
    expect(isAppLocked()).toBe(false);
    removePin();
  });
});
