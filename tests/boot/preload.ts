import dgram from 'node:dgram';
import dns from 'node:dns';
import { createRequire } from 'node:module';
import net from 'node:net';
import type { InternalAxiosRequestConfig } from 'axios';

import { FakeCloud } from '../fake-cloud';
import { FakeController } from '../fake-controller';

// Loaded into Homebridge before anything else. Nothing gets out: requests are
// answered by the simulated controller, or fail like a missing network.

const say = (what: string) => console.log(`[boot-test] ${what}`);
const HAYWARD = ['services-gamma.haywardcloud.net', 'www.haywardomnilogic.com'];
const offline = process.env.BOOT_NETWORK === 'offline';

process.on('uncaughtExceptionMonitor', (err) => say(`UNHANDLED ${err?.stack ?? err}`));

const isLocal = (host: unknown) =>
  !host || /^(localhost|127\.|0\.0\.0\.0$|::1?$|::ffff:127\.)/.test(String(host));
/** Homebridge announces itself on the home network this way. */
const isMulticast = (host: unknown) => /^(22[4-9]|23\d)\.|^ff/i.test(String(host));

function refuse(host: unknown): NodeJS.ErrnoException {
  if (offline && HAYWARD.includes(String(host))) say(`request ${host}`);
  else say(`OUTSIDE ${host}`);
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
}

const realLookup = dns.lookup;
(dns as any).lookup = (host: string, ...rest: any[]) =>
  isLocal(host) || net.isIP(host)
    ? (realLookup as any)(host, ...rest)
    : process.nextTick(rest.at(-1), refuse(host));
(dns.promises as any).lookup = async (host: string) => {
  throw refuse(host);
};
for (const name of Object.keys(dns).filter((n) => n.startsWith('resolve') || n === 'reverse')) {
  (dns as any)[name] = (host: string, ...rest: any[]) => process.nextTick(rest.at(-1), refuse(host));
}
for (const name of Object.keys(dns.promises).filter((n) => n.startsWith('resolve') || n === 'reverse')) {
  (dns.promises as any)[name] = async (host: string) => {
    throw refuse(host);
  };
}

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  // Node passes on its own calls as one array of arguments.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const host = typeof first === 'object' ? first.host : typeof second === 'string' ? second : null;
  if (net.isIP(host ?? '') && !isLocal(host)) {
    process.nextTick(() => this.destroy(refuse(host)));
    return this;
  }
  return (realConnect as any).apply(this, args);
} as typeof realConnect;

const realSend = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function (this: dgram.Socket, ...args: any[]) {
  const host = args.slice(1).find((a) => typeof a === 'string');
  if (isLocal(host) || isMulticast(host)) return (realSend as any).apply(this, args);
  const err = refuse(host);
  const done = args.at(-1);
  if (typeof done === 'function') process.nextTick(done, err);
} as typeof realSend;

const realUdpConnect = dgram.Socket.prototype.connect;
dgram.Socket.prototype.connect = function (this: dgram.Socket, port: number, host: any, ...rest: any[]) {
  if (isLocal(host)) {
    say('udp to this computer');
    return (realUdpConnect as any).call(this, port, host, ...rest);
  }
  const code = process.env.BOOT_UDP_ERROR;
  const err = code ? Object.assign(new Error(`connect ${code}`), { code, syscall: 'connect' }) : refuse(host);
  if (code) say(`udp refused with ${code}`);
  // Node tells whoever passed a function, and only otherwise emits it.
  const done = rest.at(-1);
  process.nextTick(() => (typeof done === 'function' ? done(err) : this.emit('error', err)));
} as typeof realUdpConnect;

if (process.env.BOOT_CONTROLLER) {
  // The address in the settings then leads to this one.
  const { CONTROLLER } = createRequire(process.env.BOOT_PLUGIN!)('./dist/settings');
  const controller = new FakeController(new FakeCloud());
  controller.themes = '<Group><System-Id>40</System-Id><Name>Party</Name><Request><Name>SetUIEquipmentCmd</Name><Parameters><Parameter name="EquipmentID" dataType="int">5</Parameter><Parameter name="IsOn" dataType="int">1</Parameter></Parameters></Request></Group>';
  controller.themeStates = { 40: 0 };
  void controller.open().then(() => (CONTROLLER.port = controller.port));
  setInterval(() => controller.violations.splice(0).forEach((v) => say(`WRONG PACKET ${v}`)), 200).unref();
}

if (!offline) {
  // The copy of axios that the installed plugin uses.
  const axios = createRequire(process.env.BOOT_PLUGIN!)('axios');
  const cloud = new FakeCloud();
  const slow = Number(process.env.BOOT_DELAY ?? 0);
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const { hostname } = new URL(config.url || config.baseURL!, config.baseURL);
    if (!HAYWARD.includes(hostname)) throw refuse(hostname);
    const signIn = hostname === HAYWARD[0];
    say(`request ${signIn ? 'sign-in' : /<Name>(\w+)</.exec(config.data)?.[1]}`);
    await new Promise((r) => setTimeout(r, slow));
    const reply = signIn ? cloud.answerSignIn(config) : cloud.answer(config);
    cloud.violations.splice(0).forEach((v) => say(`WRONG REQUEST ${v}`));
    return reply;
  };
}

if (process.env.BOOT_PROBE) net.connect(443, process.env.BOOT_PROBE).on('error', () => undefined);
