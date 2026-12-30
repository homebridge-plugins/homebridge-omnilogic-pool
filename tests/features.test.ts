import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { MSP } from './fake-cloud';
import {
  cloud, discover, hb, idle, logged, names, platform, poll, pushed, read, restart, use, write,
} from './harness';

const sentOn = () => cloud.sent.map((c) => c.params.IsOn);

describe('pump speed slider (#54)', () => {
  const pump = (type = 'FMT_VARIABLE_SPEED_PUMP', limits = [35, 90]) =>
    MSP.replace('</Filter>', `<Filter-Type>${type}</Filter-Type>${
      limits.length ? `<Min-Pump-Speed>${limits[0]}</Min-Pump-Speed><Max-Pump-Speed>${limits[1]}</Max-Pump-Speed>` : ''
    }</Filter>`);
  const start = async (msp = pump()) => {
    cloud.msp = msp;
    cloud.state.lastSpeed = 50;
    use({ pumpSliderEquipmentIds: [2] });
    await discover();
  };
  /** Do something to the slider and let its short wait pass. */
  const act = async (...jobs: (() => Promise<unknown>)[]) => {
    const done = Promise.all(jobs.map((j) => j()));
    await idle(5);
    mock.timers.tick(600);
    await done;
  };
  const speed = (v: number) => () => write('Filter Pump', 'Fan', 'RotationSpeed', v);
  const power = (v: boolean) => () => write('Filter Pump', 'Fan', 'On', v);
  const services = () => platform.accessories.find((a) => a.displayName === 'Filter Pump')!.services.map((s) => s.UUID);

  it('stays a switch until the owner chooses it, keeping the same tile', async () => {
    cloud.msp = pump();
    await discover();
    const id = platform.accessories.find((a) => a.displayName === 'Filter Pump')!.UUID;
    assert.ok(services().includes(hb.hap.Service.Switch.UUID));
    restart({ pumpSliderEquipmentIds: [2] });
    await discover();
    assert.ok(services().includes(hb.hap.Service.Fan.UUID) && !services().includes(hb.hap.Service.Switch.UUID));
    restart();
    await discover();
    assert.ok(!services().includes(hb.hap.Service.Fan.UUID) && services().includes(hb.hap.Service.Switch.UUID));
    assert.equal(platform.accessories.find((a) => a.displayName === 'Filter Pump')!.UUID, id);
  });

  for (const [set, sent] of [[60, '60'], [10, '35'], [100, '90'], [0, '0']] as const) {
    it(`sends ${sent} for ${set} with limits 35-90`, async () => {
      await start();
      await act(speed(set));
      assert.deepEqual(sentOn(), [sent]);
      // HomeKit keeps the value it sent until the next refresh.
      await poll();
      if (set) assert.equal(pushed('Filter Pump', 'Fan', 'RotationSpeed'), Number(sent));
    });
  }

  it('turns on at its own speed', async () => {
    await start();
    await act(power(true));
    assert.deepEqual(sentOn(), ['50']);
  });

  it('sends a drag as at most two commands, ending on the last value', async () => {
    await start();
    const done: Promise<unknown>[] = [power(true)()];
    for (let v = 41; v <= 50; v++) {
      done.push(speed(v + 10)());
      await idle(3);
      mock.timers.tick(100);
      await idle(3);
    }
    mock.timers.tick(600);
    await Promise.all(done);
    assert.ok(sentOn().length <= 2, sentOn().join());
    assert.equal(sentOn().at(-1), '60');
  });

  it('sends off at once and drops the speed that was waiting', async () => {
    await start();
    const waiting = speed(70)();
    await idle(3);
    await power(false)();
    assert.deepEqual(sentOn(), ['0']);
    mock.timers.tick(600);
    await waiting;
    assert.deepEqual(sentOn(), ['0']);
    assert.equal(await read('Filter Pump', 'Fan', 'On'), false);
  });

  it('leaves the speed alone while priming, and forgets priming speed', async () => {
    await start();
    Object.assign(cloud.state, { filterSpeed: 90 });
    cloud.filterState = 2;
    await poll();
    assert.equal(pushed('Filter Pump', 'Fan', 'RotationSpeed'), 50);
    await assert.rejects(speed(40)());
    await power(false)();
    assert.deepEqual(sentOn(), ['0']);
  });

  it('keeps a running heater above its slowest speed', async () => {
    const heater = '<Heater><System-Id>3</System-Id><Operation><Heater-Equipment><Min-Speed-For-Operation>55</Min-Speed-For-Operation></Heater-Equipment></Operation>';
    cloud.state.heater = 'yes';
    await start(pump().replace('<Heater><System-Id>3</System-Id>', heater));
    await act(speed(40));
    cloud.state.heater = 'no';
    await poll();
    await act(speed(40));
    assert.deepEqual(sentOn(), ['55', '40']);
    assert.equal(logged('slowest your heater can run at').length, 1);
  });

  it('says once when no slowest speed for the heater is known', async () => {
    await start();
    assert.equal(logged("doesn't say how fast").length, 1);
  });

  for (const [why, msp] of [
    ['variable speed', pump('FMT_SINGLE_SPEED')],
    ['usable speed limits', pump('FMT_VARIABLE_SPEED_PUMP', [])],
    ['may control a flame', pump().replace('<Name>Filter Pump</Name>', '<Name>Fire Pump</Name>')],
  ]) {
    it(`stays a switch and says so without: ${why}`, async () => {
      await start(msp);
      assert.equal(logged(why).length, 1);
      const a = platform.accessories.find((x) => x.context.equipmentId === 2);
      assert.ok(!a?.getService(hb.hap.Service.Fan));
    });
  }
});

