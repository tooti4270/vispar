import { castNative } from './native';
import { IR_BRANDS, type IrAction } from './irCodes';

export * from './irCodes';

export async function irAvailable(): Promise<boolean> {
  const n = castNative();
  if (!n) return false;
  try { return await n.irAvailable(); } catch { return false; }
}

export async function sendIr(brandId: string, action: IrAction): Promise<boolean> {
  const brand = IR_BRANDS.find((b) => b.id === brandId);
  const code = brand?.codes[action];
  const n = castNative();
  if (!brand || code === undefined || !n) return false;
  try {
    await n.irTransmit(brand.freq, brand.pattern(code));
    return true;
  } catch {
    return false;
  }
}
