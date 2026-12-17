import { useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { posterPageMeta, usePageMeta } from '@/lib/pageMeta';
import { usePoster, useSeasons } from '@/api/hooks';
import type { Episode } from '@/api/types';
import { Art } from '@/components/Art';
import { Button } from '@/components/Button';
import { DetailHeader, DetailLoading } from '@/components/DetailHeader';
import { useStatusScrim } from '@/components/StatusScrim';
import { DetailTopNav } from '@/components/DetailHeader';
import { Focusable } from '@/components/Focusable';
import { Icon } from '@/components/Icon';
import { NotFound } from '@/components/NotFound';
import { QualitySheet } from '@/components/QualitySheet';
import { ErrorState, Skeleton } from '@/components/States';
import { Text } from '@/components/Text';
import { toast } from '@/components/Toast';
import { downloadMany, play, type PlayContext } from '@/external/actions';
import { copyLink } from '@/external/launch';
import { useDragScroll } from '@/hooks/useDragScroll';
import { useLayout } from '@/hooks/useLayout';
import { isFinished, lastEpisodeOf, progressKey, useProgressMap } from '@/library/store';
import { formatBytes } from '@/downloads/queue';
import { fetchFileSize } from '@/lib/fileSize';
import { faNum, isStreamOnly, shortQuality } from '@/lib/format';
import { appPlatform } from '@/lib/platform';
import { pickSource } from '@/lib/sources';
import { getSettings, type QualityPref } from '@/settings/store';
import { useTheme } from '@/theme/ThemeProvider';
import { castPlay, castSources, useIsCastOwner } from '@/cast/store';
import { detailSyncUi } from '@/cast/sync';
import { makeScrollHandler, useUiSync } from '@/cast/useUiSync';

export default function SeriesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { colors } = useTheme();
  // Text must not run under the status bar once the backdrop has scrolled away (#91).
  const scrim = useStatusScrim();
  // Room inside the page's scroll view (the window width minus its scrollbar), for the episode columns.
  const { contentWidth } = useLayout();
  const { isTV, isWide, width, gutter } = useLayout();
  const seasonDrag = useDragScroll();
  const seriesId = Number(id);
  const q = usePoster('serie', seriesId);
  // Before any early return: hooks must run in the same order on every render.
  usePageMeta(posterPageMeta(q.data, 'serie'));
  const seasons = useSeasons(q.data ? seriesId : null);
  const progress = useProgressMap();
  const [seasonIdx, setSeasonIdx] = useState(0);
  const [picked, setPicked] = useState<{ episode: Episode; s: number; e: number } | null>(null);
  const insets = useSafeAreaInsets();
  // Multi-episode download: selection mode over the current season's episodes.
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [batchQuality, setBatchQuality] = useState<QualityPref>(() => getSettings().defaultQuality);
  const last = useMemo(() => lastEpisodeOf(progress, seriesId), [progress, seriesId]);

  // Total size of the current selection, fetched lazily per file and cached; partial while
  // some hosts have not answered (or never do), so it is labelled as a minimum then.
  const [batchSize, setBatchSize] = useState<{ total: number; known: number; count: number } | null>(null);
  useEffect(() => {
    if (!selectMode || !selected.size) {
      setBatchSize(null);
      return;
    }
    let alive = true;
    const episodes = seasons.data?.[seasonIdx]?.episodes ?? [];
    const urls = [...selected]
      .sort((a, b) => a - b)
      .flatMap((i) => {
        const ep = episodes[i];
        if (!ep) return [];
        const downloadable = ep.sources.filter((src) => !isStreamOnly(src));
        const src = pickSource(downloadable.length ? downloadable : ep.sources, batchQuality);
        return src ? [src.url] : [];
      })
      .slice(0, 60);
    void Promise.all(urls.map((u) => fetchFileSize(u))).then((sizes) => {
      if (!alive) return;
      const known = sizes.filter((n): n is number => !!n);
      setBatchSize({ total: known.reduce((a, b) => a + b, 0), known: known.length, count: urls.length });
    });
    return () => {
      alive = false;
    };
  }, [selectMode, selected, batchQuality, seasonIdx, seasons.data]);

  const castOwner = useIsCastOwner();
  // Mirror this series (and the season being browsed) to a connected TV.
  useUiSync(
    useMemo(() => {
      const show = q.data;
      if (!show) return null;
      const list = seasons.data ?? [];
      return detailSyncUi(show, {
        qualities: (list[seasonIdx]?.episodes[0]?.sources ?? []).map((s) => shortQuality(s.quality) || s.quality),
        episodes: list.map((season, i) => ({ season: i, titles: season.episodes.map((ep) => ep.title) })),
        selectedSeason: seasonIdx,
        selectedEpisode: last?.episode && last.episode.seasonIndex === seasonIdx ? last.episode.episodeIndex : 0,
      });
    }, [q.data, seasons.data, seasonIdx, last]),
  );

  // Mirror scrolling to the TV, composed with the status-bar scrim handler.
  const onScroll = useMemo(() => makeScrollHandler(scrim.onScroll, `detail:serie:${seriesId}`), [scrim.onScroll, seriesId]);

  // Open on the season the user was last watching.
  useEffect(() => setSeasonIdx(last?.episode?.seasonIndex ?? 0), [seriesId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (q.isLoading) return <DetailLoading />;
  const show = q.data;
  if (!show) return <NotFound />;

  const list = seasons.data ?? [];
  const season = list[seasonIdx];
  const totalEpisodes = list.reduce((n, s) => n + s.episodes.length, 0);
  const extraMeta = list.length ? `${faNum(list.length)} فصل · ${faNum(totalEpisodes)} قسمت` : undefined;
  const seasonLabel = (i: number) => (list[i]?.title ? faNum(list[i].title) : `فصل ${faNum(i + 1)}`);
  const ctxFor = (s: number, e: number): PlayContext => ({ type: 'serie', id: show.id, title: show.title, seasonIndex: s, episodeIndex: e });

  const playEpisode = (s: number, e: number) => {
    const ep = list[s]?.episodes[e];
    if (!ep) return;
    const src = pickSource(ep.sources, getSettings().defaultQuality, { platform: appPlatform() });
    if (!src) {
      toast('برای این قسمت لینکی ثبت نشده', 'alert');
      return;
    }
    play(src, ctxFor(s, e));
  };

  const toggleSelected = (i: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  /** The chosen episodes with a downloadable (non-HLS) source at the batch quality. */
  const batchItems = () =>
    [...selected]
      .sort((a, b) => a - b)
      .flatMap((i) => {
        const ep = list[seasonIdx]?.episodes[i];
        if (!ep) return [];
        const downloadable = ep.sources.filter((src) => !isStreamOnly(src));
        const src = pickSource(downloadable.length ? downloadable : ep.sources, batchQuality);
        return src ? [{ source: src, title: `${show.title} · ${seasonLabel(seasonIdx)} · قسمت ${faNum(i + 1)}`, ctx: ctxFor(seasonIdx, i) }] : [];
      });

  const startBatchDownload = () => {
    const items = batchItems();
    if (!items.length) {
      toast('برای قسمت‌های انتخاب‌شده لینک دانلودی نیست', 'alert');
      return;
    }
    if (items.length < selected.size) toast(`برای ${faNum(selected.size - items.length)} قسمت لینک دانلود نبود`, 'alert');
    downloadMany(items);
    setSelectMode(false);
    setSelected(new Set());
  };

  // Primary action: continue the last episode (or the next one if it was finished), else S1E1.
  let target: { s: number; e: number; label: string } | null = null;
  if (last?.episode && list.length) {
    const { seasonIndex: s, episodeIndex: e } = last.episode;
    if (!isFinished(last)) target = { s, e, label: `ادامه‌ی ${seasonLabel(s)} · قسمت ${faNum(e + 1)}` };
    else if (list[s]?.episodes[e + 1]) target = { s, e: e + 1, label: `پخش ${seasonLabel(s)} · قسمت ${faNum(e + 2)}` };
    else if (list[s + 1]?.episodes.length) target = { s: s + 1, e: 0, label: `پخش ${seasonLabel(s + 1)} · قسمت ${faNum(1)}` };
  }
  if (!target && list[0]?.episodes.length) target = { s: 0, e: 0, label: `پخش ${seasonLabel(0)} · قسمت ${faNum(1)}` };

  const twoCols = isWide || isTV || width >= 700;
  // Episodes fill the width: two columns on tablets and TV, more on wide desktop windows.
  const epAvail = contentWidth - gutter * 2;
  // Smaller thumbnails on narrow phones, so the title keeps room next to them.
  const epArtW = width < 400 ? 112 : 136;
  const epCols = !twoCols ? 1 : isTV ? 2 : Math.max(2, Math.floor((epAvail + 14) / (440 + 14)));
  const epWidth = twoCols ? (isTV ? Math.min(560, (epAvail - 16) / 2) : Math.floor((epAvail - 14 * (epCols - 1)) / epCols)) : undefined;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
    <DetailTopNav />
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ paddingBottom: selectMode ? 190 : 48 }} onScroll={onScroll} scrollEventThrottle={16}>
      <DetailHeader
        poster={show}
        extraMeta={extraMeta}
        actions={
          <>
            {target ? (
            <Button
              label={target.label}
              icon="play"
              size="lg"
              hasTVPreferredFocus={isTV}
              style={{ flexGrow: 1 }}
              onPress={() => {
                setSeasonIdx(target!.s);
                playEpisode(target!.s, target!.e);
              }}
            />
          ) : seasons.isLoading ? (
            <Button label="در حال بارگذاری قسمت‌ها" icon="play" size="lg" loading style={{ flexGrow: 1 }} />
          ) : null}
            {castOwner ? (
            <Button
              label="پخش روی تلویزیون"
              icon="tv"
              variant="surface"
              size="lg"
              onPress={() => {
                const sIdx = target?.s ?? seasonIdx;
                const eIdx = target?.e ?? 0;
                const ep = list[sIdx]?.episodes[eIdx];
                const picked = ep ? pickSource(ep.sources, getSettings().defaultQuality, { platform: appPlatform() }) : null;
                castPlay({
                  type: 'serie', id: show.id, title: show.title, s: sIdx, e: eIdx,
                  // Target episode's sources, picked quality first; empty when seasons
                  // have not loaded, and then the TV resolves the episode itself.
                  ...(ep?.sources.length ? { sources: castSources(ep.sources, picked?.url) } : {}),
                });
              }}
            />
            ) : null}
          </>
        }
      >
        {seasons.isLoading ? (
          <View style={{ gap: 12 }}>
            <Skeleton style={{ height: 50, borderRadius: 16 }} />
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} style={{ height: 78, borderRadius: 12 }} />
            ))}
          </View>
        ) : seasons.error ? (
          <ErrorState error={seasons.error} onRetry={() => seasons.refetch()} compact />
        ) : list.length === 0 ? (
          <Text size={13} color="muted">
            هنوز قسمتی برای این سریال ثبت نشده است.
          </Text>
        ) : (
          <View style={{ gap: 14 }}>
            <ScrollView ref={seasonDrag} horizontal showsHorizontalScrollIndicator={false}>
              <View accessibilityRole="tablist" style={{ flexDirection: 'row', gap: 6, padding: 5, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line }}>
                {list.map((s, i) => {
                  const active = i === seasonIdx;
                  return (
                    <Focusable
                      key={s.id || i}
                      onPress={() => { setSeasonIdx(i); setSelected(new Set()); }}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      ringRadius={12}
                      style={{ minWidth: 84, height: 40, paddingHorizontal: 14, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: active ? colors.chipActiveBg : 'transparent' }}
                    >
                      <Text size={14} weight={active ? 800 : 600} color={active ? colors.chipActiveText : 'text2'} line={1.4}>
                        {seasonLabel(i)}
                      </Text>
                    </Focusable>
                  );
                })}
              </View>
            </ScrollView>

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <Text size={16} weight={800} accessibilityRole="header">
                قسمت‌ها
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Text size={12} color="muted">
                  {faNum(season?.episodes.length ?? 0)} قسمت
                </Text>
                {!isTV ? (
                  <Focusable
                    onPress={() => {
                      setSelectMode((v) => !v);
                      setSelected(new Set());
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={selectMode ? 'لغو انتخاب' : 'دانلود چندتایی'}
                    ringRadius={12}
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 6, height: 36, paddingHorizontal: 12, borderRadius: 12, backgroundColor: selectMode ? colors.accentSoft : colors.surface, borderWidth: 1, borderColor: colors.line }}
                  >
                    <Icon name={selectMode ? 'close' : 'download'} size={15} color={selectMode ? 'accentText' : 'text2'} />
                    <Text size={13} weight={700} color={selectMode ? 'accentText' : 'text2'}>
                      {selectMode ? 'لغو' : 'دانلود چندتایی'}
                    </Text>
                  </Focusable>
                ) : null}
              </View>
            </View>

            {selectMode ? (
              <Focusable
                onPress={() =>
                  setSelected((prev) =>
                    prev.size === (season?.episodes.length ?? 0) ? new Set() : new Set((season?.episodes ?? []).map((_, i) => i)),
                  )
                }
                accessibilityRole="button"
                accessibilityLabel="انتخاب همه‌ی قسمت‌های این فصل"
                ringRadius={12}
                style={{ alignSelf: 'flex-start', height: 36, paddingHorizontal: 12, borderRadius: 12, justifyContent: 'center', backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line }}
              >
                <Text size={13} weight={700} color="text2">
                  {selected.size === (season?.episodes.length ?? 0) && selected.size > 0 ? 'برداشتن انتخاب همه' : 'انتخاب همه‌ی فصل'}
                </Text>
              </Focusable>
            ) : null}

            <View style={{ gap: 14, flexDirection: twoCols ? 'row' : 'column', flexWrap: 'wrap' }}>
              {(season?.episodes ?? []).map((ep, i) => {
                const p = progress[progressKey('serie', show.id, ep.id || seasonIdx * 1000 + i)];
                const pct = p && p.duration ? Math.min(1, p.position / p.duration) : 0;
                const done = p ? isFinished(p) : false;
                const current = last?.episode?.seasonIndex === seasonIdx && last.episode.episodeIndex === i;
                return (
                  // A card per episode, so in several columns each row's play area and its qualities/download
                  // button read as one item.
                  <View key={ep.id || i} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, width: epWidth ?? '100%', padding: 8, borderRadius: 16, backgroundColor: colors.surface }}>
                    <Focusable
                      onPress={() => (selectMode ? toggleSelected(i) : playEpisode(seasonIdx, i))}
                      accessibilityRole="button"
                      accessibilityLabel={`پخش قسمت ${faNum(i + 1)}، ${ep.title}${done ? '، دیده شده' : ''}`}
                      ringRadius={12}
                      style={{ flex: 1, flexDirection: 'row', gap: 12 }}
                    >
                      {selectMode ? (
                        <View
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 8,
                            alignSelf: 'center',
                            alignItems: 'center',
                            justifyContent: 'center',
                            backgroundColor: selected.has(i) ? colors.accent : 'transparent',
                            borderWidth: 2,
                            borderColor: selected.has(i) ? colors.accent : colors.lineStrong,
                          }}
                        >
                          {selected.has(i) ? <Icon name="check" size={15} color={colors.onAccent} /> : null}
                        </View>
                      ) : null}
                      <Art uri={ep.image || show.cover} seed={show.id + i} radius={12} style={{ width: epArtW, height: Math.round(epArtW * 0.5735), alignItems: 'center', justifyContent: 'center' }}>
                        <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: 'rgba(8,8,12,0.65)', alignItems: 'center', justifyContent: 'center' }}>
                          <Icon name={done ? 'check' : 'play'} size={done ? 16 : 13} color="#F4F1EA" />
                        </View>
                        {pct > 0.02 ? (
                          <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, backgroundColor: 'rgba(255,255,255,0.25)', direction: 'ltr' }}>
                            <View style={{ width: `${pct * 100}%`, height: '100%', backgroundColor: colors.accent }} />
                          </View>
                        ) : null}
                      </Art>
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text size={12} weight={700} color={current ? 'accentText' : 'text2'}>
                          قسمت {faNum(i + 1)}
                          {done ? ' · دیده شده' : current ? ' · در حال تماشا' : ''}
                        </Text>
                        <Text size={14} weight={700} numberOfLines={1}>
                          {ep.title ? faNum(ep.title) : `قسمت ${faNum(i + 1)}`}
                        </Text>
                        <Text size={12} color="muted" numberOfLines={2}>
                          {[ep.duration ? faNum(ep.duration) : null, ep.description].filter(Boolean).join(' · ')}
                        </Text>
                      </View>
                    </Focusable>
                    {!selectMode ? (
                    <Focusable
                      onPress={() => setPicked({ episode: ep, s: seasonIdx, e: i })}
                      accessibilityRole="button"
                      accessibilityLabel={`کیفیت‌ها و دانلود قسمت ${faNum(i + 1)}`}
                      ringRadius={12}
                      style={{ width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' }}
                    >
                      <Icon name="more" size={20} color="muted" />
                    </Focusable>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>
        )}
      </DetailHeader>

      {selectMode ? (
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: 12 + insets.bottom,
            gap: 10,
            backgroundColor: colors.surface,
            borderTopWidth: 1,
            borderTopColor: colors.line,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text size={14} weight={800} style={{ flex: 1 }}>
              {selected.size
                ? `${faNum(selected.size)} قسمت انتخاب شده${batchSize?.total ? ` · ${batchSize.known < batchSize.count ? 'حداقل ' : ''}${faNum(formatBytes(batchSize.total))}` : ''}`
                : 'قسمت‌ها را انتخاب کنید'}
            </Text>
            {(['best', '1080', '720', '480'] as QualityPref[]).map((q) => (
              <Focusable
                key={q}
                onPress={() => setBatchQuality(q)}
                accessibilityRole="button"
                accessibilityState={{ selected: batchQuality === q }}
                accessibilityLabel={q === 'best' ? 'بهترین کیفیت' : `کیفیت ${faNum(q)}`}
                ringRadius={10}
                style={{
                  height: 34,
                  paddingHorizontal: 10,
                  borderRadius: 10,
                  justifyContent: 'center',
                  backgroundColor: batchQuality === q ? colors.chipActiveBg : colors.surface2,
                }}
              >
                <Text size={13} weight={700} color={batchQuality === q ? colors.chipActiveText : 'text2'}>
                  {q === 'best' ? 'بهترین' : faNum(q)}
                </Text>
              </Focusable>
            ))}
          </View>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Button
              label="کپی همه‌ی لینک‌ها"
              icon="link"
              variant="surface"
              disabled={!selected.size}
              style={{ flex: 1 }}
              onPress={() => {
                const items = batchItems();
                if (items.length) copyLink(items.map((i) => i.source.url).join('\n'));
                else toast('برای قسمت‌های انتخاب‌شده لینک دانلودی نیست', 'alert');
              }}
            />
            <Button label="دانلود" icon="download" disabled={!selected.size} style={{ flex: 1 }} onPress={startBatchDownload} />
          </View>
        </View>
      ) : null}

      <QualitySheet
        visible={!!picked}
        onClose={() => setPicked(null)}
        title={picked?.episode.title ? faNum(picked.episode.title) : picked ? `قسمت ${faNum(picked.e + 1)}` : ''}
        subtitle={picked ? `${show.title} · ${seasonLabel(picked.s)} · قسمت ${faNum(picked.e + 1)}` : undefined}
        sources={picked?.episode.sources ?? []}
        ctx={picked ? ctxFor(picked.s, picked.e) : ctxFor(0, 0)}
      />
    </ScrollView>
      {scrim.view}
    </View>
  );
}
