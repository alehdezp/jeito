const noChangeAttempts = new Map<string, number>();

export function recordNoChangeAttempt(sessionKey: string, path: string): number {
  const key = `${sessionKey}\0${path}`;
  const count = (noChangeAttempts.get(key) ?? 0) + 1;
  noChangeAttempts.set(key, count);
  return count;
}

export function resetNoChangeAttempts(sessionKey: string, path: string): void {
  noChangeAttempts.delete(`${sessionKey}\0${path}`);
}

export function clearEditSession(sessionKey: string): void {
  const prefix = `${sessionKey}\0`;
  for (const key of noChangeAttempts.keys()) if (key.startsWith(prefix)) noChangeAttempts.delete(key);
}
