// Each test is a way that timers, alerts or lights went wrong in a review.
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { MSP, status } from './fake-cloud';
import {
  characteristic, clearLogs, cloud, discover, forgetSession, hb, idle, launch, logged, logs, names, platform, poll, pushed, read, restart, use, write,
} from './harness';

const MIN = 60_000;
const wait = async (ms: number, step = 30_000) => {
  for (let left = ms; left > 0; left -= step) {
    mock.timers.tick(Math.min(left, step));
    await idle(12);
  }
};
const timer = (equipmentId: unknown, minutes: unknown) => ({ offTimers: [{ equipmentId, minutes }] }) as object;
const sent = () => cloud.sent.map((c) => c.params.IsOn ?? c.params.Enabled ?? c.params.Temp ?? `show ${c.params.Show}`);
const offs = () => sent().filter((v) => v === '0' || v === 'False').length;
const heat = (v: number) => write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', v);
const offAt = (name: string) => platform.accessories.find((a) => a.displayName === name)?.context.offAt;
const start = async (config: object) => {
  use(config);
  await launch();
};
const heaterFor = async (minutes: number) => {
  await start(timer(3, minutes));
  await heat(1);
  cloud.state.heater = 'yes';
};
const editTelemetry = (edit: (xml: string) => string) => {
  const real = cloud.telemetry.bind(cloud);
  cloud.telemetry = () => edit(real());
  return () => (cloud.telemetry = real);
};

