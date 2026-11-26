// Minimal timestamped logger that writes to standard output.
export function log(message: string, extra?: Record<string, unknown>): void {
  const line = extra ? `${message} ${JSON.stringify(extra)}` : message;
  console.log(`${new Date().toISOString()} ${line}`);
}

export function logError(message: string, err: unknown): void {
  const detail = err instanceof Error ? err.stack ?? err.message : String(err);
  console.error(`${new Date().toISOString()} ${message}: ${detail}`);
}
