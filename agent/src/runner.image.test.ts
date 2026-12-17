// compute-providers 13.1 (D15): the image of the agent of a managed machine. Opt-in — needs Docker and a built image:
//   docker build -f deploy/runner/Dockerfile -t agent-hub-runner:<agent version> .
//   AGENT_HUB_IMAGE_TEST=1 npx vitest run --project agent src/runner.image.test.ts      (AGENT_HUB_RUNNER_IMAGE names another tag)
// The image: user 1000 without sudo, the credential helper in the system git config, node-pty, the CLIs on PATH, ~/.local for the user's
// tools. Then the agent of the image against a fake hub: hello.managed with the managed capabilities, the author of the commits, a terminal,
// git credentials through the helper with no token on disk, the sleep check.
// The agent accepts plain ws:// only to a loopback hub, so the container forwards its 127.0.0.1:<port> to the host, where a relay on all
// interfaces forwards to the fake hub (which listens on 127.0.0.1).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { connect, createServer, type Server } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MANAGED_CAPABILITIES, helloPayload } from '@agent-hub/shared';
import { AGENT_VERSION } from './machine.js';
import { startFakeHub, type FakeHub } from './managed/fakeHub.js';

const RUN = process.env.AGENT_HUB_IMAGE_TEST === '1';
const IMAGE = process.env.AGENT_HUB_RUNNER_IMAGE ?? `agent-hub-runner:${AGENT_VERSION}`;
const TOKEN = 'fake-git-IMAGE-token-0123456789';
const run = promisify(execFile);
// Git for Windows rewrites arguments that look like paths (/app/...) for native programs
const DOCKER_ENV = { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' };

const docker = async (args: string[], timeout = 120_000): Promise<string> => (await run('docker', args, { timeout, env: DOCKER_ENV, maxBuffer: 16 << 20 })).stdout;
const inImage = (script: string, timeout?: number) => docker(['run', '--rm', '--entrypoint', 'sh', IMAGE, '-c', script], timeout);

/** Forwards connections on all interfaces to 127.0.0.1:`targetPort`. */
function relay(targetPort: number): Promise<Server> {
  const server = createServer(socket => {
    const upstream = connect(targetPort, '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  return new Promise(resolve => server.listen(0, '0.0.0.0', () => resolve(server)));
}

describe.skipIf(!RUN)('the image of a managed machine (D15)', () => {
  it('runs as uid 1000 «agent» without sudo, HOME and ~/.local on PATH, npm and pip install for the user', async () => {
    const out = await inImage(
      [
        'id -u; id -un; id -g; command -v sudo || echo no-sudo',
        'echo "$HOME"; echo "$PATH"; npm config get prefix',
        'echo "pipuser=${PIP_USER:-unset}"; echo "pipbreak=$PIP_BREAK_SYSTEM_PACKAGES"; echo "managed=$AGENT_HUB_MANAGED"',
      ].join('; '),
    );
    const [uid, name, gid, sudo, home, path, prefix, pipuser, pipbreak, managed] = out.trim().split('\n');
    expect({ uid, name, gid, sudo, home, prefix, pipuser, pipbreak, managed }).toEqual({
      uid: '1000',
      name: 'agent',
      gid: '1000',
      sudo: 'no-sudo',
      home: '/home/agent',
      prefix: '/home/agent/.local',
      // PIP_USER would break pipx and every virtual environment (managed-open-access); pip falls back to ~/.local by itself
      pipuser: 'pipuser=unset',
      pipbreak: 'pipbreak=1',
      managed: 'managed=1',
    });
    expect(path!.split(':')[0]).toBe('/home/agent/.local/bin');
  });

  // managed-open-access 3.1 (spec managed-runner-image): the browser and the tools of the user, without administrator rights
  it('has a headless Chromium that renders a page, python with venv and pipx, uv, and the variables of the Playwright MCP server', async () => {
    const out = await inImage(
      [
        'chromium --version | cut -d" " -f1',
        'uv --version | cut -d" " -f1',
        'pipx --version >/dev/null && echo pipx',
        'python3 -m venv /tmp/venv-check && echo venv',
        'echo "$PLAYWRIGHT_MCP_BROWSER|$PLAYWRIGHT_MCP_EXECUTABLE_PATH|$PLAYWRIGHT_MCP_HEADLESS|$PLAYWRIGHT_MCP_NO_SANDBOX"; command -v playwright-mcp; command -v tini',
        // the wrapper is the browser of the Playwright MCP server: a page is rendered by a user without rights, no sandbox, no /dev/shm segment
        `/usr/local/bin/chromium-headless --headless=new --dump-dom 'data:text/html,<title>image-ok</title><p id=x>rendered</p>' 2>/dev/null | grep -o 'image-ok\\|rendered' | sort -u | tr '\\n' ' '`,
      ].join('; echo ---; '),
    );
    const [chromium, uv, pipx, venv, vars, page] = out.split('---\n').map(part => part.trim());
    expect(vars).toContain('/usr/local/bin/playwright-mcp');
    expect(chromium).toBe('Chromium');
    expect(uv).toBe('uv');
    expect(pipx).toBe('pipx');
    expect(venv).toBe('venv');
    expect(vars).toContain('chromium|/usr/local/bin/chromium-headless|true|true');
    expect(vars).toContain('/usr/bin/tini');
    expect(page).toBe('image-ok rendered');
  });

  it('installs a tool of the user into ~/.local without sudo: pip, pipx, a virtual environment and uv tool, found on PATH afterwards', async () => {
    const out = await inImage(
      [
        'pip install --quiet cowsay >/dev/null 2>&1 && test -x "$HOME/.local/bin/cowsay" && echo pip',
        'pipx install pycowsay >/dev/null 2>&1 && command -v pycowsay | grep -q "^$HOME/.local/bin/" && echo pipx',
        'python3 -m venv "$HOME/v" && "$HOME/v/bin/pip" install --quiet cowsay >/dev/null 2>&1 && test -x "$HOME/v/bin/cowsay" && echo venv-pip',
        'uv tool install --quiet pyjokes >/dev/null 2>&1 && command -v pyjoke | grep -q "^$HOME/.local/bin/" && echo uv',
        'npm install -g --silent is-odd >/dev/null 2>&1 && test -d "$HOME/.local/lib/node_modules/is-odd" && echo npm',
      ].join('; '),
      240_000,
    );
    expect(out.trim().split('\n')).toEqual(['pip', 'pipx', 'uv', 'npm']);
  });

  it('git names the credential helper of the agent in the system config; the helper answers nothing without the agent', async () => {
    const out = await inImage(
      [
        'git config --system --get-all credential.helper',
        'git config --system --get credential.useHttpPath',
        "printf 'protocol=https\\nhost=h.example.com\\n\\n' | /app/bin/git-credential-agent-hub get",
        'echo "exit=$?"',
      ].join('; '),
    );
    expect(out.trim().split('\n')).toEqual(['/app/bin/git-credential-agent-hub', 'true', 'exit=0']);
  });

  it('node-pty runs a real pseudo-terminal; claude, codex and qwen are on PATH', async () => {
    const pty = await inImage(
      `node -e "${[
        "const p=require('/app/node_modules/node-pty')",
        "const t=p.spawn('bash',['-c','echo pty-$((40+2))'],{name:'xterm',cols:80,rows:24,cwd:'/home/agent',env:process.env})",
        't.onData(d=>process.stdout.write(d))',
        't.onExit(e=>process.exit(e.exitCode))',
      ].join(';')}"`,
    );
    expect(pty).toContain('pty-42');
    const versions = await inImage('claude --version && codex --version && qwen --version');
    expect(versions.trim().split('\n')).toHaveLength(3);
  });

  describe('the agent of the image against a hub', () => {
    let hub: FakeHub;
    let forward: Server;
    const name = `agent-hub-runner-test-${process.pid}`;
    const exec = (script: string) => docker(['exec', name, 'sh', '-c', script]);

    beforeAll(async () => {
      hub = await startFakeHub({ managed: { gitIdentity: { name: 'Alice Example', email: 'alice@example.com' }, homeRepo: null } });
      forward = await relay(hub.port);
      const relayPort = (forward.address() as { port: number }).port;
      const inContainer = [
        `require('net').createServer(s=>{const u=require('net').connect(${relayPort},'host.docker.internal');`,
        `s.pipe(u).pipe(s);s.on('error',()=>u.destroy());u.on('error',()=>s.destroy())}).listen(${hub.port},'127.0.0.1')`,
      ].join('');
      await docker([
        'run',
        '-d',
        '--rm',
        '--name',
        name,
        '--add-host',
        'host.docker.internal:host-gateway',
        '-e',
        `HUB_URL=ws://127.0.0.1:${hub.port}/ws/agent`,
        '-e',
        'AGENT_TOKEN=image-test-token-0123456789abcdef',
        '-e',
        'AGENT_HUB_MANAGED_MACHINE_ID=machine-img',
        '--entrypoint',
        'sh',
        IMAGE,
        '-c',
        `node -e "${inContainer}" & exec node /app/agent.mjs`,
      ]);
      await hub.waitFor(m => m.type === 'hello', 90_000);
      // the hub answers every credential request of the machine with the token of its owner
      const answered = new Set<string>();
      setInterval(() => {
        for (const m of hub.seen) {
          if (m.type !== 'git.credential.request' || !m.id || answered.has(m.id)) continue;
          answered.add(m.id);
          hub.message('git.credential.reply', { username: 'alice', password: TOKEN }, { re: m.id });
        }
      }, 20).unref();
    }, 180_000);

    afterAll(async () => {
      await docker(['rm', '-f', name]).catch(() => undefined);
      forward?.close();
      await hub?.close();
    });

    it('says hello as the managed machine with every managed capability, the terminal included', async () => {
      const hello = helloPayload.parse((await hub.waitFor(m => m.type === 'hello')).payload);
      expect(hello.managed).toEqual({ machineId: 'machine-img' });
      expect(hello.capabilities).toEqual(expect.arrayContaining([...MANAGED_CAPABILITIES]));
      expect(hello.agentVersion).toBe(AGENT_VERSION);
      expect(hello.root).toBe(false);
    });

    it('sets the author of the commits from welcome', async () => {
      await expect.poll(async () => (await exec('git config --global user.name; git config --global user.email')).trim(), { timeout: 30_000 }).toBe('Alice Example\nalice@example.com');
    });

    it('git of the machine gets the credential of the hub through the helper; no file of the home holds it', async () => {
      const out = await exec("printf 'protocol=https\\nhost=git.example.com\\npath=team/app.git\\n\\n' | git credential fill");
      expect(out).toContain('username=alice');
      expect(out).toContain(`password=${TOKEN}`);
      expect(hub.seen.find(m => m.type === 'git.credential.request')?.payload).toEqual({ protocol: 'https', host: 'git.example.com', path: 'team/app.git' });
      expect(await exec(`grep -rl '${TOKEN}' /home/agent /tmp 2>/dev/null || echo none`)).toBe('none\n');
      const socket = await exec('stat -c "%a %U" "$(dirname "$(find /tmp -name git.sock 2>/dev/null | head -n 1)")" "$(find /tmp -name git.sock | head -n 1)"');
      expect(socket.trim().split('\n')).toEqual(['700 agent', '600 agent']);
    });

    it('opens a terminal in the home directory: echo, exit', async () => {
      const termId = randomUUID();
      const open = await hub.command('terminal.open', { termId, cols: 80, rows: 24 });
      expect(open).toMatchObject({ type: 'cmd.ok' });
      hub.message('terminal.input', { termId, data: 'echo term-$((6*7)) in $PWD\r' });
      const output = () => Buffer.concat(hub.seen.filter(m => m.type === 'terminal.output' && m.payload.termId === termId).map(m => Buffer.from(String(m.payload.data), 'base64'))).toString('utf8');
      await expect.poll(output, { timeout: 30_000 }).toContain('term-42 in /home/agent');
      hub.message('terminal.input', { termId, data: 'exit 5\r' });
      const exit = await hub.waitFor(m => m.type === 'terminal.exit' && m.payload.termId === termId, 30_000);
      expect(exit.payload).toEqual({ termId, code: 5 });
    });

    it('agrees to fall asleep when nothing runs', async () => {
      const r = await hub.command('machine.sleep.check', {});
      expect(r).toMatchObject({ type: 'cmd.ok', payload: { result: { ok: true, reasons: [] } } });
    });
  });
});
