// mcp-needs-auth-cache: Claude Code keeps `<config dir>/mcp-needs-auth-cache.json` — `{ "<server name>": { timestamp } }` —
// and does not connect a server whose name is there. The key is the name only: an entry left by `claude mcp list` of a
// same-named server outside the hub, or by a 401 the client saw, blocks the hub's registry server of that name, which
// only the hub signs in (through the gateway). The agent drops these entries before a session starts.
// Requirement: Кэш needs-auth Claude Code не блокирует серверы реестра.
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../log.js';

export const NEEDS_AUTH_CACHE_FILE = 'mcp-needs-auth-cache.json';

/**
 * Removes the entries keyed by `names` from the needs-auth cache in `dir` and returns the removed names. Other entries stay
 * as they are; no file, an unreadable one or a non-object — nothing changes. The file is rewritten (whole, through a
 * temporary file) only when something was removed. Errors are logged without the file's content and never thrown.
 */
export function clearNeedsAuthEntries(dir: string, names: Iterable<string>, log: Logger): string[] {
  const file = path.join(dir, NEEDS_AUTH_CACHE_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  let cache: unknown;
  try {
    // Windows tools (PowerShell Set-Content/Out-File) write UTF-8 with a BOM; Claude Code reads such a file, JSON.parse does not.
    cache = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    return [];
  }
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) return [];
  const entries = cache as Record<string, unknown>;
  const removed: string[] = [];
  for (const name of new Set(names)) {
    if (Object.prototype.hasOwnProperty.call(entries, name)) {
      delete entries[name];
      removed.push(name);
    }
  }
  if (removed.length === 0) return [];
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(entries));
    renameSync(temp, file);
  } catch (error) {
    // a failed rename (Windows: the CLI holds the file) must not leave a temporary file behind on every session start
    try {
      unlinkSync(temp);
    } catch {
      // never written or already gone
    }
    log.warn('MCP needs-auth cache was not cleaned', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
  log.info('MCP needs-auth cache entries removed for registry servers', { servers: removed });
  return removed;
}
