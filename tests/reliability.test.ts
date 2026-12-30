import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';

import { OmniLogicApi } from '../src/omnilogic-api';
import { deadlineIn } from '../src/settings';
import { distinctNames } from '../src/names';
import { MSP, status } from './fake-cloud';
import {
  cloud, discover, forgetSession, freshHomebridge, hb, idle, launch, logged, names,
  platform, poll, pushed, read, restart, settle, storage, use, write,
} from './harness';

/** Let `ms` pass a step at a time, finishing the work each step starts. */
const pass = async (ms: number, step = 1000) => {
  for (let left = ms; left > 0; left -= step) {
    mock.timers.tick(Math.min(step, left));
    await idle(12);
  }
};
const MIN = 60_000;
const uuids = () => platform.accessories.map((a) => a.UUID).sort();
const tiles: [string, string, string, number | boolean][] = [
  ['Pool Light', 'Lightbulb', 'On', true],
  ['Filter Pump', 'Switch', 'On', true],
  ['Waterfall', 'Switch', 'On', true],
  ['Chlorinator', 'Switch', 'On', true],
  ['Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1],
  ['Pool Heater', 'Thermostat', 'TargetTemperature', 30],
];

describe('tiles before discovery finishes (#39)', () => {
  for (const [why, config, setup] of [
    ['Hayward is down', {}, () => (cloud.loginError = 'ENOTFOUND')],
    ['the password is empty', { password: '' }, () => undefined],
  ] as const) {
    it(`rejects every tap when ${why}`, async () => {
      await discover();
      const saved = cloud.sent.length;
      setup();
      (platform.api as any).session.token = null;
      restart(config);
      forgetSession();
      await launch();
      for (const [n, s, c, v] of tiles) await assert.rejects(write(n, s, c, v), `${n} ${c}`);
      assert.equal(cloud.sent.length, saved);
    });
  }

  it('sends "off" as soon as sign-in works, but not "on"', async () => {
    await discover();
    restart();
    await write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0);
    await write('Filter Pump', 'Switch', 'On', false);
    assert.deepEqual(cloud.sent.map((c) => c.params.Enabled ?? c.params.IsOn), ['False', '0']);
    await assert.rejects(write('Filter Pump', 'Switch', 'On', true));
    assert.equal(logged('has not heard from the controller yet').length, 1);
    assert.equal(cloud.sent.length, 2);
  });

  it('will not heat before checking a tile from an older version', async () => {
    await discover();
    platform.accessories.forEach((a) => delete a.context.checked);
    restart();
    await assert.rejects(write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1));
    await assert.rejects(write('Waterfall', 'Switch', 'On', true));
    await write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0);
    assert.equal(cloud.sent.length, 1);
  });

  it('will not heat to an unknown setpoint when the owner set a maximum', async () => {
    cloud.telemetryDown = true;
    use({ maxPoolTemperature: 88 });
    await discover();
    await assert.rejects(write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1));
    assert.equal(cloud.sent.length, 0);
  });

  it('updates a restored light without doubling anything', async () => {
    const withType = (t: string) =>
      MSP.replace('<Name>Pool Light</Name>', `<Name>Pool Light</Name><Type>${t}</Type>`);
    cloud.msp = withType('COLOR_LOGIC_4_0');
    use({ lightShows: ['Emerald'] });
    await discover();
    cloud.msp = withType('COLOR_LOGIC_UCL');
    restart({ lightShows: ['Emerald'] });
    await discover();
    const shows = platform.accessories
      .find((a) => a.displayName === 'Pool Light')!
      .services.filter((s) => s.subtype?.startsWith('show-'));
    assert.deepEqual(shows.map((s) => s.subtype), ['show-5']);
    await shows[0].getCharacteristic(hb.hap.Characteristic.On).handleSetRequest(true);
    assert.deepEqual(cloud.sent.map((c) => c.params.Show), ['5']);
  });
});

