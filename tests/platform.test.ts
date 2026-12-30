import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { AxiosInstance } from 'axios';
import type { CharacteristicValue, PlatformAccessory } from 'homebridge';
import { HomebridgeAPI } from 'homebridge/lib/api';
import { User } from 'homebridge/lib/user';

import { HOLD_MS } from '../src/accessories/optimistic-value';
import { ALL_SHOW_NAMES } from '../src/light-shows';
import { OmniLogicPlatform } from '../src/platform';
import { AccessoryContext } from '../src/types';

// The whole plugin on real Homebridge/HAP classes; only the HTTP layer is fake.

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
    lastSpeed: 100,
    setpoint: 88,
    heater: 'no',
    lightState: 0,
    currentShow: 3,
    brightness: 4,
    relay: 0,
    chlorinator: 0,
  };
  msp = MSP;
  setStatus = 0;
  setReply: string | null = null;
  relayNode = '';
  telemetryDown = false;
  sent: { name: string; params: Record<string, string> }[] = [];

  telemetry(): string {
    const s = this.state;
    return `<STATUS version="1.11"><Backyard systemId="0" airTemp="77" state="1"/>
      <BodyOfWater systemId="1" waterTemp="${s.waterTemp}" flow="1"/>
      <Filter systemId="2" filterState="${s.filterSpeed ? 1 : 0}" filterSpeed="${s.filterSpeed}" lastSpeed="${s.lastSpeed}"/>
      <VirtualHeater systemId="3" Current-Set-Point="${s.setpoint}" enable="${s.heater}"/>
      <ColorLogic-Light systemId="4" lightState="${s.lightState}" currentShow="${s.currentShow}" speed="4" brightness="${s.brightness}" specialEffect="0"/>
      ${this.relayNode || `<Relay systemId="5" relayState="${s.relay}"/>`}
      <Chlorinator systemId="6" operatingMode="1" enable="${s.chlorinator}"/></STATUS>`;
  }

  handle(xml: string): string {
    const name = /<Name>(\w+)<\/Name>/.exec(xml)![1];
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
    return this.setReply ?? status(this.setStatus);
  }
}

let cloud: FakeCloud;
let hb: HomebridgeAPI;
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

