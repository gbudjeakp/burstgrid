#!/usr/bin/env node
/**
 * burstgrid env — discover and manage BurstGrid environment variables.
 *
 *   burstgrid env                   list every variable, its scope and whether it is set
 *   burstgrid env init              create .env with freshly generated secrets (mode 600)
 *   burstgrid env set KEY=VALUE ... add or update entries in .env
 *
 * The scheduler and worker load .env at startup; real environment variables take precedence.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ENV_CATALOG, maskSecret, upsertEnvText } from '../src/config/env.js';

const [sub = 'list', ...rest] = process.argv.slice(2);
const envFile = process.env.BURSTGRID_ENV_FILE ?? path.join(process.cwd(), '.env');

function write(entries: Record<string, string>): void {
  const current = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : '';
  fs.writeFileSync(envFile, upsertEnvText(current, entries), { mode: 0o600 });
  fs.chmodSync(envFile, 0o600); // writeFileSync's mode only applies to new files
}

if (sub === '--help' || sub === '-h' || sub === 'help') {
  console.log('Usage: burstgrid env [list | init | set KEY=VALUE ...]');
  process.exit(0);
}

if (sub === 'init') {
  const existing = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : '';
  const entries: Record<string, string> = {};
  for (const key of ['BURSTGRID_WEBHOOK_SECRET', 'BURSTGRID_WORKER_TOKEN']) {
    if (!new RegExp(`^${key}=.+`, 'm').test(existing)) entries[key] = crypto.randomBytes(24).toString('hex');
  }
  if (Object.keys(entries).length === 0) {
    console.log(`${envFile} already has both secrets; nothing to do.`);
  } else {
    write(entries);
    console.log(`Wrote ${Object.keys(entries).join(', ')} to ${envFile} (mode 600).`);
    console.log('Give BURSTGRID_WEBHOOK_SECRET to your GitHub webhook; workers need the same BURSTGRID_WORKER_TOKEN.');
  }
  process.exit(0);
}

if (sub === 'set') {
  const entries: Record<string, string> = {};
  for (const arg of rest) {
    const eq = arg.indexOf('=');
    const key = arg.slice(0, eq);
    if (eq < 1 || !/^[A-Z_][A-Z0-9_]*$/.test(key)) {
      console.error(`Expected KEY=VALUE with an UPPER_SNAKE_CASE key, got: ${arg}`);
      process.exit(1);
    }
    if (!ENV_CATALOG.some(v => v.name === key)) console.warn(`note: ${key} is not a variable BurstGrid reads (see \`burstgrid env\`).`);
    entries[key] = arg.slice(eq + 1);
  }
  if (Object.keys(entries).length === 0) {
    console.error('Usage: burstgrid env set KEY=VALUE [KEY=VALUE ...]');
    process.exit(1);
  }
  write(entries);
  console.log(`Updated ${Object.keys(entries).join(', ')} in ${envFile}`);
  process.exit(0);
}

if (sub !== 'list') {
  console.error(`Unknown subcommand: ${sub}\nUsage: burstgrid env [list | init | set KEY=VALUE ...]`);
  process.exit(1);
}

const fileVars = fs.existsSync(envFile)
  ? Object.fromEntries(fs.readFileSync(envFile, 'utf-8').split('\n').filter(l => /^[A-Z_][A-Z0-9_]*=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  : {};

console.log(`\nBurstGrid environment (${envFile}${fs.existsSync(envFile) ? '' : ' — not created yet; run `burstgrid env init`'})\n`);
for (const v of ENV_CATALOG) {
  const value = process.env[v.name] ?? fileVars[v.name];
  const shown = value === undefined ? (v.default !== undefined ? `default ${v.default}` : 'unset') : (v.secret ? maskSecret(value) : value);
  console.log(`  ${v.name.padEnd(32)} ${v.scope.padEnd(9)} ${shown}`);
  console.log(`      ${v.description}`);
}
console.log('');
