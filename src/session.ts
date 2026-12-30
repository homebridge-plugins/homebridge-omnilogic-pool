import axios, { AxiosInstance } from 'axios';
import { randomBytes, scryptSync } from 'node:crypto';
import { Logger } from 'homebridge';
import { HaywardError, SignInError, explainConnectionError, retryAfterMs } from './errors';
import {
  OMNILOGIC_APP_ID,
  OMNILOGIC_AUTH_URL,
  OMNILOGIC_REFRESH_URL,
  READ_TIMEOUT_MS,
} from './settings';
import { SignInHistory, TokenStore } from './token-store';

const MINUTE = 60_000;
const TOKEN_TTL_MS = 23 * 60 * MINUTE;
/** Wait this long after the first, second and later rejected passwords. */
const REJECTED_WAITS = [5 * MINUTE, 15 * MINUTE, 60 * MINUTE];
const MAX_NETWORK_WAIT = 5 * MINUTE;

/**
 * Everything about being signed in. Hayward's lockout rules are unknown, so
 * the password is sent as rarely as possible: one attempt at a time, and
 * longer and longer waits after a rejection, even across restarts.
 */
export class Session {
  private readonly http: AxiosInstance;
  private token: string | null = null;
  private refreshToken: string | null = null;
  private userIdValue: string | null = null;
  private expiresAt = 0;
  private inFlight: Promise<void> | null = null;
  private cacheLoaded = false;
  private history: SignInHistory | null = null;
  private networkFailures = 0;
  private waitUntil = 0;
  private waitReason: Error | null = null;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly log: Logger,
    private readonly store: TokenStore | null,
  ) {
    this.http = axios.create({
      timeout: READ_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'X-HAYWARD-APP-ID': OMNILOGIC_APP_ID,
      },
    });
  }

  get userId(): string {
    return this.userIdValue ?? '';
  }

  /** Values that must never reach the log. */
  secrets(): unknown[] {
    return [this.password, this.username, this.token, this.refreshToken, this.userIdValue];
  }

  /** A token to use now, signing in if there isn't one. */
  async getToken(): Promise<string> {
    if (!this.username || !this.password) {
      throw new SignInError('Enter your OmniLogic email and password in the plugin settings.');
    }
    if (!this.isValid()) await this.once(() => this.signIn());
    return this.token!;
  }

  /** Replace a token Hayward refused, unless another request already has. */
  async replaceToken(refused: string): Promise<string> {
    if (this.token === refused) {
      this.token = null;
      this.expiresAt = 0;
    }
    return this.getToken();
  }

  private isValid(): boolean {
    return this.token !== null && Date.now() < this.expiresAt;
  }

  private once(run: () => Promise<void>): Promise<void> {
    this.inFlight ??= run().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async signIn(): Promise<void> {
    await this.loadCache();
    if (this.isValid()) return;
    if (Date.now() < this.waitUntil && this.waitReason) throw this.waitReason;
    if (this.refreshToken && (await this.refresh())) return;
    await this.login();
  }

  private async loadCache(): Promise<void> {
    if (this.cacheLoaded || !this.store) return;
    this.cacheLoaded = true;
    this.history = await this.store.loadHistory();
    const cached = await this.store.load(this.username);
    if (cached) {
      this.token = cached.token || null;
      this.refreshToken = cached.refreshToken;
      this.userIdValue = cached.userId;
      this.expiresAt = cached.expiresAt;
      this.log.debug('OmniLogic: found the session from last time.');
    }
  }

  /** False when Hayward won't renew the session and the password is needed. */
  private async refresh(): Promise<boolean> {
    try {
      const { data } = await this.http.post(OMNILOGIC_REFRESH_URL, {
        refresh_token: this.refreshToken,
      });
      if (this.accept(data)) return true;
    } catch (err: any) {
      const status = err?.response?.status;
      if (!status || status === 429 || status >= 500) this.failConnection(err);
    }
    this.refreshToken = null;
    return false;
  }

  private async login(): Promise<void> {
    const wait = this.rejectedUntil() - Date.now();
    if (wait > 0) throw rejected(wait);
    let data: any;
    try {
      ({ data } = await this.http.post(OMNILOGIC_AUTH_URL, {
        email: this.username,
        password: this.password,
      }));
    } catch (err: any) {
      if (err?.response?.status !== 401) this.failConnection(err);
      await this.recordRejection();
      // No `cause`: the axios error carries the password.
       
      throw rejected(this.rejectedUntil() - Date.now());
    }
    if (!this.accept(data)) {
      this.failConnection(null, 'Hayward answered the sign-in without a session.');
    }
    if (this.history) {
      this.history = null;
      await this.store?.clearHistory();
    }
    this.log.info('OmniLogic: signed in to Hayward.');
  }

  private accept(data: any): boolean {
    const token = asText(data?.token);
    if (!token) return false;
    this.token = token;
    this.refreshToken = asText(data.refreshToken) ?? this.refreshToken;
    this.userIdValue = asText(data.userID ?? data.userId) ?? this.userIdValue;
    this.expiresAt = Date.now() + TOKEN_TTL_MS;
    this.networkFailures = 0;
    this.waitUntil = 0;
    void this.store?.save({
      v: 3,
      token,
      refreshToken: this.refreshToken,
      userId: this.userIdValue,
      expiresAt: this.expiresAt,
      username: this.username,
    });
    return true;
  }

  private failConnection(err: any, message?: string): never {
    const wait =
      retryAfterMs(err?.response?.headers) ??
      Math.min(5_000 * 2 ** this.networkFailures, MAX_NETWORK_WAIT);
    this.networkFailures += 1;
    this.waitUntil = Date.now() + wait;
    this.waitReason = new SignInError(
      message ?? `Could not sign in. ${explainConnectionError(err)}`,
      wait,
    );
    throw this.waitReason;
  }

  private rejectedUntil(): number {
    const h = this.history;
    // A corrected email or password is worth trying at once.
    if (!h || h.key !== this.fingerprint(h.salt)) return 0;
    const wait = REJECTED_WAITS[Math.min(h.count, REJECTED_WAITS.length) - 1];
    // A clock set back must not lock anyone out for longer than the wait.
    return Math.min(h.at, Date.now()) + wait;
  }

  private async recordRejection(): Promise<void> {
    const salt = this.history?.salt ?? randomBytes(16).toString('hex');
    const key = this.fingerprint(salt);
    const count = this.history?.key === key ? this.history.count + 1 : 1;
    this.history = { salt, key, count, at: Date.now() };
    await this.store?.saveHistory(this.history);
  }

  private fingerprint(salt: string): string {
    return scryptSync(`${this.username}\n${this.password}`, salt, 32).toString('hex');
  }
}

function rejected(waitMs: number): HaywardError {
  const minutes = Math.max(1, Math.ceil(waitMs / MINUTE));
  return new SignInError(
    'Hayward rejected the login. Sign in to the OmniLogic app to check your email and password, then update them in the plugin settings. ' +
      `To avoid locking your account, the plugin waits ${minutes} minute${minutes === 1 ? '' : 's'} before it tries again.`,
    waitMs,
  );
}

function asText(v: unknown): string | null {
  return typeof v === 'string' || typeof v === 'number' ? String(v) || null : null;
}