describe('a timer never forgets equipment that is on', () => {
  it('when the answer to "on" is lost', async () => {
    await start(timer(3, 10));
    cloud.delay = (n) => (n === 'SetHeaterEnable' ? 9_000 : 0);
    const tap = heat(1).then(() => 'ok', () => 'failed');
    await idle(20);
    mock.timers.tick(8_001);
    assert.equal(await tap, 'failed');
    cloud.state.heater = 'yes';
    cloud.delay = () => 0;
    await wait(11 * MIN);
    assert.equal(offs(), 1);
  });

  it('when Hayward is slow to report it on', async () => {
    await start(timer(3, 10));
    await heat(1);
    await wait(3 * MIN);
    cloud.state.heater = 'yes';
    await wait(9 * MIN);
    assert.ok(offs() >= 1);
  });

  it('when a pump is suspended for a while', async () => {
    await start(timer(2, 30));
    await write('Filter Pump', 'Switch', 'On', true);
    cloud.state.filterSpeed = 0;
    cloud.filterState = 7;
    await wait(15 * MIN);
    cloud.filterState = null;
    cloud.state.filterSpeed = 100;
    await wait(16 * MIN);
    assert.ok(offs() >= 1);
  });

  for (const [what, edit] of [
    ['leaves out its state', (xml: string) => xml.replace('enable="yes"', 'enable=""')],
    ['leaves it out', (xml: string) => xml.replace(/<VirtualHeater[^>]*>/, '')],
  ] as const) {
    it(`when a reply ${what}, also after a restart`, async () => {
      await heaterFor(30);
      const undo = editTelemetry(edit);
      await wait(15 * MIN);
      if (what === 'leaves out its state') {
        assert.equal(pushed('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState'), 1);
      }
      restart(timer(3, 30));
      await launch();
      undo();
      await wait(16 * MIN);
      assert.ok(offs() >= 1);
    });
  }

  it('while the pool status cannot be read', async () => {
    await heaterFor(10);
    await wait(MIN);
    cloud.telemetryDown = true;
    await wait(10 * MIN);
    assert.ok(offs() >= 1);
  });

  it('when status checks are rare', async () => {
    await start({ ...timer(5, 2), pollIntervalSeconds: 600 });
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    await wait(2 * MIN + 30_000);
    assert.ok(offs() >= 1);
  });

  it('when "off" is accepted but does nothing: a few tries, then a warning', async () => {
    await heaterFor(5);
    await wait(120 * MIN);
    assert.equal(offs(), 6);
    assert.equal(logged('has not confirmed that it is off').length, 1);
  });

  it('when the clock goes back', async () => {
    await heaterFor(10);
    // Fake timers would stop too, so move the saved time instead.
    platform.accessories.find((a) => a.displayName === 'Pool Heater')!.context.offAt! += 6 * 60 * MIN;
    await wait(11 * MIN);
    assert.ok(offs() >= 1);
  });

  it('when its tile is hidden, without bringing the tile back', async () => {
    await heaterFor(60);
    restart({ ...timer(3, 60), hideEquipmentIds: [3] });
    await launch();
    await wait(30_000);
    assert.equal(offs(), 1);
    await assert.rejects(heat(1));
    cloud.state.heater = 'no';
    await wait(2 * MIN);
    assert.ok(!names().includes('Pool Heater'));
    const update = mock.method(hb, 'updatePlatformAccessories');
    await wait(5 * MIN);
    assert.equal(offs(), 1);
    const updated = update.mock.calls.flatMap((c) => c.arguments[0] as { displayName: string }[]);
    assert.ok(!updated.some((a) => a.displayName === 'Pool Heater'));
    update.mock.restore();
  });

  it('when its tile is hidden and Homebridge restarts again', async () => {
    await heaterFor(60);
    for (let i = 0; i < 2; i++) {
      restart({ ...timer(3, 60), hideEquipmentIds: [3] });
      await launch();
    }
    await wait(30_000);
    assert.ok(offs() >= 1);
    cloud.state.heater = 'no';
    await wait(2 * MIN);
    assert.ok(!names().includes('Pool Heater'));
  });

  for (const together of [true, false]) {
    it(`when its tile is hidden and its timer removed ${together ? 'together' : 'later, with Hayward down'}`, async () => {
      await heaterFor(60);
      if (!together) {
        restart({ ...timer(3, 60), hideEquipmentIds: [3] });
        await launch();
        cloud.faults = Array(3).fill({ status: 503, data: '' });
      }
      restart({ hideEquipmentIds: [3] });
      await launch();
      await wait(6 * MIN);
      assert.ok(offs() >= 1);
      cloud.state.heater = 'no';
      await wait(5 * MIN);
      assert.ok(!names().includes('Pool Heater'));
    });
  }

  it('when it is hidden, but gives up on equipment that is gone and refuses', async () => {
    await heaterFor(60);
    editTelemetry((xml) => xml.replace(/<VirtualHeater[^>]*>/, ''));
    cloud.msp = MSP.replace('<Heater><System-Id>3</System-Id></Heater>', '');
    cloud.setStatus = 5;
    restart({ ...timer(3, 60), hideEquipmentIds: [3] });
    await launch();
    await wait(120 * MIN);
    assert.equal(offs(), 6);
    assert.equal(logged('has not confirmed that it is off').length, 1);
    assert.ok(!names().includes('Pool Heater'));
  });

  it('when "off" may have arrived before an unanswered "on"', async () => {
    await start(timer(3, 10));
    cloud.delay = (n) => (n === 'SetHeaterEnable' ? 4_000 : 0);
    const taps = [heat(1)];
    await idle(20);
    mock.timers.tick(1_000);
    taps.push(heat(0));
    for (let i = 0; i < 8; i++) {
      await idle(20);
      mock.timers.tick(1_000);
    }
    await Promise.allSettled(taps);
    cloud.delay = () => 0;
    cloud.sent = [];
    await wait(45_000, 15_000);
    cloud.state.heater = 'yes';
    await wait(11 * MIN);
    assert.ok(offs() >= 1);
  });

  it('when a scene sets a temperature that is refused', async () => {
    await start(timer(3, 10));
    cloud.faults = [{ status: 200, data: status(5) }];
    const scene = await Promise.allSettled([
      write('Pool Heater', 'Thermostat', 'TargetTemperature', 30), heat(1),
    ]);
    assert.deepEqual(scene.map((s) => s.status), ['rejected', 'fulfilled']);
    cloud.state.heater = 'yes';
    await wait(11 * MIN);
    assert.ok(offs() >= 1);
  });

  it('when the first of two taps is refused', async () => {
    await start(timer(5, 10));
    cloud.faults = [{ status: 200, data: status(5) }];
    const on = () => write('Waterfall', 'Switch', 'On', true);
    await Promise.allSettled([on(), on()]);
    cloud.state.relay = 1;
    await wait(11 * MIN);
    assert.ok(offs() >= 1);
  });

  for (const lag of [0, 30_000, 45_000, 90_000]) {
    it(`when it is turned on during an "off", reported ${lag / 1000} s later`, async () => {
      await heaterFor(10);
      await wait(MIN);
      cloud.delay = (n) => (n === 'SetHeaterEnable' ? 1_000 : 0);
      const off = heat(0);
      await idle(20);
      const on = heat(1);
      mock.timers.tick(1_000);
      await idle(20);
      mock.timers.tick(1_000);
      await Promise.all([off, on]);
      cloud.delay = () => 0;
      cloud.sent = [];
      cloud.state.heater = 'no';
      await wait(lag, 15_000);
      cloud.state.heater = 'yes';
      await wait(11 * MIN);
      assert.ok(offs() >= 1);
    });
  }

  it('when an outage follows a slow status', async () => {
    await start(timer(3, 60));
    await heat(1);
    await wait(75_000, 15_000);
    cloud.telemetryDown = true;
    await wait(12 * MIN);
    cloud.telemetryDown = false;
    // The next tries are up to 5 minutes apart, so give it one stale answer.
    const polls = cloud.reads.length;
    while (cloud.reads.length === polls) await wait(5_000, 5_000);
    assert.ok(offAt('Pool Heater'));
    cloud.state.heater = 'yes';
    await wait(60 * MIN);
    assert.ok(offs() >= 1);
  });

  it('when the equipment moves to another pool', async () => {
    await start(timer(5, 10));
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    const relay = '<Relay><System-Id>5</System-Id><Name>Waterfall</Name></Relay>';
    cloud.msp = MSP.replace(relay, '').replace(
      '</Body-of-water>',
      `</Body-of-water><Body-of-water><System-Id>50</System-Id><Name>Spa</Name>${relay}</Body-of-water>`,
    );
    restart(timer(5, 10));
    await launch();
    await wait(11 * MIN);
    const off = cloud.sent.filter((c) => c.params.IsOn === '0');
    assert.ok(off.length >= 1);
    assert.ok(off.every((c) => c.params.PoolID === '50'));
  });
});

