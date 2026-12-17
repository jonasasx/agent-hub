// The managed mode of the agent (change compute-providers, design D7, D12, D14): a provider of a pool starts the agent of a personal machine with
// AGENT_HUB_MANAGED=1. Such an agent says so in hello, never updates or restarts itself (its version is the version of the image) and offers
// the managed capabilities. An ordinary machine never gets them.
// Requirement: Управляемый режим агента
import { mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GIT_CREDENTIALS_CAPABILITY, MACHINE_SLEEP_CAPABILITY, TERMINAL_PTY_CAPABILITY, TERMINAL_REATTACH_CAPABILITY, WORKSPACE_CLONE_CAPABILITY } from '@agent-hub/shared';

export interface ManagedConfig {
  /** AGENT_HUB_MANAGED_MACHINE_ID: the machine the hub created (`hello.managed.machineId`). */
  machineId: string;
  /** AGENT_HUB_RUN_DIR: a private folder outside the user's disk for the sockets of the agent (the git credential socket). */
  runDir: string;
}

/** The managed mode from the environment; null — an ordinary agent. Throws when the mode is on and the machine id is missing. */
export function managedFromEnv(env: NodeJS.ProcessEnv = process.env): ManagedConfig | null {
  if (env.AGENT_HUB_MANAGED !== '1') return null;
  const machineId = env.AGENT_HUB_MANAGED_MACHINE_ID?.trim();
  if (!machineId) throw new Error('AGENT_HUB_MANAGED=1 needs AGENT_HUB_MANAGED_MACHINE_ID');
  if (machineId.length > 200) throw new Error('AGENT_HUB_MANAGED_MACHINE_ID is too long');
  const runDir = env.AGENT_HUB_RUN_DIR?.trim() || defaultRunDir();
  return { machineId, runDir };
}

/** Without AGENT_HUB_RUN_DIR: a folder of this user in the temporary directory (not on the persistent home disk). Twin of the helper's (agent/scripts/git-credential-agent-hub.mjs). */
export function defaultRunDir(): string {
  const uid = process.getuid?.();
  return join(tmpdir(), `agent-hub-run-${uid ?? 'user'}`);
}

/** Creates the run folder readable by this user only (0700) and returns it. */
export function prepareRunDir(runDir: string): string {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  // mkdir keeps the mode of an existing folder: the provider may have made it with a wider one
  if (process.platform !== 'win32') chmodSync(runDir, 0o700);
  return runDir;
}

/**
 * The capabilities a managed agent adds to hello (D12): cloning, git credentials and the sleep check always, the terminal only when `node-pty`
 * loaded (D7). An ordinary agent adds none.
 */
export function managedCapabilities(managed: ManagedConfig | null, pty: boolean): string[] {
  if (!managed) return [];
  // managed-machines-polish D3: the shells outlive a lost hub connection only where there are shells
  return [WORKSPACE_CLONE_CAPABILITY, GIT_CREDENTIALS_CAPABILITY, MACHINE_SLEEP_CAPABILITY, ...(pty ? [TERMINAL_PTY_CAPABILITY, TERMINAL_REATTACH_CAPABILITY] : [])];
}