describe('air temperature (#56)', () => {
  const withSensor = MSP.replace('<Body-of-water>',
    '<Sensor><System-Id>16</System-Id><Name>AirSensor</Name><Type>SENSOR_AIR_TEMP</Type></Sensor><Body-of-water>');
  const get = () => read('Air Temperature', 'TemperatureSensor', 'CurrentTemperature');
  const start = async (config = {}) => {
    cloud.msp = withSensor;
    use({ showAirTemperature: true, ...config });
    await discover();
  };

  it('shows 77F as 25C', async () => {
    await start();
    assert.equal(await get(), 25);
  });

  for (const bad of ['-1', '255', '65535', '', '-60']) {
    it(`never shows "${bad}" as a temperature`, async () => {
      cloud.airTemp = bad;
      await start();
      await assert.rejects(get());
    });
  }

  it('stops showing the last value when the sensor breaks, then recovers', async () => {
    await start();
    cloud.airTemp = '255';
    await poll();
    await assert.rejects(get());
    cloud.airTemp = '50';
    await poll();
    assert.equal(await get(), 10);
  });

  it('is off by default, needs a sensor and can be hidden', async () => {
    cloud.msp = withSensor;
    await discover();
    assert.ok(!names().includes('Air Temperature'));
    await start({ hideEquipmentIds: [16] });
    assert.ok(!names().includes('Air Temperature'));
    cloud.msp = MSP;
    use({ showAirTemperature: true });
    await discover();
    assert.ok(!names().includes('Air Temperature'));
    assert.equal(names().length, 6);
  });
});

describe('service mode (#43)', () => {
  for (const state of ['2', '3', '4']) {
    it(`only sends "off" in state ${state}, then recovers`, async () => {
      cloud.backyardState = state;
      await discover();
      await assert.rejects(write('Waterfall', 'Switch', 'On', true));
      await assert.rejects(write('Filter Pump', 'Switch', 'On', true));
      await assert.rejects(write('Pool Light', 'Lightbulb', 'On', true));
      await assert.rejects(write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1));
      await assert.rejects(write('Pool Heater', 'Thermostat', 'TargetTemperature', 30));
      assert.equal(cloud.sent.length, 0);
      assert.ok(logged('in service or configuration mode').length >= 5);
      await write('Waterfall', 'Switch', 'On', false);
      await write('Pool Light', 'Lightbulb', 'On', false);
      await write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0);
      assert.equal(cloud.sent.length, 3);
      cloud.backyardState = '1';
      await poll();
      await write('Waterfall', 'Switch', 'On', true);
      assert.equal(cloud.sent.length, 4);
    });
  }
  for (const state of ['', '9']) {
    it(`does not block anything when the state is "${state}"`, async () => {
      cloud.backyardState = state;
      await discover();
      assert.equal(logged("can't tell when it is in service mode").length, 0);
      await poll();
      await write('Waterfall', 'Switch', 'On', true);
      assert.equal(cloud.sent.length, 1);
      assert.equal(logged("can't tell when it is in service mode").length, 1);
    });
  }
});
