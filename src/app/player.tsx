import { useEvent, useEventListener } from 'expo';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { LinearGradient } from 'expo-linear-gradient';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, BackHandler, Linking, PanResponder, Platform, ScrollView, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ContentType, Source } from '@/api/types';
import { Button } from '@/components/Button';
import { CrashScreen } from '@/components/CrashScreen';
import { goBack } from '@/components/DetailHeader';
import { Focusable } from '@/components/Focusable';
import { Icon, type IconName } from '@/components/Icon';
import { NotFound } from '@/components/NotFound';
import { Text } from '@/components/Text';
import { toast } from '@/components/Toast';
import { castHandoffSources, castPlayNextFromQueue, registerCastPlayer } from '@/cast/store';
import { downloadsSupported, enqueueDownloads } from '@/downloads/engine';
import { download, playInternal } from '@/external/actions';
import { copyLink } from '@/external/launch';
import * as Clipboard from 'expo-clipboard';
import { explainPlaybackError, isBlockedByBrowser, playableUrl, upgradeToHttps } from '@/lib/media';
import { openExternalSheet } from '@/external/sheet';
import { useLayout } from '@/hooks/useLayout';
import { useRemote } from '@/hooks/useRemote';
import { canResume, getProgress, progressKey, saveProgress, snapshot } from '@/library/store';
import { faClock, faNum, shortQuality, isStreamOnly, qualityLabel, qualityRank } from '@/lib/format';
import { liftLabel, liftPx, stepLift, SUBTITLE_LIFTS } from '@/lib/subtitlePosition';
import { canPlayInApp, containerLabel, containerOf, likelyUnsupportedOn } from '@/lib/containers';
import { appPlatform } from '@/lib/platform';
import { candidatesFor, pickSource, sortSources } from '@/lib/sources';
import { SeekBar } from '@/player/SeekBar';
import { shouldShowSkipIntro } from '@/player/skipIntro';
import { gestureMode, seekTarget, verticalValue, type GestureMode } from '@/player/gestures';
import { addBookmark, bookmarksFor, removeBookmark, useBookmarks } from '@/player/bookmarks';
import { usePlayContext } from '@/player/usePlayContext';
import { observeWebVideoError, type WebVideoLike } from '@/player/webVideoError';
import { SubtitleOverlay } from '@/components/SubtitleOverlay';
import { useSubtitles } from '@/hooks/useSubtitles';
import { downloadOnlineSubtitle, searchPersianSubtitles, type OnlineSubtitle } from '@/lib/subtitles/opensubtitles';
import { subtitleHint } from '@/lib/subtitles/parse';
import { subtitleKey } from '@/lib/subtitles/store';
import { isPersianTrack, subtitleLinkFrom } from '@/lib/subtitles/tracks';
import { getSettings, setSetting, useSetting, type SubtitleBackground, type SubtitleSize } from '@/settings/store';
import { useTheme } from '@/theme/ThemeProvider';

/** A player crash returns to the previous screen instead of replacing the whole app. */
export function ErrorBoundary({ error, retry }: { error: Error; retry: () => Promise<void> }) {
  return <CrashScreen error={error} retry={() => void retry()} onBack={goBack} />;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const FIT_NEXT = { contain: 'cover', cover: 'fill', fill: 'contain' } as const;
const FIT_LABEL = { contain: 'اصلی', cover: 'پر کردن', fill: 'کشیده' } as const;
/** Persian/Arabic letter normalization for dialogue search (yeh, kaf, teh marbuta, diacritics). */
const normFa = (s: string) => s.replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/ة/g, 'ه').replace(/[ً-ٰٟ]/g, '').replace(/\s+/g, ' ');

/** Sleep timer lives outside the component: autoplay-next remounts the player screen. */
let sleepTimerAt: number | null = null;
let sleepTimerEpisodeEnd = false;
/** Brightness before the player first touched it, restored on unmount. */
let originalBrightness: number | null = null;
let brightnessTouched = false;
let playerMounted = false;

type Menu = null | 'quality' | 'speed' | 'more' | 'subtitles' | 'subStyle' | 'subSearch' | 'sleep' | 'bookmarks' | 'dialogue';

const SUB_SIZES: [SubtitleSize, string][] = [
  ['sm', 'کوچک'],
  ['md', 'معمولی'],
  ['lg', 'بزرگ'],
];
const SUB_BACKGROUNDS: [SubtitleBackground, string][] = [
  ['none', 'بدون'],
  ['soft', 'نیمه‌شفاف'],
  ['solid', 'تیره'],
];

function CtrlButton({ icon, label, onPress, size = 48, iconSize = 24, filled }: { icon: IconName; label: string; onPress: () => void; size?: number; iconSize?: number; filled?: boolean }) {
  return (
    <Focusable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      ringRadius={size / 2}
      style={{ width: size, height: size, borderRadius: size / 2, alignItems: 'center', justifyContent: 'center', backgroundColor: filled ? 'rgba(255,255,255,0.16)' : 'transparent' }}
    >
      <Icon name={icon} size={iconSize} color="#F4F1EA" />
    </Focusable>
  );
}

