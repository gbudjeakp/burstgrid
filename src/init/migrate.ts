/**
 * Rewrites GitHub Actions workflow files so jobs on GitHub-hosted Linux runners (`ubuntu-latest`,
 * `ubuntu-24.04`, `ubuntu-24.04-arm`, ...) run on BurstGrid instead.
 *
 * GitHub reserves the hosted-runner labels, so BurstGrid cannot quietly take those jobs: the
 * `runs-on` line has to change. This edits only those lines, as text, so comments, quoting and
 * layout elsewhere in the file are left exactly as they were.
 */

import { VM_SIZES } from '../types/index.js';

export interface MigrateOptions {
  /** burstgrid:size= value for migrated jobs. Default `large` (4 vCPU), close to GitHub's standard runner. */
  size?: string;
}

export interface MigrateChange {
  line: number;
  before: string;
  after: string;
}

export interface MigrateNote {
  line: number;
  text: string;
  reason: string;
}

export interface MigrateResult {
  text: string;
  changes: MigrateChange[];
  /** runs-on lines left alone that may still need a hand edit. */
  notes: MigrateNote[];
}

/** `runs-on: <value>  # comment`, value possibly quoted or a one-item flow list. */
const RUNS_ON = /^(\s*(?:-\s+)?runs-on:\s*)(\S.*?)(\s+#.*)?$/;
const UBUNTU = /^ubuntu-(latest|\d+\.\d+)(-arm)?$/i;

export function labelsFor(hosted: string, size: string): string[] | null {
  const m = UBUNTU.exec(hosted);
  if (!m) return null;
  return ['self-hosted', 'linux', m[2] ? 'arm64' : 'x86_64', `burstgrid:size=${size}`];
}

function unquote(v: string): string {
  return /^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v;
}

export function migrateWorkflow(text: string, opts: MigrateOptions = {}): MigrateResult {
  const size = opts.size ?? 'large';
  if (!VM_SIZES[size]) throw new Error(`unknown size "${size}" (expected one of: ${Object.keys(VM_SIZES).join(', ')})`);

  const lines = text.split('\n');
  const changes: MigrateChange[] = [];
  const notes: MigrateNote[] = [];

  lines.forEach((raw, i) => {
    const eol = raw.endsWith('\r') ? '\r' : '';
    const line = eol ? raw.slice(0, -1) : raw;
    const m = RUNS_ON.exec(line);
    if (!m) return;
    const [, prefix, rawValue, comment = ''] = m;
    const value = rawValue.trim();
    const n = i + 1;

    if (value.includes('${{')) {
      notes.push({ line: n, text: line.trim(), reason: 'expression: change the matrix or input values it reads' });
      return;
    }

    let hosted: string;
    if (value.startsWith('[')) {
      const items = value.replace(/^\[|\]$/g, '').split(',').map(s => unquote(s.trim())).filter(Boolean);
      if (items.length !== 1) {
        if (items.some(l => UBUNTU.test(l))) notes.push({ line: n, text: line.trim(), reason: 'label list mixes a GitHub-hosted image with other labels' });
        return;
      }
      hosted = items[0];
    } else {
      hosted = unquote(value);
    }

    const labels = labelsFor(hosted, size);
    if (!labels) {
      if (/^(windows|macos)-/i.test(hosted)) notes.push({ line: n, text: line.trim(), reason: 'BurstGrid runs Linux jobs only' });
      return;
    }
    const after = `${prefix}[${labels.join(', ')}]${comment}`;
    lines[i] = after + eol;
    changes.push({ line: n, before: line, after });
  });

  return { text: lines.join('\n'), changes, notes };
}
