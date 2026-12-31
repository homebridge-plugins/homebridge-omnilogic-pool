import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { MSP } from './fake-cloud';
import {
  cloud, discover, idle, launch, logged, logs, names, poll, pushed, read, restart, use,
} from './harness';

const MIN = 60_000;
const HOUR = 60 * MIN;
const contact = (name: string) => read(name, 'ContactSensor', 'ContactSensorState');
const shown = (name: string) => pushed(name, 'ContactSensor', 'ContactSensorState');
const PUMP = 'Pool Pump Stopped';
const HEATER = 'Pool Heater Left On';
const OFFLINE = 'Pool Offline';

/** One status every `step`, as if the plugin kept asking all that time. */
async function pass(ms: number, step = 10 * MIN): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    mock.timers.setTime(Date.now() + Math.min(left, step));
    await poll();
  }
}
const start = async (config: object) => {
  use(config);
  await discover();
};
/** Real time, with the plugin's own clocks running. */
const wait = async (ms: number) => {
  for (let left = ms; left > 0; left -= 10_000) {
    mock.timers.tick(Math.min(left, 10_000));
    await idle(6);
  }
};
const withSpa = () =>
  MSP.replace('</Body-of-water>', `</Body-of-water><Body-of-water><System-Id>7</System-Id><Name>Spa</Name><Type>BOW_SPA</Type>
    <Filter><System-Id>8</System-Id><Name>Spa Pump</Name></Filter><Heater><System-Id>9</System-Id></Heater></Body-of-water>`);

describe('Pump Stopped', () => {
  it('opens once the pump has not run for the chosen hours, and closes when it runs', async () => {
    await start({ pumpAlertHours: 24 });
    assert.equal(await contact(PUMP), 0);
    await pass(24 * HOUR - 10 * MIN);
    assert.equal(await contact(PUMP), 0);
    await pass(10 * MIN);
    assert.equal(await contact(PUMP), 1);
    assert.equal(shown(PUMP), 1);
    assert.equal(logged('has not seen the filter pump run for 24 hours').length, 1);
    await pass(5 * HOUR);
    assert.equal(logged('has not seen the filter pump run').length, 1);
    cloud.state.filterSpeed = 50;
    await pass(20 * MIN);
    assert.equal(await contact(PUMP), 0);
    assert.deepEqual(cloud.sent, []);
  });

  it('starts over whenever the pump runs', async () => {
    await start({ pumpAlertHours: 24 });
    for (let day = 0; day < 3; day++) {
      cloud.state.filterSpeed = 0;
      await pass(16 * HOUR);
      cloud.state.filterSpeed = 50;
      await pass(8 * HOUR);
      assert.equal(await contact(PUMP), 0);
    }
  });

  it('does not count hours in which nobody could see the pump', async () => {
    await start({ pumpAlertHours: 24 });
    await pass(20 * HOUR);
    mock.timers.setTime(Date.now() + 10 * HOUR);
    await poll();
    assert.equal(await contact(PUMP), 0);
    await pass(23 * HOUR);
    assert.equal(await contact(PUMP), 0);
    await pass(HOUR);
    assert.equal(await contact(PUMP), 1);
  });

  it('keeps counting over a short restart, and stays open over one', async () => {
    await start({ pumpAlertHours: 24 });
    await pass(20 * HOUR);
    restart({ pumpAlertHours: 24 });
    await discover();
    await pass(4 * HOUR);
    assert.equal(await contact(PUMP), 1);
    restart({ pumpAlertHours: 24 });
    await discover();
    assert.equal(await contact(PUMP), 1);
    assert.equal(logged('has not seen the filter pump run').length, 1);
  });

  it('gives no answer rather than a guess when the pump is not reported', async () => {
    cloud.filterState = 7;
    await start({ pumpAlertHours: 1 });
    await pass(3 * HOUR);
    await assert.rejects(contact(PUMP));
  });

  it('shows No Response when the status is old', async () => {
    await start({ pumpAlertHours: 24 });
    mock.timers.setTime(Date.now() + 5 * MIN);
    await assert.rejects(contact(PUMP));
  });

  it('leaves the pump of a spa out if there is a pool, and watches it if not', async () => {
    cloud.msp = withSpa();
    cloud.extraStatus = '<BodyOfWater systemId="7" waterTemp="90"/><Filter systemId="8" filterState="0" filterSpeed="0"/>';
    await start({ pumpAlertHours: 24 });
    assert.ok(names().includes(PUMP) && !names().includes('Spa Pump Stopped'));
    cloud.msp = MSP.replace('<Name>Pool</Name>', '<Name>Pool</Name><Type>BOW_SPA</Type>');
    await start({ pumpAlertHours: 24 });
    assert.ok(names().includes(PUMP));
  });
});

