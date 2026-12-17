import { router } from 'expo-router';
import { memo } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useCast } from '@/cast/store';
import { selectedIdOf, type SyncItem, type SyncUi } from '@/cast/sync';
import { Art } from '@/components/Art';
import { Button } from '@/components/Button';
import { Focusable } from '@/components/Focusable';
import { openPoster } from '@/components/PosterCard';
import { EmptyState } from '@/components/States';
import { Text } from '@/components/Text';
import { useLayout } from '@/hooks/useLayout';
import { faNum, faScore, faYear, joinMeta } from '@/lib/format';
import { useTheme } from '@/theme/ThemeProvider';
import { radius } from '@/theme/tokens';

/**
 * TV side of "one app, two screens": renders the owner phone's current screen natively
 * from the synced descriptor (see src/cast/sync.ts) — same content, no video mirror.
 *
 * Cards are deliberately lighter than PosterCard: that component subscribes per card to
 * favorites/progress/settings, which is wasted work on a 1.5 GB Android 9 TV for a
 * read-mostly mirror. Pressing a card still opens the title on the TV itself.
 * This screen never sends a descriptor (useUiSync is owner-phone only), so navigating
 * here cannot loop back to the phone.
 */

const SyncCard = memo(function SyncCard({ item, width, selected, preferred }: { item: SyncItem; width: number; selected?: boolean; preferred?: boolean }) {
  const { colors } = useTheme();
  const meta = joinMeta(faYear(item.year), item.imdb ? `IMDb ${faScore(item.imdb)}` : null, item.type === 'serie' ? 'سریال' : null);
  return (
    <Focusable
      onPress={() => openPoster(item)}
      grow
      ringRadius={radius.poster}
      accessibilityRole="link"
      accessibilityLabel={joinMeta(item.title, meta)}
      hasTVPreferredFocus={preferred}
      style={{ width, gap: 6 }}
    >
      <View style={{ borderRadius: radius.poster + 3, borderWidth: 3, borderColor: selected ? colors.accent : 'transparent' }}>
        <Art uri={item.image} seed={item.id} radius={radius.poster} style={{ width: width - 6, height: Math.round((width - 6) * 1.5) }} />
      </View>
      <Text size={13} weight={600} numberOfLines={1}>
        {item.title}
      </Text>
      {meta ? (
        <Text size={12} color="muted" numberOfLines={1} line={1.4}>
          {meta}
        </Text>
      ) : null}
    </Focusable>
  );
});

function Header({ title }: { title: string }) {
  const { colors } = useTheme();
  const { isTV } = useLayout();
  return (
    <View style={{ gap: 6 }}>
      <View style={{ alignSelf: 'flex-start', backgroundColor: colors.accentSoft, borderRadius: 999, paddingHorizontal: 10 }}>
        <Text size={12} weight={700} color="accentText" line={1.8}>
          همگام با گوشی
        </Text>
      </View>
      <Text size={isTV ? 32 : 26} weight={800} accessibilityRole="header" numberOfLines={2}>
        {title}
      </Text>
    </View>
  );
}

function HomeSync({ ui }: { ui: Extract<SyncUi, { kind: 'home' }> }) {
  const { gutter, posterWidth } = useLayout();
  return (
    <View style={{ gap: 28 }}>
      <View style={{ paddingHorizontal: gutter }}>
        <Header title="خانه" />
      </View>
      {ui.rails.map((rail, ri) => (
        <View key={`${rail.title}-${ri}`} style={{ gap: 12 }}>
          <Text size={18} weight={800} style={{ paddingHorizontal: gutter }}>
            {rail.title}
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 16, paddingHorizontal: gutter }}>
            {rail.items.map((item, i) => (
              <SyncCard key={selectedIdOf(item)} item={item} width={posterWidth} selected={ui.selectedId === selectedIdOf(item)} preferred={ri === 0 && i === 0} />
            ))}
          </ScrollView>
        </View>
      ))}
      {ui.rails.length === 0 ? <EmptyState title="در حال بارگذاری روی گوشی…" /> : null}
    </View>
  );
}

function GridSync({ ui }: { ui: Extract<SyncUi, { kind: 'grid' }> }) {
  const { gutter, posterWidth } = useLayout();
  return (
    <View style={{ gap: 20, paddingHorizontal: gutter }}>
      <Header title={ui.query ? `جستجو: ${ui.query}` : ui.title || 'ویسپار'} />
      {ui.items.length ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16 }}>
          {ui.items.map((item, i) => (
            <SyncCard key={selectedIdOf(item)} item={item} width={posterWidth} selected={ui.selectedId === selectedIdOf(item)} preferred={i === 0} />
          ))}
        </View>
      ) : (
        <EmptyState title={ui.query ? 'نتیجه‌ای پیدا نشد' : 'چیزی برای نمایش نیست'} />
      )}
    </View>
  );
}

