import { router } from 'expo-router';
import { Platform } from 'react-native';
import { useSyncExternalStore } from 'react';

import { toast } from '@/components/Toast';
import { isAppLocked } from '@/lock/store';
import { createPersistedStore } from '@/lib/persist';

import { CAST_PORT, castNative } from './native';
import { sanitizeScroll, sanitizeSyncUi, syncKey, type SyncScroll, type SyncUi } from './sync';

/**
 * Phone ↔ TV remote over the home Wi-Fi. No backend: the TV app runs a TCP server
 * (modules/vispar-native), phones discover it by UDP broadcast and pair with a code.
 * First paired phone is the owner (full control); later phones are guests who can
 * suggest titles and vote (party mode). Pairings are remembered for auto-reconnect.
 */

export type PlaySource = { url: string; quality: string; type?: string };
export type PlayRequest = {
  type: 'movie' | 'serie';
  /** Catalogue id. May be 0 only for a streamUrl-only request (a file on the phone, not in the catalogue). */
  id: number;
  title: string;
  s?: number;
  e?: number;
  position?: number;
  /**
   * Direct sources the phone already resolved. The TV player cannot always resolve a
   * title itself (its catalogue lookup only scans the first list pages, so search /
   * older titles came up empty and the player opened blank) — carrying the sources
   * lets it start immediately, with type/id/s/e kept for resume/next-episode context.
   */
  sources?: PlaySource[];
  /** LAN http URL served by the phone itself (downloaded file streaming). */
  streamUrl?: string;
  subtitleUrl?: string;
};

const MAX_PLAY_SOURCES = 12;
const isHttpUrl = (u: unknown): u is string =>
  typeof u === 'string' && u.length <= 2048 && /^https?:\/\/[^\s]+$/i.test(u);

/**
 * Validate + clean an untrusted play request from the LAN. Returns null when the
 * request cannot be played at all; otherwise a copy with only known fields, capped
 * sources (http/https only, de-duplicated) and capped strings. A streamUrl-only
 * request still needs a type and title, but its id may be 0.
 */
export function sanitizePlayRequest(req: unknown): PlayRequest | null {
  const q = req as Partial<PlayRequest> | null;
  if (!q || typeof q !== 'object') return null;
  if (q.type !== 'movie' && q.type !== 'serie') return null;
  if (typeof q.title !== 'string' || !q.title.trim()) return null;
  const streamUrl = isHttpUrl(q.streamUrl) ? q.streamUrl : undefined;
  if (!Number.isFinite(q.id) || (q.id as number) < 0) return null;
  if ((q.id as number) === 0 && !streamUrl) return null;
  const idx = (v: unknown) => (Number.isFinite(v) && (v as number) >= 0 ? Math.floor(v as number) : undefined);
  const seen = new Set<string>();
  const sources: PlaySource[] = [];
  if (Array.isArray(q.sources)) {
    for (const s of q.sources as Partial<PlaySource>[]) {
      if (!s || !isHttpUrl(s.url) || seen.has(s.url)) continue;
      seen.add(s.url);
      sources.push({
        url: s.url,
        quality: typeof s.quality === 'string' ? s.quality.slice(0, 40) : '',
        ...(typeof s.type === 'string' && s.type ? { type: s.type.slice(0, 40) } : {}),
      });
      if (sources.length >= MAX_PLAY_SOURCES) break;
    }
  }
  return {
    type: q.type,
    id: Math.floor(q.id as number),
    title: q.title.trim().slice(0, 200),
    ...(idx(q.s) !== undefined ? { s: idx(q.s) } : {}),
    ...(idx(q.e) !== undefined ? { e: idx(q.e) } : {}),
    ...(Number.isFinite(q.position) && (q.position as number) > 0 ? { position: q.position as number } : {}),
    ...(sources.length ? { sources } : {}),
    ...(streamUrl ? { streamUrl } : {}),
    ...(isHttpUrl(q.subtitleUrl) ? { subtitleUrl: q.subtitleUrl } : {}),
  };
}
export const validPlayRequest = (req: unknown): req is PlayRequest => sanitizePlayRequest(req) !== null;

/**
 * Sources to attach to a play/queue/suggest request from the phone: playable http(s)
 * links only, the phone's picked source first (the TV starts on sources[0]), then
 * highest quality first, capped like the TV-side sanitizer.
 */
