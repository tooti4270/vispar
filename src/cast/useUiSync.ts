import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';

import { castSend, useIsCastOwner } from './store';
import { syncKey, type SyncUi } from './sync';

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
 */
let lastSentKey: string | null = null;

export function useUiSync(descriptor: SyncUi | null) {
  const canSend = useIsCastOwner();
  const [focused, setFocused] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const key = descriptor ? syncKey(descriptor) : null;
  const latest = useRef(descriptor);
  latest.current = descriptor;

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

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
    }, 250);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [canSend, focused, key]);
}
