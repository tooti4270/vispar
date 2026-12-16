import { useEffect, useState } from 'react';

/**
 * File size lookup for download choices: a HEAD request, falling back to a 1-byte range GET for
 * hosts that refuse HEAD. Results (including failures) are cached per URL for the session, and
 * lookups are lazy — a row asks only when it is on screen — so lists never wait on the network.
 * Hosts that answer neither simply show no size.
 */

const cache = new Map<string, Promise<number | null>>();
const TIMEOUT_MS = 8000;

export function parseContentRange(value: string | null): number | null {
  const m = value?.match(/\/(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

async function probe(url: string): Promise<number | null> {
  const attempt = async (init: RequestInit): Promise<number | null> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      const ranged = parseContentRange(res.headers.get('content-range'));
      if (ranged) return ranged;
      const length = Number(res.headers.get('content-length') ?? 0);
      // A range GET that was ignored returns the whole file's length; a HEAD always means it.
      if (length > 1) return length;
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  return (await attempt({ method: 'HEAD' })) ?? attempt({ method: 'GET', headers: { Range: 'bytes=0-0' } });
}

export function fetchFileSize(url: string): Promise<number | null> {
  let hit = cache.get(url);
  if (!hit) {
    hit = probe(url);
    cache.set(url, hit);
  }
  return hit;
}

/** Size in bytes once known, null while loading or when the host will not say. */
export function useFileSize(url: string | null | undefined): number | null {
  const [size, setSize] = useState<number | null>(null);
  useEffect(() => {
    setSize(null);
    if (!url) return;
    let alive = true;
    void fetchFileSize(url).then((n) => {
      if (alive) setSize(n);
    });
    return () => {
      alive = false;
    };
  }, [url]);
  return size;
}
