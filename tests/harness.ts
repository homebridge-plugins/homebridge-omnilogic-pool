import { afterEach, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { AxiosInstance } from 'axios';
import type { API, CharacteristicValue, PlatformAccessory } from 'homebridge';

import { OmniLogicPlatform } from '../src/platform';
import { AccessoryContext } from '../src/types';
import { FakeCloud } from './fake-cloud';

// The whole plugin on real Homebridge/HAP classes; only the HTTP layer is fake.

// Homebridge 2 doesn't export these two, so load them by file. The same path
// works for Homebridge 1.
const folder = path.dirname(require.resolve('homebridge'));
/* eslint-disable @typescript-eslint/no-require-imports */
const { HomebridgeAPI } = require(path.join(folder, 'api.js'));
const { User } = require(path.join(folder, 'user.js'));
/* eslint-enable @typescript-eslint/no-require-imports */
type TestApi = API & { signalFinished(): void; signalShutdown(): void };

export const storage = mkdtempSync(path.join(tmpdir(), 'omnilogic-hb-'));
User.setStoragePath(storage);
process.on('exit', () => rmSync(storage, { recursive: true, force: true }));

export let cloud: FakeCloud;
export let hb: TestApi;
export let platform: OmniLogicPlatform;
export let logs: string[];

/** Start over with an empty Homebridge, keeping the plugin's saved files. */
export function freshHomebridge(): void {
  // Stop the last one, or its timers would keep sending requests.
  hb?.signalShutdown();
  hb = new HomebridgeAPI();
}
export function clearLogs(): void {
  logs = [];
}
export function forgetSession(): void {
  rmSync(path.join(storage, 'persist'), { recursive: true, force: true });
}
export function use(config = {}): OmniLogicPlatform {
  freshHomebridge();
  return (platform = makePlatform(config));
}

export function makePlatform(config = {}): OmniLogicPlatform {
  const log = Object.fromEntries(
    ['info', 'warn', 'error', 'debug'].map((level) => [
      level,
      (...a: unknown[]) => logs.push(`${level}: ${a.join(' ')}`),
    ]),
  );
  const p = new OmniLogicPlatform(
    log as any,
    { platform: 'OmniLogicPool', username: 'me@example.com', password: 'pw', ...config },
    hb as any,
  );
  const api = (p.network?.cloud ?? p.api) as unknown as { session: { http: AxiosInstance }; data: AxiosInstance };
  const http = { auth: api.session.http, data: api.data };
  http.auth.defaults.adapter = (config) => cloud.answerSignIn(config);
  http.data.defaults.adapter = (config) => cloud.answer(config);
  return p;
}

export const discover = (p = platform): Promise<void> => (p as any).discover();
export const poll = (): Promise<void> => (platform as any).refreshTelemetry();

export function characteristic(name: string, service: string, char: string) {
  const acc = platform.accessories.find((a) => a.displayName === name);
  assert.ok(acc, `no accessory named ${name}`);
  return acc
    .getService((hb.hap.Service as any)[service])!
    .getCharacteristic((hb.hap.Characteristic as any)[char]);
}
// HAP snaps numbers to minStep, leaving noise such as 29.400000000000006.
const tidy = (v: unknown) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v);
/** Last value pushed to HomeKit (what an open Home app shows). */
export const pushed = (n: string, s: string, c: string) => tidy(characteristic(n, s, c).value);
export const read = async (n: string, s: string, c: string) =>
  tidy(await characteristic(n, s, c).handleGetRequest());
export const write = (n: string, s: string, c: string, v: CharacteristicValue) =>
  characteristic(n, s, c).handleSetRequest(v);
export const light = () => pushed('Pool Light', 'Lightbulb', 'On');

/** Start the way Homebridge does, then let the pending requests finish. */
// Instant file access, so no test depends on how fast the disk is. The real
// file code is covered by token-store.test.ts.
for (const name of ['mkdir', 'writeFile', 'readFile', 'rename', 'chmod', 'rm'] as const) {
  (fs.promises as any)[name] = async (...args: unknown[]) => (fs as any)[`${name}Sync`](...args);
}
export const idle = async (turns: number) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
};
export const settle = () => idle(200);
export const launch = async () => {
  hb.signalFinished();
  await settle();
};
export const names = () => platform.accessories.map((a) => a.displayName);
export const logged = (text: string) => logs.filter((l) => l.includes(text));
export const restart = (config = {}) => {
  const cached = platform.accessories as PlatformAccessory<AccessoryContext>[];
  use(config);
  cached.forEach((a) => platform.configureAccessory(a));
};
beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  logs = [];
  forgetSession();
  cloud = new FakeCloud();
  freshHomebridge();
  platform = makePlatform();
});
afterEach(async () => {
  hb.signalShutdown();
  await settle(); // or a late file write lands in the next test
  mock.timers.reset();
  assert.deepEqual(cloud.violations, []);
});
