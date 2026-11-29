// The error of a hub command (cmd.error): shared by every provider (change provider-unification, D2).
import type { TurnFailure } from '@agent-hub/shared';

/** cmd.error payload; `failure` — why handoff.generate failed when the subscription or account is the reason (1.4). */
export class CmdError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly failure?: TurnFailure,
  ) {
    super(message);
  }
}
