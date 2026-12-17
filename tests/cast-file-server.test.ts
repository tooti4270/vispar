import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DownloadItem } from '@/downloads/queue';

const mocks = vi.hoisted(() => ({
  snap: { role: 'phone', connectedTo: { host: '192.168.1.5', name: 'TV' }, isOwner: true } as {
    role: string;
    connectedTo: { host: string; name: string } | null;
    isOwner: boolean;
  },
  serveFile: vi.fn<(path: string) => Promise<string | null>>(),
  castPlay: vi.fn(),
  toast: vi.fn(),
  native: null as { serveFile: (path: string) => Promise<string | null> } | null,
}));

vi.mock('@/components/Toast', () => ({ toast: mocks.toast }));
vi.mock('../src/cast/store', () => ({ castSnapshot: () => mocks.snap, castPlay: mocks.castPlay }));
vi.mock('../src/cast/native', () => ({ castNative: () => mocks.native }));

import { downloadPlayRequest, ownerBlockReason, playDownloadOnTv } from '@/cast/fileServer';

const item = (patch: Partial<DownloadItem> = {}): DownloadItem => ({
  id: 'd1',
  url: 'https://example.com/movie.mp4',
  title: 'فیلم نمونه',
  quality: '1080p',
  fileName: 'd1.mp4',
  localUri: 'file:///data/downloads/d1.mp4',
  status: 'done',
  downloadedBytes: 100,
  totalBytes: 100,
  resumeData: null,
  createdAt: 1,
  ctx: { type: 'serie', id: 42, seasonIndex: 1, episodeIndex: 3 },
  subtitleLocalUri: 'file:///data/downloads/d1.fa.srt',
  ...patch,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.snap = { role: 'phone', connectedTo: { host: '192.168.1.5', name: 'TV' }, isOwner: true };
  mocks.native = { serveFile: mocks.serveFile };
  mocks.serveFile.mockImplementation(async (path) =>
    path.endsWith('.srt')
      ? 'http://192.168.1.9:47833/f/subtoken/d1.fa.srt'
      : 'http://192.168.1.9:47833/f/videotoken/d1.mp4',
  );
});

describe('ownerBlockReason', () => {
  it('allows the connected owner phone', () => {
    expect(ownerBlockReason(mocks.snap as never)).toBeNull();
  });
  it('blocks the TV itself, a disconnected phone, and a guest', () => {
    expect(ownerBlockReason({ role: 'tv', connectedTo: null, isOwner: false })).toMatch(/تلویزیون/);
    expect(ownerBlockReason({ role: 'idle', connectedTo: null, isOwner: false })).toMatch(/وصل/);
    expect(ownerBlockReason({ role: 'phone', connectedTo: { host: 'h', name: 'TV' }, isOwner: false })).toMatch(/صاحب ریموت/);
  });
});

describe('downloadPlayRequest', () => {
  it('carries ctx and both URLs', () => {
    expect(downloadPlayRequest(item(), 'http://x/v.mp4', 'http://x/s.srt')).toEqual({
      type: 'serie', id: 42, title: 'فیلم نمونه', s: 1, e: 3,
      streamUrl: 'http://x/v.mp4', subtitleUrl: 'http://x/s.srt',
    });
  });
  it('defaults to a movie with no s/e/subtitle when ctx is absent', () => {
    const req = downloadPlayRequest(item({ ctx: undefined }), 'http://x/v.mp4', null);
    expect(req).toEqual({ type: 'movie', id: 0, title: 'فیلم نمونه', streamUrl: 'http://x/v.mp4' });
    expect('s' in req).toBe(false);
    expect('subtitleUrl' in req).toBe(false);
  });
});

describe('playDownloadOnTv', () => {
  it('serves video + subtitle and sends play to the TV', async () => {
    await expect(playDownloadOnTv(item())).resolves.toBe(true);
    expect(mocks.serveFile.mock.calls.map((c) => c[0])).toEqual([
      'file:///data/downloads/d1.mp4',
      'file:///data/downloads/d1.fa.srt',
    ]);
    expect(mocks.castPlay).toHaveBeenCalledWith({
      type: 'serie', id: 42, title: 'فیلم نمونه', s: 1, e: 3,
      streamUrl: 'http://192.168.1.9:47833/f/videotoken/d1.mp4',
      subtitleUrl: 'http://192.168.1.9:47833/f/subtoken/d1.fa.srt',
    });
  });

  it('refuses with a reason when not the connected owner, without serving', async () => {
    mocks.snap = { role: 'phone', connectedTo: null, isOwner: false };
    await expect(playDownloadOnTv(item())).resolves.toBe(false);
    expect(mocks.serveFile).not.toHaveBeenCalled();
    expect(mocks.castPlay).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/وصل/), 'alert');
  });

  it('refuses an unfinished or missing file', async () => {
    await expect(playDownloadOnTv(item({ status: 'downloading' }))).resolves.toBe(false);
    await expect(playDownloadOnTv(item({ localUri: null }))).resolves.toBe(false);
    expect(mocks.serveFile).not.toHaveBeenCalled();
  });

  it('reports an old native build instead of crashing', async () => {
    mocks.native = {} as never;
    await expect(playDownloadOnTv(item())).resolves.toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/نسخه‌ی جدید/), 'alert');
    mocks.native = null;
    await expect(playDownloadOnTv(item())).resolves.toBe(false);
  });

  it('fails cleanly when the video cannot be served', async () => {
    mocks.serveFile.mockResolvedValue(null);
    await expect(playDownloadOnTv(item())).resolves.toBe(false);
    expect(mocks.castPlay).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/شبکه‌ی خانه/), 'alert');
    mocks.serveFile.mockRejectedValue(new Error('boom'));
    await expect(playDownloadOnTv(item())).resolves.toBe(false);
    expect(mocks.castPlay).not.toHaveBeenCalled();
  });

  it('still plays when only the subtitle cannot be served', async () => {
    mocks.serveFile.mockImplementation(async (path) => (path.endsWith('.srt') ? null : 'http://192.168.1.9:47833/f/t/d1.mp4'));
    await expect(playDownloadOnTv(item())).resolves.toBe(true);
    const req = mocks.castPlay.mock.calls[0][0];
    expect(req.streamUrl).toContain('/f/t/d1.mp4');
    expect('subtitleUrl' in req).toBe(false);
  });
});