describe('Heater Left On', () => {
  it('opens after the chosen hours switched on, and closes when it is off', async () => {
    cloud.state.heater = 'yes';
    await start({ heaterAlertHours: 6 });
    await pass(6 * HOUR - 10 * MIN);
    assert.equal(await contact(HEATER), 0);
    await pass(10 * MIN);
    assert.equal(await contact(HEATER), 1);
    assert.equal(logged('the heater has been switched on for 6 hours').length, 1);
    cloud.state.heater = 'no';
    await pass(20 * MIN);
    assert.equal(await contact(HEATER), 0);
    assert.deepEqual(cloud.sent, []);
  });

  it('starts over when it was off in between', async () => {
    cloud.state.heater = 'yes';
    await start({ heaterAlertHours: 6 });
    await pass(4 * HOUR);
    cloud.state.heater = 'no';
    await pass(HOUR);
    cloud.state.heater = 'yes';
    await pass(5 * HOUR);
    assert.equal(await contact(HEATER), 0);
    await pass(HOUR + 10 * MIN);
    assert.equal(await contact(HEATER), 1);
  });

  it('is not fooled by one odd reply, or by one that leaves the heater out', async () => {
    cloud.state.heater = 'yes';
    await start({ heaterAlertHours: 6 });
    await pass(3 * HOUR);
    cloud.state.heater = 'no';
    await pass(10 * MIN);
    cloud.state.heater = '';
    await pass(10 * MIN);
    cloud.state.heater = 'yes';
    await pass(2 * HOUR + 40 * MIN);
    assert.equal(await contact(HEATER), 1);
  });

  it('goes on counting after an outage and a restart, without the time nobody saw', async () => {
    cloud.state.heater = 'yes';
    await start({ heaterAlertHours: 6 });
    await pass(4 * HOUR);
    mock.timers.setTime(Date.now() + 48 * HOUR);
    restart({ heaterAlertHours: 6 });
    await discover();
    await pass(HOUR);
    assert.equal(await contact(HEATER), 0);
    await pass(HOUR);
    assert.equal(await contact(HEATER), 1);
  });

  it('goes by the hours in the settings now, not those from before a restart', async () => {
    cloud.state.heater = 'yes';
    await start({ heaterAlertHours: 6 });
    await pass(5 * HOUR);
    restart({ heaterAlertHours: 12 });
    mock.timers.setTime(Date.now() + 90 * MIN);
    await discover();
    assert.equal(await contact(HEATER), 0);
    assert.equal(logged('has been switched on').length, 0);
    restart();
    mock.timers.setTime(Date.now() + 90 * MIN);
    await discover();
    assert.equal(logged('has been switched on').length, 0);
  });

  it('watches each heater by itself', async () => {
    cloud.msp = withSpa();
    cloud.extraStatus = '<BodyOfWater systemId="7" waterTemp="90"/><VirtualHeater systemId="9" Current-Set-Point="100" enable="yes"/>';
    await start({ heaterAlertHours: 6 });
    await pass(7 * HOUR);
    assert.equal(await contact(HEATER), 0);
    assert.equal(await contact('Spa Heater Left On'), 1);
  });
});

