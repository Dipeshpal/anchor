// Bundles the Vercel function.
//
// The function has to be one CommonJS file: @nestjs/core 12 is ESM-only and
// Vercel's Node runtime cannot require() an ES module, so the bundler inlines
// the Nest packages and rewrites their imports as CommonJS. Native and
// engine-bearing packages stay external and are traced from node_modules.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findEsbuild() {
  const store = join(root, 'node_modules', '.pnpm');
  if (existsSync(store)) {
    for (const entry of readdirSync(store)) {
      if (!entry.startsWith('@esbuild+linux-x64@')) continue;
      const bin = join(store, entry, 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild');
      if (existsSync(bin)) return bin;
    }
  }
  return join(root, 'node_modules', '.bin', 'esbuild');
}

const esbuild = findEsbuild();
// pnpm skips install scripts, so the downloaded binary arrives without the
// executable bit.
try {
  chmodSync(esbuild, 0o755);
} catch {
  // A binary that is already executable, or one owned elsewhere, is fine.
}

execFileSync(
  esbuild,
  [
    join(root, 'vercel', 'entry.js'),
    '--bundle',
    '--platform=node',
    '--target=node22',
    '--format=cjs',
    '--outfile=' + join(root, 'api', 'index.js'),
    '--external:bcrypt',
    '--external:pg',
    '--external:@prisma/client',
    '--external:@prisma/adapter-pg',
    // Optional transports Nest loads through import() and never uses here.
    '--external:@nestjs/microservices',
    '--external:@nestjs/microservices/*',
    '--external:@nestjs/websockets',
    '--external:@nestjs/websockets/*',
    // Packages such as @nestjs/mapped-types call createRequire(import.meta.url);
    // import.meta is empty in a CommonJS bundle, so give it the file URL of
    // the bundle itself.
    '--banner:js=var __import_meta_url = require("url").pathToFileURL(__filename).href;',
    '--define:import.meta.url=__import_meta_url',
  ],
  { stdio: 'inherit', cwd: root },
);
console.log('bundled api/index.js');