describe('No Response when data is old (#40)', () => {
  it('shows the last state for 120 seconds, then nothing, then recovers', async () => {
    cloud.state.relay = 1;
    await discover();
    cloud.telemetryDown = true;
    mock.timers.setTime(Date.now() + 119_000);
    assert.equal(await read('Waterfall', 'Switch', 'On'), true);
    mock.timers.setTime(Date.now() + 2_000);
    for (const [n, s, c] of tiles) await assert.rejects(read(n, s, c), `${n} ${c}`);
    cloud.telemetryDown = false;
    await poll();
    assert.equal(await read('Waterfall', 'Switch', 'On'), true);
  });

  it('allows three polls when that is longer', async () => {
    use({ pollIntervalSeconds: 100 });
    await discover();
    mock.timers.setTime(Date.now() + 299_000);
    await read('Waterfall', 'Switch', 'On');
    mock.timers.setTime(Date.now() + 2_000);
    await assert.rejects(read('Waterfall', 'Switch', 'On'));
  });

  it('never invents a value when the first update fails', async () => {
    cloud.telemetryDown = true;
    await discover();
    for (const [n, s, c] of [...tiles, ['Pool Heater', 'Thermostat', 'CurrentTemperature'] as const]) {
      await assert.rejects(read(n, s, c), `${n} ${c}`);
    }
  });

  it('does not invent a setpoint the controller left out', async () => {
    cloud.state.setpoint = '' as any;
    await discover();
    await assert.rejects(read('Pool Heater', 'Thermostat', 'TargetTemperature'));
    assert.equal(await read('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState'), 0);
  });

  it('keeps equipment that never reports a status usable', async () => {
    cloud.relayNode = '<Other systemId="77"/>';
    await discover();
    await write('Waterfall', 'Switch', 'On', true);
    await poll();
    assert.equal(await read('Waterfall', 'Switch', 'On'), true);
    assert.equal(logged("doesn't report the state of Waterfall").length, 1);
  });

  it('records that a full accessory request shows a default, even for something on', async () => {
    cloud.state.relay = 1;
    await discover();
    assert.equal(pushed('Waterfall', 'Switch', 'On'), true);
    cloud.telemetryDown = true;
    mock.timers.setTime(Date.now() + 200_000);
    const acc = (platform.accessories.find((a) => a.displayName === 'Waterfall') as any)._associatedHAPAccessory;
    let iid = 1;
    acc._assignIDs({ getAID: () => 2, getIID: () => ++iid });
    const json = JSON.stringify(await acc.toHAP({}, true));
    assert.match(json, /"value":(false|0)/);
  });
});