export function castSources(
  sources: readonly { url: string; quality: string; type?: string }[] | undefined,
  preferredUrl?: string,
): PlaySource[] {
  const rank = (quality: string) => {
    const m = quality.match(/(\d{3,4})/);
    return m ? Number(m[1]) : /4k/i.test(quality) ? 2160 : 0;
  };
  return (sources ?? [])
    .filter((s) => isHttpUrl(s.url))
    .map((s) => ({ url: s.url, quality: s.quality ?? '', ...(s.type ? { type: s.type } : {}) }))
    .sort((a, b) => Number(b.url === preferredUrl) - Number(a.url === preferredUrl) || rank(b.quality) - rank(a.quality))
    .slice(0, MAX_PLAY_SOURCES);
}
export type QueueItem = PlayRequest & { qid: string; by: string; votes: number };
export type PlayerState = {
  title: string;
  subtitle?: string;
  position: number;
  duration: number;
  playing: boolean;
  volume: number;
  cue?: string;
  play?: PlayRequest;
} | null;

export type CastSnapshot = {
  role: 'idle' | 'tv' | 'phone';
  tvCode: string;
  tvIp: string | null;
  peers: { id: string; name: string; owner: boolean; token: string }[];
  connectedTo: { host: string; name: string } | null;
  isOwner: boolean;
  state: PlayerState;
  queue: QueueItem[];
  suggestions: QueueItem[];
  discovered: { host: string; name: string; port: number }[];
  /** TV side: what the owner phone is showing, rendered natively on /synced. */
  syncUi: SyncUi | null;
  /** TV side: latest owner-phone scroll fractions for /synced, seq bumps per message. */
  syncScroll: (SyncScroll & { seq: number }) | null;
  /** Phone side: TV app lock state, so sync pauses while locked and resends on unlock. */
  tvLocked: boolean;
  error: string | null;
};

const persisted = createPersistedStore<{ code: string; remembered: string[]; lastTv: { host: string; name: string } | null; deviceToken: string }>(
  'vispar.cast',
  { code: '', remembered: [], lastTv: null, deviceToken: '' },
  (s) => {
    const o = (s ?? {}) as { code?: string; remembered?: string[]; lastTv?: { host: string; name: string } | null };
    return { code: o.code ?? '', remembered: Array.isArray(o.remembered) ? o.remembered : [], lastTv: o.lastTv ?? null, deviceToken: (o as { deviceToken?: string }).deviceToken ?? '' };
  },
);

let snap: CastSnapshot = {
  role: 'idle', tvCode: '', tvIp: null, peers: [], connectedTo: null, isOwner: false,
  state: null, queue: [], suggestions: [], discovered: [], error: null, syncUi: null, syncScroll: null, tvLocked: false,
};
const listeners = new Set<() => void>();
function set(patch: Partial<CastSnapshot>) {
  snap = { ...snap, ...patch };
  listeners.forEach((l) => l());
}
export const useCast = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => snap);
export const castSnapshot = () => snap;
const subscribeCast = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
/** True only on the owner phone while connected: the one device allowed to drive UI sync / play-on-TV. */
export const useIsCastOwner = () =>
  useSyncExternalStore(subscribeCast, () => snap.role === 'phone' && !!snap.connectedTo && snap.isOwner && !snap.tvLocked);

/** Current route, fed from _layout, so TV-side sync knows whether it may navigate. */
let castPathname = '/';
export function setCastPathname(pathname: string) {
  castPathname = pathname;
}

type Msg = { t: string; [k: string]: unknown };
const encode = (m: Msg) => JSON.stringify(m);
const decode = (s: string): Msg | null => { try { return JSON.parse(s) as Msg; } catch { return null; } };

// ---------- player bridge (TV side) ----------
export type PlayerHandler = {
  cmd: (action: string, arg?: number | string) => void;
  getState: () => PlayerState;
};
let playerHandler: PlayerHandler | null = null;
export function registerCastPlayer(h: PlayerHandler | null) {
  playerHandler = h;
  if (snap.role !== 'tv') return;
  broadcastState();
  if (!h && snap.syncUi) {
    // Film closed while the phone still mirrors a screen: return to it. Delayed and
    // re-checked so an episode-to-episode player replace (unregister + register) is not yanked.
    setTimeout(() => {
      if (!playerHandler && snap.syncUi && castPathname !== '/synced' && castPathname !== '/player') router.navigate('/synced');
    }, 300);
  }
}
function broadcastState() {
  const n = castNative();
  if (!n || snap.role !== 'tv') return;
  const state = playerHandler?.getState() ?? null;
  set({ state });
  for (const peer of snap.peers) {
    void n.sendTo(peer.id, encode({ t: 'state', state, queue: snap.queue, suggestions: snap.suggestions, youAreOwner: peer.owner, locked: isAppLocked() }));
  }
}
let stateTimer: ReturnType<typeof setInterval> | null = null;

