// Bundles the agent into dist/agent.mjs. The Agent SDK stays external: it ships a native Claude Code
// binary per platform, installed next to the bundle by the installer (`npm install --omit=dev` in the app dir).
import { readFile, writeFile, mkdir, copyFile, rm, chmod } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const out = new URL('./dist/', import.meta.url);
await mkdir(out, { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  logLevel: 'warning',
};
await build({
  ...common,
  entryPoints: [fileURLToPath(new URL('./src/supervisor.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('./dist/supervisor.mjs', import.meta.url)),
});
// `agent-hub` command (login, enroll, restart): no SDK, runs from the app dir next to supervisor.mjs.
await build({
  ...common,
  entryPoints: [fileURLToPath(new URL('./src/cliMain.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('./dist/cli.mjs', import.meta.url)),
});
await build({
  entryPoints: [fileURLToPath(new URL('./src/main.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('./dist/agent.mjs', import.meta.url)),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  // ws loads its optional native helpers in try/catch; they are not installed.
  external: ['@anthropic-ai/claude-agent-sdk', '@openai/codex', '@qwen-code/sdk', 'bufferutil', 'utf-8-validate'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'warning',
});

// Runtime manifest for the installed app: the SDK and the Codex CLI (agent-providers D5) are installed from npm,
// Qwen Code (qwen-provider) as an optional dependency — a failed install leaves the agent working without the provider.
const sdk = pkg.dependencies['@anthropic-ai/claude-agent-sdk'];
const codex = pkg.dependencies['@openai/codex'];
const manifest = {
  name: 'agent-hub-agent',
  version: pkg.version,
  private: true,
  type: 'module',
  dependencies: { '@anthropic-ai/claude-agent-sdk': sdk, '@openai/codex': codex },
  optionalDependencies: pkg.optionalDependencies,
};
await writeFile(new URL('./dist/package.json', import.meta.url), JSON.stringify(manifest, null, 2) + '\n');
await copyFile(new URL('./scripts/s4u-check.mjs', import.meta.url), new URL('./dist/s4u-check.mjs', import.meta.url));
// compute-providers D8: the git credential helper of a managed machine — the script and the command /etc/gitconfig names (bin/ of the app).
// node-pty (D7) is not in the manifest: ordinary machines never offer a terminal; the image of managed machines installs it at the version of
// agent/package.json (deploy/runner/Dockerfile), and the agent loads it lazily.
await copyFile(new URL('./scripts/git-credential-agent-hub.mjs', import.meta.url), new URL('./dist/git-credential-agent-hub.mjs', import.meta.url));
await mkdir(new URL('./dist/bin/', import.meta.url), { recursive: true });
await copyFile(new URL('./scripts/git-credential-agent-hub', import.meta.url), new URL('./dist/bin/git-credential-agent-hub', import.meta.url));
await chmod(new URL('./dist/bin/git-credential-agent-hub', import.meta.url), 0o755);
console.log(`agent ${pkg.version} bundled to dist/agent.mjs`);

// release/agent-<version>.tgz: the build the hub serves at /agent/ (its default AGENT_DIST_DIR, the Docker image copies
// the same file). The contents of dist/ at the archive root, no node_modules. Without it a hub run from the sources
// answers 404 on /agent/latest.json and the installer stops at «Проверяем связь с хабом».
const release = fileURLToPath(new URL('./release/', import.meta.url));
await rm(release, { recursive: true, force: true });
await mkdir(release, { recursive: true });
const tgz = `agent-${pkg.version}.tgz`;
const tar = spawnSync('tar', ['-czf', tgz, '-C', fileURLToPath(out), '.'], { cwd: release, stdio: 'inherit' });
if (tar.status !== 0) throw new Error(`tar exited with ${tar.status ?? tar.error?.message}`);
console.log(`agent ${pkg.version} packed to release/${tgz}`);
