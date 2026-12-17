import { router } from 'expo-router';
import { memo, useEffect, useRef, useState, type RefObject } from 'react';
import { I18nManager, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useCast } from '@/cast/store';
import { selectedIdOf, type SyncDownloadItem, type SyncItem, type SyncScroll, type SyncUi } from '@/cast/sync';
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
 *
 * Scrolling follows the phone proportionally: the owner sends {t:'scroll'} fractions,
 * the store keeps the latest as snapshot.syncScroll {y, rails, seq}, and this screen
 * scrolls its outer view (and home rails) to the same fraction. Targets live in refs,
 * not state, so a scroll message never re-renders the mirrored body.
 */

type SyncScrollState = SyncScroll & { seq: number };

type ScrollTarget = {
  view: { scrollTo: (opts: { x?: number; y?: number; animated?: boolean }) => void } | null;
  content: number;
  viewport: number;
  appliedSeq: number;
  appliedContent: number;
  appliedAt: number;
};
const newTarget = (): ScrollTarget => ({ view: null, content: 0, viewport: 0, appliedSeq: -1, appliedContent: 0, appliedAt: 0 });

/**
 * Scroll a target to `fraction` of its scrollable range for message `seq`.
 * Each seq applies once; the only re-apply is a content-size change within a second
 * of applying (descriptor switch: the first apply may have used the previous screen's
 * content height), which must not fight a D-pad user scrolling later on their own.
 * When sizes are not measured yet, appliedSeq stays put and the size callbacks retry.
 */
function applyScroll(target: ScrollTarget, fraction: number, seq: number, horizontal: boolean, fromSizeChange = false) {
  if (!target.view || seq < target.appliedSeq) return;
  const range = target.content - target.viewport;
  if (range <= 0) {
    if (target.content > 0 && target.viewport > 0 && seq > target.appliedSeq) {
      target.appliedSeq = seq;
      target.appliedContent = target.content;
      target.appliedAt = Date.now();
      target.view.scrollTo({ x: 0, y: 0, animated: false });
    }
    return;
  }
  if (seq === target.appliedSeq) {
    const correcting = fromSizeChange && target.content !== target.appliedContent && Date.now() - target.appliedAt < 5000;
    if (!correcting) return;
  }
  target.appliedSeq = seq;
  target.appliedContent = target.content;
  target.appliedAt = Date.now();
  const offset = Math.round((horizontal && I18nManager.isRTL ? 1 - fraction : fraction) * range);
  target.view.scrollTo(horizontal ? { x: offset, animated: false } : { y: offset, animated: false });
}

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

function HomeSync({
  ui,
  railTargets,
  latestScroll,
}: {
  ui: Extract<SyncUi, { kind: 'home' }>;
  railTargets: RefObject<ScrollTarget[]>;
  latestScroll: RefObject<SyncScrollState | null>;
}) {
  const { gutter, posterWidth } = useLayout();
  const targetAt = (i: number) => (railTargets.current[i] ??= newTarget());
  const applyRail = (i: number, fromSizeChange = false) => {
    const scroll = latestScroll.current;
    const fraction = scroll?.rails[i];
    if (scroll && fraction !== undefined) applyScroll(targetAt(i), fraction, scroll.seq, true, fromSizeChange);
  };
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
          <ScrollView
            ref={(v) => {
              targetAt(ri).view = v;
            }}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 16, paddingHorizontal: gutter }}
            onLayout={(e) => {
              targetAt(ri).viewport = e.nativeEvent.layout.width;
              applyRail(ri, true);
            }}
            onContentSizeChange={(w) => {
              targetAt(ri).content = w;
              applyRail(ri, true);
            }}
          >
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
                  <View key={i} style={{ flexDirection: 'row', gap: 12, padding: 12, borderRadius: 12, backgroundColor: colors.surface, borderWidth: ui.selectedEpisode === i ? 2 : 0, borderColor: colors.accent }}>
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

const DOWNLOAD_STATUS_LABEL: Record<SyncDownloadItem['status'], string> = {
  queued: 'در صف',
  downloading: 'در حال دانلود',
  paused: 'متوقف',
  done: 'تمام شده',
  error: 'ناموفق',
};

