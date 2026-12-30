import { promises as fs } from 'node:fs';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { BlockList, isIP } from 'node:net';
import * as path from 'node:path';
import type { Logger } from 'homebridge';
import { PAIRED_SECONDS, Passcode } from './passcode';
import type { PageState } from './view';

const FOLDER = path.join(__dirname, '..', '..', 'pool-page');
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/page.css': ['page.css', 'text/css; charset=utf-8'],
  '/page.js': ['page.js', 'text/javascript; charset=utf-8'],
};
const COOKIE = 'omnilogic-page';
const MAX_BODY = 1024;

/** Home networks, this computer, and the range that VPNs like Tailscale use. */
const HOME = new BlockList();
for (const [net, bits] of [
  ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10],
] as const) HOME.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) HOME.addSubnet(net, bits, 'ipv6');

export function isHomeAddress(address: string | undefined): boolean {
  const plain = (address ?? '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  const family = isIP(plain);
  return family !== 0 && HOME.check(plain, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Only names that can't belong to a website. Otherwise a site could point its
 * own name at this computer and read the page through the owner's browser.
 */
export function isHomeHost(host: string | undefined): boolean {
  const name = (host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  return isIP(name) ? isHomeAddress(name) : /^[a-z0-9-]+(\.local)?$/.test(name);
}

export interface PageOptions {
  port: number;
  passcode: string;
  /** Where Homebridge lets plugins keep files. */
  folder: string;
  log: Logger;
  state(): PageState;
}

/** The pool page on the home network. It only shows; it has no way to command. */
export class PageServer {
  private server: Server | null = null;
  private passcode!: Passcode;
  private isStopped = false;
  private saidProxy = false;

  constructor(private readonly options: PageOptions) {}

  async start(): Promise<number> {
    this.passcode = await Passcode.open(this.options.folder, this.options.passcode);
    if (this.isStopped) return 0;
    const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 }, (req, res) => {
      this.answer(req, res).catch((err) => {
        this.options.log.debug('OmniLogic: the pool page had a problem.', String(err?.message));
        if (!res.headersSent) this.send(res, 500, { error: 'problem' });
        else res.destroy();
      });
    });
    server.maxConnections = 64;
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, () => {
        server.off('error', reject);
        server.on('error', (err) => this.options.log.debug('OmniLogic: pool page:', err.message));
        resolve();
      });
    });
    if (this.isStopped) this.stop();
    const address = server.address();
    return typeof address === 'object' && address ? address.port : 0;
  }

  stop(): void {
    this.isStopped = true;
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isHomeAddress(req.socket.remoteAddress) || !isHomeHost(req.headers.host)) {
      return this.send(res, 403, { error: 'home only' });
    }
    if (['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'via'].some((h) => h in req.headers)) {
      this.sayProxy();
      return this.send(res, 403, { error: 'home only' });
    }
    const url = (req.url ?? '').split('?')[0];
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (isRead && url in FILES) {
      const [file, type] = FILES[url];
      return this.send(res, 200, await fs.readFile(path.join(FOLDER, file)), type);
    }
    if (isRead && url === '/state') {
      if (!this.passcode.isPaired(readCookie(req))) return this.send(res, 401, { error: 'passcode' });
      return this.send(res, 200, this.options.state());
    }
    if (req.method === 'POST' && (url === '/pair' || url === '/leave')) {
      if (req.headers.origin !== `http://${req.headers.host}`) return this.send(res, 403, { error: 'origin' });
      if (url === '/pair') return this.pair(req, res);
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
      return this.send(res, 200, {});
    }
    this.send(res, 404, { error: 'not found' });
  }

  private async pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const guess = await readPasscode(req);
    if (guess === null) return this.send(res, 400, { error: 'bad request' });
    const result = await this.passcode.pair(guess);
    if (typeof result === 'string') {
      res.setHeader('Set-Cookie', `${COOKIE}=${result}; Path=/; Max-Age=${PAIRED_SECONDS}; HttpOnly; SameSite=Strict`);
      this.options.log.info('OmniLogic: a phone or computer was paired with the pool page.');
      return this.send(res, 200, {});
    }
    if (result === 0) return this.send(res, 401, { error: 'wrong' });
    const seconds = Math.ceil(result / 1000);
    res.setHeader('Retry-After', String(seconds));
    this.send(res, 429, { error: 'wait', seconds });
  }

  private sayProxy(): void {
    if (this.saidProxy) return;
    this.saidProxy = true;
    this.options.log.warn(
      'OmniLogic: the pool page was opened through a proxy or tunnel, which can put it on the internet, so it refused. Away from home, use a VPN to your home network.',
    );
  }

  private send(res: ServerResponse, status: number, body: Buffer | object, type = 'application/json'): void {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
  }
}

function readCookie(req: IncomingMessage): string | undefined {
  return (req.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim().split('='))
    .find(([name]) => name === COOKIE)?.[1];
}

async function readPasscode(req: IncomingMessage): Promise<string | null> {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return null;
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY) return null;
    parts.push(part);
  }
  try {
    const { passcode } = JSON.parse(Buffer.concat(parts).toString());
    return typeof passcode === 'string' ? passcode : null;
  } catch {
    return null;
  }
}