describe('a timer behaves', () => {
  it('waits longer after each refusal, and says it once', async () => {
    await start(timer(5, 1));
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    await wait(30_000);
    cloud.setStatus = 5;
    clearLogs();
    cloud.sent = [];
    await wait(60 * MIN, 5_000);
    assert.ok(offs() >= 8 && offs() <= 20, `${offs()} tries`);
    assert.ok(logs.filter((l) => /^(warn|error)/.test(l)).length <= 3);
  });

  it('ends by itself when the controller refused to turn it on', async () => {
    await start(timer(5, 60));
    cloud.setStatus = 5;
    await assert.rejects(write('Waterfall', 'Switch', 'On', true));
    cloud.setStatus = 0;
    await wait(12 * MIN);
    assert.equal(offAt('Waterfall'), undefined);
    await wait(60 * MIN);
    assert.equal(offs(), 0);
  });

  it('ends when someone turns the equipment off at the pool', async () => {
    await heaterFor(60);
    await wait(MIN);
    cloud.state.heater = 'no';
    await wait(12 * MIN);
    assert.equal(offAt('Pool Heater'), undefined);
    cloud.state.heater = 'yes';
    await wait(60 * MIN);
    assert.equal(offs(), 0);
  });

  it('starts again when it is turned on again', async () => {
    await start(timer(5, 10));
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    await wait(8 * MIN);
    await write('Waterfall', 'Switch', 'On', true);
    await wait(8 * MIN);
    assert.equal(offs(), 0);
    await wait(3 * MIN);
    assert.ok(offs() >= 1);
  });

  it('is listed in the log, or says why it does nothing', async () => {
    await start({ offTimers: [
      { equipmentId: '5', minutes: '20' }, { equipmentId: 5, minutes: 30 }, { equipmentId: 3 },
      { equipmentId: 3, minutes: 1441 }, { equipmentId: 3, minutes: 15 }, { equipmentId: 88, minutes: 5 },
    ] });
    assert.equal(logged('"Waterfall" turns off 20 minutes after').length, 1);
    assert.equal(logged('"Pool Heater" turns off 15 minutes after').length, 1);
    assert.equal(logged('ID 5 has more than one timer').length, 1);
    assert.equal(logged('needs an Equipment ID and 1 to 1440 minutes').length, 2);
    assert.equal(logged('Equipment ID 88 does nothing').length, 1);
  });
});

