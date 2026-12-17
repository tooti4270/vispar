import { Platform } from 'react-native';

/** JS side of modules/vispar-native (LAN TCP/UDP + IR). Android only; null elsewhere. */
export type CastNative = {
  localIp(): Promise<string | null>;
  startServer(port: number): Promise<number>;
  stopServer(): Promise<void>;
  connect(host: string, port: number): Promise<string>;
  disconnect(peerId: string): Promise<void>;
  sendTo(peerId: string, data: string): Promise<void>;
  broadcast(data: string): Promise<void>;
  startDiscoveryResponder(name: string, tcpPort: number): Promise<void>;
  stopDiscoveryResponder(): Promise<void>;
  discover(): Promise<void>;
  /** Register a local file for LAN HTTP streaming (Range/seek) and return its token URL, or null. */
  serveFile(path: string, peerHost?: string | null): Promise<string | null>;
  stopFileServer(): Promise<void>;
  irAvailable(): Promise<boolean>;
  irTransmit(frequency: number, pattern: number[]): Promise<void>;
  addListener(event: string, cb: (e: never) => void): { remove(): void };
};

let cached: CastNative | null | undefined;
export function castNative(): CastNative | null {
  if (cached !== undefined) return cached;
  if (Platform.OS !== 'android') return (cached = null);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireNativeModule } = require('expo') as typeof import('expo');
    cached = requireNativeModule('VisparNative') as CastNative;
  } catch {
    cached = null;
  }
  return cached;
}
export const CAST_PORT = 47832;
