#!/usr/bin/env node
// The git credential helper of a managed machine (change compute-providers, design D8). git runs it as `git-credential-agent-hub <get|store|erase>`
// (`credential.helper` in /etc/gitconfig) and writes the fields of the request to stdin. The helper passes `get` and `erase` to the agent over
// its private socket ($AGENT_HUB_RUN_DIR/git.sock, without the variable — the default run folder of the agent, so git started outside the agent,
// as by `docker exec`, finds it too); the agent asks the hub. The token lives only in the memory of this process while it answers:
// `store` does nothing, nothing is written to disk. Any failure answers empty — git then behaves as without credentials.
// No dependencies: it runs next to the bundle of the agent, from any working directory of git.
import { lstatSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** How long the helper waits for the agent (the agent waits up to 20 s for the hub). */
const TIMEOUT_MS = 30_000;
const LINE_MAX = 64 * 1024;

/** The socket of the agent in the run folder; on Windows (tests of the agent) a named pipe derived from the folder. Twin of agent/src/git/socketPath.ts. */
function socketPath(runDir) {
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(path.resolve(runDir)).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\agent-hub-git-${hash}`;
  }
  return path.join(runDir, 'git.sock');
}

/** Without AGENT_HUB_RUN_DIR: the default run folder of the agent. Twin of defaultRunDir in agent/src/managed/mode.ts. */
function defaultRunDir() {
  const uid = process.getuid?.();
  return path.join(os.tmpdir(), `agent-hub-run-${uid ?? 'user'}`);
}

/** The folder to ask in: the one the agent named, or the default one when it is a folder of this user closed to others (as the agent makes it). */
function runDirOf(env) {
  const named = env.AGENT_HUB_RUN_DIR?.trim();
  if (named) return named;
  const runDir = defaultRunDir();
  if (process.platform === 'win32') return runDir;
  try {
    const st = lstatSync(runDir);
    if (!st.isDirectory()) return null;
    if (st.uid !== process.getuid()) return null;
    if ((st.mode & 0o077) !== 0) return null;
    return runDir;
  } catch {
    return null;
  }
}

function readStdin() {
  return new Promise(resolve => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      raw += chunk;
      if (raw.length > LINE_MAX) raw = raw.slice(0, LINE_MAX);
    });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

/** `key=value` lines up to the first empty line (git credential protocol). */
function parseFields(raw) {
  const fields = {};
  for (const line of raw.split('\n')) {
    const text = line.replace(/\r$/, '');
    if (!text) break;
    const eq = text.indexOf('=');
    if (eq > 0) fields[text.slice(0, eq)] = text.slice(eq + 1);
  }
  return fields;
}

function ask(runDir, request) {
  return new Promise(resolve => {
    let done = false;
    let reply = '';
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const socket = net.connect(socketPath(runDir));
    const timer = setTimeout(() => finish(null), TIMEOUT_MS);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', chunk => {
      reply += chunk;
      const end = reply.indexOf('\n');
      if (end < 0 && reply.length < LINE_MAX) return;
      try {
        finish(JSON.parse(end < 0 ? reply : reply.slice(0, end)));
      } catch {
        finish(null);
      }
    });
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
  });
}

/** A value git may read back: one line, no NUL. */
function safe(value) {
  return typeof value === 'string' && value.length > 0 && !/[\n\r\0]/.test(value);
}

async function main() {
  const op = process.argv[2];
  const raw = await readStdin();
  // store: git would keep the credential; this helper never writes it anywhere
  if (op !== 'get' && op !== 'erase') return;
  const runDir = runDirOf(process.env);
  if (!runDir) return;
  const fields = parseFields(raw);
  if (!fields.host) return;
  const request = { op, protocol: fields.protocol || '', host: fields.host, ...(fields.path ? { path: fields.path } : {}) };
  const reply = await ask(runDir, request);
  if (op !== 'get' || !reply || !safe(reply.password)) return;
  const lines = [];
  if (safe(reply.username)) lines.push(`username=${reply.username}`);
  lines.push(`password=${reply.password}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

main().then(
  () => process.exit(0),
  () => process.exit(0),
);
