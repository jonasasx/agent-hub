// The texts of git for the hub (change compute-providers, design D8, D9): a credential the hub served is cut out of whatever git prints, the
// error of a run is its last lines, and a refused credential is told apart from other failures.

/** `text` with every secret (and its URL-encoded form) replaced by `***`. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join('***');
    const encoded = encodeURIComponent(s);
    if (encoded !== s) out = out.split(encoded).join('***');
  }
  return out;
}

/** `git <command>: <the last lines of stderr>`, at most 500 characters. */
export function gitMessage(args: readonly string[], stderr: string): string {
  const tail = stderr
    .trim()
    .split(/\r?\n|\r/)
    .filter(line => line.trim())
    .slice(-3)
    .join(' ')
    .trim();
  return `git ${args[0] ?? ''}: ${tail || 'failed'}`.slice(0, 500);
}

/** Git was refused the credentials (or would have asked for them): the hub shows a hint about signing in to the host. */
export function isAuthFailure(stderr: string): boolean {
  return AUTH_FAILURE.some(re => re.test(stderr));
}

const AUTH_FAILURE = [
  /authentication failed/i,
  /could not read (username|password)/i,
  /terminal prompts disabled/i,
  /invalid username or password/i,
  /access denied/i,
  /returned error: 40[13]/i,
  /\b40[13]\b.*(forbidden|unauthorized)/i,
];
