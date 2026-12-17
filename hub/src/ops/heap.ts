// The V8 heap limit of the hub process (managed-machines-polish D9 p. 5): the entry point of the image starts node with
// `--max-old-space-size=$HUB_MAX_OLD_SPACE_MB`; the start log says which limit the process got and whether the setting reached it.
import v8 from 'node:v8';

const MiB = 1024 * 1024;

export interface HeapLimit {
  /** heap_size_limit of V8, MiB. */
  heapLimitMb: number;
  /** HUB_MAX_OLD_SPACE_MB, or null when unset. */
  maxOldSpaceMb: number | null;
  /** The setting reached the process (null when unset): V8 adds its young generation (up to ~200 MiB) on top of the old space limit. */
  applied: boolean | null;
}

export function heapLimit(maxOldSpaceMb: number | undefined, limitBytes: number = v8.getHeapStatistics().heap_size_limit): HeapLimit {
  const heapLimitMb = Math.round(limitBytes / MiB);
  if (maxOldSpaceMb === undefined) return { heapLimitMb, maxOldSpaceMb: null, applied: null };
  const applied = heapLimitMb >= maxOldSpaceMb && heapLimitMb <= maxOldSpaceMb * 1.25 + 256;
  return { heapLimitMb, maxOldSpaceMb, applied };
}

/** Resident memory of the process, MiB (the record of a slow repl.chunk). */
export function rssMb(): number {
  return Math.round(process.memoryUsage.rss() / MiB);
}