describe('alerts tell the truth', () => {
  const SPA = MSP.replace('<Name>Pool</Name>', '<Name>Pool</Name><Type>BOW_SPA</Type>');
  const ready = () => pushed('Pool Ready', 'ContactSensor', 'ContactSensorState');
  const alert = () => pushed('Pool Needs Attention', 'ContactSensor', 'ContactSensorState');
  const check = async (state: object = {}, n = 2) => {
    Object.assign(cloud.state, state);
    for (let i = 0; i < n; i++) {
      mock.timers.tick(1);
      await poll();
    }
  };
  const spa = async () => {
    cloud.msp = SPA;
    cloud.state.heater = 'yes';
    use({ showSpaReady: true });
    await discover();
    await check({ waterTemp: 88 });
    assert.equal(ready(), 1);
  };

  it('a refused alarm list never costs a login or another tile', async () => {
    await start({});
    await wait(24 * 60 * MIN, 5 * MIN);
    const usual = cloud.passwordLogins;
    cloud.passwordLogins = 0;
    forgetSession();
    clearLogs();
    cloud.alarmsRefused = true;
    await start({ showPoolAlert: true });
    await wait(24 * 60 * MIN, 5 * MIN);
    assert.ok(cloud.passwordLogins <= usual, `${cloud.passwordLogins}, usually ${usual}`);
    assert.ok(cloud.reads.filter((r) => r === 'GetAlarmList').length <= 6);
    assert.equal(await read('Waterfall', 'Switch', 'On'), false);
    assert.equal(logged('does not let this account see them').length, 1);
    await assert.rejects(read('Pool Needs Attention', 'ContactSensor', 'ContactSensorState'));
  });

  it('Pool Needs Attention does not repeat itself after a restart', async () => {
    cloud.alarms = 1;
    await start({ showPoolAlert: true });
    await wait(2 * MIN);
    assert.equal(alert(), 1);
    restart({ showPoolAlert: true });
    const seen: unknown[] = [];
    characteristic('Pool Needs Attention', 'ContactSensor', 'ContactSensorState')
      .on('change', (c: { newValue: unknown }) => seen.push(c.newValue));
    await launch();
    await wait(5 * MIN);
    assert.ok(!seen.includes(0), JSON.stringify(seen));
    assert.equal(alert(), 1);
  });

  it('Pool Needs Attention reports each service, even without the alarms', async () => {
    cloud.alarmsRefused = true;
    await start({ showPoolAlert: true });
    const seen: unknown[] = [];
    characteristic('Pool Needs Attention', 'ContactSensor', 'ContactSensorState')
      .on('change', (c: any) => c.newValue !== c.oldValue && seen.push(c.newValue));
    for (const state of ['2', '1', '2']) {
      cloud.backyardState = state;
      await wait(2 * MIN);
    }
    assert.deepEqual(seen, [1, 0, 1]);
  });

  it('Pool Needs Attention gives no all-clear after a service while an alarm may remain', async () => {
    cloud.alarms = 1;
    await start({ showPoolAlert: true });
    await wait(2 * MIN);
    cloud.alarmsRefused = true;
    await wait(30 * MIN);
    for (const state of ['2', '1']) {
      cloud.backyardState = state;
      await wait(2 * MIN);
    }
    assert.equal(alert(), 1);
    assert.equal(logged('nothing is reported any more').length, 0);
  });

  it('Pool Needs Attention stays open for an alarm once the list fails', async () => {
    cloud.alarms = 1;
    await start({ showPoolAlert: true });
    await wait(2 * MIN);
    cloud.alarmsRefused = true;
    await wait(30 * MIN);
    assert.equal(alert(), 1);
  });

  it('Spa Ready ignores a reply without the heater', async () => {
    await spa();
    const undo = editTelemetry((xml) => xml.replace(/<VirtualHeater[^>]*>/, ''));
    await check({}, 3);
    assert.equal(ready(), 1);
    undo();
    await check();
    assert.equal(ready(), 1);
  });

  it('Spa Ready opens again after the spa cooled down', async () => {
    await spa();
    await check({ waterTemp: 60 });
    assert.equal(ready(), 0);
    await check({ waterTemp: 88 });
    assert.equal(ready(), 1);
  });

  it('Spa Ready opens again when the target goes down and up', async () => {
    await spa();
    await check({ setpoint: 80 });
    await check({ setpoint: 88 }, 1);
    assert.equal(ready(), 0);
    await check({}, 1);
    assert.equal(ready(), 1);
  });

  it('Spa Ready keeps its tile when the heater is missing from the setup', async () => {
    await spa();
    cloud.msp = SPA.replace('<Heater><System-Id>3</System-Id></Heater>', '');
    restart({ showSpaReady: true });
    await discover();
    assert.ok(names().includes('Pool Ready'));
  });

  it('hiding the water temperature keeps Spa Ready', async () => {
    cloud.msp = SPA;
    use({ showSpaReady: true, hideEquipmentIds: [1] });
    await discover();
    assert.ok(names().includes('Pool Ready'));
    assert.ok(!names().includes('Pool Water Temperature'));
  });
});