/** Called by the player when an episode/film ends: play the next queued title on TV. */
export function castPlayNextFromQueue(): boolean {
  if (snap.role !== 'tv' || !snap.queue.length) return false;
  const [next, ...rest] = snap.queue;
  set({ queue: rest });
  openOnTv(next);
  broadcastState();
  return true;
}

/**
 * Sources carried by the last cast play request, for the TV player to fall back
 * through when its own catalogue lookup finds nothing (route params carry one URL).
 */
let castHandoff: { type: string; id: number; sources: PlaySource[] } | null = null;
export function castHandoffSources(type: string | undefined, id: number): PlaySource[] {
  return castHandoff && castHandoff.type === type && castHandoff.id === id ? castHandoff.sources : [];
}

function openOnTv(req: PlayRequest) {
  castHandoff = { type: req.type, id: req.id, sources: req.sources ?? (req.streamUrl ? [{ url: req.streamUrl, quality: '' }] : []) };
  // Hand the player a playable URL up front (phone-served stream first, else the
  // phone's picked source): it plays that immediately as its fallback source and
  // only needs its own catalogue lookup for quality switching / next episode.
  const first = req.streamUrl ? { url: req.streamUrl, quality: '' } : req.sources?.[0];
  const params = {
    type: req.type, id: String(req.id), title: req.title,
    ...(first ? { url: first.url, q: first.quality } : {}),
    ...(req.subtitleUrl ? { subtitleUrl: req.subtitleUrl } : {}),
    ...(req.type === 'serie' ? { s: String(req.s ?? 0), e: String(req.e ?? 0) } : {}),
    ...(req.position && req.position > 3 ? { pos: String(Math.floor(req.position)) } : {}),
  };
  // Replace instead of stacking player screens when one is already open.
  if (playerHandler) router.replace({ pathname: '/player', params });
  else router.push({ pathname: '/player', params });
}

// ---------- TV side ----------
let tvStarted = false;
const wrongCodeFails = new Map<string, number>();
const voters = new Map<string, Set<string>>();
export async function startTvReceiver() {
  const n = castNative();
  if (!n || tvStarted || Platform.OS !== 'android') return;
  tvStarted = true;
  await persisted.ready;
  // Fresh pairing code on every app start; remembered phones reconnect by token.
  const code = String(Math.floor(1000 + Math.random() * 9000));
  persisted.set((s) => ({ ...s, code }));
  try {
    await n.startServer(CAST_PORT);
    await n.startDiscoveryResponder('تلویزیون ویسپار', CAST_PORT);
    set({ role: 'tv', tvCode: code, tvIp: await n.localIp(), error: null });
    n.addListener('onMessage', (e: { peerId: string; data: string }) => onTvMessage(e.peerId, e.data));
    n.addListener('onPeer', (e: { peerId: string; connected: boolean }) => {
      if (!e.connected) {
        const wasOwner = snap.peers.find((p) => p.id === e.peerId)?.owner ?? false;
        const peers = snap.peers.filter((p) => p.id !== e.peerId);
        // Promote the next phone to owner when the owner leaves.
        if (peers.length && !peers.some((p) => p.owner)) peers[0] = { ...peers[0], owner: true };
        // The mirror belongs to the owner: when they leave, the TV is standalone again
        // (a promoted guest starts driving sync only with their own next descriptor).
        if (wasOwner) {
          set({ peers, syncUi: null, syncScroll: null });
          if (castPathname === '/synced') router.navigate('/');
        } else set({ peers });
        broadcastState();
      }
    });
    if (stateTimer) clearInterval(stateTimer);
    stateTimer = setInterval(() => { if (snap.peers.length) broadcastState(); }, 1000);
  } catch {
    tvStarted = false;
    set({ error: 'گیرنده‌ی ریموت روی این دستگاه شروع نشد' });
  }
}

