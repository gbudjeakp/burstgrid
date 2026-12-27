import { describe, expect, it } from 'vitest';
import { migrateWorkflow } from '../migrate.js';

const wf = (runsOn: string) => `jobs:\n  test:\n    runs-on: ${runsOn}\n    steps:\n      - run: echo hi\n`;

describe('migrateWorkflow', () => {
  it('rewrites ubuntu-latest to BurstGrid labels', () => {
    const r = migrateWorkflow(wf('ubuntu-latest'));
    expect(r.text).toContain('runs-on: [self-hosted, linux, x86_64, burstgrid:size=large]');
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0].line).toBe(3);
  });

  it('maps -arm images to arm64', () => {
    expect(migrateWorkflow(wf('ubuntu-24.04-arm')).text).toContain('[self-hosted, linux, arm64, burstgrid:size=large]');
  });

  it('handles quotes, one-item lists, comments and a custom size', () => {
    const r = migrateWorkflow(wf(`"ubuntu-22.04"  # pinned`), { size: 'xlarge' });
    expect(r.text).toContain('runs-on: [self-hosted, linux, x86_64, burstgrid:size=xlarge]  # pinned');
    expect(migrateWorkflow(wf(`[ 'ubuntu-latest' ]`)).changes).toHaveLength(1);
  });

  it('keeps CRLF line endings', () => {
    const r = migrateWorkflow(wf('ubuntu-latest').replace(/\n/g, '\r\n'));
    expect(r.text).toContain('burstgrid:size=large]\r\n');
  });

  it('leaves other runners alone and notes what needs a hand edit', () => {
    const text = [
      'jobs:',
      '  a: { runs-on: ubuntu-latest }',
      '  b:',
      '    runs-on: ${{ matrix.os }}',
      '  c:',
      '    runs-on: windows-latest',
      '  d:',
      '    runs-on: [self-hosted, burstgrid:size=small]',
      '  e:',
      '    runs-on: [ubuntu-latest, gpu]',
    ].join('\n');
    const r = migrateWorkflow(text);
    expect(r.changes).toHaveLength(0);
    expect(r.text).toBe(text);
    expect(r.notes.map(n => n.line)).toEqual([4, 6, 10]);
  });

  it('rejects an unknown size', () => {
    expect(() => migrateWorkflow(wf('ubuntu-latest'), { size: 'huge' })).toThrow(/unknown size/);
  });
});
