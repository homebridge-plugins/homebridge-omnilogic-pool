/** The account can't be used until someone acts. Logged even with logs off. */
export class SignInError extends Error {}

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
