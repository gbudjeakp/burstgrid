import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    scheduler: 'bin/scheduler.ts',
    'worker-agent': 'bin/worker-agent.ts',
    burstgrid: 'bin/burstgrid.ts',
    init: 'bin/init.ts',
    validate: 'bin/validate.ts',
    setup: 'bin/setup.ts',
    build: 'bin/build.ts',
    'bake-ami': 'bin/bake-ami.ts',
    doctor: 'bin/doctor.ts',
    deploy: 'bin/deploy.ts',
    up: 'bin/up.ts',
    env: 'bin/env.ts',
    migrate: 'bin/migrate.ts',
    ssh: 'bin/ssh.ts',
    sizes: 'bin/sizes.ts',
    'github-app': 'bin/github-app.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  outExtension: () => ({ js: '.mjs' }),
  clean: true,
  splitting: false,
  noExternal: [/.*/],  // bundle all deps — output is a self-contained single file
  // CJS packages inside an ESM bundle call require() — provide it via createRequire
  banner: {
    js: `import { createRequire } from 'module'; const require = createRequire(import.meta.url);`,
  },
});
