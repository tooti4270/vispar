import { router } from 'expo-router';
import { Platform } from 'react-native';
import { useSyncExternalStore } from 'react';

import { toast } from '@/components/Toast';
import { createPersistedStore } from '@/lib/persist';

import { CAST_PORT, castNative } from './native';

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
  peers: { id: string; name: string; owner: boolean }[];
  connectedTo: { host: string; name: string } | null;
  isOwner: boolean;
  state: PlayerState;
  queue: QueueItem[];
  suggestions: QueueItem[];
  discovered: { host: string; name: string; port: number }[];
  error: string | null;
};

const persisted = createPersistedStore<{ code: string; remembered: string[]; lastTv: { host: string; name: string } | null }>(
  'vispar.cast',
  { code: '', remembered: [], lastTv: null },
  (s) => {
    const o = (s ?? {}) as { code?: string; remembered?: string[]; lastTv?: { host: string; name: string } | null };
    return { code: o.code ?? '', remembered: Array.isArray(o.remembered) ? o.remembered : [], lastTv: o.lastTv ?? null };
  },
);

let snap: CastSnapshot = {
  role: 'idle', tvCode: '', tvIp: null, peers: [], connectedTo: null, isOwner: false,
  state: null, queue: [], suggestions: [], discovered: [], error: null,
};
const listeners = new Set<() => void>();
function set(patch: Partial<CastSnapshot>) {
  snap = { ...snap, ...patch };
  listeners.forEach((l) => l());
}
export const useCast = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => snap);
export const castSnapshot = () => snap;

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
  if (snap.role === 'tv') broadcastState();
}
function broadcastState() {
  const n = castNative();
  if (!n || snap.role !== 'tv') return;
  const state = playerHandler?.getState() ?? null;
  set({ state });
  void n.broadcast(encode({ t: 'state', state, queue: snap.queue, suggestions: snap.suggestions }));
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
  router.push({
    pathname: '/player',
    params: {
      type: req.type, id: String(req.id), title: req.title,
      ...(req.s !== undefined ? { s: String(req.s) } : {}),
      ...(req.e !== undefined ? { e: String(req.e) } : {}),
    },
  });
}

// ---------- TV side ----------
let tvStarted = false;
export async function startTvReceiver() {
  const n = castNative();
  if (!n || tvStarted || Platform.OS !== 'android') return;
  tvStarted = true;
  await persisted.ready;
  let code = persisted.get().code;
  if (!code) {
    code = String(Math.floor(1000 + Math.random() * 9000));
    persisted.set((s) => ({ ...s, code }));
  }
  try {
    await n.startServer(CAST_PORT);
    await n.startDiscoveryResponder('تلویزیون ویسپار', CAST_PORT);
    set({ role: 'tv', tvCode: code, tvIp: await n.localIp(), error: null });
    n.addListener('onMessage', (e: { peerId: string; data: string }) => onTvMessage(e.peerId, e.data));
    n.addListener('onPeer', (e: { peerId: string; connected: boolean }) => {
      if (!e.connected) {
        const peers = snap.peers.filter((p) => p.id !== e.peerId);
        // Promote the next phone to owner when the owner leaves.
        if (peers.length && !peers.some((p) => p.owner)) peers[0] = { ...peers[0], owner: true };
        set({ peers });
        broadcastState();
      }
    });
    if (stateTimer) clearInterval(stateTimer);
    stateTimer = setInterval(broadcastState, 1000);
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
    const name = String(m.name ?? 'گوشی');
    const remembered = persisted.get().remembered.includes(name);
    if (String(m.code ?? '') !== snap.tvCode && !remembered) {
      void n.sendTo(peerId, encode({ t: 'denied', reason: 'کد جفت‌سازی اشتباه است' }));
      return;
    }
    if (!remembered) persisted.set((s) => ({ ...s, remembered: [...s.remembered, name].slice(-10) }));
    const owner = snap.peers.length === 0;
    set({ peers: [...snap.peers.filter((p) => p.id !== peerId), { id: peerId, name, owner }] });
    void n.sendTo(peerId, encode({ t: 'welcome', owner, state: playerHandler?.getState() ?? null, queue: snap.queue, suggestions: snap.suggestions }));
    toast(`${name} به تلویزیون وصل شد`, 'check');
    return;
  }
  if (!peer) return; // not paired: ignore everything else
  const ownerOnly = ['cmd', 'play', 'queuePlay', 'search', 'touch', 'message'];
  if (ownerOnly.includes(m.t) && !peer.owner) {
    void n.sendTo(peerId, encode({ t: 'denied', reason: 'فقط صاحب ریموت می‌تواند کنترل کند؛ می‌توانید پیشنهاد بدهید' }));
    return;
  }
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
  }
  broadcastState();
}

// ---------- phone side ----------
let phonePeerId: string | null = null;
export function discoverTvs() {
  const n = castNative();
  if (!n) return;
  set({ discovered: [], error: null });
  n.addListener('onDiscover', (e: { host: string; name: string; port: number }) => {
    if (!snap.discovered.some((d) => d.host === e.host)) set({ discovered: [...snap.discovered, e] });
  });
  void n.discover();
}

export async function connectToTv(host: string, name: string, code: string, phoneName: string): Promise<boolean> {
  const n = castNative();
  if (!n) { set({ error: 'ریموت فقط روی اندروید کار می‌کند' }); return false; }
  try {
    phonePeerId = await n.connect(host, CAST_PORT);
    set({ role: 'phone', connectedTo: { host, name }, error: null });
    n.addListener('onMessage', (e: { peerId: string; data: string }) => {
      if (e.peerId !== phonePeerId) return;
      const m = decode(e.data);
      if (!m) return;
      if (m.t === 'welcome') {
        set({ isOwner: !!m.owner, state: (m.state as PlayerState) ?? null, queue: (m.queue as QueueItem[]) ?? [], suggestions: (m.suggestions as QueueItem[]) ?? [] });
        persisted.set((s) => ({ ...s, lastTv: { host, name } }));
      } else if (m.t === 'state') {
        set({ state: (m.state as PlayerState) ?? null, queue: (m.queue as QueueItem[]) ?? snap.queue, suggestions: (m.suggestions as QueueItem[]) ?? snap.suggestions });
      } else if (m.t === 'denied') {
        set({ error: String(m.reason ?? 'اتصال رد شد') });
        toast(String(m.reason ?? 'اتصال رد شد'), 'alert');
      }
    });
    n.addListener('onPeer', (e: { peerId: string; connected: boolean }) => {
      if (e.peerId === phonePeerId && !e.connected) set({ connectedTo: null, state: null, error: 'اتصال به تلویزیون قطع شد' });
    });
    await n.sendTo(phonePeerId, encode({ t: 'hello', name: phoneName, code }));
    return true;
  } catch {
    set({ error: 'به تلویزیون وصل نشد؛ وای‌فای هر دو یکی باشد' });
    return false;
  }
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
