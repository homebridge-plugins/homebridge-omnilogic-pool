/** A failure that may say how long to wait before asking Hayward again. */
export class HaywardError extends Error {
  constructor(
    message: string,
    readonly retryInMs?: number,
  ) {
    super(message);
  }
}

/** The answer was a clear no, so nothing changed. */
export class RefusedError extends HaywardError {}

/** The account can't be used right now. Logged even with logs off. */
export class SignInError extends HaywardError {}

const MAX_RETRY_AFTER_MS = 60 * 60_000;

/** How long a reply asks us to wait, or undefined. */
export function retryAfterMs(headers: any): number | undefined {
  const raw = headers?.['retry-after'];
  if (raw == null || raw === '') return undefined;
  const ms = Number.isFinite(Number(raw))
    ? Number(raw) * 1000
    : Date.parse(String(raw)) - Date.now();
  return ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

/**
 * Say in plain words why Hayward couldn't be reached. Never include the
 * original error: axios keeps the password and session token inside it.
 */
export function explainConnectionError(err: any): string {
  const httpStatus = err?.response?.status;
  if (httpStatus) return explainHttpStatus(httpStatus);
  const code = /^[A-Z][A-Z0-9_]+$/.test(String(err?.code)) ? err.code : 'unknown';
  switch (code) {
    case 'ECONNABORTED':
    case 'ETIMEDOUT':
      return `Hayward did not answer in time (${code}).`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Homebridge could not look up Hayward's address (${code}). Check its internet connection.`;
    default:
      return `Homebridge could not reach Hayward (${code}). Check its internet connection.`;
  }
}

export function explainHttpStatus(status: number): string {
  if (status === 429) return 'Hayward is getting too many requests (HTTP 429).';
  if (status >= 500) return `Hayward's service has a problem (HTTP ${status}).`;
  return `Hayward refused the request (HTTP ${status}).`;
}
