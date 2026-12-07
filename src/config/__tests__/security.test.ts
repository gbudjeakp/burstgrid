import { describe, it, expect } from 'vitest';
import { insecureDevMode, secretProblems } from '../security.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { maskSecret, upsertEnvText, ENV_CATALOG, loadSecretFiles } from '../env.js';

const GOOD = 'a'.repeat(32);

describe('secretProblems', () => {
  it('reports missing secrets', () => {
    expect(secretProblems({})).toHaveLength(2);
  });

  it('reports short secrets', () => {
    const problems = secretProblems({ BURSTGRID_WEBHOOK_SECRET: 'short', BURSTGRID_WORKER_TOKEN: GOOD });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('BURSTGRID_WEBHOOK_SECRET');
  });

  it('is clean with two strong secrets', () => {
    expect(secretProblems({ BURSTGRID_WEBHOOK_SECRET: GOOD, BURSTGRID_WORKER_TOKEN: GOOD })).toEqual([]);
  });
});

describe('insecureDevMode', () => {
  it('needs the explicit flag and is never honoured in production', () => {
    expect(insecureDevMode({})).toBe(false);
    expect(insecureDevMode({ BURSTGRID_INSECURE_DEV: 'true' })).toBe(true);
    expect(insecureDevMode({ BURSTGRID_INSECURE_DEV: 'true', NODE_ENV: 'production' })).toBe(false);
    expect(insecureDevMode({ BURSTGRID_INSECURE_DEV: '1' })).toBe(false);
  });
});

describe('env helpers', () => {
  it('upserts entries, keeping comments and unrelated lines', () => {
    const out = upsertEnvText('# note\nA=1\nB=2\n', { B: '3', C: '4' });
    expect(out).toBe('# note\nA=1\nB=3\nC=4\n');
  });

  it('creates content from an empty file', () => {
    expect(upsertEnvText('', { A: '1' })).toBe('A=1\n');
  });

  it('masks secrets', () => {
    expect(maskSecret('abcdef0123456789')).toBe('ab****89');
    expect(maskSecret('short')).toBe('****');
  });

  it('catalogs every secret variable the scheduler requires', () => {
    const names = ENV_CATALOG.map(v => v.name);
    expect(names).toContain('BURSTGRID_WEBHOOK_SECRET');
    expect(names).toContain('BURSTGRID_WORKER_TOKEN');
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('loadSecretFiles', () => {
  it('reads <NAME>_FILE into <NAME> without overriding a set value', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-secret-'));
    const file = path.join(dir, 'token');
    fs.writeFileSync(file, `${GOOD}\n`);
    const env: NodeJS.ProcessEnv = {
      BURSTGRID_WORKER_TOKEN_FILE: file,
      BURSTGRID_WEBHOOK_SECRET_FILE: file,
      BURSTGRID_WEBHOOK_SECRET: 'already-set',
      UNRELATED_FILE: file,
    };
    expect(loadSecretFiles(env)).toEqual(['BURSTGRID_WORKER_TOKEN']);
    expect(env.BURSTGRID_WORKER_TOKEN).toBe(GOOD);
    expect(env.BURSTGRID_WEBHOOK_SECRET).toBe('already-set');
    expect(env.UNRELATED).toBeUndefined();
    fs.rmSync(dir, { recursive: true });
  });
});
