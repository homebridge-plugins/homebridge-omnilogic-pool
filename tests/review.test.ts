import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { MSP } from './fake-cloud';
import {
  cloud, discover, forgetSession, freshHomebridge, hb, idle, launch, logged, names, platform, poll, read,
  restart, use, write,
} from './harness';

// One test for each problem an independent review found before 1.2.0.

const MIN = 60_000;
const pass = async (ms: number, step = 1000) => {
  for (let left = ms; left > 0; left -= step) {
    mock.timers.tick(Math.min(step, left));
    await idle(12);
  }
};
const heat = (v: number) => write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', v);
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', () => 'failed');
const tile = (name: string) => platform.accessories.find((a) => a.displayName === name)!;

describe('found in review', () => {
  it('a light works again after a command was dropped', async () => {
    await discover();
    cloud.delay = (n) => (n.startsWith('Set') ? MIN : 0);
    const on = outcome(write('Pool Light', 'Lightbulb', 'On', true));
    await idle(5);
    mock.timers.setTime(Date.now() + 20);
    const off = outcome(write('Pool Light', 'Lightbulb', 'On', false));
    // Late by more than the gap between the two taps.
    mock.timers.setTime(Date.now() + 9000);
    mock.timers.tick(1);
    await pass(3000);
    assert.deepEqual([await on, await off], ['failed', 'failed']);
    cloud.delay = () => 0;
    const before = cloud.sent.length;
    await write('Pool Light', 'Lightbulb', 'On', false);
    assert.equal(cloud.sent.length, before + 1);
  });

  it('service mode holds after a restart and when data is old', async () => {
    await discover();
    cloud.backyardState = '2';
    restart();
    await assert.rejects(heat(1));
    await assert.rejects(write('Pool Light', 'Lightbulb', 'On', true));
    await discover();
    mock.timers.setTime(Date.now() + 121_000);
    await assert.rejects(heat(1));
    await assert.rejects(write('Waterfall', 'Switch', 'On', true));
    assert.equal(cloud.sent.length, 0);
  });

  it('a lower maximum counts from the first moment', async () => {
    await discover();
    restart({ maxPoolTemperature: 85 });
    await poll().catch(() => undefined);
    await assert.rejects(write('Pool Heater', 'Thermostat', 'TargetTemperature', 40));
    await assert.rejects(heat(1));
    assert.equal(cloud.sent.length, 0);
  });

  for (const status of [400, 403, 423]) {
    it(`a login refused with ${status} is also tried rarely`, async () => {
      cloud.loginStatus = status;
      await launch();
      await pass(60 * MIN, 5000);
      assert.ok(cloud.passwordLogins <= 4, `${cloud.passwordLogins}`);
      const before = cloud.passwordLogins;
      for (let i = 0; i < 5; i++) {
        restart();
        await launch();
      }
      assert.equal(cloud.passwordLogins, before);
    });
  }

  it('a session that is refused again and again does not repeat the login', async () => {
    await launch();
    cloud.validToken = 'never';
    const real = cloud.answerSignIn.bind(cloud);
    cloud.answerSignIn = async (c) => {
      const r = await real(c);
      cloud.token = 'stale';
      return { ...r, data: { ...r.data, token: 'stale' } };
    };
    for (let i = 0; i < 10; i++) await outcome(write('Waterfall', 'Switch', 'On', false));
    await pass(60 * MIN, 5000);
    assert.ok(cloud.passwordLogins <= 6, `${cloud.passwordLogins}`);
  });

  it('a heater missing from the status is not shown as off', async () => {
    const telemetry = cloud.telemetry.bind(cloud);
    cloud.telemetry = () => telemetry().replace(/<VirtualHeater[^>]*>/, '');
    await discover();
    await assert.rejects(read('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState'));
    await assert.rejects(read('Pool Heater', 'Thermostat', 'TargetTemperature'));
    await heat(0);
    assert.equal(await read('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState'), 0);
  });

  it('a pool without its ID changes nothing', async () => {
    await discover();
    const before = platform.accessories.map((a) => a.UUID);
    cloud.msp = MSP.replace('<Body-of-water><System-Id>1</System-Id>', '<Body-of-water>');
    restart();
    await assert.rejects(discover(), /incomplete description/);
    assert.deepEqual(platform.accessories.map((a) => a.UUID), before);
  });

  it('a reply without limits or types keeps the earlier ones', async () => {
    const config = { pumpSliderEquipmentIds: [2] };
    cloud.msp = MSP
      .replace('</Filter>', '<Filter-Type>FMT_VARIABLE_SPEED_PUMP</Filter-Type><Min-Pump-Speed>35</Min-Pump-Speed><Max-Pump-Speed>90</Max-Pump-Speed></Filter>')
      .replace('<System-Id>3</System-Id>', '<System-Id>3</System-Id><Min-Settable-Water-Temp>60</Min-Settable-Water-Temp><Max-Settable-Water-Temp>85</Max-Settable-Water-Temp>');
    use(config);
    await discover();
    cloud.msp = MSP;
    for (let i = 0; i < 2; i++) {
      restart(config);
      await discover();
    }
    assert.ok(tile('Filter Pump').getService(hb.hap.Service.Fan));
    assert.deepEqual([tile('Filter Pump').context.min, tile('Filter Pump').context.max], [35, 90]);
    assert.deepEqual([tile('Pool Heater').context.min, tile('Pool Heater').context.max], [60, 85]);
  });

  it('"off" works soon after the internet returns', async () => {
    await discover();
    restart();
    forgetSession();
    cloud.loginError = 'ENOTFOUND';
    await launch();
    await pass(11 * MIN, 5000);
    cloud.loginError = null;
    await pass(10_000);
    await heat(0);
    assert.equal(cloud.sent.length, 1);
  });

  it('but taps never cut short a wait Hayward asked for', async () => {
    await discover();
    restart();
    forgetSession();
    cloud.loginStatus = 429;
    cloud.retryAfter = '600';
    await launch();
    const before = cloud.passwordLogins;
    await pass(MIN, 5000);
    await outcome(heat(0));
    assert.equal(cloud.passwordLogins, before);
  });

  it('heater "off" does not wait behind a slow command, and stays last', async () => {
    await discover();
    cloud.delay = (n) => (n === 'SetUIHeaterCmd' ? MIN : 0);
    const slow = outcome(write('Pool Heater', 'Thermostat', 'TargetTemperature', 30));
    await idle(5);
    const on = outcome(heat(1));
    await pass(500, 100);
    const off = outcome(heat(0));
    await pass(2100, 100);
    assert.equal(await off, 'ok');
    assert.deepEqual(cloud.sent.map((c) => c.params.Enabled ?? 'temp'), ['temp', 'False']);
    await pass(10_000);
    assert.equal(await on, 'failed');
    assert.equal(await slow, 'failed');
    assert.equal(cloud.sent.length, 2);
  });

  it('"off" follows an "on" that is on its way', async () => {
    use({ maxPoolTemperature: 85 });
    cloud.state.setpoint = 95;
    await discover();
    cloud.delay = (n) => (n === 'SetUIHeaterCmd' ? 3000 : 0);
    const on = outcome(heat(1)); // Lowers the temperature first, then turns on.
    await idle(5);
    const off = outcome(heat(0));
    await pass(9000, 100);
    assert.deepEqual([await on, await off], ['failed', 'ok']);
    assert.deepEqual(cloud.sent.map((c) => c.params.Enabled ?? 'temp'), ['temp', 'False']);
  });

  it('hiding an ID leaves the same ID on another pool alone', async () => {
    await discover();
    for (const a of platform.accessories) {
      a.context.mspSystemId = 77;
      a.UUID = hb.hap.uuid.generate(`old ${a.UUID}`);
    }
    restart({ username: 'new@example.com', hideEquipmentIds: [3] });
    await discover();
    assert.equal(names().filter((n) => n === 'Pool Heater').length, 1);
    assert.equal(tile('Pool Heater').context.mspSystemId, 77);
    assert.equal(logged('belongs to another pool').length, 6);
  });

  it('the slider knows about a heater turned on a moment ago', async () => {
    cloud.msp = MSP
      .replace('</Filter>', '<Filter-Type>FMT_VARIABLE_SPEED_PUMP</Filter-Type><Min-Pump-Speed>35</Min-Pump-Speed><Max-Pump-Speed>90</Max-Pump-Speed></Filter>')
      .replace('<System-Id>3</System-Id>', '<System-Id>3</System-Id><Min-Speed-For-Operation>55</Min-Speed-For-Operation>');
    use({ pumpSliderEquipmentIds: [2] });
    await discover();
    await heat(1);
    const drag = write('Filter Pump', 'Fan', 'RotationSpeed', 40);
    await idle(5);
    mock.timers.tick(600);
    await drag;
    assert.equal(cloud.sent.at(-1)!.params.IsOn, '55');
  });

  it('sends nothing after Homebridge shuts down', async () => {
    cloud.delay = () => 500;
    hb.emit('didFinishLaunching' as any);
    await idle(5);
    freshHomebridge();
    await pass(3000, 100);
    const before = cloud.reads.length;
    await pass(3 * MIN, 5000);
    assert.equal(cloud.reads.length, before);
  });
});