function DownloadsSync({ ui }: { ui: Extract<SyncUi, { kind: 'downloads' }> }) {
  const { colors } = useTheme();
  const { gutter } = useLayout();
  return (
    <View style={{ gap: 20, paddingHorizontal: gutter }}>
      <Header title="دانلودها" />
      {ui.items.length ? (
        <View style={{ gap: 10 }}>
          {ui.items.map((item) => (
            <View key={item.id} style={{ gap: 8, padding: 14, borderRadius: 16, backgroundColor: colors.surface }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text size={15} weight={700} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text size={12} color="muted" numberOfLines={1}>
                    {[
                      DOWNLOAD_STATUS_LABEL[item.status],
                      item.quality ? faNum(item.quality) : null,
                      item.progress !== null && item.status !== 'done' ? `${faNum(Math.round(item.progress * 100))}٪` : null,
                      item.hasSubtitle ? 'زیرنویس فارسی کنار فایل' : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </View>
                {item.playable ? (
                  <View style={{ backgroundColor: colors.accentSoft, borderRadius: 999, paddingHorizontal: 10 }}>
                    <Text size={12} weight={700} color="accentText" line={1.8}>
                      قابل پخش روی تلویزیون
                    </Text>
                  </View>
                ) : null}
              </View>
              {item.progress !== null && item.status !== 'done' ? (
                <View style={{ height: 5, borderRadius: 3, backgroundColor: colors.surface2, overflow: 'hidden', direction: 'ltr' }}>
                  <View style={{ width: `${Math.round(item.progress * 100)}%`, height: '100%', backgroundColor: colors.accent }} />
                </View>
              ) : null}
            </View>
          ))}
        </View>
      ) : (
        <EmptyState title="دانلودی روی گوشی نیست" body="دانلودهای گوشی اینجا هم دیده می‌شوند." />
      )}
    </View>
  );
}

/** Memoized on the descriptor reference: the cast snapshot changes every second with
 *  player state, but an unchanged syncUi must not re-render rails on a weak TV.
 *  The scroll refs are stable, so scroll messages do not break the memo either. */
const SyncedBody = memo(function SyncedBody({
  ui,
  railTargets,
  latestScroll,
}: {
  ui: SyncUi;
  railTargets: RefObject<ScrollTarget[]>;
  latestScroll: RefObject<SyncScrollState | null>;
}) {
  return ui.kind === 'home' ? (
    <HomeSync ui={ui} railTargets={railTargets} latestScroll={latestScroll} />
  ) : ui.kind === 'grid' ? (
    <GridSync ui={ui} />
  ) : ui.kind === 'downloads' ? (
    <DownloadsSync ui={ui} />
  ) : (
    <DetailSync ui={ui} />
  );
});

export default function Synced() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const cast = useCast();
  const syncUi = cast.syncUi;
  const syncScroll = cast.syncScroll;
  const [outer] = useState(newTarget);
  const railTargets = useRef<ScrollTarget[]>([]);
  const latestScroll = useRef<SyncScrollState | null>(null);

  useEffect(() => {
    latestScroll.current = syncScroll;
    if (!syncScroll) return;
    applyScroll(outer, syncScroll.y, syncScroll.seq, false);
    railTargets.current.forEach((target, i) => {
      const fraction = syncScroll.rails[i];
      if (fraction !== undefined) applyScroll(target, fraction, syncScroll.seq, true);
    });
  }, [syncScroll, outer]);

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
    <ScrollView
      ref={(v) => {
        outer.view = v;
      }}
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ paddingTop: insets.top + 20, paddingBottom: 48 }}
      onLayout={(e) => {
        outer.viewport = e.nativeEvent.layout.height;
        const scroll = latestScroll.current;
        if (scroll) applyScroll(outer, scroll.y, scroll.seq, false, true);
      }}
      onContentSizeChange={(_w, h) => {
        outer.content = h;
        const scroll = latestScroll.current;
        if (scroll) applyScroll(outer, scroll.y, scroll.seq, false, true);
      }}
    >
      <SyncedBody ui={syncUi} railTargets={railTargets} latestScroll={latestScroll} />
    </ScrollView>
  );
}
