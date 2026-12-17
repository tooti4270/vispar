import * as Crypto from 'expo-crypto';

import { createPersistedStore } from '@/lib/persist';

/**
 * Optional PIN lock. Only a salted SHA-256 hash is stored, never the PIN itself.
 * This is a privacy screen for a shared phone, not encryption: the library data underneath
 * is still plain AsyncStorage, and the settings copy says so honestly.
 */

export type PinRecord = { salt: string; hash: string } | null;

export const lockStore = createPersistedStore<{ pin: PinRecord }>('vispar.lock', { pin: null }, (saved) => {
  const s = (saved ?? {}) as { pin?: unknown };
  const p = s.pin as { salt?: unknown; hash?: unknown } | null;
  return { pin: p && typeof p.salt === 'string' && typeof p.hash === 'string' ? { salt: p.salt, hash: p.hash } : null };
});

export const usePinSet = () => lockStore.use((s) => s.pin !== null);
export const isPinSet = () => lockStore.get().pin !== null;

/** PINs are 4–8 digits. */
export const isValidPin = (pin: string) => /^\d{4,8}$/.test(pin);

const toHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function hashPin(pin: string, salt: string): Promise<string> {
  // A few thousand rounds: a 4-digit PIN has only 10k possibilities, so make each guess cost.
  let value = `${salt}:${pin}`;
  for (let i = 0; i < 256; i++) value = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value);
  return value;
}

export async function setPin(pin: string): Promise<boolean> {
  if (!isValidPin(pin)) return false;
  const salt = toHex(Crypto.getRandomBytes(16));
  lockStore.set({ pin: { salt, hash: await hashPin(pin, salt) } });
  return true;
}

export async function verifyPin(pin: string): Promise<boolean> {
  const record = lockStore.get().pin;
  if (!record || !isValidPin(pin)) return false;
  return (await hashPin(pin, record.salt)) === record.hash;
}

export function removePin() {
  lockStore.set({ pin: null });
}

/** True while the PIN gate is showing; cast commands must not bypass it. */
let appLocked = false;
export const setAppLocked = (v: boolean) => { appLocked = v; };
/** Locked only counts when a PIN is actually configured: with no PIN there is
 *  nothing to unlock, so gates (e.g. cast commands) must not block. */
export const isAppLocked = () => appLocked && isPinSet();