function onTvMessage(peerId: string, data: string) {
  const n = castNative();
  const m = decode(data);
  if (!n || !m) return;
  const peer = snap.peers.find((p) => p.id === peerId);
  if (m.t === 'hello') {
    const name = String(m.name ?? 'گوشی').slice(0, 40);
    const token = String(m.token ?? '');
    const remembered = token.length >= 16 && persisted.get().remembered.includes(token);
    if (String(m.code ?? '') !== snap.tvCode && !remembered) {
      const fails = (wrongCodeFails.get(peerId) ?? 0) + 1;
      wrongCodeFails.set(peerId, fails);
      void n.sendTo(peerId, encode({ t: 'denied', kind: 'pairing', reason: 'کد جفت‌سازی اشتباه است' }));
      if (fails >= 5) void n.disconnect(peerId);
      return;
    }
    if (token && !remembered) persisted.set((s) => ({ ...s, remembered: [...s.remembered, token].slice(-10) }));
    const existing = snap.peers.find((p) => p.token === token && token);
    const others = snap.peers.filter((p) => p.id !== peerId && p !== existing);
    if (existing && existing.id !== peerId) void n.disconnect(existing.id);
    const owner = existing?.owner ?? others.length === 0;
    set({ peers: [...others, { id: peerId, name, owner, token }] });
    void n.sendTo(peerId, encode({ t: 'welcome', owner, state: playerHandler?.getState() ?? null, queue: snap.queue, suggestions: snap.suggestions, locked: isAppLocked() }));
    toast(`${name} به تلویزیون وصل شد`, 'check');
    return;
  }
  if (!peer) return; // not paired: ignore everything else
  // UI sync is ambient: while locked, drop it silently rather than toasting the phone
  // on every screen it browses. The gate itself is unchanged (no PIN = never locked).
  if (isAppLocked() && (m.t === 'ui' || m.t === 'scroll')) return;
  if (isAppLocked() && m.t !== 'suggest' && m.t !== 'vote') {
    void n.sendTo(peerId, encode({ t: 'denied', kind: 'locked', reason: 'تلویزیون قفل است؛ اول قفل برنامه را باز کنید' }));
    return;
  }
  const ownerOnly = ['cmd', 'play', 'queueAdd', 'queuePlay', 'search', 'touch', 'message', 'ui', 'scroll'];
  if (ownerOnly.includes(m.t) && !peer.owner) {
    void n.sendTo(peerId, encode({ t: 'denied', kind: 'guest', reason: 'فقط صاحب ریموت می‌تواند کنترل کند؛ می‌توانید پیشنهاد بدهید' }));
    return;
  }
  // Untrusted LAN payload: only the sanitized copy (capped http(s) sources etc.) is
  // ever opened or queued. A bad play request still gets an ack so the phone can
  // say why instead of waiting in silence.
  const req = ['play', 'queueAdd', 'suggest'].includes(m.t) ? sanitizePlayRequest(m.req) : null;
  if (['play', 'queueAdd', 'suggest'].includes(m.t) && !req) {
    if (m.t === 'play') void n.sendTo(peerId, encode({ t: 'playAck', ok: false, reason: 'درخواست پخش نامعتبر بود' }));
    return;
  }
  switch (m.t) {
    case 'cmd':
      playerHandler?.cmd(String(m.action), m.arg as number | string | undefined);
      break;
    case 'play':
      // No sources and no stream: still open it — the player tries its own lookup
      // (series seasons resolve fine) and the phone's timeout watches for state.
      openOnTv(req!);
      void n.sendTo(peerId, encode({ t: 'playAck', ok: true, title: req!.title }));
      break;
    case 'queueAdd': {
      const item: QueueItem = { ...req!, qid: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, by: peer.name, votes: 0 };
      set({ queue: [...snap.queue, item] });
      toast(`«${item.title}» به صف اضافه شد`, 'check');
      break;
    }
    case 'suggest': {
      const item: QueueItem = { ...req!, qid: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, by: peer.name, votes: 1 };
      set({ suggestions: [...snap.suggestions, item] });
      toast(`${peer.name} پیشنهاد داد: «${item.title}»`, 'check');
      break;
    }
    case 'vote': {
      const qid = String(m.qid);
      const seen = voters.get(qid) ?? new Set<string>();
      if (seen.has(peer.token || peer.id)) break;
      seen.add(peer.token || peer.id);
      voters.set(qid, seen);
      set({
        suggestions: snap.suggestions.map((s) => (s.qid === qid ? { ...s, votes: s.votes + 1 } : s)).sort((a, b) => b.votes - a.votes),
        queue: snap.queue.map((s) => (s.qid === qid ? { ...s, votes: s.votes + 1 } : s)),
      });
      break;
    }
    case 'queuePlay': {
      const item = snap.queue.find((q) => q.qid === m.qid) ?? snap.suggestions.find((q) => q.qid === m.qid);
      if (item) {
        set({ queue: snap.queue.filter((q) => q.qid !== item.qid), suggestions: snap.suggestions.filter((q) => q.qid !== item.qid) });
        openOnTv(item);
        void n.sendTo(peerId, encode({ t: 'playAck', ok: true, title: item.title }));
      } else {
        void n.sendTo(peerId, encode({ t: 'playAck', ok: false, reason: 'این عنوان دیگر در صف نیست' }));
      }
      break;
    }
    case 'search':
      router.navigate({ pathname: '/search', params: { q: String(m.text ?? '') } });
      break;
    case 'touch':
      playerHandler?.cmd(`touch-${String(m.dir)}`);
      break;
    case 'message':
      toast(String(m.text ?? ''), 'check');
      break;
    case 'scroll': {
      const sc = sanitizeScroll(m);
      if (sc) set({ syncScroll: { ...sc, seq: (snap.syncScroll?.seq ?? 0) + 1 } });
      return; // ambient + frequent: never broadcast state back for a scroll tick
    }
    case 'ui': {
      // Untrusted LAN payload: sanitize/cap before storing or rendering anything.
      const ui = sanitizeSyncUi(m.ui);
      if (!ui) {
        if (snap.syncUi) set({ syncUi: null, syncScroll: null });
        if (castPathname === '/synced') router.navigate('/');
        break;
      }
      // Stable reference: an identical descriptor must not re-render the synced screen.
      if (syncKey(ui) !== syncKey(snap.syncUi)) set({ syncUi: ui });
      // Never yank the TV out of a playing film; the descriptor is stored and the
      // player-close path above returns to /synced when playback ends.
      if (!playerHandler && castPathname !== '/synced' && castPathname !== '/player') router.navigate('/synced');
      break;
    }
  }
  broadcastState();
}

