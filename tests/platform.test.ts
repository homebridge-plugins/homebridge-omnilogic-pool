import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { AxiosInstance } from 'axios';
import type { API, CharacteristicValue, PlatformAccessory } from 'homebridge';

import { HOLD_MS } from '../src/accessories/optimistic-value';
import { OmniLogicPlatform, pollSeconds } from '../src/platform';
import { AccessoryContext } from '../src/types';

// The whole plugin on real Homebridge/HAP classes; only the HTTP layer is fake.

// Homebridge 2 doesn't export these two, so load them by file. The same path
// works for Homebridge 1.
const folder = path.dirname(require.resolve('homebridge'));
/* eslint-disable @typescript-eslint/no-var-requires */
const { HomebridgeAPI } = require(path.join(folder, 'api.js'));
const { User } = require(path.join(folder, 'user.js'));
/* eslint-enable @typescript-eslint/no-var-requires */
type TestApi = API & { signalFinished(): void; signalShutdown(): void };

const storage = mkdtempSync(path.join(tmpdir(), 'omnilogic-hb-'));
User.setStoragePath(storage);
process.on('exit', () => rmSync(storage, { recursive: true, force: true }));

const MSP = `<Response><MSPConfig><Backyard><System-Id>0</System-Id><Name>Home</Name>
  <Body-of-water><System-Id>1</System-Id><Name>Pool</Name>
    <Filter><System-Id>2</System-Id><Name>Filter Pump</Name></Filter>
    <Heater><System-Id>3</System-Id></Heater>
    <ColorLogic-Light><System-Id>4</System-Id><Name>Pool Light</Name></ColorLogic-Light>
    <Relay><System-Id>5</System-Id><Name>Waterfall</Name></Relay>
    <Chlorinator><System-Id>6</System-Id><Name>Chlorinator</Name></Chlorinator>
  </Body-of-water></Backyard></MSPConfig></Response>`;
const status = (n: number) =>
  `<Response><Parameters><Parameter name="Status">${n}</Parameter></Parameters></Response>`;

class FakeCloud {
  state = {
    waterTemp: 85,
    filterSpeed: 0,
    setpoint: 88,
    heater: 'no',
    lightState: 0,
    currentShow: 3,
    relay: 0,
    chlorinator: 0,
  };
  msp = MSP;
  setStatus = 0;
  telemetryDown = false;
  sent: { name: string; params: Record<string, string> }[] = [];
  asked: string[] = [];

  telemetry(): string {
    const s = this.state;
    return `<STATUS version="1.11"><Backyard systemId="0" airTemp="77" state="1"/>
      <BodyOfWater systemId="1" waterTemp="${s.waterTemp}" flow="1"/>
      <Filter systemId="2" filterState="${s.filterSpeed ? 1 : 0}" filterSpeed="${s.filterSpeed}" lastSpeed="100"/>
      <VirtualHeater systemId="3" Current-Set-Point="${s.setpoint}" enable="${s.heater}"/>
      <ColorLogic-Light systemId="4" lightState="${s.lightState}" currentShow="${s.currentShow}" speed="4" brightness="4" specialEffect="0"/>
      <Relay systemId="5" relayState="${s.relay}"/>
      <Chlorinator systemId="6" operatingMode="1" enable="${s.chlorinator}"/></STATUS>`;
  }

  handle(xml: string): string {
    const name = /<Name>(\w+)<\/Name>/.exec(xml)![1];
    this.asked.push(name);
    switch (name) {
      case 'GetSiteList':
        return '<Response><Item><P name="MspSystemID">9</P><P name="BackyardName">Home</P></Item></Response>';
      case 'GetMspConfigFile':
        return this.msp;
      case 'GetTelemetryData':
        return this.telemetryDown ? status(6) : this.telemetry();
    }
    const params: Record<string, string> = {};
    for (const m of xml.matchAll(/name="(\w+)" dataType="\w+">([^<]*)</g)) {
      params[m[1]] = m[2];
    }
    this.sent.push({ name, params });
    return status(this.setStatus);
  }
}

