import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';

import { castSend, castSnapshot, useIsCastOwner } from './store';
import { scrollFraction, selectedIdOf, syncKey, type SyncScroll, type SyncUi } from './sync';

/**
 * Phone side of UI sync: mirror this screen to the TV while it is the focused screen.
 *
 * - Only the connected owner phone sends; guests and the TV itself never do (the TV
 *   opening a title from /synced must not echo a descriptor back).
 * - Trailing throttle (~250 ms) so search keystrokes coalesce; identical descriptors
 *   are deduped module-wide, so re-renders and back-navigation to an unchanged screen
 *   do not spam the TV — but back-navigation to a *different* screen re-sends that
 *   screen's descriptor, which is how "back" syncs for free.
 * - Losing owner/connection resets the dedupe, so reconnecting (or being promoted to
 *   owner) re-sends the current screen.
 * - `null` means "nothing to mirror yet" (e.g. detail still loading) and sends nothing;
 *   clearing the mirror is explicit via disconnect, so loading states never blank the TV.
 * - Scrolling sends its own lightweight `{t:'scroll', y, rails?}` fractions (see
 *   SyncScroll), leading+trailing throttled to ~120 ms and deduped by rounded value,
 *   so the TV follows the phone's finger without a descriptor per frame.
 */
let lastSentKey: string | null = null;

// ---------- scroll reporting ----------

/**
 * Which screen a scroll position belongs to. Descriptors derive their scope here;
 * scroll handlers pass the same string (home, grid:<title>, detail:<type>:<id>,
 * downloads), so returning to a screen restores *its* position, never the previous
 * screen's, and a screen never scrolled yet restores to the top.
 */
export function uiSyncScope(ui: SyncUi): string {
  switch (ui.kind) {
    case 'home':
      return 'home';
    case 'downloads':
      return 'downloads';
    case 'grid':
      return `grid:${ui.title}`;
    case 'detail':
      return `detail:${ui.selectedId ?? selectedIdOf(ui.item)}`;
  }
}

const SCROLL_THROTTLE_MS = 120;
const scrollByScope = new Map<string, SyncScroll>();
/** Scope of the currently focused mirrored screen; stale scopes never send. */
let currentScope: string | null = null;
let lastScrollKey = '';
let lastScrollScope: string | null = null;
let lastScrollSentAt = 0;
let scrollTimer: ReturnType<typeof setTimeout> | null = null;
let pendingScope: string | null = null;

const canSendScroll = () => {
  const s = castSnapshot();
  return s.role === 'phone' && !!s.connectedTo && s.isOwner;
};
const round3 = (n: number) => Math.round(n * 1000) / 1000;

function flushScroll(scope: string, force = false) {
  if (scrollTimer) clearTimeout(scrollTimer);
  scrollTimer = null;
  pendingScope = null;
  if (!canSendScroll()) return;
  // A trailing send for a screen the user already left must not yank the new one;
  // the new screen's descriptor send re-sends its own position right after.
  if (!force && currentScope && scope !== currentScope) return;
  const state = scrollByScope.get(scope) ?? { y: 0, rails: [] };
  const y = round3(state.y);
  const rails = state.rails.map(round3);
  const key = `${scope}|${y}|${rails.join(',')}`;
  if (!force && key === lastScrollKey) return;
  lastScrollKey = key;
  lastScrollScope = scope;
  lastScrollSentAt = Date.now();
  castSend({ t: 'scroll', y, ...(rails.length ? { rails } : {}) });
}

function scheduleScroll(scope: string) {
  if (!canSendScroll()) return;
  if (currentScope && scope !== currentScope) return;
  const wait = SCROLL_THROTTLE_MS - (Date.now() - lastScrollSentAt);
  if (wait <= 0) {
    flushScroll(scope);
    return;
  }
  pendingScope = scope;
  if (!scrollTimer) {
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      if (pendingScope) flushScroll(pendingScope);
    }, wait);
  }
}

/**
 * Record (and, when owner+connected, send) the vertical scroll fraction of a screen.
 * Recording happens even while disconnected, so reconnecting restores the position.
 * `rails`, when given, replaces the home-rail fractions; omitting it keeps them.
 */
export function reportUiScroll(y: number, rails?: number[], scope?: string) {
  const s = scope ?? currentScope ?? 'home';
  const prev = scrollByScope.get(s);
  scrollByScope.set(s, { y, rails: rails ?? prev?.rails ?? [] });
  scheduleScroll(s);
}

/** Record one home rail's horizontal fraction (descriptor rail index), keeping `y`. */
export function reportUiRailScroll(index: number, fraction: number, scope = 'home') {
  if (index < 0) return;
  const prev = scrollByScope.get(scope) ?? { y: 0, rails: [] };
  const rails = [...prev.rails];
  while (rails.length <= index) rails.push(0);
  rails[index] = fraction;
  scrollByScope.set(scope, { y: prev.y, rails });
  scheduleScroll(scope);
}

/** Forget a screen's recorded position (e.g. a library tab whose list remounts at top). */
export function resetUiScroll(scope: string) {
  scrollByScope.delete(scope);
}

/**
 * onScroll handler for a vertical ScrollView/FlatList: converts the event to a
 * fraction and reports it, composing any existing handler (e.g. the detail scrim).
 * Pair with scrollEventThrottle={16}; throttling/dedupe happen here.
 */
export function makeScrollHandler(onExtra?: (e: NativeSyntheticEvent<NativeScrollEvent>) => void, scope?: string) {
  return (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    onExtra?.(e);
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    reportUiScroll(scrollFraction(contentOffset.y, contentSize.height, layoutMeasurement.height), undefined, scope);
  };
}

// ---------- descriptor sync ----------

export function useUiSync(descriptor: SyncUi | null) {
  const canSend = useIsCastOwner();
  const [focused, setFocused] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const key = descriptor ? syncKey(descriptor) : null;
  const scope = descriptor ? uiSyncScope(descriptor) : null;
  const latest = useRef(descriptor);
  latest.current = descriptor;
  const latestScope = useRef(scope);
  latestScope.current = scope;
  // Set on focus gain / (re)connect: the next descriptor send must be followed by a
  // forced scroll re-send, because the TV may be showing this screen from the top
  // (fresh mount, reconnect) while the phone is scrolled halfway down.
  const restoreScroll = useRef(true);
  const wasCanSend = useRef(false);

  useFocusEffect(
    useCallback(() => {
      restoreScroll.current = true;
      if (latestScope.current) currentScope = latestScope.current;
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  useEffect(() => {
    if (canSend && !wasCanSend.current) restoreScroll.current = true;
    wasCanSend.current = canSend;
  }, [canSend]);

  useEffect(() => {
    if (focused && scope) currentScope = scope;
  }, [focused, scope]);

  useEffect(() => {
    if (!canSend) {
      lastSentKey = null;
      return;
    }
    if (!focused || !key || key === lastSentKey) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      // The screen may have blurred (or the descriptor moved on) while waiting.
      if (!latest.current || syncKey(latest.current) !== key) return;
      lastSentKey = key;
      castSend({ t: 'ui', ui: latest.current });
      // Scroll goes after the descriptor so the TV applies it to this screen (rails
      // included), not the previous one. Forced on focus/reconnect and on a scope
      // change (new screen/tab: recorded position, or top if never scrolled);
      // ordinary content updates on the same screen leave the TV where it is.
      const s = uiSyncScope(latest.current);
      if (restoreScroll.current || s !== lastScrollScope) flushScroll(s, true);
      restoreScroll.current = false;
    }, 250);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [canSend, focused, key]);
}
