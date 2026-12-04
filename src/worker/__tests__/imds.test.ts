import { describe, it, expect, vi } from 'vitest';
import { imdsGet, type FetchFn } from '../detect.js';

describe('imdsGet (IMDSv2)', () => {
  it('fetches a session token first and presents it on the metadata request', async () => {
    const fetchFn = vi.fn<FetchFn>()
      .mockResolvedValueOnce({ ok: true, text: async () => 'session-token' })
      .mockResolvedValueOnce({ ok: true, text: async () => 'i-0abc\n' });

    expect(await imdsGet('instance-id', fetchFn)).toBe('i-0abc');

    const [tokenUrl, tokenInit] = fetchFn.mock.calls[0];
    expect(tokenUrl).toContain('/api/token');
    expect(tokenInit?.method).toBe('PUT');
    const [metaUrl, metaInit] = fetchFn.mock.calls[1];
    expect(metaUrl).toContain('/meta-data/instance-id');
    expect((metaInit?.headers as Record<string, string>)['X-aws-ec2-metadata-token']).toBe('session-token');
  });

  it('returns undefined off EC2', async () => {
    const fetchFn: FetchFn = async () => { throw new Error('ETIMEDOUT'); };
    expect(await imdsGet('instance-id', fetchFn)).toBeUndefined();
  });
});
