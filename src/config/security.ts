/**
 * Security posture checks shared by the scheduler, the routes and `burstgrid doctor`.
 * Authentication fails closed: an unset secret rejects requests unless dev mode is explicit.
 */

export const MIN_SECRET_LENGTH = 24;

/** Explicit opt-in that disables webhook signing, worker auth and enables job injection. Never honoured in production. */
export function insecureDevMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BURSTGRID_INSECURE_DEV === 'true' && env.NODE_ENV !== 'production';
}

export function secretProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const problems: string[] = [];
  const check = (name: string, purpose: string) => {
    const value = env[name] ?? '';
    if (!value) problems.push(`${name} is not set (${purpose}).`);
    else if (value.length < MIN_SECRET_LENGTH) problems.push(`${name} is shorter than ${MIN_SECRET_LENGTH} characters.`);
  };
  check('BURSTGRID_WEBHOOK_SECRET', 'GitHub webhook HMAC key');
  check('BURSTGRID_WORKER_TOKEN', 'shared bearer token for worker -> scheduler calls');
  if (env.BURSTGRID_INSECURE_DEV === 'true' && env.NODE_ENV === 'production') {
    problems.push('BURSTGRID_INSECURE_DEV=true is ignored when NODE_ENV=production.');
  }
  return problems;
}
