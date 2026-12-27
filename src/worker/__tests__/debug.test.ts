import { describe, expect, it, vi } from 'vitest';
import { debugKeys, debugTarget, githubKeys } from '../debug.js';
import { debugUser, isSchedulerLabel } from '../../scheduler/labels.js';

const ED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample';
const RSA = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ==';
const keysResponse = (body: string, ok = true) => vi.fn(async () => new Response(body, { status: ok ? 200 : 404 })) as unknown as typeof fetch;

describe('debugUser', () => {
  it('reads burstgrid:debug and burstgrid:debug=<user>', () => {
    expect(debugUser(['self-hosted'], 'octo')).toBeUndefined();
    expect(debugUser(['self-hosted', 'burstgrid:debug'], 'octo')).toBe('octo');
    expect(debugUser(['burstgrid:debug'])).toBe('');
    expect(debugUser(['burstgrid:debug=Mona-Lisa'], 'octo')).toBe('Mona-Lisa');
    expect(debugUser(['burstgrid:debug=../etc'], 'octo')).toBeUndefined();
    expect(debugUser(['burstgrid:debug'], 'bad name')).toBe('');
  });

  it('is a scheduler label, never a host requirement', () => {
    expect(isSchedulerLabel('burstgrid:debug')).toBe(true);
    expect(isSchedulerLabel('burstgrid:debug=octo')).toBe(true);
  });
});

describe('githubKeys', () => {
  it('keeps only well-formed public keys', async () => {
    const f = keysResponse(`${ED}\n\ngarbage line\n${RSA}\nssh-ed25519 bad key with spaces\n`);
    expect(await githubKeys('keys-user-1', f)).toEqual([ED, RSA]);
    expect(f).toHaveBeenCalledWith('https://github.com/keys-user-1.keys', expect.anything());
  });

  it('returns nothing for bad names and failed requests', async () => {
    const f = keysResponse('', false);
    expect(await githubKeys('keys-user-2', f)).toEqual([]);
    expect(await githubKeys('no/slashes', f)).toEqual([]);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('debugKeys', () => {
  it('lets the worker key in only for debug jobs unless allJobs', async () => {
    expect(await debugKeys({ workerKey: RSA })).toBeUndefined();
    expect(await debugKeys({ workerKey: RSA, allJobs: true })).toBe(RSA);
    expect(await debugKeys({ debugUser: '', workerKey: RSA })).toBe(RSA);
  });

  it('combines the GitHub user\'s keys with the worker key', async () => {
    expect(await debugKeys({ debugUser: 'keys-user-3', workerKey: RSA, fetchImpl: keysResponse(ED) })).toBe(`${ED}\n${RSA}`);
  });

  it('turns SSH off when there are no keys at all', async () => {
    expect(await debugKeys({ debugUser: 'keys-user-4', fetchImpl: keysResponse('') })).toBeUndefined();
  });
});

describe('debugTarget', () => {
  it('has no spaces or separators from its parts', () => {
    expect(debugTarget('i-0abc', 'us-west-2', 'job 1,2')).toBe('i-0abc,us-west-2,job12');
    expect(debugTarget(undefined, 'us-west-2', 'j')).toBe(',us-west-2,j');
  });
});