describe('sign-in (#41)', () => {
  it('sends a refused password at most 4 times in the first hour', async () => {
    cloud.loginStatus = 401;
    await launch();
    await pass(60 * MIN, 5000);
    assert.ok(cloud.passwordLogins >= 2 && cloud.passwordLogins <= 4, `${cloud.passwordLogins}`);
    assert.ok(logged('Hayward rejected the login').length >= 1);
  });

  it('remembers across restarts, but tries a changed password at once', async () => {
    cloud.loginStatus = 401;
    for (let i = 0; i < 10; i++) {
      freshHomebridge();
      use();
      await launch();
      await pass(MIN, 5000);
      hb.signalShutdown();
    }
    assert.ok(cloud.passwordLogins <= 3, `${cloud.passwordLogins}`);
    const before = cloud.passwordLogins;
    const saved = readFileSync(path.join(storage, 'persist', 'omnilogic-signin.json'), 'utf8');
    assert.doesNotMatch(saved, /pw|me@example/);
    cloud.loginStatus = 200;
    freshHomebridge();
    use({ password: 'fixed' });
    await launch();
    assert.equal(cloud.passwordLogins, before + 1);
    assert.equal(platform.accessories.length, 6);
    assert.ok(!readdirSync(path.join(storage, 'persist')).includes('omnilogic-signin.json'));
  });

  it('recovers from one stray 401 within 6 minutes', async () => {
    cloud.loginStatus = 401;
    await launch();
    cloud.loginStatus = 200;
    await pass(6 * MIN, 5000);
    assert.equal(platform.accessories.length, 6);
  });

  it('signs in once when eight requests are refused together', async () => {
    await discover();
    cloud.validToken = 'new';
    cloud.refreshStatus = 200;
    await Promise.all(Array.from({ length: 8 }, () => (platform.api as any).getTelemetry(9)));
    assert.equal(cloud.refreshes, 1);
    assert.equal(cloud.passwordLogins, 1);
  });

  it('signs in again after a refusal inside a normal reply, once per 10 minutes', async () => {
    await discover();
    const refusal = { status: 200, data: status(1, "You don't have permission") };
    cloud.refreshStatus = 200;
    cloud.faults = [refusal];
    await poll();
    assert.equal(cloud.refreshes, 1);
    cloud.faults = [refusal];
    await assert.rejects(poll());
    assert.equal(cloud.refreshes, 1);
  });

  it('renews a day-old session without the password', async () => {
    await discover();
    await settle(); // let it save the session
    mock.timers.setTime(Date.now() + 24 * 60 * MIN);
    cloud.refreshStatus = 200;
    restart();
    await discover();
    assert.deepEqual([cloud.refreshes, cloud.passwordLogins], [1, 1]);
  });

  it('waits as long as Hayward asks', async () => {
    cloud.loginStatus = 429;
    cloud.retryAfter = '120';
    await launch();
    await pass(115_000, 5000);
    assert.equal(cloud.passwordLogins, 1);
    cloud.loginStatus = 200;
    cloud.retryAfter = null;
    await pass(10_000);
    assert.equal(platform.accessories.length, 6);
  });

  it('waits as long as Hayward asks before the next status, even after a tap', async () => {
    await launch();
    const asked = () => cloud.reads.filter((r) => r === 'GetTelemetryData').length;
    cloud.retryAfter = '600';
    cloud.faults = [{ status: 429, data: '' }];
    await pass(30_000);
    cloud.retryAfter = null;
    const before = asked();
    await pass(5 * MIN);
    await write('Waterfall', 'Switch', 'On', true);
    await pass(4 * MIN);
    assert.equal(asked(), before);
    await pass(2 * MIN);
    assert.ok(asked() > before);
  });

  it('keeps to a wait that arrives while a tap is waiting for its status', async () => {
    await launch();
    const asked = () => cloud.reads.filter((r) => r === 'GetTelemetryData').length;
    await pass(20_000);
    cloud.delay = (n) => (n === 'GetTelemetryData' ? 5000 : 0);
    const before = asked();
    const answer = cloud.answer.bind(cloud);
    let refused = 0;
    cloud.answer = async (config) => {
      const reply = await answer(config);
      return config.data.includes('GetTelemetryData') && !refused++ ? { ...reply, status: 429, data: '' } : reply;
    };
    cloud.retryAfter = '600';
    while (cloud.inFlight === 0) await pass(1000, 1000);
    await pass(1000, 1000);
    await write('Waterfall', 'Switch', 'On', true);
    await pass(MIN, 1000);
    assert.equal(asked() - before, 1);
  });

  it('reads the status again right after a tap that works, once sign-in is back', async () => {
    await launch();
    forgetSession();
    cloud.validToken = 'new';
    cloud.loginStatus = 503;
    cloud.refreshStatus = 503;
    await pass(20 * MIN, 5000);
    cloud.loginStatus = 200;
    cloud.refreshStatus = 200;
    cloud.token = 'new';
    const asked = () => cloud.reads.filter((r) => r === 'GetTelemetryData').length;
    let before = asked();
    for (let i = 0; i < 60; i++) {
      before = asked();
      try {
        await write('Waterfall', 'Switch', 'On', true);
        break;
      } catch {
        await pass(5000, 5000);
      }
    }
    assert.equal(cloud.sent.length, 1);
    await pass(10_000, 1000);
    assert.ok(asked() > before);
  });

  it('asks less and less often while Hayward is down, and at least every 5 minutes', async () => {
    await launch();
    const times: number[] = [];
    const handle = cloud.handle.bind(cloud);
    cloud.handle = (xml, headers) => {
      if (!xml.includes('GetTelemetryData')) return handle(xml, headers);
      times.push(Date.now());
      return { status: 503, data: '' };
    };
    await pass(40 * MIN, 5000);
    const gaps = times.slice(1).map((t, i) => Math.round((t - times[i]) / 1000));
    assert.ok(gaps[0] <= 60 && gaps.every((g, i) => i === 0 || g >= gaps[i - 1] - 30), gaps.join());
    assert.ok(Math.max(...gaps) >= 270 && Math.max(...gaps) <= 330, gaps.join());
  });

  it('only backs off for network trouble', async () => {
    cloud.loginError = 'ENOTFOUND';
    await launch();
    await pass(30 * MIN, 5000);
    assert.ok(cloud.passwordLogins <= 14, `${cloud.passwordLogins}`);
    cloud.loginError = null;
    await pass(5 * MIN + 5000, 5000);
    assert.equal(platform.accessories.length, 6);
  });
});

