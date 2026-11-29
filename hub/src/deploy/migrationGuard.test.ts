import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const posix = (p: string) => p.replaceAll(String.fromCharCode(92), '/');
const GUARD = posix(fileURLToPath(new URL('../../../deploy/migration-guard.sh', import.meta.url)));
const DEPLOY = posix(fileURLToPath(new URL('../../../deploy/deploy.sh', import.meta.url)));
const REAL_DIR = posix(fileURLToPath(new URL('../../migrations', import.meta.url)));

/** Runs a function of migration-guard.sh in bash; the arguments are paths. */
function guard(fn: string, ...args: string[]): { out: string; status: number | null } {
  const r = spawnSync('bash', ['-c', 'source "$1"; shift; "$@"', '_', GUARD, fn, ...args], { encoding: 'utf8' });
  return { out: r.stdout, status: r.status };
}

describe('deploy: migrations the previous hub image cannot work with', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function fixture(opts: { registry?: string; versions: string[]; applied: string[] }) {
    const dir = mkdtempSync(`${tmpdir()}/guard-`);
    dirs.push(dir);
    for (const v of opts.versions) {
      writeFileSync(`${dir}/${v}.up.sql`, '');
      writeFileSync(`${dir}/${v}.down.sql`, `-- down of ${v}\n`);
    }
    if (opts.registry !== undefined) writeFileSync(`${dir}/NON_BACKWARD_COMPATIBLE`, opts.registry);
    writeFileSync(`${dir}/applied`, opts.applied.map(v => `${v}\n`).join(''));
    return { dir: posix(dir), applied: `${posix(dir)}/applied` };
  }

  it('names the unapplied migrations of the registry and only them', () => {
    const f = fixture({ registry: '# comment\n060 # rename\n', versions: ['059_a', '060_b', '061_c'], applied: ['059_a'] });
    expect(guard('incompatible_pending', f.dir, f.applied).out.trim()).toBe('060_b');
    expect(guard('pending_versions', f.dir, f.applied).out.trim().split('\n')).toEqual(['060_b', '061_c']);
  });

  it('is empty once the migration is applied, and without a registry; a CRLF registry works', () => {
    const applied = fixture({ registry: '060\n', versions: ['060_b'], applied: ['060_b'] });
    expect(guard('incompatible_pending', applied.dir, applied.applied).out).toBe('');
    const none = fixture({ versions: ['060_b'], applied: [] });
    expect(guard('incompatible_pending', none.dir, none.applied).out).toBe('');
    const crlf = fixture({ registry: '060\r\n', versions: ['060_b'], applied: [] });
    expect(guard('incompatible_pending', crlf.dir, crlf.applied).out.trim()).toBe('060_b');
  });

  it('prints the rollback of the applied migrations of the release, newest first, each with its schema_migrations row', () => {
    const f = fixture({ versions: ['059_a', '060_b', '061_c', '062_d'], applied: [] });
    writeFileSync(`${f.dir}/pending`, '060_b\n061_c\n062_d\n');
    writeFileSync(`${f.dir}/now`, '059_a\n060_b\n061_c\n');
    const out = guard('rollback_steps', f.dir, `${f.dir}/pending`, `${f.dir}/now`, 'db-1').out.trim().split('\n');
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('061_c.down.sql');
    expect(out[0]).toContain("DELETE FROM schema_migrations WHERE version = '061_c';");
    expect(out[0]).toContain('docker exec -i db-1');
    expect(out[0]).toContain('-v ON_ERROR_STOP=1 -1');
    expect(out[1]).toContain('060_b.down.sql');
  });

  it('the registry of the repository lists 060 and every listed migration has its up and down file', () => {
    const numbers = readFileSync(`${REAL_DIR}/NON_BACKWARD_COMPATIBLE`, 'utf8')
      .split('\n')
      .map(l => /^(\d{3})\b/.exec(l)?.[1])
      .filter((n): n is string => !!n);
    expect(numbers).toContain('060');
    const files = readdirSync(REAL_DIR);
    for (const n of numbers) {
      expect(files.some(f => f.startsWith(`${n}_`) && f.endsWith('.up.sql'))).toBe(true);
      expect(files.some(f => f.startsWith(`${n}_`) && f.endsWith('.down.sql'))).toBe(true);
    }
  });

  it('deploy.sh parses, refuses the automatic rollback and the «healthy» claim for such a release, and asks for the backup', () => {
    expect(spawnSync('bash', ['-n', DEPLOY]).status).toBe(0);
    expect(spawnSync('bash', ['-n', GUARD]).status).toBe(0);
    const text = readFileSync(DEPLOY, 'utf8');
    expect(text).toContain('incompatible_pending');
    expect(text).toContain('FORCE_NO_BACKUP');
    // the helpers it calls must be loaded and the flag defaulted (set -u): a missing source ended the first real deploy
    expect(text).toContain('source "$ROOT/deploy/migration-guard.sh"');
    expect(text).toContain('FORCE_NO_BACKUP=${FORCE_NO_BACKUP:-0}');
    expect(text).toContain('deploy/backup.sh');
    // the manual-rollback branch ends the script before the automatic rollback and the success line
    expect(text.indexOf('rollback_steps')).toBeGreaterThan(-1);
    expect(text.indexOf('rollback_steps')).toBeLessThan(text.indexOf('rolling back to agent-hub-hub:prev'));
    expect(text).toMatch(/^ {2}ROLLBACK=0$/m);
    expect(text).toMatch(/rollback_steps[\s\S]*?\n {4}exit 1\n {2}fi\n {2}if \[\[ "\$ROLLBACK" == "1" \]\]/);
  });
});
