// A git host for the tests of the managed agent (compute-providers 5.6, 6.2): HTTPS with a self-signed certificate (openssl), Basic auth with one
// user and token, smart HTTP through `git http-backend`. It also counts the requests that came without or with wrong credentials.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** openssl on PATH, or the one Git for Windows ships; null — none (the tests that need HTTPS are skipped). */
export function findOpenssl(): string | null {
  for (const candidate of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore', windowsHide: true });
      return candidate;
    } catch {
      // next
    }
  }
  return null;
}

export interface GitHost {
  /** `127.0.0.1:<port>` */
  host: string;
  /** `https://127.0.0.1:<port>/<name>.git` of a repository with one commit (README.md). */
  remote(name: string): string;
  /** The certificate git trusts (`http.sslCAInfo`). */
  caFile: string;
  /** Requests answered 401. */
  refused: number;
  close(): Promise<void>;
}

/** Starts the host with the repositories `names` (each with one commit) for `user`:`token`. */
export async function startGitHost(o: { user: string; token: string; names: string[]; openssl: string }): Promise<GitHost> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-githost-'));
  const repos = join(dir, 'repos');
  mkdirSync(repos);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'none.gitconfig'), GIT_TERMINAL_PROMPT: '0' };
  writeFileSync(join(dir, 'none.gitconfig'), '');
  for (const name of o.names) {
    const work = join(dir, `work-${name}`);
    await run('git', ['init', '-q', '-b', 'main', work], { env });
    writeFileSync(join(work, 'README.md'), `# ${name}\n`);
    await run('git', ['-C', work, 'add', 'README.md'], { env });
    await run('git', ['-C', work, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { env });
    await run('git', ['clone', '-q', '--bare', work, join(repos, `${name}.git`)], { env });
  }
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  await run(o.openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], {
    windowsHide: true,
    env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' },
  });
  const expected = `Basic ${Buffer.from(`${o.user}:${o.token}`).toString('base64')}`;
  const state = { refused: 0 };
  const server: Server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.headers.authorization !== expected) {
      state.refused++;
      res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end('unauthorized');
      return;
    }
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const cgi = spawn('git', ['http-backend'], {
      env: {
        ...env,
        GIT_PROJECT_ROOT: repos,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET',
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_USER: o.user,
        REMOTE_ADDR: '127.0.0.1',
        ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
      },
      windowsHide: true,
    });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let headersDone = false;
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (headersDone) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      headersDone = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    cgi.stdout.on('end', () => res.end());
    cgi.on('error', () => res.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    host: `127.0.0.1:${port}`,
    remote: name => `https://127.0.0.1:${port}/${name}.git`,
    caFile: cert,
    get refused() {
      return state.refused;
    },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

/**
 * The environment git of a managed machine has in a test: a home of its own whose global config names the credential helper of the agent
 * (as /etc/gitconfig does in the image) and trusts the test host; no system config (Git for Windows has a credential manager there).
 */
export function machineGitEnv(o: { home: string; runDir: string; caFile: string; helper: string }): NodeJS.ProcessEnv {
  const config = join(o.home, '.gitconfig');
  const helper = `!node "${o.helper.replace(/\\/g, '/')}"`;
  writeFileSync(config, `[credential]\n\thelper = ${JSON.stringify(helper).slice(1, -1)}\n\tuseHttpPath = true\n[http]\n\tsslCAInfo = ${o.caFile.replace(/\\/g, '/')}\n`);
  return {
    ...process.env,
    HOME: o.home,
    USERPROFILE: o.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
    AGENT_HUB_RUN_DIR: o.runDir,
  };
}
