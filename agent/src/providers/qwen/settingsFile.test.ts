// Review A7 of managed-machines-polish: the system settings file of a Qwen session is written to a temporary file and renamed over (a CLI reading it never sees
// half a file), and not written at all when it already holds the same object — the CLI stamps `$version` into the file it read, a second session with the same
// settings must not rewrite it under the first one.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeQwenSettings } from './provider.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('the system settings file of a Qwen session', () => {
  it('the same object again leaves the file the CLI stamped as it is; another object is another file; no temporary file stays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ah-qwen-file-'));
    dirs.push(dir);
    const settings = { general: { gitCoAuthor: { commit: false, pr: false } } };
    const file = await writeQwenSettings(dir, settings);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
    // the CLI read it and migrated it in place
    const stamped = JSON.stringify({ ...settings, $version: 3 }, null, 2);
    writeFileSync(file, stamped);
    expect(await writeQwenSettings(dir, settings)).toBe(file);
    expect(readFileSync(file, 'utf8')).toBe(stamped);
    // a file that holds something else under the name (cut short) is written again
    writeFileSync(file, '{"general": ');
    expect(await writeQwenSettings(dir, settings)).toBe(file);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
    const other = await writeQwenSettings(dir, { general: { gitCoAuthor: { commit: true, pr: false } } });
    expect(other).not.toBe(file);
    expect(readdirSync(dir).sort()).toEqual([file, other].map(f => f.slice(dir.length + 1)).sort());
  });
});