function DetailSync({ ui }: { ui: Extract<SyncUi, { kind: 'detail' }> }) {
  const { colors } = useTheme();
  const { gutter, isTV } = useLayout();
  const item = ui.item;
  const meta = joinMeta(
    item.type === 'serie' ? 'سریال' : 'فیلم',
    faYear(item.year),
    item.duration ? faNum(item.duration) : null,
    item.country,
    item.imdb ? `IMDb ${faScore(item.imdb)}` : null,
  );
  const openSeason = ui.episodes?.find((s) => s.season === ui.selectedSeason) ?? ui.episodes?.[0];
  return (
    <View style={{ gap: 20 }}>
      {item.cover ? <Art uri={item.cover} seed={item.id} radius={0} style={{ height: isTV ? 300 : 200 }} /> : null}
      <View style={{ paddingHorizontal: gutter, gap: 20 }}>
        <Header title={item.title} />
        <View style={{ flexDirection: 'row', gap: 24, alignItems: 'flex-start' }}>
          <View style={{ borderRadius: radius.poster + 3, borderWidth: 3, borderColor: colors.accent }}>
            <Art uri={item.image} seed={item.id} radius={radius.poster} style={{ width: isTV ? 200 : 130, height: Math.round((isTV ? 200 : 130) * 1.5) }} />
          </View>
          <View style={{ flex: 1, gap: 12 }}>
            {meta ? (
              <Text size={15} color="text2">
                {meta}
              </Text>
            ) : null}
            {item.genres ? (
              <Text size={14} color="muted">
                {item.genres}
              </Text>
            ) : null}
            {item.description ? (
              <Text size={15} color="text2" line={1.9} numberOfLines={6}>
                {item.description}
              </Text>
            ) : null}
            {ui.qualities.length ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {ui.qualities.map((q) => (
                  <View key={q} style={{ backgroundColor: colors.surface2, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 4 }}>
                    <Text size={13} weight={700} line={1.6}>
                      {faNum(q)}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
            <View style={{ alignSelf: 'flex-start' }}>
              <Button label="باز کردن در تلویزیون" icon="play" size="lg" hasTVPreferredFocus={isTV} onPress={() => openPoster(item)} />
            </View>
          </View>
        </View>
        {ui.episodes?.length ? (
          <View style={{ gap: 14 }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {ui.episodes.map((s) => {
                const active = openSeason?.season === s.season;
                return (
                  <View
                    key={s.season}
                    style={{
                      borderRadius: 999,
                      paddingHorizontal: 14,
                      paddingVertical: 5,
                      backgroundColor: active ? colors.chipActiveBg : colors.surface,
                      borderWidth: active ? 0 : 1,
                      borderColor: colors.line,
                    }}
                  >
                    <Text size={14} weight={active ? 800 : 600} color={active ? colors.chipActiveText : 'text2'} line={1.6}>
                      {`فصل ${faNum(s.season + 1)} · ${faNum(s.titles.length)} قسمت`}
                    </Text>
                  </View>
                );
              })}
            </View>
            {openSeason ? (
              <View style={{ gap: 8 }}>
                {openSeason.titles.map((title, i) => (
                  <View key={i} style={{ flexDirection: 'row', gap: 12, padding: 12, borderRadius: 12, backgroundColor: colors.surface }}>
                    <Text size={14} weight={800} color="accentText">
                      {faNum(i + 1)}
                    </Text>
                    <Text size={14} weight={600} numberOfLines={1} style={{ flex: 1 }}>
                      {title ? faNum(title) : `قسمت ${faNum(i + 1)}`}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** Memoized on the descriptor reference: the cast snapshot changes every second with
 *  player state, but an unchanged syncUi must not re-render rails on a weak TV. */
const SyncedBody = memo(function SyncedBody({ ui }: { ui: SyncUi }) {
  return ui.kind === 'home' ? <HomeSync ui={ui} /> : ui.kind === 'grid' ? <GridSync ui={ui} /> : <DetailSync ui={ui} />;
});

export default function Synced() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { syncUi } = useCast();

  if (!syncUi) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <EmptyState title="گوشی‌ای در حال همگام‌سازی نیست" body="از گوشی به تلویزیون وصل شوید تا صفحه‌ی گوشی اینجا هم دیده شود.">
          <Button label="بازگشت به خانه" onPress={() => router.navigate('/')} />
        </EmptyState>
      </View>
    );
  }
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ paddingTop: insets.top + 20, paddingBottom: 48 }}>
      <SyncedBody ui={syncUi} />
    </ScrollView>
  );
}