// ---------- phone side ----------
/**
 * A play request the phone is waiting to see start on the TV. Cleared by a playAck
 * or by player state for the same title; after 10s with neither, the user is told
 * instead of tapping into silence (the old behaviour when the TV opened blank).
 */
let pendingPlay: { title: string; timer: ReturnType<typeof setTimeout> } | null = null;
function clearPendingPlay() {
  if (pendingPlay) clearTimeout(pendingPlay.timer);
  pendingPlay = null;
}
function watchPendingPlay(title: string) {
  clearPendingPlay();
  pendingPlay = {
    title,
    timer: setTimeout(() => {
      pendingPlay = null;
      toast('تلویزیون پخش را شروع نکرد؛ برنامه‌ی ویسپار روی تلویزیون باز و هر دو روی یک وای‌فای باشند', 'alert');
    }, 10_000),
  };
}
function noteCastState(state: PlayerState) {
  if (pendingPlay && state && state.title === pendingPlay.title) clearPendingPlay();
}
let phonePeerId: string | null = null;
let lastTvMsgAt = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let phoneListeners = false;
let discoverListener = false;
export function discoverTvs() {
  const n = castNative();
  if (!n) return;
  set({ discovered: [], error: null });
  if (!discoverListener) {
    discoverListener = true;
    n.addListener('onDiscover', (e: { host: string; name: string; port: number }) => {
      if (!snap.discovered.some((d) => d.host === e.host)) set({ discovered: [...snap.discovered, e] });
    });
  }
  void n.discover();
}

