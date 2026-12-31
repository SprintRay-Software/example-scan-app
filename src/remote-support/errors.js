// How one execution of a command can end other than well.

// The codes of §9.5, with the `retryable` the table gives each of them.
const RETRYABLE = Object.freeze({
  E_INTERRUPTED: true,
  E_UPLOAD_FAILED: true,
  E_DISK_FULL: true,
  E_LOG_READ_FAILED: true,
  E_TIMEOUT: true,
  E_INTERNAL: true,
  E_NO_LOGS_FOUND: false,
  E_PACKAGE_TOO_LARGE: false,
  E_INVALID_PARAMS: false,
});

/** The execution failed; this is what gets reported. */
export class CommandFailure extends Error {
  constructor(errorCode, message) {
    super(message);
    this.name = 'CommandFailure';
    this.errorCode = errorCode;
    this.retryable = RETRYABLE[errorCode];
  }
}

/**
 * The execution was stopped from outside. `why`:
 *   cancelled  SprintRay asked for it
 *   lost       the lease is somebody else's now — report nothing
 *   timeout    it ran for longer than one execution may
 *   disabled   SprintRay switched this computer off
 *   stopping   the service is going down
 */
export class Stopped extends Error {
  constructor(why) {
    super(why);
    this.name = 'Stopped';
    this.why = why;
  }
}

/** Any error as the failure to report. */
export function toFailure(err) {
  if (err instanceof CommandFailure) return err;
  if (err?.code === 'ENOSPC') return new CommandFailure('E_DISK_FULL', 'no space left for the temporary files');
  return new CommandFailure('E_INTERNAL', `${err?.name ?? 'Error'}: ${err?.code ?? err?.message ?? 'unknown'}`);
}
