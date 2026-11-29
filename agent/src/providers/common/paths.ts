import { isLocalPosixPath, isLocalWindowsPath } from '@agent-hub/shared';
import { CmdError } from './errors.js';

/** Absolute local path of this platform: no UNC/device paths (NTLM leak), no relative paths. */
export function assertLocalPath(path: string): void {
  const ok = process.platform === 'win32' ? isLocalWindowsPath(path) : isLocalPosixPath(path);
  if (!ok) throw new CmdError('bad_path', `not an absolute local path: ${path.slice(0, 200)}`);
}