export async function connectToTv(host: string, name: string, code: string, phoneName: string): Promise<boolean> {
  const n = castNative();
  if (!n) { set({ error: 'ریموت فقط روی اندروید کار می‌کند' }); return false; }
  try {
    if (phonePeerId) { void n.disconnect(phonePeerId); phonePeerId = null; }
    await persisted.ready;
    let token = persisted.get().deviceToken;
    if (!token) {
      token = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
      persisted.set((s) => ({ ...s, deviceToken: token }));
    }
    phonePeerId = await n.connect(host, CAST_PORT);
    set({ role: 'phone', connectedTo: { host, name }, isOwner: false, tvLocked: false, error: null });
    if (!phoneListeners) {
      phoneListeners = true;
      n.addListener('onMessage', (e: { peerId: string; data: string }) => {
      if (e.peerId !== phonePeerId) return;
      lastTvMsgAt = Date.now();
      const m = decode(e.data);
      if (!m) return;
      if (m.t === 'welcome') {
        set({ isOwner: !!m.owner, tvLocked: !!m.locked, state: (m.state as PlayerState) ?? null, queue: (m.queue as QueueItem[]) ?? [], suggestions: (m.suggestions as QueueItem[]) ?? [] });
        noteCastState((m.state as PlayerState) ?? null);
        if (snap.connectedTo) persisted.set((s) => ({ ...s, lastTv: snap.connectedTo }));
      } else if (m.t === 'state') {
        set({
          state: (m.state as PlayerState) ?? null,
          queue: (m.queue as QueueItem[]) ?? snap.queue,
          suggestions: (m.suggestions as QueueItem[]) ?? snap.suggestions,
          isOwner: !!m.youAreOwner,
          tvLocked: !!m.locked,
        });
        noteCastState((m.state as PlayerState) ?? null);
      } else if (m.t === 'playAck') {
        // ok:true only means the player screen opened; the watch clears when real
        // player state for the title arrives, so a dead source still gets reported.
        if (!m.ok) {
          clearPendingPlay();
          toast(`تلویزیون پخش را شروع نکرد؛ ${String(m.reason ?? 'دلیل نامشخص')}`, 'alert');
        }
      } else if (m.t === 'denied') {
        clearPendingPlay(); // the denial toast below is the feedback; no timeout toast on top
        toast(String(m.reason ?? 'اتصال رد شد'), 'alert');
        if (m.kind === 'pairing') {
          set({ error: String(m.reason ?? 'اتصال رد شد'), connectedTo: null, isOwner: false });
          if (phonePeerId) { void n.disconnect(phonePeerId); phonePeerId = null; }
        }
      }
    });
      n.addListener('onPeer', (e: { peerId: string; connected: boolean }) => {
        if (e.peerId === phonePeerId && !e.connected) { clearPendingPlay(); set({ connectedTo: null, state: null, isOwner: false, tvLocked: false, error: 'اتصال به تلویزیون قطع شد' }); }
      });
    }
    lastTvMsgAt = Date.now();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      // Half-open TCP (Wi-Fi drop) otherwise leaves the phone believing it is
      // connected while descriptors/scrolls write into the void and dedupe away.
      if (phonePeerId && snap.connectedTo && Date.now() - lastTvMsgAt > 15000) {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = null;
        const dead = phonePeerId;
        phonePeerId = null;
        void n.disconnect(dead);
        clearPendingPlay();
        set({ connectedTo: null, state: null, isOwner: false, tvLocked: false, error: 'اتصال به تلویزیون قطع شد' });
      }
    }, 3000);
    await n.sendTo(phonePeerId, encode({ t: 'hello', name: phoneName, code, token }));
    return true;
  } catch {
    set({ error: 'به تلویزیون وصل نشد؛ وای‌فای هر دو یکی باشد' });
    return false;
  }
}

export function disconnectFromTv() {
  clearPendingPlay();
  const n = castNative();
  // Phone-served download streams end with the session; don't leave tokens serving.
  if (n && typeof n.stopFileServer === 'function') void n.stopFileServer().catch(() => {});
  // Let the TV drop the mirror and return to standalone before the socket goes away.
  if (n && phonePeerId && snap.isOwner) void n.sendTo(phonePeerId, encode({ t: 'ui', ui: null }));
  if (n && phonePeerId) void n.disconnect(phonePeerId);
  phonePeerId = null;
  set({ connectedTo: null, state: null, isOwner: false, error: null });
}
export function castSend(m: Msg) {
  const n = castNative();
  if (n && phonePeerId) void n.sendTo(phonePeerId, encode(m));
}
/**
 * Play a title on the TV with feedback: sends the (sanitized) request and watches
 * for the TV's playAck / player state for 10s, toasting the reason on failure.
 * All «پخش روی تلویزیون» buttons go through here, never raw castSend play.
 */
export function castPlay(req: PlayRequest) {
  const clean = sanitizePlayRequest(req);
  if (!clean) {
    toast('برای این عنوان لینک پخشی نیست', 'alert');
    return;
  }
  if (!phonePeerId) {
    toast('به تلویزیون وصل نیستید', 'alert');
    return;
  }
  castSend({ t: 'play', req: clean });
  watchPendingPlay(clean.title);
}
/** Play a queued/suggested title now, with the same feedback watch as castPlay. */
export function castQueuePlay(qid: string, title: string) {
  if (!phonePeerId) {
    toast('به تلویزیون وصل نیستید', 'alert');
    return;
  }
  castSend({ t: 'queuePlay', qid });
  watchPendingPlay(title);
}
export const castCmd = (action: string, arg?: number | string) => castSend({ t: 'cmd', action, arg });
export async function lastTv() {
  await persisted.ready;
  return persisted.get().lastTv;
}