function PillButton({ icon, text, label, onPress }: { icon: IconName; text?: string; label: string; onPress: () => void }) {
  return (
    <Focusable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} ringRadius={12} style={{ height: 40, paddingHorizontal: 10, borderRadius: 12, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <Icon name={icon} size={20} color="#F4F1EA" />
      {text ? (
        <Text size={13} weight={700} color="#F4F1EA">
          {text}
        </Text>
      ) : null}
    </Focusable>
  );
}

/** Section title inside a player menu (not focusable). */
function MenuHeading({ text }: { text: string }) {
  return (
    <Text size={12} weight={700} color="#A7A3B3" style={{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: 4 }}>
      {text}
    </Text>
  );
}

function MenuRow({ label, sub, selected, preferred, onPress }: { label: string; sub?: string; selected?: boolean; preferred?: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Focusable
      onPress={onPress}
      accessibilityRole="menuitem"
      accessibilityState={{ selected: !!selected }}
      {...(preferred ? ({ hasTVPreferredFocus: true } as object) : {})}
      ringRadius={12}
      style={{ minHeight: 52, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 12, flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: selected ? 'rgba(255,255,255,0.1)' : 'transparent' }}
    >
      <View style={{ flex: 1 }}>
        <Text size={14} weight={selected ? 800 : 600} color="#F4F1EA">
          {label}
        </Text>
        {sub ? (
          <Text size={12} color="#A7A3B3">
            {sub}
          </Text>
        ) : null}
      </View>
      {selected ? <Icon name="check" size={18} color={colors.accent} /> : null}
    </Focusable>
  );
}

export default function PlayerScreen() {
  // Keep the screen on while playing. On web the wake lock may not be active yet when we leave
  // (and some browsers refuse it), so both calls swallow their errors instead of surfacing them.
  useEffect(() => {
    playerMounted = true;
    // Restore the pre-player brightness when leaving, whatever cinema/gestures did.
    return () => {
      if (brightnessTouched && Platform.OS !== 'web') {
        const restore = originalBrightness;
        originalBrightness = null;
        brightnessTouched = false;
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const Brightness = require('expo-brightness') as typeof import('expo-brightness');
          // Android: drop the window override entirely (adaptive brightness back).
          // iOS has no override concept: put back the captured value.
          if (Platform.OS === 'android') Brightness.restoreSystemBrightnessAsync().catch(() => {});
          else if (restore !== null) Brightness.setBrightnessAsync(restore).catch(() => {});
        } catch {
          // Native module absent.
        }
      }
      playerMounted = false;
      // Sleep timer belongs to this viewing session: if no player remounts
      // (autoplay-next) within 3s, clear it instead of leaking to the next title.
      setTimeout(() => {
        if (!playerMounted) { sleepTimerAt = null; sleepTimerEpisodeEnd = false; }
      }, 3000);
    };
  }, []);
  useEffect(() => {
    const tag = 'vispar-player';
    activateKeepAwakeAsync(tag).catch(() => {});
    return () => {
      Promise.resolve()
        .then(() => deactivateKeepAwake(tag))
        .catch(() => {});
    };
  }, []);
  const params = useLocalSearchParams<{ url?: string; q?: string; title?: string; type?: string; id?: string; s?: string; e?: string; pos?: string; subtitleUrl?: string }>();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { isTV, isWeb, isWide, width, height: screenH } = useLayout();
  const skip = useSetting('skipSeconds');
  const skipIntroSeconds = useSetting('skipIntroSeconds');
  const backgroundAudio = useSetting('backgroundAudio');
  const autoQuality = useSetting('autoQuality');
  const autoplayNext = useSetting('autoplayNext');
  const [fit, setFit] = useState(getSettings().videoFit);

  const type = params.type === 'movie' || params.type === 'serie' ? (params.type as ContentType) : undefined;
  const id = Number(params.id ?? 0);
  const sIdx = params.s !== undefined ? Number(params.s) : undefined;
  const eIdx = params.e !== undefined ? Number(params.e) : undefined;
  const ctx = usePlayContext(type, id, sIdx, eIdx);

  const fallbackSource = useMemo<Source | null>(() => (params.url ? { id: 0, quality: params.q ?? '', type: '', url: params.url } : null), [params.url, params.q]);
  const sources = useMemo(() => {
    if (ctx.sources.length) return sortSources(ctx.sources);
    // Cast play: every source the phone carried, so a dead first link can fall back.
    const carried = castHandoffSources(type, id).map((c, i) => ({ id: -1 - i, quality: c.quality, type: c.type ?? '', url: c.url }));
    if (carried.length) return carried;
    return fallbackSource ? [fallbackSource] : [];
  }, [ctx.sources, fallbackSource, type, id]);
  const [current, setCurrent] = useState<Source | null>(fallbackSource);
  useEffect(() => {
    // Opened without a URL (e.g. from "continue watching"): use the default quality once known.
    if (!current && ctx.sources.length) setCurrent(pickSource(ctx.sources, getSettings().defaultQuality, { platform: appPlatform() }));
  }, [ctx.sources]); // eslint-disable-line react-hooks/exhaustive-deps
  // A cast play / autoplay-next replaces this screen in place: params.url changes but
  // `current` state does not, so without this the previous title kept playing. When
  // ctx.sources is empty the fallback above is the only source — it must be used.
  const title = ctx.poster?.title ?? params.title ?? '';
  const key = type ? progressKey(type, id, ctx.episode?.episodeId) : null;

  const player = useVideoPlayer(fallbackSource && !isBlockedByBrowser(fallbackSource.url) && canPlayInApp(fallbackSource, appPlatform()) ? { uri: playableUrl(fallbackSource.url), metadata: { title } } : null, (p) => {
    p.timeUpdateEventInterval = 0.5;
    p.play();
  });

  // Whatever takes the user away from the player (a link, a notification, the back stack), the
  // video must not keep playing unseen behind the new screen.
  useFocusEffect(
    useCallback(
      () => () => {
        try {
          player.pause();
        } catch {
          // Already released on unmount.
        }
      },
      [player],
    ),
  );

  // Load `current` into the player whenever it changes (first resolve, or a quality switch).
  const loadedUrl = useRef<string | null>(fallbackSource && !isBlockedByBrowser(fallbackSource.url) && canPlayInApp(fallbackSource, appPlatform()) ? fallbackSource.url : null);
  // HTTPS page + http file: first see whether the host also serves the file over https.
  const [httpsOf, setHttpsOf] = useState<Record<string, string | false>>({});
  const pendingSeek = useRef<number | null>(null);
  const pendingPlay = useRef(true);
  useEffect(() => {
    if (!current || loadedUrl.current === current.url) return;
    if (!canPlayInApp(current, appPlatform())) return; // explained by the panel below, never handed to the decoder
    const upgraded = httpsOf[current.url];
    if (isBlockedByBrowser(current.url) && !upgraded) return;
    loadedUrl.current = current.url;
    player
      .replaceAsync({ uri: playableUrl(upgraded || current.url), metadata: { title, artist: ctx.subtitle || undefined } })
      .then(() => {
        setEnded(false);
        if (pendingSeek.current !== null) {
          player.currentTime = pendingSeek.current;
          pendingSeek.current = null;
        }
        if (pendingPlay.current) player.play();
      })
      .catch(() => toast('بارگذاری ویدیو ممکن نشد', 'alert'));
  }, [current, player, title, ctx.subtitle, httpsOf]);
  useEffect(() => {
    if (!current || !isBlockedByBrowser(current.url) || current.url in httpsOf) return;
    const url = current.url;
    upgradeToHttps(url).then((u) => setHttpsOf((m) => ({ ...m, [url]: u ?? false })));
  }, [current, httpsOf]);

  const videoViewRef = useRef<VideoView>(null);
  const { status, error } = useEvent(player, 'statusChange', { status: player.status });
  const [webError, setWebError] = useState<{ url: string; message: string } | null>(null);
  const [replacedFromError, setReplacedFromError] = useState<string | null>(null);
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: player.playing });
  const { currentTime } = useEvent(player, 'timeUpdate', { currentTime: player.currentTime, currentLiveTimestamp: null, currentOffsetFromLive: null, bufferedPosition: 0 });
  const { playbackRate } = useEvent(player, 'playbackRateChange', { playbackRate: player.playbackRate, oldPlaybackRate: 1 });
  const { muted } = useEvent(player, 'mutedChange', { muted: player.muted });
  const duration = player.duration || 0;

  useEffect(() => {
    if (status !== 'error' && replacedFromError !== null) setReplacedFromError(null);
  }, [status, replacedFromError]);

  const blocked = !!current && isBlockedByBrowser(current.url) && !httpsOf[current.url];
  const checkingHttps = !!current && isBlockedByBrowser(current.url) && !(current.url in httpsOf);

  // Web (#60): expo-video attaches `video.onerror` inside VideoView's mount effect, after `<video src>`
  // has started loading, and misses errors that already fired or happen across source swaps.
  useEffect(() => {
    if (Platform.OS !== 'web' || !current || blocked || checkingHttps) return;
    if (!canPlayInApp(current, appPlatform())) return;
    const url = current.url;
    setWebError((prev) => (prev?.url === url ? prev : null));
    const getVideo = (): WebVideoLike | null => {
      const fromRef = (videoViewRef.current as unknown as { nativeRef?: { current?: WebVideoLike | null } } | null)?.nativeRef?.current;
      if (fromRef) return fromRef;
      const mounted = (player as unknown as { _mountedVideos?: Set<WebVideoLike> })._mountedVideos;
      if (mounted && mounted.size > 0) return [...mounted][0] ?? null;
      return null;
    };
    return observeWebVideoError({
      getVideo,
      onError: (message) => setWebError(message ? { url, message } : null),
    });
  }, [player, current, blocked, checkingHttps]);

  const activeWebError = Platform.OS === 'web' && current && webError?.url === current.url ? webError.message : null;
  const ignoreStaleWebError = Platform.OS === 'web' && !activeWebError && !!current && replacedFromError === current.url && status === 'error';
  const effectiveStatus = activeWebError ? 'error' : ignoreStaleWebError ? 'loading' : status;
  const effectiveError = activeWebError ? { message: activeWebError } : error;

  // ---------- subtitles ----------
  const subtitleStyle = useSetting('subtitleSize');
  const subtitleBackground = useSetting('subtitleBackground');
  const subtitleLift = useSetting('subtitleLift');
  const subs = useSubtitles({
    key: type ? subtitleKey(type, id, ctx.episode?.episodeId) : null,
    source: current,
    title,
    player,
    externalSubtitleUrl: params.subtitleUrl ?? null,
  });
  const [onlineSubs, setOnlineSubs] = useState<OnlineSubtitle[] | 'loading' | 'none'>([]);
  const searchOnlineSubs = async () => {
    setMenu('subSearch');
    setOnlineSubs('loading');
    const year = ctx.poster && 'year' in ctx.poster ? ctx.poster.year : undefined;
    const results = await searchPersianSubtitles(
      title,
      year || undefined,
      ctx.episode ? ctx.episode.seasonIndex + 1 : undefined,
      ctx.episode ? ctx.episode.episodeIndex + 1 : undefined,
    );
    setOnlineSubs(results.length ? results : 'none');
  };
  /** Short label for the control bar: what the subtitle button currently shows. */
  const activeTrackInfo = subs.tracks.find((t) => t.id === subs.activeTrack);
  const subtitleLabel =
    !subs.cues.length && !subs.activeTrack
      ? 'خاموش'
      : (activeTrackInfo && isPersianTrack({ ...activeTrackInfo, name: activeTrackInfo.label })) || (subs.sidecarUrl && /\.(fa|persian|per)\.(srt|vtt)/i.test(subs.sidecarUrl))
        ? 'فارسی'
        : 'روشن';

  // ---------- controls visibility ----------
  const [visible, setVisible] = useState(true);
  const [menu, setMenu] = useState<Menu>(null);
  const [scrubbing, setScrubbing] = useState(false);
  /** TV: which control takes focus when the overlay appears. Left/right on a hidden overlay start a seek, so the bar gets it. */
  const [entry, setEntry] = useState<'play' | 'seek'>('play');
  const [seekFocused, setSeekFocused] = useState(false);
  useEffect(() => {
    // The overlay unmounts without a blur event, so forget the focus state when it hides.
    if (visible) return;
    setSeekFocused(false);
    setEntry('play');
  }, [visible]);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const poke = useCallback(() => {
    setVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setVisible(false), isTV ? 5500 : 3500);
  }, [isTV]);
  useEffect(() => {
    if (!isPlaying || menu || scrubbing) {
      setVisible(true);
      if (hideTimer.current) clearTimeout(hideTimer.current);
    } else poke();
  }, [isPlaying, menu, scrubbing, poke]);

  // ---------- actions ----------
  const toggle = useCallback(() => (player.playing ? player.pause() : player.play()), [player]);
  const seekTo = useCallback(
    (t: number) => {
      player.currentTime = Math.max(0, duration ? Math.min(t, duration - 1) : t);
    },
    [player, duration],
  );
  const seekBy = useCallback(
    (d: number) => {
      player.seekBy(d);
      poke();
    },
    [player, poke],
  );
  const switchSource = (s: Source) => {
    pendingSeek.current = player.currentTime;
    pendingPlay.current = player.playing;
    if (Platform.OS === 'web' && status === 'error') setReplacedFromError(s.url);
    setMenu(null);
    setCurrent(s);
  };

  // ---------- resume ----------
  // Always resume where the user left off, without asking (Ali, 2026-12-17). The old prompt
  // auto-dismissed after 9s while the film played from 0, so reopening looked like a restart.
  // Wait for the episode id too: keying a series before ctx resolves saved/looked up the wrong key.
  const resumeCheckedFor = useRef<string | null>(null);
  useEffect(() => {
    if (effectiveStatus !== 'readyToPlay' || !key) return;
    if (type === 'serie' && !ctx.episode) return;
    if (resumeCheckedFor.current === key) return;
    resumeCheckedFor.current = key;
    const handoffPos = Number(params.pos ?? 0);
    if (handoffPos > 3) { seekTo(handoffPos); return; }
    const saved = getProgress(key);
    if (!canResume(saved)) return;
    // Only seek if we are still near the start; a quality switch mid-film must not jump back.
    if (player.currentTime > 30) return;
    seekTo(saved!.position);
    toast(`ادامه از ${faClock(saved!.position)}`, 'history');
  }, [effectiveStatus, key, seekTo, type, ctx.episode, player]);

  // ---------- progress saving ----------
  // Save from refs, not player.currentTime at unmount: by then the native player may already be
  // released and report 0, which overwrote the real position (the other half of the resume bug).
  const lastPos = useRef(0);
  const lastDur = useRef(0);
  useEffect(() => {
    if (currentTime > 0) lastPos.current = currentTime;
    if (duration > 0) lastDur.current = duration;
  }, [currentTime, duration]);
  const save = useCallback(() => {
    if (!ctx.poster || !lastDur.current) return;
    if (type === 'serie' && !ctx.episode) return; // would save under the wrong key
    const position = lastPos.current;
    // Never let a fresh start (or a released player reporting ~0) erase a real saved spot.
    if (position < 3) return;
    saveProgress({
      poster: snapshot(ctx.poster),
      episode: ctx.episode
        ? { seasonIndex: ctx.episode.seasonIndex, episodeIndex: ctx.episode.episodeIndex, episodeId: ctx.episode.episodeId, title: ctx.episode.title }
        : undefined,
      position,
      duration: lastDur.current,
    });
  }, [ctx.poster, ctx.episode, type]);
  const lastSaved = useRef(0);
  useEffect(() => {
    if (Math.abs(currentTime - lastSaved.current) >= 5) {
      lastSaved.current = currentTime;
      save();
    }
  }, [currentTime, save]);
  useEffect(() => {
    if (!isPlaying) save();
  }, [isPlaying, save]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') save();
    });
    return () => sub.remove();
  }, [save]);
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => () => saveRef.current(), []);

  // ---------- end of video / next episode ----------
  const [ended, setEnded] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const identity = `${type ?? ''}:${id}:${sIdx ?? ''}:${eIdx ?? ''}:${params.url ?? ''}`;
  const seenIdentity = useRef(identity);
  useEffect(() => {
    if (seenIdentity.current === identity) return;
    seenIdentity.current = identity;
    // Replaced in place (cast play / next episode): never keep the previous film
    // playing under the new title, even when the new request has no URL yet.
    setCurrent(fallbackSource);
    setEnded(false);
    setCountdown(null);
    pendingSeek.current = null;
    pendingPlay.current = true;
    resumeCheckedFor.current = null;
    loadedUrl.current = null;
    if (!fallbackSource) { try { player.pause(); } catch { /* released */ } }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);

  const goNext = useCallback(() => {
    if (!ctx.next) return;
    const src = pickSource(ctx.next.sources, getSettings().defaultQuality, { platform: appPlatform() });
    if (!src) {
      toast('برای قسمت بعد لینکی ثبت نشده', 'alert');
      return;
    }
    playInternal(src, ctx.next.ctx, true);
  }, [ctx.next]);
  // Auto-download the next episode on Wi-Fi (opt-in setting, off by default). Runs once per
  // episode, only while actually playing, and the queue de-duplicates by URL.
  const autoDownloadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!ctx.next || !isPlaying || !downloadsSupported()) return;
    if (!getSettings().autoDownloadNextWifi) return;
    const episodeKey = `${type}:${id}:${sIdx}:${eIdx}`;
    if (autoDownloadedFor.current === episodeKey) return;
    let alive = true;
    void (async () => {
      try {
        // Lazy require: expo-network has no role on web, where downloads are unsupported anyway.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const Network = require('expo-network') as typeof import('expo-network');
        const state = await Network.getNetworkStateAsync();
        if (!alive || state.type !== Network.NetworkStateType.WIFI) return;
        // Only now mark it handled: starting on mobile data and joining Wi-Fi later should
        // still get its chance on the next play/pause cycle.
        if (autoDownloadedFor.current === episodeKey) return;
        autoDownloadedFor.current = episodeKey;
        const downloadable = ctx.next!.sources.filter((src) => !isStreamOnly(src));
        const src = pickSource(downloadable.length ? downloadable : ctx.next!.sources, getSettings().defaultQuality);
        if (!src || isStreamOnly(src)) return;
        const added = enqueueDownloads([{ source: src, title: `${title} · ${ctx.next!.label}`, ctx: ctx.next!.ctx }]);
        if (added) toast('قسمت بعد روی وای‌فای به صف دانلود اضافه شد', 'download');
      } catch {
        // Network state is best-effort; never interrupt playback for it.
      }
    })();
    return () => {
      alive = false;
    };
  }, [ctx.next, isPlaying, type, id, sIdx, eIdx, title]);

  useEventListener(player, 'playToEnd', () => {
    // An empty player reports the end at once: "continue watching" opens the player before its URL is
    // resolved, and the end screen then covered the film, its controls and the resume prompt (#86).
    if (!loadedUrl.current || !player.duration) return;
    save();
    setEnded(true);
    if (sleepAtEpisodeEnd) { setSleepAtEpisodeEnd(false); toast('تایمر خواب: قسمت تمام شد', 'history'); return; }
    if (castPlayNextFromQueue()) return;
    if (ctx.next && autoplayNext) setCountdown(5);
  });
  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) {
      setCountdown(null);
      goNext();
      return;
    }
    const t = setTimeout(() => setCountdown((c) => (c === null ? null : c - 1)), 1000);
    return () => clearTimeout(t);
  }, [countdown, goNext]);

  // ---------- background audio ----------
  useEffect(() => {
    try {
      player.staysActiveInBackground = backgroundAudio;
      player.showNowPlayingNotification = backgroundAudio;
    } catch {
      // Web player has no background mode.
    }
  }, [player, backgroundAudio]);

  // ---------- sleep timer ----------
  const [sleepAt, setSleepAtState] = useState<number | null>(sleepTimerAt);
  const [sleepAtEpisodeEnd, setSleepAtEpisodeEndState] = useState(sleepTimerEpisodeEnd);
  const setSleepAt = (v: number | null) => { sleepTimerAt = v; setSleepAtState(v); };
  const setSleepAtEpisodeEnd = (v: boolean) => { sleepTimerEpisodeEnd = v; setSleepAtEpisodeEndState(v); };
  useEffect(() => {
    if (!sleepAt) return;
    if (Date.now() >= sleepAt) { setSleepAt(null); return; } // stale timer from an old session
    const t = setInterval(() => {
      if (Date.now() >= sleepAt) {
        setSleepAt(null);
        setCountdown(null);
        player.pause();
        saveRef.current();
        toast('تایمر خواب: پخش متوقف شد', 'history');
      }
    }, 5000);
    return () => clearInterval(t);
  }, [sleepAt, player]);

  // ---------- cinema mode ----------
  const [cinema, setCinema] = useState(false);
  const preCinema = useRef<{ brightness: number; volume: number } | null>(null);
  const toggleCinema = async () => {
    if (!cinema) {
      let brightness = 0.5;
      if (Platform.OS !== 'web') {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const Brightness = require('expo-brightness') as typeof import('expo-brightness');
          brightness = await Brightness.getBrightnessAsync();
          if (originalBrightness === null) originalBrightness = brightness;
          brightnessTouched = true;
          await Brightness.setBrightnessAsync(0.12);
        } catch {
          // Brightness unavailable; volume + subtitles still apply.
        }
      }
      preCinema.current = { brightness, volume: player.volume };
      player.volume = 1;
      player.muted = false;
      setCinema(true);
      toast('حالت سینما روشن شد', 'check');
    } else {
      const prev = preCinema.current;
      if (prev) {
        player.volume = prev.volume;
        if (Platform.OS !== 'web') {
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const Brightness = require('expo-brightness') as typeof import('expo-brightness');
            await Brightness.setBrightnessAsync(prev.brightness);
          } catch {
            // See above.
          }
        }
      }
      setCinema(false);
      toast('حالت سینما خاموش شد', 'check');
    }
    setMenu(null);
  };

  // ---------- auto quality ----------
  // If playback stalls in 'loading' for 6s after having played, drop one quality step.
  const playedOnce = useRef(false);
  const lastAutoSwitch = useRef(0);
  useEffect(() => {
    if (isPlaying) playedOnce.current = true;
  }, [isPlaying]);
  useEffect(() => {
    if (!autoQuality || effectiveStatus !== 'loading' || !playedOnce.current || !current) return;
    const t = setTimeout(() => {
      if (Date.now() - lastAutoSwitch.current < 60_000) return;
      if (!player.playing) return; // never override a user pause / sleep timer
      const sorted = sortSources(candidatesFor(sources, appPlatform())).filter((s) => qualityRank(s.quality) > 0 && canPlayInApp(s, appPlatform()));
      const idx = sorted.findIndex((s) => s.url === current.url);
      const lower = idx >= 0 ? sorted[idx + 1] : undefined;
      if (!lower) return;
      lastAutoSwitch.current = Date.now();
      toast(`اینترنت کند شد؛ کیفیت به ${shortQuality(lower.quality) || lower.quality} کم شد`, 'alert');
      switchSource(lower);
    }, 6000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoQuality, effectiveStatus, current, sources]);

  // ---------- bookmarks & dialogue search ----------
  const allBookmarks = useBookmarks();
  const myBookmarks = bookmarksFor(allBookmarks, key);
  const [bookmarkNote, setBookmarkNote] = useState('');
  const [dialogueQuery, setDialogueQuery] = useState('');
  const dialogueHits = dialogueQuery.trim().length >= 2
    ? subs.cues.filter((c) => normFa(c.lines.join(' ')).includes(normFa(dialogueQuery.trim()))).slice(0, 30)
    : [];

  // ---------- fullscreen & orientation ----------
  const phone = Platform.OS !== 'web' && !isTV && Math.min(width, 900) < 700;
  const [full, setFull] = useState(phone);
  useEffect(() => {
    if (Platform.OS === 'web' || isTV) return;
    (full ? ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE) : ScreenOrientation.unlockAsync()).catch(() => {});
  }, [full, isTV]);
  useEffect(
    () => () => {
      if (Platform.OS !== 'web') ScreenOrientation.unlockAsync().catch(() => {});
    },
    [],
  );
  const toggleFull = () => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else document.documentElement.requestFullscreen().catch(() => {});
      return;
    }
    setFull((f) => !f);
  };

  // ---------- keyboard (web) ----------
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.target as HTMLElement)?.tagName === 'INPUT') return;
      // Alt+← is "back" in the desktop app (useBackShortcuts), not a seek.
      if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
      const k = ev.key.toLowerCase();
      if (k === ' ' || k === 'k') toggle();
      else if (k === 'arrowright' || k === 'l') seekBy(skip);
      else if (k === 'arrowleft' || k === 'j') seekBy(-skip);
      else if (k === 'arrowup') player.volume = Math.min(1, player.volume + 0.1);
      else if (k === 'arrowdown') player.volume = Math.max(0, player.volume - 0.1);
      else if (k === 'm') player.muted = !player.muted;
      else if (k === 'f') toggleFull();
      else if (k === 'n' && ctx.next) goNext();
      else if (k === 'escape' && !document.fullscreenElement) goBack();
      else return;
      ev.preventDefault();
      poke();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // re-bind each render so handlers see current state

  // ---------- remote control (Android TV) ----------
  // With the controls hidden the D-pad drives playback directly; with them shown it moves focus
  // and every key press just keeps them on screen.
  //
  // Left/right seek in two cases: the overlay is hidden (it then opens with the seek bar focused, so
  // the next presses keep seeking instead of moving focus), or the seek bar has focus (it keeps
  // left/right to itself through nextFocusLeft/Right). Media controls stay left-to-right.
  useRemote((k) => {
    if (!isTV) return;
    // Play/pause keys are handled by Android's media session (expo-video registers one); acting on
    // them here as well toggled twice, i.e. not at all. Pausing still shows the controls through the
    // `isPlaying` effect.
    if (k === 'playPause' || k === 'play' || k === 'pause') return;
    if (k === 'rewind') seekBy(-skip * 2);
    else if (k === 'fastForward') seekBy(skip * 2);
    else if (!visible && !menu && !ended) {
      if (k === 'left' || k === 'right') {
        seekBy(k === 'right' ? skip : -skip);
        setEntry('seek');
      } else if (k === 'select') {
        toggle();
        setEntry('play');
      } else if (k === 'up' || k === 'down' || k === 'menu') setEntry('play');
      else return;
    } else if (visible && seekFocused && !menu && (k === 'left' || k === 'right')) seekBy(k === 'right' ? skip : -skip);
    else if (k !== 'left' && k !== 'right' && k !== 'up' && k !== 'down' && k !== 'select' && k !== 'menu') return;
    poke();
  });
  useEffect(() => {
    if (!isTV) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (menu) {
        setMenu(null);
        return true;
      }
      if (visible && isPlaying && !ended) {
        setVisible(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [isTV, menu, visible, isPlaying, ended]);

  // ---------- touch gestures (MX Player style) ----------
  // One surface handles: tap (controls), double-tap sides (±10s), long-press hold (2x while held),
  // horizontal drag (scrub with preview), vertical drag right=volume / left=brightness.
  const [locked, setLocked] = useState(false);
  const [showUnlock, setShowUnlock] = useState(false);
  const [flash, setFlash] = useState<'l' | 'r' | null>(null);
  const [gestureHud, setGestureHud] = useState<{ mode: GestureMode; text: string } | null>(null);
  const [holding2x, setHolding2x] = useState(false);
  const lastTap = useRef<{ t: number; side: 'l' | 'r' } | null>(null);
  const gesture = useRef<{
    mode: GestureMode;
    startX: number;
    startPos: number;
    startVolume: number;
    startBrightness: number;
    target: number;
    longTimer: ReturnType<typeof setTimeout> | null;
    prevRate: number | null;
    moved: boolean;
  }>({ mode: 'none', startX: 0, startPos: 0, startVolume: 1, startBrightness: 0.5, target: 0, longTimer: null, prevRate: null, moved: false });
  const live = useRef({ width, duration, menu, visible, isPlaying, locked, isTV, skip });
  live.current = { width, duration, menu, visible, isPlaying, locked, isTV, skip };

  const onTap = useCallback(
    (side: 'l' | 'r') => {
      if (live.current.locked) {
        setShowUnlock(true);
        setTimeout(() => setShowUnlock(false), 3000);
        return;
      }
      const now = Date.now();
      if (lastTap.current && now - lastTap.current.t < 280 && lastTap.current.side === side) {
        lastTap.current = null;
        seekBy(side === 'r' ? live.current.skip : -live.current.skip);
        setFlash(side);
        setTimeout(() => setFlash(null), 450);
        return;
      }
      lastTap.current = { t: now, side };
      setTimeout(() => {
        if (lastTap.current && lastTap.current.t === now) {
          lastTap.current = null;
          if (live.current.menu) setMenu(null);
          else if (live.current.visible && live.current.isPlaying) setVisible(false);
          else poke();
        }
      }, 290);
    },
    [seekBy, poke],
  );

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => !live.current.isTV,
      onMoveShouldSetPanResponder: (_e, g) => !live.current.isTV && Math.max(Math.abs(g.dx), Math.abs(g.dy)) > 8,
      onPanResponderGrant: (e) => {
        const g = gesture.current;
        g.mode = 'none';
        g.moved = false;
        g.startX = e.nativeEvent.locationX;
        g.startPos = player.currentTime;
        g.target = player.currentTime;
        g.startVolume = player.volume;
        if (!live.current.locked && Platform.OS !== 'web') {
          // Lazy require: brightness is native-only; web has no such API.
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const Brightness = require('expo-brightness') as typeof import('expo-brightness');
            Brightness.getBrightnessAsync()
              .then((b) => {
                g.startBrightness = b;
                if (originalBrightness === null) originalBrightness = b;
              })
              .catch(() => {});
          } catch {
            // Brightness unavailable: vertical-left drag becomes a no-op, volume still works.
          }
        }
        if (g.longTimer) clearTimeout(g.longTimer);
        g.longTimer = setTimeout(() => {
          if (g.moved || live.current.locked) return;
          g.prevRate = player.playbackRate;
          player.playbackRate = 2;
          setHolding2x(true);
        }, 450);
      },
      onPanResponderMove: (_e, gs) => {
        const g = gesture.current;
        if (Math.max(Math.abs(gs.dx), Math.abs(gs.dy)) > 8) g.moved = true;
        if (live.current.locked) return;
        if (Math.max(Math.abs(gs.dx), Math.abs(gs.dy)) > 8) {
          g.moved = true;
          if (g.longTimer) clearTimeout(g.longTimer);
          if (g.prevRate !== null) {
            player.playbackRate = g.prevRate;
            g.prevRate = null;
            setHolding2x(false);
          }
        }
        if (g.mode === 'none') g.mode = gestureMode(gs.dx, gs.dy, g.startX, live.current.width);
        if (g.mode === 'seek') {
          g.target = seekTarget(g.startPos, gs.dx, live.current.width, live.current.duration);
          const delta = Math.round(g.target - g.startPos);
          setGestureHud({ mode: 'seek', text: `${delta >= 0 ? '+' : '−'}${faClock(Math.abs(delta))} · ${faClock(g.target)}` });
        } else if (g.mode === 'volume') {
          const v = verticalValue(g.startVolume, gs.dy);
          player.volume = v;
          player.muted = v === 0;
          setGestureHud({ mode: 'volume', text: `صدا ${faNum(Math.round(v * 100))}٪` });
        } else if (g.mode === 'brightness' && Platform.OS !== 'web') {
          const v = verticalValue(g.startBrightness, gs.dy);
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const Brightness = require('expo-brightness') as typeof import('expo-brightness');
            brightnessTouched = true;
            Brightness.setBrightnessAsync(v).catch(() => {});
          } catch {
            // See grant handler.
          }
          setGestureHud({ mode: 'brightness', text: `نور صفحه ${faNum(Math.round(v * 100))}٪` });
        }
      },
      onPanResponderRelease: (e, gs) => {
        const g = gesture.current;
        if (g.longTimer) clearTimeout(g.longTimer);
        if (g.prevRate !== null) {
          player.playbackRate = g.prevRate;
          g.prevRate = null;
          setHolding2x(false);
          setGestureHud(null);
          return;
        }
        if (g.mode === 'seek') {
          // Dragged back to (near) the start = cancel, MX-Player style.
          if (Math.abs(g.target - g.startPos) >= 2) seekTo(g.target);
          poke();
        } else if (!g.moved && Math.abs(gs.dx) < 8 && Math.abs(gs.dy) < 8) {
          onTap(e.nativeEvent.locationX >= live.current.width / 2 ? 'r' : 'l');
        }
        g.mode = 'none';
        setGestureHud(null);
      },
      onPanResponderTerminate: () => {
        const g = gesture.current;
        if (g.longTimer) clearTimeout(g.longTimer);
        if (g.prevRate !== null) {
          player.playbackRate = g.prevRate;
          g.prevRate = null;
          setHolding2x(false);
        }
        g.mode = 'none';
        setGestureHud(null);
      },
    }),
  ).current;

  // ---------- skip intro auto-hide (3s) ----------
  const [skipIntroHidden, setSkipIntroHidden] = useState(false);
  const skipIntroEligible = shouldShowSkipIntro(currentTime, duration, skipIntroSeconds);
  useEffect(() => {
    if (!skipIntroEligible) {
      setSkipIntroHidden(false);
      return;
    }
    const t = setTimeout(() => setSkipIntroHidden(true), 3000);
    return () => clearTimeout(t);
  }, [skipIntroEligible, key]);

  // Dead first source (cast-carried or catalogue): fall through to the next source
  // automatically instead of sitting on the error screen.
  const triedUrls = useRef(new Set<string>());
  useEffect(() => { triedUrls.current = new Set(); }, [identity]);
  useEffect(() => {
    if (effectiveStatus !== 'error' || !current) return;
    triedUrls.current.add(current.url);
    const next = sources.find((src) => !triedUrls.current.has(src.url) && canPlayInApp(src, appPlatform()));
    if (next) {
      pendingSeek.current = player.currentTime || pendingSeek.current;
      pendingPlay.current = true;
      loadedUrl.current = null;
      setCurrent(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveStatus, current?.url]);

  // ---------- phone remote (TV side): expose controls + state ----------
  const castRef = useRef({ toggle, seekBy, seekTo, goNext, title, subs, player, type, id, sIdx, eIdx });
  castRef.current = { toggle, seekBy, seekTo, goNext, title, subs, player, type, id, sIdx, eIdx };
  useFocusEffect(() => {
    registerCastPlayer({
      cmd: (action, arg) => {
        const c = castRef.current;
        if (action === 'toggle') c.toggle();
        else if (action === 'play') c.player.play();
        else if (action === 'pause') c.player.pause();
        else if (action === 'seekBy') c.seekBy(Number(arg) || 0);
        else if (action === 'seekTo') c.seekTo(Number(arg) || 0);
        else if (action === 'volume') c.player.volume = Math.max(0, Math.min(1, Number(arg) || 0));
        else if (action === 'mute') c.player.muted = !c.player.muted;
        else if (action === 'next') c.goNext();
        else if (action === 'subtitle') { if (c.subs.cues.length || c.subs.activeTrack) c.subs.setSidecarOff(); else c.subs.turnOn(); }
        else if (action === 'touch-left') c.seekBy(-10);
        else if (action === 'touch-right') c.seekBy(10);
        else if (action === 'touch-up') c.player.volume = Math.min(1, c.player.volume + 0.1);
        else if (action === 'touch-down') c.player.volume = Math.max(0, c.player.volume - 0.1);
        else if (action === 'touch-tap') c.toggle();
      },
      getState: () => {
        const c = castRef.current;
        const pos = c.player.currentTime || 0;
        const cue = c.subs.cues.find((q) => pos >= q.start && pos < q.end);
        return {
          title: c.title, position: pos, duration: c.player.duration || 0,
          playing: c.player.playing, volume: c.player.volume,
          cue: cue?.lines.join(' '),
          play: { type: c.type as 'movie' | 'serie', id: Number(c.id), title: c.title, s: c.sIdx, e: c.eIdx, position: pos },
        };
      },
    });
    return () => registerCastPlayer(null);
  });
  const resolving = !current && type === 'serie' && sIdx !== undefined && !ctx.episode;
  if (!current && !sources.length && !resolving) return <NotFound title="لینک پخش نامعتبر است" body="دوباره از صفحه‌ی فیلم امتحان کنید." />;

  /** The container is the likely reason a failure happened here (MKV on iOS): say so on the error screen. */
  const containerRisk = !!current && likelyUnsupportedOn(current, appPlatform());
  const big = isTV || isWide;
  const narrow = width < 560;
  const side = Math.max(insets.left, insets.right, 16);
  const top = Math.max(insets.top, 12);
  const bottom = Math.max(insets.bottom, 12);

  return (
    <View style={{ flex: 1, backgroundColor: '#000' }}>
      <StatusBar hidden={full} style="light" />
      <VideoView ref={videoViewRef} player={player} style={{ flex: 1 }} contentFit={fit} nativeControls={false} allowsPictureInPicture={!isTV} startsPictureInPictureAutomatically={!isTV} />

      {/* Subtitles sit above the video and below the controls, and never take a tap. */}
      {subs.cues.length ? (
        <SubtitleOverlay
          cues={subs.cues}
          time={currentTime}
          offsetMs={subs.offsetMs}
          style={{ size: cinema ? 'lg' : subtitleStyle, background: subtitleBackground }}
          bottomInset={bottom + 96 + liftPx(subtitleLift, screenH)}
          scale={isTV ? 1.35 : 1}
          playing={isPlaying}
          rate={playbackRate}
        />
      ) : null}

      {/* Gesture surface: tap / double-tap / long-press / drag (see PanResponder above) */}
      <View accessible={false} style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }} {...panResponder.panHandlers} />

      {gestureHud || holding2x ? (
        <View pointerEvents="none" style={{ position: 'absolute', top: '18%', alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 10, borderRadius: 14, backgroundColor: 'rgba(17,17,24,0.9)' }}>
          <Icon name={holding2x ? 'forward' : gestureHud?.mode === 'volume' ? 'volume' : gestureHud?.mode === 'brightness' ? 'sun' : 'history'} size={20} color="#F4F1EA" />
          <Text size={15} weight={800} color="#F4F1EA">
            {holding2x ? faNum('2x') : gestureHud?.text}
          </Text>
        </View>
      ) : null}

      {locked && showUnlock ? (
        <Focusable
          onPress={() => {
            setLocked(false);
            setShowUnlock(false);
            poke();
          }}
          accessibilityRole="button"
          accessibilityLabel="باز کردن قفل صفحه"
          ringRadius={16}
          style={{ position: 'absolute', bottom: bottom + 36, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 8, height: 48, paddingHorizontal: 18, borderRadius: 16, backgroundColor: 'rgba(17,17,24,0.92)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)' }}
        >
          <Icon name="unlock" size={20} color="#F4F1EA" />
          <Text size={14} weight={800} color="#F4F1EA">
            باز کردن قفل
          </Text>
        </Focusable>
      ) : null}

      {flash ? (
        <View pointerEvents="none" style={{ position: 'absolute', top: 0, bottom: 0, [flash === 'r' ? 'right' : 'left']: 0, width: '35%', alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.08)' }}>
          <Icon name={flash === 'r' ? 'forward' : 'rewind'} size={34} color="#F4F1EA" />
          <Text size={13} weight={700} color="#F4F1EA">
            {faNum(skip)} ثانیه
          </Text>
        </View>
      ) : null}

      {(effectiveStatus === 'loading' && !blocked) || resolving || checkingHttps ? (
        <View pointerEvents="none" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator size="large" color={colors.accent} />
        </View>
      ) : null}

      {/*
        Android TV: a key press travels down the view tree only along the focused view. With the
        controls hidden nothing was focused, so no remote key reached the app (#53): this invisible view
        holds focus meanwhile, and the remote handler above does the rest. It has no onPress, so select
        is handled once, by the remote handler.
      */}
      {isTV && !visible && !menu ? (
        <View
          focusable
          accessible={false}
          // A TV mouse click must reach the tap surface below (it brings the controls back); focus and
          // remote keys do not depend on touch handling.
          pointerEvents="none"
          {...({ hasTVPreferredFocus: true } as object)}
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
        />
      ) : null}

      {/* Overlay controls */}
      {visible && !locked && effectiveStatus !== 'error' && !ended && !blocked ? (
        <View pointerEvents="box-none" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, justifyContent: 'space-between' }}>
          <LinearGradient pointerEvents="box-none" colors={['rgba(0,0,0,0.7)', 'rgba(0,0,0,0)']} style={{ paddingTop: top, paddingHorizontal: side, paddingBottom: 36, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {!isTV ? <CtrlButton icon="back" label="بستن پخش" onPress={goBack} size={44} iconSize={22} filled /> : null}
            <View style={{ flex: 1 }}>
              <Text size={big ? 18 : 15} weight={800} color="#F4F1EA" numberOfLines={1}>
                {title}
              </Text>
              {ctx.subtitle ? (
                <Text size={12} color="#C9C5D3" numberOfLines={1}>
                  {ctx.subtitle}
                </Text>
              ) : null}
            </View>
            <CtrlButton icon="more" label="گزینه‌های بیشتر" onPress={() => setMenu(menu === 'more' ? null : 'more')} size={44} iconSize={22} filled />
          </LinearGradient>

          {/* Centre transport (media controls stay left-to-right) */}
          <View pointerEvents="box-none" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: big ? 40 : 28, direction: 'ltr' }}>
            <CtrlButton icon="rewind" label={`${faNum(skip)} ثانیه عقب`} onPress={() => seekBy(-skip)} size={big ? 64 : 56} iconSize={big ? 32 : 28} />
            <Focusable
              onPress={() => {
                toggle();
                poke();
              }}
              accessibilityRole="button"
              accessibilityLabel={isPlaying ? 'توقف' : 'پخش'}
              hasTVPreferredFocus={isTV && entry === 'play'}
              ringRadius={42}
              style={{ width: big ? 84 : 72, height: big ? 84 : 72, borderRadius: 42, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accent }}
            >
              <Icon name={isPlaying ? 'pause' : 'play'} size={big ? 36 : 30} color={colors.onAccent} />
            </Focusable>
            <CtrlButton icon="forward" label={`${faNum(skip)} ثانیه جلو`} onPress={() => seekBy(skip)} size={big ? 64 : 56} iconSize={big ? 32 : 28} />
          </View>

          <LinearGradient pointerEvents="box-none" colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.75)']} style={{ paddingTop: 40, paddingBottom: bottom, paddingHorizontal: side, gap: 6 }}>
            <SeekBar
              position={currentTime}
              duration={duration}
              buffered={player.bufferedPosition}
              accent={colors.accent}
              onSeek={seekTo}
              onScrubbing={setScrubbing}
              tv={isTV}
              preferredFocus={isTV && entry === 'seek'}
              onFocusChange={setSeekFocused}
              onSelect={() => {
                toggle();
                poke();
              }}
            />
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, direction: 'ltr' }}>
              <CtrlButton icon={muted ? 'mute' : 'volume'} label={muted ? 'صدا روشن' : 'بی‌صدا'} onPress={() => (player.muted = !player.muted)} size={44} iconSize={22} />
              {ctx.next ? <PillButton icon="next" text={narrow ? undefined : 'قسمت بعد'} label="قسمت بعد" onPress={goNext} /> : null}
              <View style={{ flex: 1 }} />
              <PillButton icon="gauge" text={narrow ? undefined : faNum(`${playbackRate}x`)} label="سرعت پخش" onPress={() => setMenu(menu === 'speed' ? null : 'speed')} />
              {current ? <PillButton icon="layers" text={narrow ? undefined : shortQuality(current.quality) || 'کیفیت'} label="کیفیت" onPress={() => setMenu(menu === 'quality' ? null : 'quality')} /> : null}
              <PillButton
                icon="subtitles"
                text={narrow ? undefined : subtitleLabel}
                label="زیرنویس"
                onPress={() => setMenu(menu === 'subtitles' ? null : 'subtitles')}
              />
              {!isTV ? (
                <PillButton
                  icon="fullscreen"
                  text={narrow ? undefined : fit === 'cover' ? 'پر کردن' : 'اصلی'}
                  label={fit === 'cover' ? 'نمای اصلی' : 'پر کردن صفحه'}
                  onPress={() => {
                    const next = fit === 'cover' ? 'contain' : 'cover';
                    setFit(next);
                    setSetting('videoFit', next);
                    poke();
                  }}
                />
              ) : null}
              {!isTV ? (
                <CtrlButton
                  icon="lock"
                  label="قفل صفحه"
                  onPress={() => {
                    setLocked(true);
                    setVisible(false);
                    setMenu(null);
                    toast('صفحه قفل شد؛ برای باز کردن روی فیلم بزنید', 'history');
                  }}
                  size={44}
                  iconSize={22}
                />
              ) : null}
              {!isTV ? <CtrlButton icon={full ? 'fullscreenExit' : 'fullscreen'} label={full ? 'خروج از تمام‌صفحه' : 'تمام‌صفحه'} onPress={toggleFull} size={44} iconSize={22} /> : null}
            </View>
          </LinearGradient>
        </View>
      ) : null}

      {/* Skip intro: shown over the opening minutes, above the control bar, even when the
          rest of the controls have hidden themselves. */}
      {skipIntroEligible && !skipIntroHidden && !locked && !ended && effectiveStatus !== 'error' && !blocked ? (
        <Focusable
          onPress={() => { setSkipIntroHidden(true); seekBy(skipIntroSeconds); }}
          accessibilityRole="button"
          accessibilityLabel="رد کردن تیتراژ"
          ringRadius={14}
          style={{
            position: 'absolute',
            bottom: bottom + (visible ? 128 : 36),
            [isWeb || isWide ? 'right' : 'left']: side,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            height: 46,
            paddingHorizontal: 16,
            borderRadius: 14,
            backgroundColor: 'rgba(17,17,24,0.92)',
            borderWidth: 1,
            borderColor: 'rgba(255,255,255,0.25)',
          }}
        >
          <Icon name="next" size={18} color="#F4F1EA" />
          <Text size={14} weight={800} color="#F4F1EA">
            رد کردن تیتراژ
          </Text>
        </Focusable>
      ) : null}

      {/* Menus */}
      {menu ? (
        <View
          style={{
            position: 'absolute',
            // Anchor inside the screen in both orientations. The old bottom anchor +
            // fixed 360dp height put half the panel above the top edge in landscape
            // (Ali: «منو سه نقطه نصفش زیر صفحه اس»). Short screens anchor from the
            // top, under the title bar; tall screens keep the bottom anchor. Either
            // way maxHeight is capped to the space between title and control bars,
            // and the list scrolls inside.
            ...(screenH < 520 ? { top: top + 52 } : { bottom: bottom + 110 }),
            [isWeb || isWide ? 'right' : 'left']: side,
            width: Math.min(320, width - 32),
            maxHeight: Math.max(160, screenH - top - 52 - (bottom + 110)),
            borderRadius: 18,
            // Fully opaque: a translucent panel let the title ghost through behind it.
            backgroundColor: '#111118',
            borderWidth: 1,
            borderColor: 'rgba(255,255,255,0.14)',
            padding: 8,
            zIndex: 50,
            elevation: 24,
          }}
        >
          <ScrollView showsVerticalScrollIndicator contentContainerStyle={{ paddingVertical: 2 }}>
            {menu === 'speed'
              ? SPEEDS.map((r) => (
                  <MenuRow
                    key={r}
                    label={r === 1 ? 'عادی' : faNum(`${r}x`)}
                    selected={Math.abs(playbackRate - r) < 0.01}
                    preferred={isTV && Math.abs(playbackRate - r) < 0.01}
                    onPress={() => {
                      player.playbackRate = r;
                      setMenu(null);
                    }}
                  />
                ))
              : menu === 'subtitles'
                ? [
                    <MenuRow
                      key="off"
                      label="خاموش"
                      selected={!subs.cues.length && !subs.activeTrack}
                      preferred={isTV && !subs.tracks.some((t) => subs.activeTrack === t.id)}
                      onPress={() => {
                        subs.selectTrack(null);
                        subs.setSidecarOff();
                        setMenu(null);
                      }}
                    />,
                    ...subs.tracks.map((t) => (
                      <MenuRow
                        key={`track-${t.id}`}
                        label={t.label || t.language}
                        sub={current && subtitleHint(current) === 'hard' ? 'زیرنویس داخل تصویر' : 'زیرنویس داخلی فایل'}
                        selected={subs.activeTrack === t.id}
                        preferred={isTV && subs.activeTrack === t.id}
                        onPress={() => {
                          subs.selectTrack({ id: t.id, language: t.language });
                          setMenu(null);
                        }}
                      />
                    )),
                    subs.status === 'disabled' && current && subtitleHint(current) !== 'hard' ? (
                      <MenuRow key="turn-on" label="روشن کردن زیرنویس" sub="دوباره دنبال فایل زیرنویس می‌گردد" onPress={() => { subs.turnOn(); setMenu(null); }} />
                    ) : null,
                    subs.tracks.length || subs.cues.length || subs.status === 'disabled' ? null : subs.status === 'idle' || subs.status === 'loading' ? (
                      <MenuRow key="searching" label="در حال پیدا کردن زیرنویس…" sub="زیرنویس داخل فایل یا کنار آن" onPress={() => setMenu(null)} />
                    ) : (
                      <MenuRow key="none" label="زیرنویسی پیدا نشد" sub="لینک فایل ‎.srt یا ‎.vtt را کپی کنید و «چسباندن لینک زیرنویس» را بزنید" onPress={() => setMenu(null)} />
                    ),
                    <MenuRow
                      key="search-online"
                      label="جستجوی زیرنویس فارسی"
                      sub="از OpenSubtitles، بدون نیاز به حساب"
                      onPress={() => void searchOnlineSubs()}
                    />,
                    <MenuRow
                      key="paste"
                      label="چسباندن لینک زیرنویس"
                      sub="لینک ‎.srt یا ‎.vtt از کلیپ‌بورد"
                      onPress={async () => {
                        setMenu(null);
                        let text = '';
                        try {
                          text = await Clipboard.getStringAsync();
                        } catch {
                          return toast('دسترسی به کلیپ‌بورد داده نشد', 'alert');
                        }
                        const link = subtitleLinkFrom(text);
                        if (!link) return toast('در کلیپ‌بورد لینک زیرنویس پیدا نشد', 'alert');
                        toast('در حال بارگذاری زیرنویس…', 'subtitles');
                        const ok = await subs.loadFromUrl(link);
                        toast(ok ? 'زیرنویس اضافه شد' : 'این لینک زیرنویس قابل خواندن نبود', ok ? 'check' : 'alert');
                      }}
                    />,
                    <MenuRow
                      key="offset-down"
                      label="زیرنویس زودتر · ۰٫۵ ثانیه"
                      sub={`فاصله‌ی فعلی: ${faNum((subs.offsetMs / 1000).toFixed(1))} ثانیه`}
                      onPress={() => subs.setOffset(subs.offsetMs - 500)}
                    />,
                    <MenuRow key="offset-up" label="زیرنویس دیرتر · ۰٫۵ ثانیه" onPress={() => subs.setOffset(subs.offsetMs + 500)} />,
                    // Same setting as «ارتفاع زیرنویس» in Settings; the menu stays open to see the effect.
                    <MenuRow
                      key="lift-up"
                      label="زیرنویس بالاتر"
                      sub={`ارتفاع فعلی: ${liftLabel(subtitleLift)}`}
                      onPress={() => setSetting('subtitleLift', stepLift(subtitleLift, 1))}
                    />,
                    <MenuRow key="lift-down" label="زیرنویس پایین‌تر" onPress={() => setSetting('subtitleLift', stepLift(subtitleLift, -1))} />,
                    // Changed here, inside the player: going to Settings left the video playing behind it
                    // with no way back to it.
                    <MenuRow
                      key="style"
                      label="ظاهر زیرنویس"
                      sub={`${SUB_SIZES.find(([v]) => v === subtitleStyle)?.[1]} · ${SUB_BACKGROUNDS.find(([v]) => v === subtitleBackground)?.[1]} · ارتفاع ${liftLabel(subtitleLift)}`}
                      onPress={() => setMenu('subStyle')}
                    />,
                  ].filter(Boolean)
              : menu === 'subStyle'
                ? [
                    <MenuRow key="back" label="بازگشت به زیرنویس" onPress={() => setMenu('subtitles')} />,
                    <MenuHeading key="h-size" text="اندازه" />,
                    ...SUB_SIZES.map(([v, label]) => (
                      <MenuRow key={`size-${v}`} label={label} selected={subtitleStyle === v} preferred={isTV && subtitleStyle === v} onPress={() => setSetting('subtitleSize', v)} />
                    )),
                    <MenuHeading key="h-bg" text="پس‌زمینه" />,
                    ...SUB_BACKGROUNDS.map(([v, label]) => (
                      <MenuRow key={`bg-${v}`} label={label} selected={subtitleBackground === v} onPress={() => setSetting('subtitleBackground', v)} />
                    )),
                    <MenuHeading key="h-lift" text="ارتفاع" />,
                    ...SUBTITLE_LIFTS.map((v) => (
                      <MenuRow key={`lift-${v}`} label={liftLabel(v)} selected={subtitleLift === v} onPress={() => setSetting('subtitleLift', v)} />
                    )),
                  ]
                : menu === 'subSearch'
                ? [
                    <MenuRow key="back" label="بازگشت به زیرنویس" onPress={() => setMenu('subtitles')} />,
                    ...(onlineSubs === 'loading'
                      ? [<MenuRow key="loading" label="در حال جستجوی زیرنویس فارسی…" onPress={() => {}} />]
                      : onlineSubs === 'none'
                        ? [<MenuRow key="none" label="زیرنویس فارسی پیدا نشد" sub="می‌توانید لینک .srt را بچسبانید" onPress={() => setMenu('subtitles')} />]
                        : onlineSubs.map((sub) => (
                            <MenuRow
                              key={sub.id}
                              label={sub.fileName}
                              sub={`${faNum(sub.downloads)} بار دانلود شده`}
                              onPress={async () => {
                                setMenu(null);
                                toast('در حال بارگذاری زیرنویس…', 'subtitles');
                                const cues = await downloadOnlineSubtitle(sub);
                                if (cues) {
                                  subs.loadCues(cues, sub.downloadUrl);
                                  toast('زیرنویس فارسی اضافه شد', 'check');
                                } else toast('این زیرنویس قابل خواندن نبود', 'alert');
                              }}
                            />
                          ))),
                  ]
                : menu === 'sleep'
                ? [
                    <MenuRow key="back" label="بازگشت" onPress={() => setMenu('more')} />,
                    ...[15, 30, 45, 60].map((m) => (
                      <MenuRow
                        key={`sleep-${m}`}
                        label={`${faNum(m)} دقیقه دیگر`}
                        selected={!!sleepAt && Math.abs(sleepAt - (Date.now() + m * 60000)) < 60000}
                        onPress={() => { setSleepAt(Date.now() + m * 60000); setSleepAtEpisodeEnd(false); setMenu(null); toast(`تایمر خواب: ${faNum(m)} دقیقه دیگر متوقف می‌شود`, 'history'); }}
                      />
                    )),
                    <MenuRow key="sleep-ep" label="پایان این قسمت" selected={sleepAtEpisodeEnd} onPress={() => { setSleepAtEpisodeEnd(true); setSleepAt(null); setMenu(null); toast('تایمر خواب: پایان این قسمت متوقف می‌شود', 'history'); }} />,
                    <MenuRow key="sleep-off" label="خاموش" selected={!sleepAt && !sleepAtEpisodeEnd} onPress={() => { setSleepAt(null); setSleepAtEpisodeEnd(false); setMenu(null); }} />,
                  ]
                : menu === 'bookmarks'
                ? [
                    <MenuRow key="back" label="بازگشت" onPress={() => setMenu('more')} />,
                    <View key="note" style={{ paddingHorizontal: 14, paddingVertical: 6 }}>
                      <TextInput
                        value={bookmarkNote}
                        onChangeText={setBookmarkNote}
                        placeholder="یادداشت نشانه (اختیاری)"
                        placeholderTextColor="#8E8A9E"
                        style={{ color: '#F4F1EA', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, textAlign: 'right' }}
                      />
                    </View>,
                    <MenuRow
                      key="add"
                      label={`نشانه کردن ${faClock(currentTime)}`}
                      onPress={() => {
                        if (!key || (type === 'serie' && !ctx.episode)) { toast('هنوز قسمت مشخص نشده', 'alert'); return; }
                        addBookmark({ key, title, episodeLabel: ctx.subtitle || undefined, position: Math.floor(currentTime), note: bookmarkNote.trim() });
                        setBookmarkNote('');
                        toast('نشانه ذخیره شد', 'check');
                      }}
                    />,
                    ...myBookmarks.flatMap((b) => [
                      <MenuRow key={b.id} label={`${faClock(b.position)}${b.note ? ` · ${b.note}` : ''}`} sub="رفتن به این لحظه" onPress={() => { seekTo(b.position); setMenu(null); poke(); }} />,
                      <MenuRow key={`${b.id}-del`} label={`حذف نشانه‌ی ${faClock(b.position)}`} onPress={() => removeBookmark(b.id)} />,
                    ]),
                  ]
                : menu === 'dialogue'
                ? [
                    <MenuRow key="back" label="بازگشت" onPress={() => setMenu('more')} />,
                    <View key="q" style={{ paddingHorizontal: 14, paddingVertical: 6 }}>
                      <TextInput
                        value={dialogueQuery}
                        onChangeText={setDialogueQuery}
                        placeholder="بخشی از دیالوگ را بنویسید…"
                        placeholderTextColor="#8E8A9E"
                        autoFocus={!isTV}
                        style={{ color: '#F4F1EA', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, textAlign: 'right' }}
                      />
                    </View>,
                    ...(subs.cues.length
                      ? dialogueQuery.trim().length < 2
                        ? [<MenuRow key="hint" label="حداقل دو حرف بنویسید" onPress={() => {}} />]
                        : dialogueHits.length
                          ? dialogueHits.map((c, i) => (
                              <MenuRow key={`${c.start}-${i}`} label={c.lines.join(' ')} sub={faClock(c.start)} onPress={() => { seekTo(c.start); setMenu(null); poke(); }} />
                            ))
                          : [<MenuRow key="none" label="چنین دیالوگی پیدا نشد" onPress={() => {}} />]
                      : [<MenuRow key="nosub" label="زیرنویسی بارگذاری نشده" sub="از منوی زیرنویس، زیرنویس فارسی را روشن یا جستجو کنید" onPress={() => setMenu('subtitles')} />]),
                  ]
                : menu === 'quality'
                ? sources.map((s) => (
                    <MenuRow
                      key={s.url}
                      label={s.quality || qualityLabel(s.quality)}
                      sub={[qualityLabel(s.quality), s.type.toUpperCase(), isStreamOnly(s) ? 'پخش آنلاین' : null].filter(Boolean).join(' · ')}
                      selected={current?.url === s.url}
                      preferred={isTV && current?.url === s.url}
                      onPress={() => (current?.url === s.url ? setMenu(null) : switchSource(s))}
                    />
                  ))
                : (
                    <>
                      <MenuRow
                        preferred={isTV}
                        label={`نمای تصویر: ${FIT_LABEL[fit]}`}
                        sub="جا شدن، پر کردن صفحه یا کشیدن"
                        onPress={() => { const next = FIT_NEXT[fit]; setFit(next); setSetting('videoFit', next); }}
                      />
                      <MenuRow label="تایمر خواب" sub={sleepAt ? 'روشن است' : sleepAtEpisodeEnd ? 'پایان این قسمت' : 'خاموش'} onPress={() => setMenu('sleep')} />
                      <MenuRow label="نشانه‌ها" sub={myBookmarks.length ? `${faNum(myBookmarks.length)} نشانه در این عنوان` : 'این لحظه را نشانه کن'} onPress={() => setMenu('bookmarks')} />
                      <MenuRow label="جستجوی صحنه با دیالوگ" sub={subs.cues.length ? 'متن زیرنویس را جستجو کن' : 'اول زیرنویس را روشن کنید'} onPress={() => setMenu('dialogue')} />
                      <MenuRow label={cinema ? 'خاموش کردن حالت سینما' : 'حالت سینما'} sub="نور کم، صدای کامل، زیرنویس بزرگ" selected={cinema} onPress={() => void toggleCinema()} />
                      <MenuRow label="پخش صدا در پس‌زمینه" sub={backgroundAudio ? 'روشن' : 'خاموش'} selected={backgroundAudio} onPress={() => setSetting('backgroundAudio', !backgroundAudio)} />
                      <MenuRow label="کیفیت خودکار" sub={autoQuality ? 'روشن' : 'خاموش'} selected={autoQuality} onPress={() => setSetting('autoQuality', !autoQuality)} />
                      <MenuRow
                        label="پخش با پلیر دیگر"
                        sub="VLC، MX Player و…"
                        onPress={() => {
                          setMenu(null);
                          player.pause();
                          if (current) openExternalSheet({ kind: 'player', url: current.url, title });
                        }}
                      />
                      {current && !isStreamOnly(current) && !isTV ? (
                        <MenuRow
                          label="دانلود این کیفیت"
                          sub="با دانلودر دلخواه"
                          onPress={() => {
                            setMenu(null);
                            download(current, title, { forceChooser: true });
                          }}
                        />
                      ) : null}
                      {current ? (
                        <MenuRow
                          label="کپی لینک"
                          onPress={() => {
                            setMenu(null);
                            copyLink(current.url);
                          }}
                        />
                      ) : null}
                    </>
                  )}
          </ScrollView>
        </View>
      ) : null}

      {/* HTTPS page + plain-HTTP media: the browser refuses to load it, so explain and offer the way out */}
      {blocked && !checkingHttps && current ? (
        <View style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24, backgroundColor: '#000' }}>
          <Icon name="alert" size={36} color="#F4F1EA" />
          <Text size={17} weight={800} color="#F4F1EA" align="center">
            مرورگر اجازه‌ی پخش این فایل را نمی‌دهد
          </Text>
          <Text size={13} color="#C9C5D3" align="center" style={{ maxWidth: 520 }}>
            فایل‌ها روی سرور بدون HTTPS هستند و مرورگر آن‌ها را در صفحه‌ی امن مسدود می‌کند. با پلیر دیگر مثل VLC پخش کنید، یا برنامه‌ی اندروید و دسکتاپ ویسپار را نصب کنید که همین فایل را مستقیم پخش می‌کنند.
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10 }}>
            <Button label="پخش با VLC و پلیرهای دیگر" icon="external" onPress={() => openExternalSheet({ kind: 'player', url: current.url, title })} />
            <Button label="باز کردن در تب مرورگر" icon="play" variant="onImage" onPress={() => void Linking.openURL(current.url)} />
            <Button label="کپی لینک" icon="link" variant="onImage" onPress={() => copyLink(current.url)} />
            {!isStreamOnly(current) ? <Button label="دانلود" icon="download" variant="onImage" onPress={() => download(current, title, { forceChooser: true })} /> : null}
            <Button label="بازگشت" variant="onImage" onPress={goBack} />
          </View>
        </View>
      ) : null}

      {/* Error */}
      {effectiveStatus === 'error' && !blocked ? (
        <View style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24, backgroundColor: 'rgba(0,0,0,0.9)' }}>
          <Icon name="alert" size={36} color="#F4F1EA" />
          {(() => {
            const hint = containerRisk
              ? {
                  title: `پلیر داخلی این فایل ${containerLabel(containerOf(current!))} را پخش نکرد`,
                  body: 'پلیر آیفون و آیپد بعضی فایل‌های MKV را نمی‌شناسد. همین فایل را با VLC، Infuse یا nPlayer باز کنید، یا کیفیت دیگری را امتحان کنید.',
                }
              : explainPlaybackError(effectiveError?.message);
            return (
              <>
                <Text size={17} weight={800} color="#F4F1EA" align="center">
                  {hint.title}
                </Text>
                <Text size={13} color="#C9C5D3" align="center" style={{ maxWidth: 560 }}>
                  {hint.body}
                </Text>
              </>
            );
          })()}
          <Text size={11} color="#8E8A9E" align="center" style={{ maxWidth: 640, writingDirection: 'ltr' }} numberOfLines={4} selectable>
            {Platform.OS === 'web' ? 'MediaError: ' : ''}
            {effectiveError?.message ?? 'unknown error'}
            {current ? `\n${current.url}` : ''}
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10 }}>
            {containerRisk && current ? (
              <Button label="پخش با پلیر دیگر" icon="external" onPress={() => openExternalSheet({ kind: 'player', url: current.url, title })} hasTVPreferredFocus={isTV} />
            ) : null}
            {sources
              .filter((s) => s.url !== current?.url)
              .slice(0, 1)
              .map((s) => (
                <Button key={s.url} label={`امتحان با ${s.quality}`} onPress={() => switchSource(s)} hasTVPreferredFocus={isTV} />
              ))}
            {current && !containerRisk ? <Button label="پخش با پلیر دیگر" variant="onImage" icon="external" onPress={() => openExternalSheet({ kind: 'player', url: current.url, title })} /> : null}
            <Button
              label="کپی جزئیات خطا"
              variant="onImage"
              icon="link"
              onPress={() => {
                void Clipboard.setStringAsync(`Vispar ${Platform.OS}\n${effectiveError?.message ?? ''}\n${current?.url ?? ''}`);
                toast('جزئیات خطا کپی شد', 'check');
              }}
            />
            <Button label="بازگشت" variant="onImage" onPress={goBack} />
          </View>
        </View>
      ) : null}

      {/* End / next episode */}
      {ended ? (
        <View style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24, backgroundColor: 'rgba(0,0,0,0.75)' }}>
          {ctx.next ? (
            <>
              <Text size={13} color="#C9C5D3">
                قسمت بعد
              </Text>
              <Text size={18} weight={800} color="#F4F1EA" align="center">
                {ctx.next.label}
              </Text>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Button label={countdown !== null ? `پخش در ${faNum(countdown)}` : 'پخش قسمت بعد'} icon="next" onPress={goNext} hasTVPreferredFocus={isTV} />
                <Button label={countdown !== null ? 'لغو' : 'بازگشت'} variant="onImage" onPress={() => (countdown !== null ? setCountdown(null) : goBack())} />
              </View>
            </>
          ) : (
            <>
              <Text size={18} weight={800} color="#F4F1EA">
                پایان
              </Text>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Button
                  label="پخش دوباره"
                  icon="rewind"
                  onPress={() => {
                    setEnded(false);
                    seekTo(0);
                    player.play();
                  }}
                  hasTVPreferredFocus={isTV}
                />
                <Button label="بازگشت" variant="onImage" onPress={goBack} />
              </View>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
