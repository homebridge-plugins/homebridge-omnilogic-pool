import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const PAIRED_MS = 90 * 24 * 60 * 60_000;
const FREE_GUESSES = 5;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 15 * 60_000;

const derive = (passcode: string, salt: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(passcode, salt, 32, (err, key) => (err ? reject(err) : resolve(key)));
  });
const isSame = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/**
 * Pairs a phone once with the passcode from the settings. The cookie it gets
 * is signed with a key made from the passcode, so a new passcode signs every
 * phone out, and nothing about phones has to be saved.
 */
export class Passcode {
  private wrong = 0;
  private notBefore = 0;
  private busy = false;

  private constructor(private readonly key: Buffer, private readonly salt: string) {}

  static async open(folder: string, passcode: string): Promise<Passcode> {
    const file = path.join(folder, 'omnilogic-pool-page.json');
    let salt = '';
    try {
      salt = String(JSON.parse(await fs.readFile(file, 'utf8')).salt ?? '');
    } catch {
      // The first start.
    }
    if (!/^[0-9a-f]{32}$/.test(salt)) {
      salt = randomBytes(16).toString('hex');
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(file, JSON.stringify({ salt }), { mode: 0o600 });
    }
    return new Passcode(await derive(passcode, salt), salt);
  }

  /** A cookie value, how long to wait before another guess, or 0 for a wrong one. */
  async pair(guess: string): Promise<string | number> {
    const wait = this.notBefore - Date.now();
    if (wait > 0) return wait;
    // One at a time, so that many at once are no way around the wait.
    if (this.busy) return 1000;
    this.busy = true;
    try {
      if (isSame(await derive(guess, this.salt), this.key)) {
        this.wrong = 0;
        const start = `${Date.now() + PAIRED_MS}.${randomBytes(9).toString('hex')}`;
        return `${start}.${this.sign(start)}`;
      }
      this.wrong += 1;
      if (this.wrong < FREE_GUESSES) return 0;
      const next = Math.min(FIRST_WAIT_MS * 2 ** (this.wrong - FREE_GUESSES), MAX_WAIT_MS);
      this.notBefore = Date.now() + next;
      return next;
    } finally {
      this.busy = false;
    }
  }

  isPaired(cookie: string | undefined): boolean {
    const [, start, until, mark] = /^((\d{13,15})\.[0-9a-f]{18})\.([0-9a-f]{64})$/.exec(cookie ?? '') ?? [];
    if (!start || !isSame(Buffer.from(mark), Buffer.from(this.sign(start)))) return false;
    return Number(until) > Date.now();
  }

  private sign(text: string): string {
    return createHmac('sha256', this.key).update(text).digest('hex');
  }
}
export const PAIRED_SECONDS = PAIRED_MS / 1000;