let cloud: FakeCloud;
let hb: TestApi;
let platform: OmniLogicPlatform;
let logs: string[];

function makePlatform(config = {}): OmniLogicPlatform {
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
  const http = p.api as unknown as { auth: AxiosInstance; data: AxiosInstance };
  http.auth.defaults.adapter = async (config) => ({
    data: { token: 't', refreshToken: 'r', userID: 424242 },
    status: 200, statusText: '', headers: {}, config,
  });
  http.data.defaults.adapter = async (config) => ({
    data: cloud.handle(config.data),
    status: 200, statusText: '', headers: {}, config,
  });
  return p;
}

const discover = (p = platform): Promise<void> => (p as any).discover();
const poll = (): Promise<void> => (platform as any).refreshTelemetry();

function characteristic(name: string, service: string, char: string) {
  const acc = platform.accessories.find((a) => a.displayName === name);
  assert.ok(acc, `no accessory named ${name}`);
  return acc
    .getService((hb.hap.Service as any)[service])!
    .getCharacteristic((hb.hap.Characteristic as any)[char]);
}
// HAP snaps numbers to minStep, leaving noise such as 29.400000000000006.
const tidy = (v: unknown) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v);
/** Last value pushed to HomeKit (what an open Home app shows). */
const pushed = (n: string, s: string, c: string) => tidy(characteristic(n, s, c).value);
const read = async (n: string, s: string, c: string) =>
  tidy(await characteristic(n, s, c).handleGetRequest());
const write = (n: string, s: string, c: string, v: CharacteristicValue) =>
  characteristic(n, s, c).handleSetRequest(v);
const light = () => pushed('Pool Light', 'Lightbulb', 'On');

beforeEach(async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  logs = [];
  cloud = new FakeCloud();
  hb = new HomebridgeAPI();
  platform = makePlatform();
});
afterEach(() => {
  hb.signalShutdown();
  mock.timers.reset();
});

describe('telemetry reaches HomeKit', () => {
  it('shows the controller state after discovery', async () => {
    Object.assign(cloud.state, {
      heater: 'yes', lightState: 6, filterSpeed: 100, relay: 1, chlorinator: 1,
    });
    await discover();
    for (const get of [pushed, read]) {
      assert.equal(await get('Pool Light', 'Lightbulb', 'On'), true);
      assert.equal(await get('Filter Pump', 'Switch', 'On'), true);
      assert.equal(await get('Waterfall', 'Switch', 'On'), true);
      assert.equal(await get('Chlorinator', 'Switch', 'On'), true);
      assert.equal(await get('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState'), 1);
      assert.equal(await get('Pool Heater', 'Thermostat', 'TargetTemperature'), 31);
      assert.equal(await get('Pool Heater', 'Thermostat', 'CurrentTemperature'), 29.5);
      assert.equal(await get('Pool Water Temperature', 'TemperatureSensor', 'CurrentTemperature'), 29.4);
    }
  });

  it('follows later changes', async () => {
    await discover();
    Object.assign(cloud.state, {
      waterTemp: 90, setpoint: 92, heater: 'yes', lightState: 6, filterSpeed: 100, relay: 1, chlorinator: 1,
    });
    await poll();
    assert.equal(light(), true);
    assert.equal(pushed('Filter Pump', 'Switch', 'On'), true);
    assert.equal(pushed('Waterfall', 'Switch', 'On'), true);
    assert.equal(pushed('Chlorinator', 'Switch', 'On'), true);
    assert.equal(pushed('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState'), 1);
    assert.equal(pushed('Pool Heater', 'Thermostat', 'TargetTemperature'), 33.5);
    assert.equal(pushed('Pool Water Temperature', 'TemperatureSensor', 'CurrentTemperature'), 32.2);
    assert.deepEqual(logs.filter((l) => l.includes('handler failed')), []);
  });
});

