import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { PanResponder, Platform, ScrollView, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useSearch } from '@/api/hooks';
import { IR_BRANDS, IR_LABELS, irAvailable, sendIr, type IrAction } from '@/cast/ir';
import { castCmd, castPlay, castQueuePlay, castSend, castSources, connectToTv, disconnectFromTv, discoverTvs, lastTv, useCast, type PlayRequest } from '@/cast/store';
import { Button } from '@/components/Button';
import { Focusable } from '@/components/Focusable';
import { Icon } from '@/components/Icon';
import { Text } from '@/components/Text';
import { toast } from '@/components/Toast';
import { faClock, faNum } from '@/lib/format';
import { useTheme } from '@/theme/ThemeProvider';

/**
 * Phone-as-remote for the Vispar TV app (same Wi-Fi, no server) + IR blaster remote
 * for phones that have one. On TV this screen shows the pairing code instead.
 */
export default function RemoteScreen() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const cast = useCast();
  const [code, setCode] = useState('');
  const [manualIp, setManualIp] = useState('');
  const [query, setQuery] = useState('');
  const [tvSearch, setTvSearch] = useState('');
  const [message, setMessage] = useState('');
  const [ir, setIr] = useState(false);
  const [brand, setBrand] = useState('samsung');
  const search = useSearch(query);
  const results = (search.data ?? []).slice(0, 12);
  // Search results already carry movie sources; series have none (the TV resolves
  // the episode from seasons). Queue/suggest carry them too so queuePlay can start.
  const reqFor = (r: (typeof results)[number]): PlayRequest => ({
    type: r.type, id: r.id, title: r.title,
    ...(r.sources?.length ? { sources: castSources(r.sources) } : {}),
  });

  useEffect(() => {
    void irAvailable().then(setIr);
    if (!Platform.isTV) {
      discoverTvs();
      void lastTv().then((t) => { if (t && !cast.connectedTo) void connectToTv(t.host, t.name, '', 'گوشی علی'); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const touchpad = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderRelease: (_e, gs) => {
        const { dx, dy } = gs;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 24) castSend({ t: 'touch', dir: 'tap' });
        else if (Math.abs(dx) > Math.abs(dy)) castSend({ t: 'touch', dir: dx > 0 ? 'right' : 'left' });
        else castSend({ t: 'touch', dir: dy > 0 ? 'down' : 'up' });
      },
    }),
  ).current;

  const st = cast.state;
  const section = { backgroundColor: colors.surface, borderRadius: 16, padding: 16, gap: 12 } as const;
  const input = { backgroundColor: colors.bg, color: colors.text, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, textAlign: 'right' } as const;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, paddingTop: insets.top + 16, gap: 16, paddingBottom: 48 }}>
      <View style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 12 }}>
        <Focusable onPress={() => router.back()} accessibilityLabel="برگشت"><Icon name="back" size={26} color={colors.text} /></Focusable>
        <Text size={22} weight={800}>ریموت تلویزیون</Text>
      </View>

      {Platform.isTV ? (
        <View style={section}>
          <Text size={16} weight={700}>گوشی را به این تلویزیون وصل کنید</Text>
          <Text size={15} color="muted">در برنامه‌ی ویسپار روی گوشی، «ریموت تلویزیون» را باز کنید؛ هر دو باید روی یک وای‌فای باشند. کد جفت‌سازی:</Text>
          <Text size={44} weight={800}>{faNum(cast.tvCode || '----')}</Text>
          {cast.tvIp ? <Text size={14} color="muted">آی‌پی تلویزیون: {faNum(cast.tvIp)}</Text> : null}
          <Text size={14} color="muted">
            {cast.peers.length ? `وصل شده: ${cast.peers.map((p) => p.name + (p.owner ? ' (صاحب ریموت)' : ' (مهمان)')).join('، ')}` : 'هنوز گوشی‌ای وصل نشده'}
          </Text>
          {cast.error ? <Text size={14} color="danger">{cast.error}</Text> : null}
        </View>
      ) : (
        <>
          <View style={section}>
            <Text size={16} weight={700}>{cast.connectedTo ? `وصل به ${cast.connectedTo.name}${cast.isOwner ? ' — صاحب ریموت' : ' — مهمان (فقط پیشنهاد و رأی)'}` : 'اتصال به تلویزیون'}</Text>
            {cast.connectedTo ? <Button label="قطع اتصال" icon="close" variant="surface" onPress={disconnectFromTv} /> : null}
            {!cast.connectedTo ? (
              <>
                <Text size={14} color="muted">تلویزیون‌های پیدا شده روی وای‌فای:</Text>
                {cast.discovered.map((d) => (
                  <Button key={d.host} label={`${d.name} · ${d.host}`} icon="tv" variant="surface" onPress={() => void connectToTv(d.host, d.name, code, 'گوشی علی')} />
                ))}
                {!cast.discovered.length ? <Text size={14} color="muted">هنوز تلویزیونی پیدا نشده؛ برنامه‌ی ویسپار روی تلویزیون باز باشد.</Text> : null}
                <TextInput value={code} onChangeText={setCode} placeholder="کد جفت‌سازی روی تلویزیون" placeholderTextColor={colors.muted} keyboardType="number-pad" style={input} />
                <View style={{ flexDirection: 'row-reverse', gap: 10 }}>
                  <Button label="جستجوی دوباره" icon="refresh" variant="surface" onPress={discoverTvs} />
                </View>
                <TextInput value={manualIp} onChangeText={setManualIp} placeholder="یا آی‌پی تلویزیون را دستی بنویسید" placeholderTextColor={colors.muted} keyboardType="numbers-and-punctuation" style={input} />
                <Button label="اتصال با آی‌پی" icon="link" onPress={() => manualIp && void connectToTv(manualIp.trim(), 'تلویزیون', code, 'گوشی علی')} />
              </>
            ) : null}
            {cast.error ? <Text size={14} color="danger">{cast.error}</Text> : null}
          </View>

          {cast.connectedTo ? (
            <>
              <View style={section}>
                <Text size={17} weight={800}>{st?.title || 'چیزی روی تلویزیون پخش نمی‌شود'}</Text>
                {st ? (
                  <>
                    <Text size={14} color="muted">{faClock(st.position)} از {faClock(st.duration)} · مانده {faClock(Math.max(0, st.duration - st.position))}</Text>
                    {st.cue ? <Text size={16} weight={700}>{st.cue}</Text> : null}
                    {cast.isOwner ? (
                    <View style={{ flexDirection: 'row-reverse', gap: 10, flexWrap: 'wrap' }}>
                      <Button label={st.playing ? 'توقف' : 'پخش'} icon={st.playing ? 'pause' : 'play'} onPress={() => castCmd('toggle')} />
                      <Button label={`${faNum(10)} ثانیه عقب`} icon="rewind" variant="surface" onPress={() => castCmd('seekBy', -10)} />
                      <Button label={`${faNum(10)} ثانیه جلو`} icon="forward" variant="surface" onPress={() => castCmd('seekBy', 10)} />
                      <Button label="قسمت بعد" icon="next" variant="surface" onPress={() => castCmd('next')} />
                      <Button label={`${faNum(60)} ثانیه عقب`} icon="rewind" variant="surface" onPress={() => castCmd('seekBy', -60)} />
                      <Button label={`${faNum(60)} ثانیه جلو`} icon="forward" variant="surface" onPress={() => castCmd('seekBy', 60)} />
                      <Button label="زیرنویس روشن/خاموش" icon="subtitles" variant="surface" onPress={() => castCmd('subtitle')} />
                      <Button label="صدا −" icon="volume" variant="surface" onPress={() => castCmd('volume', Math.max(0, (st.volume ?? 1) - 0.1))} />
                      <Button label="صدا +" icon="volume" variant="surface" onPress={() => castCmd('volume', Math.min(1, (st.volume ?? 1) + 0.1))} />
                      <Button label="بی‌صدا" icon="mute" variant="surface" onPress={() => castCmd('mute')} />
                      {st.play ? (
                        <Button
                          label="ادامه روی گوشی"
                          icon="pip"
                          variant="surface"
                          onPress={() => router.push({ pathname: '/player', params: { type: st.play!.type, id: String(st.play!.id), title: st.play!.title, ...(st.play!.s !== undefined ? { s: String(st.play!.s) } : {}), ...(st.play!.e !== undefined ? { e: String(st.play!.e) } : {}), ...(st.position > 3 ? { pos: String(Math.floor(st.position)) } : {}) } })}
                        />
                      ) : null}
                    </View>
                    ) : <Text size={14} color="muted">مهمان هستید: فقط پیشنهاد و رأی می‌توانید بدهید.</Text>}
                  </>
                ) : null}
              </View>

              <View style={section}>
                <Text size={16} weight={700}>انتخاب فیلم برای تلویزیون</Text>
                <TextInput value={query} onChangeText={setQuery} placeholder="نام فیلم یا سریال" placeholderTextColor={colors.muted} style={input} />
                {results.map((r) => (
                  <View key={`${r.type}-${r.id}`} style={{ gap: 8 }}>
                    <Text size={15} weight={700}>{r.title} {r.year ? `(${faNum(r.year)})` : ''}</Text>
                    <View style={{ flexDirection: 'row-reverse', gap: 8, flexWrap: 'wrap' }}>
                      {cast.isOwner ? (
                        <>
                          <Button label="پخش روی تلویزیون" icon="play" onPress={() => castPlay(reqFor(r))} />
                          <Button label="صف پخش" icon="plus" variant="surface" onPress={() => castSend({ t: 'queueAdd', req: reqFor(r) })} />
                        </>
                      ) : null}
                      <Button label="پیشنهاد به جمع" icon="star" variant="surface" onPress={() => castSend({ t: 'suggest', req: reqFor(r) })} />
                    </View>
                  </View>
                ))}
              </View>

              <View style={section}>
                <Text size={16} weight={700}>صف پخش و پیشنهادها</Text>
                {cast.queue.map((q) => (
                  <View key={q.qid} style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 10 }}>
                    <Text size={15} style={{ flex: 1 }}>{q.title} · {q.by}</Text>
                    <Button label={`رأی ${faNum(q.votes)}`} icon="star" variant="surface" onPress={() => castSend({ t: 'vote', qid: q.qid })} />
                    <Button label="پخش" icon="play" variant="surface" onPress={() => castQueuePlay(q.qid, q.title)} />
                  </View>
                ))}
                {cast.suggestions.map((q) => (
                  <View key={q.qid} style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 10 }}>
                    <Text size={15} style={{ flex: 1 }}>پیشنهاد {q.by}: {q.title}</Text>
                    <Button label={`رأی ${faNum(q.votes)}`} icon="star" variant="surface" onPress={() => castSend({ t: 'vote', qid: q.qid })} />
                    <Button label="پخش" icon="play" variant="surface" onPress={() => castQueuePlay(q.qid, q.title)} />
                  </View>
                ))}
                {!cast.queue.length && !cast.suggestions.length ? <Text size={14} color="muted">صف خالی است</Text> : null}
              </View>

              {cast.isOwner ? (
              <View style={section}>
                <Text size={16} weight={700}>تاچ‌پد و کیبورد تلویزیون</Text>
                <View {...touchpad.panHandlers} style={{ height: 150, borderRadius: 16, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' }}>
                  <Text size={14} color="muted">اینجا بکشید: چپ/راست = عقب/جلو، بالا/پایین = صدا، ضربه = توقف/پخش</Text>
                </View>
                <TextInput value={tvSearch} onChangeText={setTvSearch} placeholder="جستجو روی تلویزیون با کیبورد گوشی" placeholderTextColor={colors.muted} style={input} />
                <Button label="فرستادن جستجو به تلویزیون" icon="search" variant="surface" onPress={() => tvSearch.trim() && castSend({ t: 'search', text: tvSearch.trim() })} />
                <TextInput value={message} onChangeText={setMessage} placeholder="پیام روی صفحه‌ی تلویزیون" placeholderTextColor={colors.muted} style={input} />
                <Button label="نمایش پیام روی تلویزیون" icon="bell" variant="surface" onPress={() => message.trim() && castSend({ t: 'message', text: message.trim() })} />
              </View>
              ) : null}
            </>
          ) : null}
        </>
      )}

      {!Platform.isTV ? (
        <View style={section}>
          <Text size={16} weight={700}>ریموت مادون قرمز (IR)</Text>
          {ir ? (
            <>
              <Text size={14} color="muted">گوشی شما فرستنده‌ی مادون قرمز دارد. برند تلویزیون را انتخاب کنید و اول «روشن/خاموش» را تست کنید؛ اگر واکنش نداد برند دیگری را امتحان کنید.</Text>
              <View style={{ flexDirection: 'row-reverse', flexWrap: 'wrap', gap: 8 }}>
                {IR_BRANDS.map((b) => (
                  <Button key={b.id} label={b.name} variant={brand === b.id ? 'primary' : 'surface'} onPress={() => setBrand(b.id)} />
                ))}
              </View>
              <View style={{ flexDirection: 'row-reverse', flexWrap: 'wrap', gap: 8 }}>
                {(Object.keys(IR_LABELS) as IrAction[]).map((a) => (
                  <Button
                    key={a}
                    label={IR_LABELS[a]}
                    variant="surface"
                    onPress={() => void sendIr(brand, a).then((ok) => { if (!ok) toast('این دکمه برای این برند کد ندارد یا ارسال نشد', 'alert'); })}
                  />
                ))}
              </View>
            </>
          ) : (
            <Text size={14} color="muted">این گوشی فرستنده‌ی مادون قرمز ندارد یا برنامه هنوز آن را ندیده است.</Text>
          )}
        </View>
      ) : null}
    </ScrollView>
  );
}
