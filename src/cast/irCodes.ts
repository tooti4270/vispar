/**
 * IR remote code sets for common TV brands. Patterns are generated from the
 * well-known protocol timings (NEC / Samsung / Sony SIRC / LG) and the public
 * command codes for each brand. Every TV model differs a little, so the UI has
 * a test flow: try power; if the TV does not react, try another brand/set.
 */

export type IrAction = 'power' | 'volUp' | 'volDown' | 'mute' | 'chUp' | 'chDown' | 'input' | 'up' | 'down' | 'left' | 'right' | 'ok' | 'back' | 'home' | 'menu';
export const IR_LABELS: Record<IrAction, string> = {
  power: 'روشن/خاموش', volUp: 'صدا +', volDown: 'صدا −', mute: 'بی‌صدا', chUp: 'کانال +', chDown: 'کانال −',
  input: 'ورودی', up: 'بالا', down: 'پایین', left: 'چپ', right: 'راست', ok: 'تأیید', back: 'برگشت', home: 'خانه', menu: 'منو',
};

/** NEC-family frame: 9ms/4.5ms leader, 32 bits LSB-first, bit = 560µs mark + 560/1690µs space. */
export function necPattern(code: number, leaderMark = 9000, leaderSpace = 4500): number[] {
  const p = [leaderMark, leaderSpace];
  for (let i = 0; i < 32; i++) {
    p.push(560, (code >>> i) & 1 ? 1690 : 560);
  }
  p.push(560);
  return p;
}
/** Sony SIRC 12/15/20-bit: 2.4ms leader, bit mark 1200/600µs, 600µs space. Sent 3× like real remotes. */
export function sircPattern(code: number, bits: number): number[] {
  const frame: number[] = [2400, 600];
  for (let i = 0; i < bits; i++) frame.push((code >>> i) & 1 ? 1200 : 600, 600);
  return [...frame, 20000, ...frame, 20000, ...frame];
}

type Brand = { id: string; name: string; freq: number; pattern: (code: number) => number[]; codes: Partial<Record<IrAction, number>> };

export const IR_BRANDS: Brand[] = [
  {
    id: 'samsung', name: 'سامسونگ', freq: 38000, pattern: (c) => necPattern(c),
    codes: {
      power: 0xe0e040bf, volUp: 0xe0e0e01f, volDown: 0xe0e0d02f, mute: 0xe0e0f00f,
      chUp: 0xe0e048b7, chDown: 0xe0e008f7, input: 0xe0e0807f, up: 0xe0e006f9, down: 0xe0e08679,
      left: 0xe0e0a659, right: 0xe0e046b9, ok: 0xe0e016e9, back: 0xe0e01ae5, home: 0xe0e09e61, menu: 0xe0e058a7,
    },
  },
  {
    id: 'lg', name: 'ال‌جی', freq: 38000, pattern: (c) => necPattern(c),
    codes: {
      power: 0x20df10ef, volUp: 0x20df40bf, volDown: 0x20dfc03f, mute: 0x20df906f,
      chUp: 0x20df00ff, chDown: 0x20df807f, input: 0x20dfd02f, up: 0x20df02fd, down: 0x20df827d,
      left: 0x20dfe01f, right: 0x20df609f, ok: 0x20df22dd, back: 0x20df14eb, home: 0x20df3ec1, menu: 0x20dfc23d,
    },
  },
  {
    id: 'sony', name: 'سونی', freq: 40000, pattern: (c) => sircPattern(c, 12),
    codes: {
      power: 0xa90, volUp: 0x490, volDown: 0xc90, mute: 0x290, chUp: 0x090, chDown: 0x890,
      input: 0xa50, up: 0x2f0, down: 0xaf0, left: 0x2d0, right: 0xcd0, ok: 0xa70, back: 0x62e, home: 0x60, menu: 0x890 + 0x100,
    },
  },
  {
    id: 'xiaomi', name: 'شیائومی / می‌باکس', freq: 38000, pattern: (c) => necPattern(c),
    codes: {
      power: 0x000c40bf, volUp: 0x000c807f, volDown: 0x000c00ff, mute: 0x000c20df,
      up: 0x000c609f, down: 0x000ce01f, left: 0x000c10ef, right: 0x000c906f, ok: 0x000ca05f,
      back: 0x000c708f, home: 0x000c30cf, menu: 0x000c50af,
    },
  },
  {
    id: 'generic-nec', name: 'عمومی (NEC)', freq: 38000, pattern: (c) => necPattern(c),
    codes: {
      power: 0x00ff02fd, volUp: 0x00ff629d, volDown: 0x00ffa857, mute: 0x00ff22dd,
      chUp: 0x00ff906f, chDown: 0x00ffe01f, input: 0x00ff6897, up: 0x00ff18e7, down: 0x00ff4ab5,
      left: 0x00ff10ef, right: 0x00ff5aa5, ok: 0x00ff38c7, back: 0x00ff42bd, menu: 0x00ff52ad,
    },
  },
];