describe('lights (#19)', () => {
  for (const [state, on] of [[0, false], [1, false], [3, true], [4, true], [6, true], [7, false]] as const) {
    it(`lightState ${state} is ${on ? 'on' : 'off'}, whatever show is remembered`, async () => {
      await discover();
      for (const currentShow of [0, 3]) {
        Object.assign(cloud.state, { lightState: state, currentShow });
        await poll();
        assert.equal(light(), on);
      }
    });
  }

  it('switches power and never picks a show', async () => {
    await discover();
    await write('Pool Light', 'Lightbulb', 'On', true);
    await write('Pool Light', 'Lightbulb', 'On', false);
    assert.deepEqual(
      cloud.sent.map((c) => [c.name, c.params.EquipmentID, c.params.PoolID, c.params.IsOn]),
      [['SetUIEquipmentCmd', '4', '1', '1'], ['SetUIEquipmentCmd', '4', '1', '0']],
    );
  });
});

describe('SET handling', () => {
  it('does not flip back while the cloud still reports the old state', async () => {
    await discover();
    await write('Pool Light', 'Lightbulb', 'On', true);
    await poll();
    assert.equal(light(), true);
    cloud.state.lightState = 6;
    await poll();
    // Agreement ends the hold: a change made at the pool shows right away.
    cloud.state.lightState = 0;
    await poll();
    assert.equal(light(), false);
  });

  it('believes the controller if it never applied the change', async () => {
    await discover();
    await write('Pool Light', 'Lightbulb', 'On', true);
    mock.timers.setTime(Date.now() + HOLD_MS);
    await poll();
    assert.equal(light(), false);
  });

  it('restores the real state when the controller rejects the command', async () => {
    await discover();
    cloud.setStatus = 5;
    await assert.rejects(write('Pool Light', 'Lightbulb', 'On', true));
    assert.equal(await read('Pool Light', 'Lightbulb', 'On'), false);
  });

  it('sends pumps a percentage and relays 1/0', async () => {
    await discover();
    await write('Filter Pump', 'Switch', 'On', true);
    await write('Waterfall', 'Switch', 'On', true);
    await write('Waterfall', 'Switch', 'On', false);
    assert.deepEqual(cloud.sent.map((c) => c.params.IsOn), ['100', '1', '0']);
  });

  it('round-trips every heater setpoint from 50F to 104F', async () => {
    await discover();
    for (let f = 50; f <= 104; f++) {
      cloud.state.setpoint = f;
      mock.timers.setTime(Date.now() + HOLD_MS);
      await poll();
      const c = pushed('Pool Heater', 'Thermostat', 'TargetTemperature');
      await write('Pool Heater', 'Thermostat', 'TargetTemperature', c as number);
      assert.equal(cloud.sent.at(-1)!.params.Temp, String(f));
    }
  });
});

describe('water temperature without a reading (#20)', () => {
  it('keeps the last real reading when the sensor reports -1', async () => {
    await discover();
    cloud.state.waterTemp = -1;
    await poll();
    assert.equal(await read('Pool Water Temperature', 'TemperatureSensor', 'CurrentTemperature'), 29.4);
    assert.equal(await read('Pool Heater', 'Thermostat', 'CurrentTemperature'), 29.5);
  });

  it('keeps it across a restart', async () => {
    await discover();
    const cached = platform.accessories as PlatformAccessory<AccessoryContext>[];
    cloud.state.waterTemp = -1;
    platform = makePlatform();
    cached.forEach((a) => platform.configureAccessory(a));
    await discover();
    assert.equal(await read('Pool Water Temperature', 'TemperatureSensor', 'CurrentTemperature'), 29.4);
  });

  it('reports no reading rather than inventing one', async () => {
    cloud.state.waterTemp = -1;
    await discover();
    await assert.rejects(
      read('Pool Water Temperature', 'TemperatureSensor', 'CurrentTemperature'),
    );
  });
});