describe('light colors and shows (#19)', () => {
  const useLight = async (type: string, v2: boolean, lightShows: string[]) => {
    cloud.msp = MSP.replace(
      '<Name>Pool Light</Name>',
      `<Name>Pool Light</Name><Type>${type}</Type><V2-Active>${v2 ? 'yes' : 'no'}</V2-Active>`,
    );
    platform = makePlatform({ lightShows });
    await discover();
  };
  const acc = () => platform.accessories.find((a) => a.displayName === 'Pool Light')!;
  const showSwitches = () => acc().services.filter((s) => s.subtype?.startsWith('show-'));
  const showOn = (name: string) =>
    showSwitches()
      .find((s) => s.displayName === name)!
      .getCharacteristic(hb.hap.Characteristic.On);

  it('adds only chosen shows, and only those the light has', async () => {
    await useLight('COLOR_LOGIC_4_0', false, ['Emerald', 'Warm Red']);
    assert.deepEqual(showSwitches().map((s) => s.displayName), ['Emerald']);
  });

  for (const [type, v2, command, id] of [
    ['COLOR_LOGIC_4_0', false, 'SetStandAloneLightShow', '3'],
    ['COLOR_LOGIC_UCL', false, 'SetStandAloneLightShow', '5'],
    ['COLOR_LOGIC_UCL', true, 'SetStandAloneLightShowV2', '5'],
  ] as const) {
    it(`sends Emerald as ${id} to a ${type}${v2 ? ' V2' : ''}`, async () => {
      await useLight(type, v2, ['Emerald']);
      await showOn('Emerald').handleSetRequest(true);
      assert.deepEqual(
        cloud.sent.map((c) => [c.name, c.params.LightID, c.params.PoolID, c.params.Show, c.params.Speed, c.params.Brightness]),
        [[command, '4', '1', id, '4', '4']],
      );
      // The V1 fields are what 1.0.4 sent, which real lights obeyed (#19).
      const fields = Object.keys(cloud.sent[0].params);
      assert.equal(fields.includes('Version'), v2);
      assert.equal(fields.includes('Reserved'), !v2);
      assert.equal(light(), true);
    });
  }

  it('shows which one is playing, and follows changes made at the pool', async () => {
    await useLight('COLOR_LOGIC_4_0', false, ['Emerald', 'USA']);
    assert.equal(showOn('Emerald').value, false);
    cloud.state.lightState = 6;
    await poll();
    assert.equal(showOn('Emerald').value, true);
    await showOn('USA').handleSetRequest(true);
    assert.equal(showOn('Emerald').value, false);
    assert.equal(showOn('USA').value, true);
  });

  it('turns the light off with the switch of the playing show only', async () => {
    await useLight('COLOR_LOGIC_4_0', false, ['Emerald', 'USA']);
    cloud.state.lightState = 6;
    await poll();
    await showOn('USA').handleSetRequest(false);
    assert.equal(cloud.sent.length, 0);
    await showOn('Emerald').handleSetRequest(false);
    assert.deepEqual(cloud.sent.map((c) => [c.name, c.params.IsOn]), [['SetUIEquipmentCmd', '0']]);
    assert.equal(light(), false);
  });

  it('sends a scene as one command', async () => {
    await useLight('COLOR_LOGIC_UCL', true, ['Emerald', 'Mardi Gras']);
    cloud.state.lightState = 6;
    cloud.state.currentShow = 5;
    await poll();
    await Promise.all([
      showOn('Emerald').handleSetRequest(false),
      write('Pool Light', 'Lightbulb', 'On', true),
      write('Pool Light', 'Lightbulb', 'Brightness', 40),
      showOn('Mardi Gras').handleSetRequest(true),
    ]);
    assert.deepEqual(
      cloud.sent.map((c) => [c.name, c.params.Show, c.params.Brightness]),
      [['SetStandAloneLightShowV2', '15', '1']],
    );
  });

  it('puts the real state back when the controller refuses', async () => {
    await useLight('COLOR_LOGIC_4_0', false, ['USA']);
    cloud.setStatus = 5;
    await assert.rejects(showOn('USA').handleSetRequest(true));
    assert.equal(showOn('USA').value, false);
    assert.equal(light(), false);
  });

  it('offers brightness on V2 lights only, keeping the show', async () => {
    await useLight('COLOR_LOGIC_4_0', false, []);
    const { Lightbulb } = hb.hap.Service;
    const { Brightness } = hb.hap.Characteristic;
    assert.equal(acc().getService(Lightbulb)!.testCharacteristic(Brightness), false);

    await useLight('COLOR_LOGIC_UCL', true, []);
    cloud.state.brightness = 2;
    await poll();
    assert.equal(pushed('Pool Light', 'Lightbulb', 'Brightness'), 60);
    await write('Pool Light', 'Lightbulb', 'Brightness', 75);
    assert.deepEqual([cloud.sent[0].params.Show, cloud.sent[0].params.Brightness], ['3', '3']);
    // HomeKit keeps the 75 it sent until the next refresh.
    await poll();
    assert.equal(pushed('Pool Light', 'Lightbulb', 'Brightness'), 80);
  });

  it('removes a switch when its show is no longer chosen', async () => {
    await useLight('COLOR_LOGIC_4_0', false, ['Emerald', 'USA']);
    const cached = platform.accessories as PlatformAccessory<AccessoryContext>[];
    platform = makePlatform({ lightShows: ['USA'] });
    cached.forEach((a) => platform.configureAccessory(a));
    await discover();
    assert.deepEqual(showSwitches().map((s) => s.displayName), ['USA']);
  });

  it('offers every show in the settings screen', () => {
    const schema = JSON.parse(readFileSync('config.schema.json', 'utf8'));
    assert.deepEqual(schema.schema.properties.lightShows.items.enum, ALL_SHOW_NAMES);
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

  it('turns a pump on at its own speed, not full speed', async () => {
    cloud.state.lastSpeed = 45;
    await discover();
    await write('Filter Pump', 'Switch', 'On', true);
    // Already running: a scene that says "on" must not change the speed.
    cloud.state.filterSpeed = 60;
    await poll();
    await write('Filter Pump', 'Switch', 'On', true);
    assert.deepEqual(cloud.sent.map((c) => c.params.IsOn), ['45', '60']);
  });

  it('turns the heater on and off', async () => {
    await discover();
    await write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1);
    await write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0);
    assert.deepEqual(
      cloud.sent.map((c) => [c.name, c.params.HeaterID, c.params.Enabled]),
      [['SetHeaterEnable', '3', 'True'], ['SetHeaterEnable', '3', 'False']],
    );
  });

  for (const reply of ['', '<html>maintenance</html>', '{"ok":true}']) {
    it(`does not claim the heater is off after the reply "${reply}"`, async () => {
      cloud.state.heater = 'yes';
      await discover();
      cloud.setReply = reply;
      await assert.rejects(write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0));
      assert.equal(await read('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState'), 1);
    });
  }

  it('shows an open valve as on', async () => {
    cloud.relayNode = '<ValveActuator systemId="5" valveActuatorState="1"/>';
    await discover();
    assert.equal(pushed('Waterfall', 'Switch', 'On'), true);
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
