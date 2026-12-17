// The heap limit of the start log (managed-machines-polish D9 p. 5): a process started with --max-old-space-size gets a limit the check
// accepts; a limit far from the setting (a start past the entry point of the image) is reported as not applied.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { heapLimit } from './heap.js';

const MiB = 1024 * 1024;

describe('heapLimit', () => {
  it('unset: the limit of V8, nothing to compare', () => {
    expect(heapLimit(undefined, 4144 * MiB)).toEqual({ heapLimitMb: 4144, maxOldSpaceMb: null, applied: null });
  });

  it('a process started with --max-old-space-size=512: applied', () => {
    const bytes = Number(execFileSync(process.execPath, ['--max-old-space-size=512', '-e', 'process.stdout.write(String(require("v8").getHeapStatistics().heap_size_limit))']).toString());
    const h = heapLimit(512, bytes);
    expect(h.applied).toBe(true);
    expect(h.heapLimitMb).toBeGreaterThanOrEqual(512);
    expect(h.heapLimitMb).toBeLessThan(512 + 300);
  });

  it('the default limit of V8 with HUB_MAX_OLD_SPACE_MB set: not applied', () => {
    expect(heapLimit(512, 4144 * MiB).applied).toBe(false);
    expect(heapLimit(1200, 512 * MiB).applied).toBe(false);
  });
});
