/**
 * How `runs-on` labels map to hosts.
 *
 * Runners register with GitHub using the job's own labels, so any label works on GitHub's side. The
 * scheduler only has to decide which hosts may take the job: platform labels (arch, OS, GPU) must
 * always match, and any other label pins a job only when some worker or fleet advertises it.
 */

/** 'any': custom labels are free-form. 'strict': every label must be advertised by the host. */
export type LabelMatching = 'any' | 'strict';

/** Labels describing what a host physically is. A host that lacks one can never run the job. */
const PLATFORM_LABELS = new Set(['linux', 'windows', 'macos', 'arm64', 'x86_64', 'gpu', 'cuda', 'docker']);

/** GitHub matches labels case-insensitively and uses its own arch names (X64, ARM64). */
const ALIASES: Record<string, string> = {
  x64: 'x86_64', amd64: 'x86_64', aarch64: 'arm64',
  'burstgrid:gpu': 'gpu', 'burstgrid:gpu-ai': 'gpu',
};

export function normalizeLabel(label: string): string {
  const lower = label.trim().toLowerCase();
  if (lower.startsWith('!')) return `!${normalizeLabel(lower.slice(1))}`;
  return ALIASES[lower] ?? lower;
}

/** GitHub usernames: letters, digits and single inner hyphens, at most 39 characters. */
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

export function isGithubLogin(login: string): boolean {
  return GITHUB_LOGIN.test(login);
}

/**
 * `burstgrid:debug` asks for SSH access to the job's VM. Returns the GitHub user whose public keys are let
 * in: the one named in `burstgrid:debug=<user>`, else `fallback` (who triggered the run). Undefined when the
 * job doesn't ask, or the name isn't a valid GitHub login; '' when it asks but names no one.
 */
export function debugUser(labels: string[], fallback?: string): string | undefined {
  for (const label of labels) {
    const l = label.trim();
    if (l.toLowerCase() === 'burstgrid:debug') return fallback && isGithubLogin(fallback) ? fallback : '';
    if (l.toLowerCase().startsWith('burstgrid:debug=')) {
      const login = l.slice('burstgrid:debug='.length);
      return isGithubLogin(login) ? login : undefined;
    }
  }
  return undefined;
}

/** Labels that are instructions to the scheduler, never a property of a host. */
export function isSchedulerLabel(label: string): boolean {
  const l = label.toLowerCase();
  return l === 'self-hosted'
    || l.startsWith('burstgrid:size=')
    || l.startsWith('burstgrid:image=')
    || l.startsWith('burstgrid:family=')
    || l === 'burstgrid:debug' || l.startsWith('burstgrid:debug=')
    || l.startsWith('extras=');
}

/** The labels a host must advertise to run this job. */
export function requiredLabels(labels: string[], mode: LabelMatching, advertised: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const label of labels) {
    if (isSchedulerLabel(label)) continue;
    const l = normalizeLabel(label);
    if (mode === 'strict' || PLATFORM_LABELS.has(l) || advertised.has(l)) out.push(l);
  }
  return out;
}

/** GitHub-hosted runner images. GitHub runs these itself, so a self-hosted runner would only sit idle. */
export const DEFAULT_IGNORE_LABELS = ['ubuntu-*', 'windows-*', 'macos-*'];

/**
 * True if a job belongs to someone else's runners. Jobs that name `self-hosted` or any `burstgrid:` label
 * are always ours; otherwise a job is ignored when one of its labels matches an ignore pattern.
 */
export function isIgnoredJob(labels: string[], patterns: string[] = DEFAULT_IGNORE_LABELS): boolean {
  const lower = labels.map(l => l.toLowerCase());
  if (lower.some(l => l === 'self-hosted' || l.startsWith('burstgrid:'))) return false;
  return patterns.some(p => {
    const pattern = p.toLowerCase();
    return pattern.endsWith('*')
      ? lower.some(l => l.startsWith(pattern.slice(0, -1)))
      : lower.includes(pattern);
  });
}
