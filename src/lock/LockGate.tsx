import { useEffect, useRef, useState } from 'react';
import { AppState, Platform, View } from 'react-native';

import { Focusable } from '@/components/Focusable';
import { Icon } from '@/components/Icon';
import { LogoMark } from '@/components/Logo';
import { Text } from '@/components/Text';
import { faNum } from '@/lib/format';
import { useTheme } from '@/theme/ThemeProvider';

import { isPinSet, lockStore, setAppLocked, verifyPin } from './store';

/** Numeric pad shared by the lock screen and the settings PIN form. */
export function PinPad({ value, onChange, max = 8 }: { value: string; onChange: (v: string) => void; max?: number }) {
  const { colors } = useTheme();
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'];
  return (
    <View style={{ gap: 14, alignItems: 'center' }}>
      <View style={{ flexDirection: 'row', gap: 10, height: 16, direction: 'ltr' }}>
        {Array.from({ length: Math.max(4, value.length) }, (_, i) => (
          <View
            key={i}
            style={{
              width: 14,
              height: 14,
              borderRadius: 7,
              backgroundColor: i < value.length ? colors.accent : 'transparent',
              borderWidth: 2,
              borderColor: i < value.length ? colors.accent : colors.lineStrong,
            }}
          />
        ))}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', width: 252, gap: 12, direction: 'ltr' }}>
        {keys.map((k, i) =>
          k === '' ? (
            <View key={i} style={{ width: 76, height: 64 }} />
          ) : (
            <Focusable
              key={k}
              onPress={() => onChange(k === 'del' ? value.slice(0, -1) : value.length < max ? value + k : value)}
              accessibilityRole="button"
              accessibilityLabel={k === 'del' ? 'پاک کردن' : faNum(k)}
              ringRadius={32}
              style={{ width: 76, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface }}
            >
              {k === 'del' ? (
                <Icon name="back" size={24} />
              ) : (
                <Text size={26} weight={700}>
                  {faNum(k)}
                </Text>
              )}
            </Focusable>
          ),
        )}
      </View>
    </View>
  );
}

/**
 * Full-screen PIN gate. Locks at launch and whenever the app returns from the background.
 * Renders nothing when no PIN is set. Web/TV: the pad works with mouse/remote focus too.
 */
export function LockGate() {
  const { colors } = useTheme();
  const pinSet = lockStore.use((s) => s.pin !== null);
  const [ready, setReady] = useState(false);
  const [locked, setLocked] = useState(false);
  const [entry, setEntry] = useState('');
  const [wrong, setWrong] = useState(false);
  const checking = useRef(false);

  useEffect(() => {
    void lockStore.ready.then(() => {
      setReady(true);
      // Only a configured PIN locks anything. The unconditional setAppLocked(true)
      // here made cast commands report «تلویزیون قفل است» on TVs with no PIN at all.
      if (isPinSet()) { setLocked(true); setAppLocked(true); }
    });
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background' && isPinSet()) {
        setLocked(true); setAppLocked(true);
        setEntry('');
      }
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!locked || entry.length < 4 || checking.current) return;
    // Try as soon as a plausible PIN is complete; longer PINs keep accepting digits.
    const timer = setTimeout(async () => {
      checking.current = true;
      const ok = await verifyPin(entry);
      checking.current = false;
      if (ok) {
        setLocked(false); setAppLocked(false);
        setEntry('');
        setWrong(false);
      } else {
        // Keep the digits: a longer PIN may still be coming. Typing clears the warning.
        setWrong(true);
        if (entry.length >= 8) setEntry('');
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [entry, locked]);

  if (!ready || !pinSet || !locked) return null;
  return (
    <View
      accessibilityViewIsModal
      style={{
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 100,
        backgroundColor: colors.bg,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 22,
        padding: 24,
      }}
    >
      <LogoMark size={64} />
      <View style={{ alignItems: 'center', gap: 6 }}>
        <Text size={20} weight={800} accessibilityRole="header">
          قفل ویسپار
        </Text>
        <Text size={13} color={wrong ? 'danger' : 'muted'}>
          {wrong ? 'رمز اشتباه است؛ دوباره امتحان کنید' : 'رمز ورود را وارد کنید'}
        </Text>
      </View>
      <PinPad
        value={entry}
        onChange={(v) => {
          setWrong(false);
          setEntry(v);
        }}
      />
      {Platform.OS === 'web' ? (
        <Text size={11} color="muted">
          اگر رمز را فراموش کرده‌اید، داده‌های سایت را از مرورگر پاک کنید.
        </Text>
      ) : null}
    </View>
  );
}
