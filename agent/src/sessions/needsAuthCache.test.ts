import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../log.js';
import { clearNeedsAuthEntries, NEEDS_AUTH_CACHE_FILE } from './needsAuthCache.js';

describe('clearNeedsAuthEntries (mcp-needs-auth-cache)', () => {
  let dir: string;
  let file: string;
  const lines: string[] = [];
  const log = createLogger({ level: 'info', write: line => lines.push(line) });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'needs-auth-'));
    file = path.join(dir, NEEDS_AUTH_CACHE_FILE);
    lines.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('removes the entries of the registry servers and keeps the others', () => {
    writeFileSync(file, JSON.stringify({ datalake: { timestamp: 1 }, 'claude.ai Gmail': { timestamp: 2 }, mail2jira: { timestamp: 3 } }));
    expect(clearNeedsAuthEntries(dir, ['datalake', 'hr'], log)).toEqual(['datalake']);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'claude.ai Gmail': { timestamp: 2 }, mail2jira: { timestamp: 3 } });
    expect(lines.join('\n')).toContain('datalake');
    expect(lines.join('\n')).not.toContain('Gmail');
  });

  it('reads a file written with a UTF-8 BOM (PowerShell) and writes it back without one', () => {
    writeFileSync(file, '﻿' + JSON.stringify({ datalake: { timestamp: 1 }, other: { timestamp: 2 } }, null, 4));
    expect(clearNeedsAuthEntries(dir, ['datalake'], log)).toEqual(['datalake']);
    const text = readFileSync(file, 'utf8');
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
    expect(JSON.parse(text)).toEqual({ other: { timestamp: 2 } });
  });

  it('leaves the file untouched when nothing matches', () => {
    writeFileSync(file, '{"mail2jira":{"timestamp":3}}');
    const before = statSync(file).mtimeMs;
    expect(clearNeedsAuthEntries(dir, ['datalake'], log)).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{"mail2jira":{"timestamp":3}}');
    expect(statSync(file).mtimeMs).toBe(before);
  });

  it('does nothing without a file', () => {
    expect(clearNeedsAuthEntries(dir, ['datalake'], log)).toEqual([]);
    expect(() => statSync(file)).toThrow();
  });

  it.each(['not json', '["datalake"]', 'null', '"datalake"'])('keeps a file that is not a JSON object as it is: %s', content => {
    writeFileSync(file, content);
    expect(clearNeedsAuthEntries(dir, ['datalake'], log)).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('does not treat inherited object keys as entries', () => {
    writeFileSync(file, '{"datalake":{"timestamp":1}}');
    expect(clearNeedsAuthEntries(dir, ['constructor', 'toString'], log)).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{"datalake":{"timestamp":1}}');
  });
});
