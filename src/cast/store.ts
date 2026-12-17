import { router } from 'expo-router';
import { Platform } from 'react-native';
import { useSyncExternalStore } from 'react';

import { toast } from '@/components/Toast';
import { isAppLocked } from '@/lock/store';
import { createPersistedStore } from '@/lib/persist';

import { CAST_PORT, castNative } from './native';
import { sanitizeSyncUi, syncKey, type SyncUi } from './sync';

/**
 * Phone ↔ TV remote over the home Wi-Fi. No backend: the TV app runs a TCP server
 * (modules/vispar-native), phones discover it by UDP broadcast and pair with a code.
 * First paired phone is the owner (full control); later phones are guests who can
 * suggest titles and vote (party mode). Pairings are remembered for auto-reconnect.
 */

export type PlayRequest = { type: 'movie' | 'serie'; id: number; title: string; s?: number; e?: number; position?: number };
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
  state: null, queue: [], suggestions: [], discovered: [], error: null, syncUi: null,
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
  useSyncExternalStore(subscribeCast, () => snap.role === 'phone' && !!snap.connectedTo && snap.isOwner);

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
    void n.sendTo(peer.id, encode({ t: 'state', state, queue: snap.queue, suggestions: snap.suggestions, youAreOwner: peer.owner }));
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

function openOnTv(req: PlayRequest) {
  const params = {
    type: req.type, id: String(req.id), title: req.title,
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
          set({ peers, syncUi: null });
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
    void n.sendTo(peerId, encode({ t: 'welcome', owner, state: playerHandler?.getState() ?? null, queue: snap.queue, suggestions: snap.suggestions }));
    toast(`${name} به تلویزیون وصل شد`, 'check');
    return;
  }
  if (!peer) return; // not paired: ignore everything else
  // UI sync is ambient: while locked, drop it silently rather than toasting the phone
  // on every screen it browses. The gate itself is unchanged (no PIN = never locked).
  if (isAppLocked() && m.t === 'ui') return;
  if (isAppLocked() && m.t !== 'suggest' && m.t !== 'vote') {
    void n.sendTo(peerId, encode({ t: 'denied', kind: 'locked', reason: 'تلویزیون قفل است؛ اول قفل برنامه را باز کنید' }));
    return;
  }
  const ownerOnly = ['cmd', 'play', 'queueAdd', 'queuePlay', 'search', 'touch', 'message', 'ui'];
  if (ownerOnly.includes(m.t) && !peer.owner) {
    void n.sendTo(peerId, encode({ t: 'denied', kind: 'guest', reason: 'فقط صاحب ریموت می‌تواند کنترل کند؛ می‌توانید پیشنهاد بدهید' }));
    return;
  }
  const validReq = (r: unknown): r is PlayRequest => {
    const q = r as PlayRequest;
    return !!q && (q.type === 'movie' || q.type === 'serie') && Number.isFinite(q.id) && typeof q.title === 'string';
  };
  if (['play', 'queueAdd', 'suggest'].includes(m.t) && !validReq(m.req)) return;
  switch (m.t) {
    case 'cmd':
      playerHandler?.cmd(String(m.action), m.arg as number | string | undefined);
      break;
    case 'play':
      openOnTv(m.req as PlayRequest);
      break;
    case 'queueAdd': {
      const item: QueueItem = { ...(m.req as PlayRequest), qid: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, by: peer.name, votes: 0 };
      set({ queue: [...snap.queue, item] });
      toast(`«${item.title}» به صف اضافه شد`, 'check');
      break;
    }
    case 'suggest': {
      const item: QueueItem = { ...(m.req as PlayRequest), qid: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, by: peer.name, votes: 1 };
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
    case 'ui': {
      // Untrusted LAN payload: sanitize/cap before storing or rendering anything.
      const ui = sanitizeSyncUi(m.ui);
      if (!ui) {
        if (snap.syncUi) set({ syncUi: null });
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
let phonePeerId: string | null = null;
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
    set({ role: 'phone', connectedTo: { host, name }, error: null });
    if (!phoneListeners) {
      phoneListeners = true;
      n.addListener('onMessage', (e: { peerId: string; data: string }) => {
      if (e.peerId !== phonePeerId) return;
      const m = decode(e.data);
      if (!m) return;
      if (m.t === 'welcome') {
        set({ isOwner: !!m.owner, state: (m.state as PlayerState) ?? null, queue: (m.queue as QueueItem[]) ?? [], suggestions: (m.suggestions as QueueItem[]) ?? [] });
        if (snap.connectedTo) persisted.set((s) => ({ ...s, lastTv: snap.connectedTo }));
      } else if (m.t === 'state') {
        set({
          state: (m.state as PlayerState) ?? null,
          queue: (m.queue as QueueItem[]) ?? snap.queue,
          suggestions: (m.suggestions as QueueItem[]) ?? snap.suggestions,
          isOwner: !!m.youAreOwner,
        });
      } else if (m.t === 'denied') {
        toast(String(m.reason ?? 'اتصال رد شد'), 'alert');
        if (m.kind === 'pairing') {
          set({ error: String(m.reason ?? 'اتصال رد شد'), connectedTo: null, isOwner: false });
          if (phonePeerId) { void n.disconnect(phonePeerId); phonePeerId = null; }
        }
      }
    });
      n.addListener('onPeer', (e: { peerId: string; connected: boolean }) => {
        if (e.peerId === phonePeerId && !e.connected) set({ connectedTo: null, state: null, error: 'اتصال به تلویزیون قطع شد' });
      });
    }
    await n.sendTo(phonePeerId, encode({ t: 'hello', name: phoneName, code, token }));
    return true;
  } catch {
    set({ error: 'به تلویزیون وصل نشد؛ وای‌فای هر دو یکی باشد' });
    return false;
  }
}

export function disconnectFromTv() {
  const n = castNative();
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
export const castCmd = (action: string, arg?: number | string) => castSend({ t: 'cmd', action, arg });
export async function lastTv() {
  await persisted.ready;
  return persisted.get().lastTv;
}