describe('time limits (#42)', () => {
  const tap = (n = 'Waterfall') =>
    write(n, 'Switch', 'On', true).then(() => 'ok', () => 'failed');

  it('gives up on a silent cloud in 8 seconds, sends once, then checks', async () => {
    await discover();
    cloud.delay = (n) => (n.startsWith('Set') ? 60_000 : 0);
    const reads = cloud.reads.length;
    let result: string | undefined;
    void tap().then((r) => (result = r));
    await pass(7_900, 100);
    assert.equal(result, undefined);
    await pass(200, 100);
    assert.equal(result, 'failed');
    assert.equal(cloud.sent.length, 1);
    await pass(10_000);
    assert.ok(cloud.reads.length > reads);
    assert.equal(cloud.sent.length, 1);
  });

  it('never sends a command that waited too long', async () => {
    await discover();
    cloud.delay = (n) => (n.startsWith('Set') ? 60_000 : 0);
    const both = Promise.all([tap(), write('Waterfall', 'Switch', 'On', true).then(() => 'ok', () => 'failed')]);
    await pass(9_000);
    assert.deepEqual(await both, ['failed', 'failed']);
    assert.equal(cloud.sent.length, 1);
  });

  it('cuts off a reply that trickles in', async () => {
    mock.timers.reset();
    let closed = false;
    const server = createServer((_req, res) => {
      const drip = setInterval(() => res.write(' '), 50);
      res.on('close', () => {
        closed = true;
        clearInterval(drip);
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const api = new OmniLogicApi('a', 'b', { debug() {}, info() {}, warn() {}, error() {} } as any);
    const inner = api as any;
    inner.session.getToken = async () => 't';
    inner.data.defaults.baseURL = `http://127.0.0.1:${port}/`;
    inner.data.defaults.proxy = false;
    const start = performance.now();
    await assert.rejects(api.setEquipmentState(9, 1, 5, 1, deadlineIn(400)));
    assert.ok(performance.now() - start < 3000);
    await new Promise((done) => setTimeout(done, 100));
    assert.ok(closed);
    server.close();
  });

  it('leaves freeze protection alone: off is sent once and the tile goes back', async () => {
    cloud.state.filterSpeed = 50;
    await launch();
    await write('Filter Pump', 'Switch', 'On', false);
    await pass(10 * MIN, 5000);
    assert.deepEqual(cloud.sent.map((c) => c.params.IsOn), ['0']);
    assert.equal(pushed('Filter Pump', 'Switch', 'On'), true);
    assert.equal(logged('Filter Pump: the controller accepted your last change').length, 1);
  });

  it('says when a change did not last', async () => {
    await discover();
    await write('Waterfall', 'Switch', 'On', true);
    mock.timers.setTime(Date.now() + 31_000);
    await poll();
    assert.equal(pushed('Waterfall', 'Switch', 'On'), false);
    assert.equal(logged('Waterfall: the controller accepted your last change').length, 1);
  });

  it('never runs two status checks at once', async () => {
    use({ pollIntervalSeconds: 15 });
    await launch();
    cloud.mostInFlight = 0;
    cloud.delay = () => 19_000;
    await pass(2 * MIN);
    assert.equal(cloud.mostInFlight, 1);
  });

  for (const pollIntervalSeconds of [0, -5, 'abc', 1]) {
    it(`checks at a safe rate when set to ${pollIntervalSeconds}`, async () => {
      use({ pollIntervalSeconds });
      await launch();
      const before = cloud.reads.length;
      await pass(MIN);
      const count = cloud.reads.length - before;
      assert.ok(count >= 1 && count <= 5, `${count}`);
      assert.equal(logged("isn't possible").length, 1);
    });
  }

  it('asks less often while Hayward is failing', async () => {
    use({ pollIntervalSeconds: 15 });
    await launch();
    cloud.telemetryDown = true;
    const before = cloud.reads.length;
    await pass(20 * MIN, 5000);
    const count = cloud.reads.length - before;
    assert.ok(count >= 5 && count <= 12, `${count}`);
  });

  it('runs a 12-tile scene at 3 seconds a command', async () => {
    const extra = Array.from({ length: 11 }, (_, i) =>
      `<Relay><System-Id>${30 + i}</System-Id><Name>Relay ${i}</Name></Relay>`).join('');
    cloud.msp = MSP.replace('<Relay>', `${extra}<Relay>`);
    await discover();
    cloud.delay = (n) => (n.startsWith('Set') ? 3000 : 0);
    const all = Promise.all(names().filter((n) => /^Relay|Waterfall/.test(n)).map((n) => tap(n)));
    await pass(9_000);
    assert.deepEqual(await all, Array(12).fill('ok'));
  });
});

describe('tiles are never removed by an odd reply (#38)', () => {
  const without = (block: RegExp) => MSP.replace(block, '');

  it('keeps missing equipment, with No Response', async () => {
    await discover();
    const before = uuids();
    cloud.msp = without(/<Heater>.*?<\/Heater>/s);
    for (let i = 0; i < 5; i++) {
      restart();
      await discover();
    }
    assert.deepEqual(uuids(), before);
    assert.ok(logged('no longer lists "Pool Heater"').length >= 1);
  });

  it('removes a tile the owner hides, listed or not', async () => {
    await discover();
    cloud.msp = without(/<Relay>.*?<\/Relay>/s);
    restart({ hideEquipmentIds: [5, 3] });
    await discover();
    assert.ok(!names().includes('Waterfall') && !names().includes('Pool Heater'));
    assert.equal(platform.accessories.length, 4);
  });

  it('removes tiles whose type is switched off', async () => {
    await discover();
    cloud.msp = without(/<Heater>.*?<\/Heater>/s);
    restart({ exposeHeaters: false });
    await discover();
    assert.ok(!names().includes('Pool Heater'));
  });

  it('replaces a tile when the equipment comes back as another type', async () => {
    await discover();
    cloud.msp = MSP.replace(/<Relay>(.*?)<\/Relay>/s, '<Pump>$1</Pump>');
    restart();
    await discover();
    assert.equal(names().filter((n) => n.startsWith('Waterfall')).length, 1);
  });

  it('keeps shows and brightness when a reply leaves out the model', async () => {
    cloud.msp = MSP.replace('<Name>Pool Light</Name>',
      '<Name>Pool Light</Name><Type>COLOR_LOGIC_UCL</Type><V2-Active>yes</V2-Active>');
    use({ lightShows: ['Emerald'] });
    await discover();
    cloud.msp = MSP;
    restart({ lightShows: ['Emerald'] });
    await discover();
    const acc = platform.accessories.find((a) => a.displayName === 'Pool Light')!;
    assert.ok(acc.services.some((s) => s.subtype === 'show-5'));
    assert.ok(acc.getService(hb.hap.Service.Lightbulb)!.testCharacteristic(hb.hap.Characteristic.Brightness));
  });

  it('stays on the same pool when the order changes', async () => {
    await discover();
    const before = uuids();
    cloud.sites = [12, 9];
    restart();
    await discover();
    assert.deepEqual(uuids(), before);
    const [line] = logged('this account has 2 pools');
    assert.doesNotMatch(line, /\b(9|12)\b/);
  });

  it('refuses another pool at first', async () => {
    await discover();
    cloud.sites = [12];
    restart();
    for (let i = 0; i < 3; i++) await assert.rejects(discover(), /different pool/);
    assert.equal(platform.accessories.length, 6);
  });

  it('gives tiles the same identity as every version since 1.0', async () => {
    await discover();
    const id = (s: string) => hb.hap.uuid.generate(`omnilogic:9:1:${s}`);
    assert.deepEqual(
      uuids(),
      ['3:heater', '4:light', '2:filter', '5:relay', '6:chlorinator', '1:temperature'].map(id).sort(),
    );
  });

  it('restores tiles saved by older versions unchanged', async () => {
    await discover();
    const before = [uuids(), names()];
    for (const a of platform.accessories) {
      for (const k of ['equipmentName', 'checked', 'account'] as const) delete a.context[k];
    }
    restart();
    await discover();
    assert.deepEqual([uuids(), names()], before);
  });
});

describe('distinct names (#49)', () => {
  const n = (name: string, bowName: string, fixed = false) => ({ name, bowName, fixed });
  it('changes only names that collide', () => {
    assert.deepEqual(
      distinctNames([n('Light', 'Pool'), n('Light', 'Spa'), n('Jets', 'Spa'), n('Pool Heater', 'Pool'), n('Pool Heater', 'Pool')]),
      ['Pool Light', 'Spa Light', 'Jets', 'Pool Heater', 'Pool Heater 2'],
    );
  });
  it('leaves a unique name alone when another one becomes the same', () => {
    assert.deepEqual(
      distinctNames([n('Light', 'Pool'), n('Light', 'Spa'), n('Pool Light', 'Pool')]),
      ['Pool Light 2', 'Spa Light', 'Pool Light'],
    );
  });
  it('never changes a tile someone already has', () => {
    assert.deepEqual(distinctNames([n('Light', 'Pool', true), n('Light', 'Spa')]), ['Light', 'Spa Light']);
    assert.deepEqual(distinctNames([n('Light', 'Pool', true), n('Light', 'Spa', true)]), ['Light', 'Light']);
  });
  it('calls an unnamed filter "Pool Pump"', async () => {
    cloud.msp = MSP.replace('<Name>Filter Pump</Name>', '');
    await discover();
    assert.ok(names().includes('Pool Pump'));
  });
});

describe('an "off" whose answer is lost', () => {
  // Both the same as in the version before the home network was added.
  for (const [says, relay] of [['off', 0], ['on', 1]] as const) {
    it(`shows what Hayward reports (${says}), not the "on" from before`, async () => {
      await discover();
      await write('Waterfall', 'Switch', 'On', true);
      cloud.state.relay = relay;
      await poll();
      const { defaults } = (platform.api as any).data;
      const { adapter } = defaults;
      defaults.adapter = async (config: any) => {
        if (/<Name>Set/.test(config.data)) throw Object.assign(new Error('x'), { code: 'ECONNRESET', config });
        return adapter(config);
      };
      await assert.rejects(write('Waterfall', 'Switch', 'On', false));
      assert.equal(await read('Waterfall', 'Switch', 'On'), relay === 1);
      assert.equal(pushed('Waterfall', 'Switch', 'On'), relay === 1);
      await poll();
      assert.equal(await read('Waterfall', 'Switch', 'On'), relay === 1);
    });
  }
});
