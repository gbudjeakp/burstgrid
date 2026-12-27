import fs from 'node:fs';
import path from 'node:path';
import { migrateWorkflow } from '../src/init/migrate.js';

const HELP = `
Usage: burstgrid migrate [--write] [--size <size>] [--dir <path>] [files...]

Points GitHub Actions jobs that run on GitHub-hosted Linux runners (ubuntu-latest,
ubuntu-24.04, ubuntu-24.04-arm, ...) at BurstGrid by rewriting their runs-on lines.
Only those lines change; the rest of each file is left as it is.

Without --write it prints the changes and touches nothing.

Options:
  --write         Save the changes
  --size <size>   burstgrid:size= for migrated jobs (default: large, 4 vCPU)
  --dir <path>    Workflow folder (default: .github/workflows)
`.trim();

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}

const write = argv.includes('--write');
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const size = flag('--size');
const dir = flag('--dir') ?? '.github/workflows';
const valued = new Set(['--size', '--dir']);
const explicit = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1] ?? ''));

let files = explicit;
if (files.length === 0) {
  if (!fs.existsSync(dir)) {
    console.error(`No workflow folder at ${dir}. Run this from your repository root, or pass --dir or file names.`);
    process.exit(1);
  }
  files = fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).sort().map(f => path.join(dir, f));
}

let changed = 0;
let noted = 0;
for (const file of files) {
  const before = fs.readFileSync(file, 'utf8');
  let result;
  try {
    result = migrateWorkflow(before, { size });
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  if (result.changes.length === 0 && result.notes.length === 0) continue;

  console.log(`\n${file}`);
  for (const c of result.changes) {
    console.log(`  ${c.line}: - ${c.before.trim()}`);
    console.log(`  ${c.line}: + ${c.after.trim()}`);
  }
  for (const n of result.notes) console.log(`  ${n.line}: skipped (${n.reason}): ${n.text}`);

  changed += result.changes.length;
  noted += result.notes.length;
  if (write && result.changes.length > 0) fs.writeFileSync(file, result.text);
}

console.log('');
if (changed === 0) console.log('No GitHub-hosted Linux runs-on lines to change.');
else if (write) console.log(`Changed ${changed} runs-on line(s). Review with \`git diff\` and commit.`);
else console.log(`${changed} runs-on line(s) would change. Run again with --write to save.`);
if (noted > 0) console.log(`${noted} line(s) skipped: edit those by hand.`);