describe('waterTemperatureSensors setting (#20)', () => {
  const spa = '<Body-of-water><System-Id>7</System-Id><Name>Spa</Name><Type>BOW_SPA</Type></Body-of-water>';
  const pool = 'Pool Water Temperature';
  for (const [setting, expected] of [
    [undefined, [pool, 'Spa Water Temperature']],
    ['all', [pool, 'Spa Water Temperature']],
    ['pool', [pool]],
    ['none', []],
  ] as const) {
    it(`${setting ?? 'unset'} shows ${expected.length} sensor(s)`, async () => {
      cloud.msp = MSP
        .replace('<Name>Pool</Name>', '<Name>Pool</Name><Type>BOW_POOL</Type>')
        .replace('</Backyard>', `${spa}</Backyard>`);
      platform = makePlatform({ waterTemperatureSensors: setting });
      await discover();
      const names = platform.accessories.map((a) => a.displayName);
      assert.deepEqual(names.filter((n) => n.endsWith('Water Temperature')), expected);
      assert.ok(names.includes('Pool Heater'));
    });
  }
});

describe('bad cloud responses', () => {
  it('keeps existing accessories when the config comes back empty', async () => {
    await discover();
    const before = platform.accessories.length;
    assert.equal(before, 6);
    cloud.msp = '<Response><MSPConfig><Backyard><Name>Home</Name></Backyard></MSPConfig></Response>';
    await assert.rejects(discover(), /no bodies of water/);
    assert.equal(platform.accessories.length, before);
  });

  it('warns once per outage and reports recovery', async () => {
    await discover();
    cloud.telemetryDown = true;
    await assert.rejects(poll());
    await assert.rejects(poll());
    assert.equal(logs.filter((l) => l.startsWith('warn: OmniLogic: telemetry')).length, 1);
    cloud.telemetryDown = false;
    await poll();
    assert.equal(logs.filter((l) => l.includes('recovered')).length, 1);
  });

  it('never logs the user id', async () => {
    (platform.api as any).debug = true;
    await discover();
    assert.ok(logs.some((l) => l.includes('GetSiteList request')));
    assert.deepEqual(logs.filter((l) => l.includes('424242')), []);
  });
});

