// One date format for people (compute-providers, design re-review 3, N10): dates are rendered through `fmt` of web/src/i18n (`fmt.when` for the
// screens), never with `toLocaleDateString`/`toLocaleTimeString`/`toLocaleString` or a helper of its own such as the old `formatLastSeen`.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// the tests run from the root of the repository or from web/ (jsdom: import.meta.url is not a file URL)
const SRC = existsSync(resolve(process.cwd(), 'web/src')) ? resolve(process.cwd(), 'web/src') : resolve(process.cwd(), 'src');
const FORBIDDEN = /\.toLocale(?:Date|Time)?String\(|\bformatLastSeen\b/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('dates for people', () => {
  it('no source renders a date by hand: only the formatters of web/src/i18n', () => {
    const found = sources(SRC)
      .filter(path => relative(SRC, path).replace(/\\/g, '/') !== 'i18n/index.ts')
      .flatMap(path =>
        readFileSync(path, 'utf8')
          .split('\n')
          .flatMap((line, i) => (FORBIDDEN.test(line) ? [`${relative(SRC, path)}:${i + 1}: ${line.trim()}`] : [])),
      );
    expect(found).toEqual([]);
  });
});