describe('Pool Offline', () => {
  const config = { showOfflineAlert: true };

  it('opens after 15 minutes without a status, answers meanwhile, and closes after', async () => {
    use(config);
    await launch();
    assert.equal(await contact(OFFLINE), 0);
    cloud.telemetryDown = true;
    await wait(13 * MIN);
    assert.equal(await contact(OFFLINE), 0);
    await wait(4 * MIN);
    assert.equal(await contact(OFFLINE), 1);
    assert.equal(shown(OFFLINE), 1);
    assert.equal(logged('no pool status for 15 minutes').length, 1);
    cloud.telemetryDown = false;
    await wait(6 * MIN);
    assert.equal(await contact(OFFLINE), 0);
    assert.equal(shown(OFFLINE), 0);
  });

  it('also opens when Homebridge starts during the outage', async () => {
    use(config);
    await launch();
    cloud.loginError = 'ENOTFOUND';
    cloud.telemetryDown = true;
    restart(config);
    await launch();
    await wait(14 * MIN);
    assert.equal(await contact(OFFLINE), 0);
    await wait(2 * MIN);
    assert.equal(await contact(OFFLINE), 1);
  });

  it('does not close or repeat itself because of a restart', async () => {
    use(config);
    await launch();
    cloud.telemetryDown = true;
    await wait(17 * MIN);
    restart(config);
    await launch();
    assert.equal(await contact(OFFLINE), 1);
    await wait(17 * MIN);
    assert.equal(logged('no pool status for 15 minutes').length, 1);
  });

  it('gives the plugin time after the computer slept', async () => {
    use(config);
    await launch();
    cloud.telemetryDown = true;
    mock.timers.setTime(Date.now() + 8 * HOUR);
    await wait(MIN);
    assert.equal(await contact(OFFLINE), 0);
  });

  it('allows for a slow check interval', async () => {
    use({ ...config, pollIntervalSeconds: 600 });
    await launch();
    cloud.telemetryDown = true;
    await wait(25 * MIN);
    assert.equal(await contact(OFFLINE), 0);
    await wait(10 * MIN);
    assert.equal(await contact(OFFLINE), 1);
    assert.match(logged('no pool status for').join(), /for 3\d minutes/);
  });

  it('is not late after the clock was set back', async () => {
    use(config);
    await launch();
    cloud.telemetryDown = true;
    const now = Date.now;
    // Only the clock moves, as timers run on.
    Date.now = () => now() - HOUR;
    await wait(16 * MIN);
    assert.equal(await contact(OFFLINE), 1);
  });
});

describe('the settings for these alerts', () => {
  const all = [PUMP, HEATER, OFFLINE];

  it('adds none of them by default, and removes them again', async () => {
    await discover();
    assert.ok(!names().some((n) => all.includes(n)));
    await start({ pumpAlertHours: 24, heaterAlertHours: 6, showOfflineAlert: true });
    assert.ok(all.every((n) => names().includes(n)), names().join());
    restart();
    await discover();
    assert.ok(!names().some((n) => all.includes(n)));
  });

  it('ignores impossible hours and says so', async () => {
    for (const hours of [0, -1, 169, 'soon', true]) {
      logs.length = 0;
      await start({ pumpAlertHours: hours });
      assert.ok(!names().includes(PUMP), String(hours));
      assert.equal(logged('needs 1 to 168 hours').length, 1);
    }
    await start({ pumpAlertHours: '24' });
    assert.ok(names().includes(PUMP));
  });

  it('says so when there is nothing to watch', async () => {
    cloud.msp = MSP.replace(/<Filter>.*?<\/Filter>/, '').replace(/<Heater>.*?<\/Heater>/, '');
    await start({ pumpAlertHours: 24, heaterAlertHours: 6 });
    assert.equal(logged('no Pump Stopped alert').length, 1);
    assert.equal(logged('no Heater Left On alert').length, 1);
  });

  it('keeps them when the water temperature is hidden', async () => {
    await start({ pumpAlertHours: 24, heaterAlertHours: 6, hideEquipmentIds: [1] });
    assert.ok(names().includes(PUMP) && names().includes(HEATER));
  });
});