describe('settings edited by hand', () => {
  it('starts when Hide Equipment IDs is not a list', async () => {
    for (const wrong of [5, 'none', true, {}]) {
      logs = [];
      platform = makePlatform({ hideEquipmentIds: wrong });
      await discover();
      assert.ok(platform.accessories.some((a) => a.displayName === 'Waterfall'), `with ${JSON.stringify(wrong)}`);
      assert.equal(logs.filter((l) => /Hide Equipment IDs must be a list/.test(l)).length, 1);
    }
  });

  it('still hides what the list names, also when the numbers are text', async () => {
    platform = makePlatform({ hideEquipmentIds: ['5', 4, 'x', null, '', true, false, [2], ' 3 ', 2.5, '0x2'] });
    await discover();
    const names = platform.accessories.map((a) => a.displayName);
    assert.ok(!names.includes('Waterfall') && !names.includes('Pool Light'));
    // Nothing else: not the pool (1) or the pump (2) for true, [2] or '0x2'.
    for (const kept of ['Filter Pump', 'Pool Heater', 'Chlorinator', 'Pool Water Temperature']) {
      assert.ok(names.includes(kept), kept);
    }
    assert.deepEqual(logs.filter((l) => l.startsWith('warn')), []);
  });

  it('never asks Hayward more often than every 15 seconds', () => {
    const warned: string[] = [];
    const log = { warn: (m: string) => void warned.push(m) };
    assert.equal(pollSeconds(undefined, log), 30);
    assert.equal(pollSeconds(15, log), 15);
    assert.equal(pollSeconds(45.5, log), 45.5);
    assert.equal(pollSeconds(600, log), 600);
    // Slower than the settings page allows harms nobody, so it is kept.
    assert.equal(pollSeconds(900, log), 900);
    assert.equal(pollSeconds('60', log), 60);
    assert.deepEqual(warned, []);
    for (const [wrong, used] of [[0, 15], [1, 15], [-30, 15], [14.9, 15], [1e9, 86_400], [Infinity, 30],
      [NaN, 30], ['often', 30], ['', 30], ['5', 15], [true, 30], [[], 30], [{}, 30]] as const) {
      assert.equal(pollSeconds(wrong, log), used, `for ${JSON.stringify(wrong)}`);
    }
    assert.equal(warned.length, 13);
    assert.match(warned[0], /from 15 to 600\. Using 15 seconds/);
  });

  it('polls at the corrected pace', async () => {
    platform = makePlatform({ pollIntervalSeconds: 'often' });
    await discover();
    const asked = () => cloud.asked.filter((n) => n === 'GetTelemetryData').length;
    const before = asked();
    mock.timers.tick(29_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(asked(), before);
    mock.timers.tick(1_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(asked(), before + 1);
  });
});

describe('stopping Homebridge', () => {
  it('gives up on a request that Hayward has not answered, and says nothing more', async () => {
    await discover();
    const http = platform.api as unknown as { data: AxiosInstance };
    let waiting = 0;
    http.data.defaults.adapter = (config) => new Promise((_, reject) => {
      waiting += 1;
      (config.signal as AbortSignal).addEventListener('abort', () => reject(new Error('canceled')));
    });
    const asked = poll();
    await new Promise((r) => setImmediate(r));
    assert.equal(waiting, 1);
    logs = [];
    hb.signalShutdown();
    await asked;
    assert.deepEqual(logs, []);
  });

  it('drops the retry that waits while Hayward is down', async () => {
    const http = platform.api as unknown as { auth: AxiosInstance; data: AxiosInstance };
    let tries = 0;
    // Down for signing in and, when a saved sign-in is used, for the first question.
    http.auth.defaults.adapter = http.data.defaults.adapter = async () => {
      tries += 1;
      throw new Error('getaddrinfo ENOTFOUND');
    };
    hb.signalFinished();
    // Reading the saved sign-in from disk takes a few turns.
    for (let i = 0; i < 20_000 && !logs.some((l) => /Retrying in 5s/.test(l)); i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(tries, 1);
    assert.ok((platform as unknown as { retryTimer: unknown }).retryTimer);
    hb.signalShutdown();
    assert.equal((platform as unknown as { retryTimer: unknown }).retryTimer, null);
    mock.timers.tick(600_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(tries, 1);
  });

  it('adds no tiles and says nothing when it stops while it reads the pool for the first time', async () => {
    const http = platform.api as unknown as { data: AxiosInstance };
    const answer = http.data.defaults.adapter as (c: unknown) => Promise<unknown>;
    http.data.defaults.adapter = (config) => (/GetTelemetryData/.test(String(config.data))
      ? new Promise((_, reject) => {
        (config.signal as AbortSignal).addEventListener('abort', () => reject(new Error('canceled')));
        setImmediate(() => hb.signalShutdown());
      })
      : answer(config)) as never;
    await discover();
    assert.deepEqual(platform.accessories, []);
    assert.deepEqual(logs.filter((l) => /^(warn|error)/.test(l)), []);
  });

  it('does not report a command that was cut off by the stop', async () => {
    await discover();
    const http = platform.api as unknown as { data: AxiosInstance };
    http.data.defaults.adapter = (config) => new Promise((_, reject) => {
      (config.signal as AbortSignal).addEventListener('abort', () => reject(new Error('canceled')));
    });
    const sent = write('Waterfall', 'Switch', 'On', true);
    await new Promise((r) => setImmediate(r));
    logs = [];
    hb.signalShutdown();
    await sent.catch(() => undefined);
    assert.deepEqual(logs.filter((l) => /^(warn|error)/.test(l)), []);
  });
});
