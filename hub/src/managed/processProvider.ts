// Managed machines (change `compute-providers`, design D2): the built-in provider `process` — the agent of a machine is a child `node agent.mjs` of the hub
// with a permanent home folder `<data dir>/managed/<machineId>`. For development and the tests of the hub only: offered outside production or with
// MANAGED_PROCESS_PROVIDER. `stop` ends the process (the home folder stays), `destroy` also removes the home folder.
// Requirement: Провайдеры управляемых машин и модули
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MachineSpec, ManagedLog, ManagedProvider, PoolContext, ProviderCheckResult, ProviderMachinePhase } from './provider.js';

export const PROCESS_PROVIDER_ID = 'process';

/** The agent of the repository after `npm run build -w agent`. */
export const DEFAULT_AGENT_PATH = fileURLToPath(new URL('../../../agent/dist/agent.mjs', import.meta.url));

/** How long `stop` waits for the agent to end after SIGTERM before it kills the process. */
export const PROCESS_STOP_GRACE_MS = 10_000;

interface Machine {
  poolId: string;
  child: ChildProcess;
  exited: Promise<void>;
  done: boolean;
  /** The last output of the agent: the reason of an early exit in the hub log. */
  tail: string;
}

export interface ProcessProviderOptions {
  /** The data folder of the hub (HUB_DATA_DIR); the home folders are `<dataDir>/managed/<machineId>`. */
  dataDir: string;
  /** The program the machine runs (default: the built agent of the repository). */
  agentPath?: string;
  /** More env of every machine (tests). */
  env?: Record<string, string>;
  log?: ManagedLog;
  /** Tests: the grace of `stop`. */
  stopGraceMs?: number;
}

/** Ends the process and its children: on Windows a child outlives its parent unless the tree is killed. */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  child.kill(signal);
}

export class ProcessProvider implements ManagedProvider {
  readonly id = PROCESS_PROVIDER_ID;
  readonly label = 'Local process (development)';
  readonly settingsSchema = { type: 'object' as const, properties: {} };
  private readonly machines = new Map<string, Machine>();
  private readonly agentPath: string;

  constructor(private readonly opts: ProcessProviderOptions) {
    this.agentPath = opts.agentPath ?? DEFAULT_AGENT_PATH;
  }

  /** The home folder of a machine. */
  homeOf(machineId: string): string {
    return join(this.opts.dataDir, 'managed', machineId);
  }

  async check(): Promise<ProviderCheckResult> {
    if (!existsSync(this.agentPath)) return { ok: false, reason: `the agent build is not found: ${this.agentPath}` };
    return { ok: true };
  }

  async start(pool: PoolContext, m: MachineSpec, env: Record<string, string>): Promise<{ ref: string }> {
    // a machine started again (a lost hello, a retry) runs once
    await this.stop(pool, m);
    const home = this.homeOf(m.machineId);
    mkdirSync(home, { recursive: true });
    const runDir = join(tmpdir(), 'agent-hub-run', m.machineId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const child = spawn(process.execPath, [this.agentPath], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(home, 'AppData', 'Local'),
        TMPDIR: tmpdir(),
        TEMP: tmpdir(),
        TMP: tmpdir(),
        AGENT_STATE_DIR: join(home, '.agent-hub'),
        AGENT_HUB_RUN_DIR: runDir,
        ...this.opts.env,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const machine: Machine = { poolId: pool.poolId, child, done: false, tail: '', exited: Promise.resolve() };
    machine.exited = new Promise<void>(resolve => {
      child.once('exit', code => {
        machine.done = true;
        if (code !== 0 && code !== null && this.machines.get(m.machineId) === machine) {
          this.opts.log?.warn({ machineId: m.machineId, code, tail: machine.tail.slice(-1000) }, 'process machine exited');
        }
        if (this.machines.get(m.machineId) === machine) this.machines.delete(m.machineId);
        resolve();
      });
      child.once('error', err => {
        machine.done = true;
        this.opts.log?.warn({ machineId: m.machineId, err: err.message }, 'process machine failed to start');
        if (this.machines.get(m.machineId) === machine) this.machines.delete(m.machineId);
        resolve();
      });
    });
    const keep = (b: Buffer) => {
      machine.tail = (machine.tail + b.toString('utf8')).slice(-4000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    this.machines.set(m.machineId, machine);
    return { ref: `proc-${m.machineId}` };
  }

  async stop(_pool: PoolContext, m: MachineSpec): Promise<void> {
    const machine = this.machines.get(m.machineId);
    if (!machine) return;
    this.machines.delete(m.machineId);
    if (machine.done) return;
    killTree(machine.child, 'SIGTERM');
    const grace = this.opts.stopGraceMs ?? PROCESS_STOP_GRACE_MS;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>(resolve => {
      timer = setTimeout(() => resolve('late'), grace);
    });
    const r = await Promise.race([machine.exited.then(() => 'exited' as const), late]);
    clearTimeout(timer);
    if (r === 'late') {
      killTree(machine.child, 'SIGKILL');
      await machine.exited;
    }
  }

  async destroy(pool: PoolContext, m: MachineSpec): Promise<void> {
    await this.stop(pool, m);
    await rm(this.homeOf(m.machineId), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  async status(_pool: PoolContext, m: MachineSpec): Promise<{ phase: ProviderMachinePhase }> {
    const machine = this.machines.get(m.machineId);
    return { phase: machine && !machine.done ? 'running' : 'absent' };
  }

  async list(pool: PoolContext): Promise<Array<{ machineId: string; phase: string }>> {
    return [...this.machines.entries()].filter(([, x]) => x.poolId === pool.poolId && !x.done).map(([machineId]) => ({ machineId, phase: 'running' }));
  }

  /** Hub shutdown and tests: every machine ends, the home folders stay. */
  async closeAll(): Promise<void> {
    const ids = [...this.machines.entries()];
    await Promise.all(ids.map(([machineId, x]) => this.stop({ poolId: x.poolId, config: {}, log: this.opts.log as ManagedLog }, { machineId, ownerKey: '', agentVersion: '' })));
  }
}
