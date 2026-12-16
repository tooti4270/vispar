import { describe, expect, it } from 'vitest';

import { parseContentRange } from '@/lib/fileSize';

describe('file size probing', () => {
  it('reads the total from a Content-Range header', () => {
    expect(parseContentRange('bytes 0-0/912680550')).toBe(912680550);
    expect(parseContentRange('bytes 0-0/*')).toBeNull();
    expect(parseContentRange(null)).toBeNull();
    expect(parseContentRange('')).toBeNull();
  });
});