describe('a light does what the owner sees', () => {
  const v2 = async (config: object = {}) => {
    cloud.msp = MSP.replace('<Name>Pool Light</Name>', '<Name>Pool Light</Name><Type>COLOR_LOGIC_UCL</Type><V2-Active>yes</V2-Active>');
    await start(config);
  };
  const bulb = (c: string, v: number | boolean) => write('Pool Light', 'Lightbulb', c, v);

  it('brightness turns it on, says so, and starts its timer', async () => {
    await v2(timer(4, 10));
    await bulb('Brightness', 60);
    assert.equal(pushed('Pool Light', 'Lightbulb', 'On'), true);
    assert.equal(cloud.sent.length, 1);
    assert.ok(offAt('Pool Light'));
  });

  it('a refused brightness fails the way Apple Home expects', async () => {
    await v2();
    cloud.setStatus = 5;
    // HAP turns any other error into this too, but prints it with its stack.
    const printed = mock.method(console, 'log');
    const error = mock.method(console, 'error');
    await assert.rejects(bulb('Brightness', 60));
    assert.equal(printed.mock.callCount() + error.mock.callCount(), 0);
    printed.mock.restore();
    error.mock.restore();
  });

  it('a color or brightness just after "off" leaves it off', async () => {
    await v2();
    cloud.state.lightState = 6;
    await poll();
    await bulb('On', false);
    mock.timers.tick(300);
    await Promise.all([bulb('Brightness', 60), bulb('Hue', 240), bulb('Saturation', 100)]);
    assert.deepEqual(sent(), ['0']);
    assert.equal(pushed('Pool Light', 'Lightbulb', 'On'), false);
  });

  it('but an "on" with them still counts', async () => {
    await v2();
    cloud.state.lightState = 6;
    await poll();
    await bulb('On', false);
    mock.timers.tick(300);
    await Promise.all([bulb('Brightness', 60), bulb('On', true)]);
    assert.equal(pushed('Pool Light', 'Lightbulb', 'On'), true);
    assert.equal(cloud.sent.at(-1)?.params.Brightness, '2');
  });
});

describe('settings typed by hand', () => {
  const ODD = [5, '5', null, {}, [null], [{}], 'x', true, [['5']]];
  for (const key of ['hideEquipmentIds', 'notFireEquipmentIds', 'pumpSliderEquipmentIds', 'lightShows', 'offTimers']) {
    it(`${key} in any shape never stops the plugin`, async () => {
      for (const value of ODD) {
        use({ [key]: value });
        await discover();
        assert.ok(names().includes('Pool Heater'), JSON.stringify(value));
      }
    });
  }
});

describe('the support report', () => {
  it('is not used up by a passing error at startup', async () => {
    cloud.faults = [{ status: 503, data: '' }];
    use({ printSupportReport: true });
    await launch();
    mock.timers.tick(10_000);
    await idle(300);
    const reports = logs.filter((l) => l.includes('support report'));
    assert.equal(reports.length, 1);
    assert.ok(!reports[0].includes('not loaded'));
  });
});

describe('a fire feature', () => {
  it('that is renamed never turns on, also with a speed slider', async () => {
    const pump = (name: string) => MSP.replace(
      '<Heater>',
      `<Pump><System-Id>7</System-Id><Name>${name}</Name><Type>PMP_VARIABLE_SPEED_PUMP</Type><Min-Pump-Speed>20</Min-Pump-Speed><Max-Pump-Speed>100</Max-Pump-Speed></Pump><Heater>`,
    );
    const config = { showFireFeatures: true, pumpSliderEquipmentIds: [7] };
    cloud.extraStatus = '<Pump systemId="7" pumpState="0" pumpSpeed="0" lastSpeed="60"/>';
    cloud.msp = pump('Fire Bowl Pump');
    await start(config);
    cloud.msp = pump('Bowl Pump');
    restart(config);
    await launch();
    const tile = platform.accessories.find((a) => a.context.equipmentId === 7)!;
    assert.equal(tile.context.fire, true);
    assert.ok(!tile.getService(hb.hap.Service.Fan));
    await assert.rejects(write(tile.displayName, 'Switch', 'On', true));
    // Even a slider left from before refuses.
    tile.context.slider = true;
    (platform as any).bindHandler(tile);
    await assert.rejects(write(tile.displayName, 'Fan', 'On', true));
    await assert.rejects(write(tile.displayName, 'Fan', 'RotationSpeed', 50));
    assert.deepEqual(cloud.sent, []);
  });
});
