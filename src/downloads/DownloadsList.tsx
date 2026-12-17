import { router } from 'expo-router';
import { View } from 'react-native';

import { playDownloadOnTv } from '@/cast/fileServer';
import { useIsCastOwner } from '@/cast/store';
import { Focusable } from '@/components/Focusable';
import { Icon, type IconName } from '@/components/Icon';
import { EmptyState } from '@/components/States';
import { Text } from '@/components/Text';
import { confirm } from '@/lib/confirm';
import { faNum } from '@/lib/format';
import { useTheme } from '@/theme/ThemeProvider';

import {
  downloadProgress,
  etaSeconds,
  formatBytes,
  formatEta,
  formatSpeed,
  pauseDownload,
  removeDownload,
  resumeDownload,
  useDownloads,
  type DownloadItem,
} from './engine';

const STATUS_LABEL: Record<DownloadItem['status'], string> = {
  queued: 'در صف',
  downloading: 'در حال دانلود',
  paused: 'متوقف',
  done: 'تمام شده',
  error: 'ناموفق',
};

function SmallButton({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Focusable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      ringRadius={12}
      style={{ width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.lineStrong }}
    >
      <Icon name={icon} size={17} />
    </Focusable>
  );
}

function playDownloaded(item: DownloadItem) {
  if (!item.localUri) return;
  router.push({
    pathname: '/player',
    params: {
      url: item.localUri,
      q: item.quality,
      title: item.title,
      ...(item.ctx
        ? {
            type: item.ctx.type,
            id: String(item.ctx.id),
            ...(item.ctx.seasonIndex !== undefined ? { s: String(item.ctx.seasonIndex) } : {}),
            ...(item.ctx.episodeIndex !== undefined ? { e: String(item.ctx.episodeIndex) } : {}),
          }
        : {}),
    },
  });
}

function DownloadRow({ item }: { item: DownloadItem }) {
  const { colors } = useTheme();
  const isCastOwner = useIsCastOwner();
  const pct = downloadProgress(item);
  const size = item.totalBytes ? formatBytes(item.totalBytes) : '';
  const doneSize = item.downloadedBytes ? formatBytes(item.downloadedBytes) : '';
  const speed = item.status === 'downloading' && !item.merging && item.speedBps ? formatSpeed(item.speedBps) : '';
  const eta = speed ? formatEta(etaSeconds(item.downloadedBytes, item.totalBytes, item.speedBps ?? null)) : '';
  return (
    <View style={{ gap: 8, padding: 12, borderRadius: 16, backgroundColor: colors.surface }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text size={14} weight={700} numberOfLines={1}>
            {item.title}
          </Text>
          <Text size={12} color="muted" numberOfLines={1}>
            {[
              item.merging && item.status === 'downloading' ? 'در حال چسباندن تیکه‌ها' : STATUS_LABEL[item.status],
              item.quality || null,
              pct !== null && item.status !== 'done' ? `${faNum(Math.round(pct * 100))}٪` : null,
              item.status === 'done' ? size || null : doneSize && size ? `${faNum(doneSize)} از ${faNum(size)}` : size ? faNum(size) : null,
              item.subtitleLocalUri ? 'زیرنویس فارسی کنار فایل' : null,
              speed ? faNum(speed) : null,
              eta ? faNum(eta) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
        {item.status === 'done' ? <SmallButton icon="play" label={`پخش ${item.title}`} onPress={() => playDownloaded(item)} /> : null}
        {item.status === 'done' && isCastOwner ? (
          <SmallButton icon="tv" label="پخش روی تلویزیون" onPress={() => void playDownloadOnTv(item)} />
        ) : null}
        {item.status === 'downloading' || item.status === 'queued' ? (
          <SmallButton icon="pause" label={`توقف دانلود ${item.title}`} onPress={() => void pauseDownload(item.id)} />
        ) : null}
        {item.status === 'paused' || item.status === 'error' ? (
          <SmallButton icon="download" label={`ادامه‌ی دانلود ${item.title}`} onPress={() => resumeDownload(item.id)} />
        ) : null}
        <SmallButton
          icon="trash"
          label={`حذف ${item.title}`}
          onPress={async () => {
            if (await confirm('حذف دانلود', `«${item.title}» و فایلش حذف می‌شوند.`, 'حذف کن')) void removeDownload(item.id);
          }}
        />
      </View>
      {item.status !== 'done' ? (
        <View style={{ height: 5, borderRadius: 3, backgroundColor: colors.surface2, overflow: 'hidden', direction: 'ltr' }}>
          <View style={{ width: `${Math.round((pct ?? 0) * 100)}%`, height: '100%', backgroundColor: colors.accent }} />
        </View>
      ) : null}
    </View>
  );
}

/** The internal downloader's queue and finished files, shown as a library tab. */
export function DownloadsList() {
  const items = useDownloads();
  if (!items.length) {
    return (
      <EmptyState
        title="دانلودی ندارید"
        body="از صفحه‌ی فیلم یا سریال، «دانلود با ویسپار» را انتخاب کنید تا فایل داخل خود برنامه دانلود شود و بدون اینترنت هم پخش شود."
      />
    );
  }
  return (
    <View style={{ gap: 10 }}>
      {items.map((item) => (
        <DownloadRow key={item.id} item={item} />
      ))}
    </View>
  );
}
