import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { CONTROLLER } from '../src/settings';
import { FakeController } from './fake-controller';
import {
  cloud, discover, hb, idle, launch, logged, platform, poll, read, restart, use, write,
} from './harness';

const MIN = 60_000;
const NO_RESPONSE = /-70402/;
const heaterOn = () => read('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState');
const temp = () => read('Pool Heater', 'Thermostat', 'CurrentTemperature');
const offline = () => {
  cloud.backyardStatus = '4';
};
const online = () => {
  cloud.backyardStatus = '1';
};
/** Hayward's time moves on also for a controller that is offline. */
const withClock = () => {
  const real = cloud.telemetry.bind(cloud);
  cloud.telemetry = () =>
    real().replace('<Backyard ', `<Backyard datetime="${new Date().toISOString()}" `);
};
/** Status checks, whether or not they work. */
const checks = async (count: number, gap = 30_000) => {
  for (let i = 0; i < count; i++) {
    mock.timers.setTime(Date.now() + gap);
    await poll().catch(() => undefined);
  }
};
const isGone = async (what: () => Promise<unknown>) => {
  await assert.rejects(async () => what(), (err: any) => NO_RESPONSE.test(String(err?.hapStatus ?? err)));
};

describe('a controller that Hayward shows as offline', () => {
  it('shows No Response, says once what to do, and recovers by itself', async () => {
    withClock();
    use();
    await discover();
    await checks(1);
    await temp();
    offline();
    await checks(6);
    await isGone(temp);
    await isGone(heaterOn);
    assert.equal(logged('your pool controller is offline').length, 1);
    assert.equal(logged("Check the controller's power and network").length, 1);
    await checks(200, 5 * MIN);
    await isGone(temp);
    assert.equal(logged('your pool controller is offline').length, 1);
    assert.equal(logged('keep changing').length, 0);
    online();
    await checks(1);
    await temp();
    assert.equal(logged('up to date again').length, 1);
  });

  it('shows no old values after a restart', async () => {
    withClock();
    offline();
    use();
    await discover();
    await checks(2);
    await isGone(temp);
    restart();
    await discover();
    await checks(2);
    await isGone(temp);
  });

  it('keeps every other status, known or not', async () => {
    withClock();
    use();
    await discover();
    for (const status of ['0', '1', '2', '3', '5', '44', '', 'online']) {
      cloud.backyardStatus = status;
      await checks(6);
      await temp();
    }
    const real = cloud.telemetry.bind(cloud);
    cloud.telemetry = () => real().replace(/ status="[^"]*" state/, ' state');
    await checks(6);
    await temp();
    assert.equal(logged('offline').length, 0);
  });

  it('is believed only while nothing changes', async () => {
    withClock();
    offline();
    use();
    await discover();
    for (const waterTemp of [85, 86, 87]) {
      cloud.state.waterTemp = waterTemp;
      await checks(3);
      await isGone(temp);
    }
    cloud.state.waterTemp = 88;
    await checks(1);
    await temp();
    await checks(10);
    await temp();
    assert.equal(logged('its values keep changing').length, 1);
  });

  it('starts counting changes again each time it was online', async () => {
    withClock();
    use();
    await discover();
    for (let waterTemp = 70; waterTemp < 80; waterTemp++) {
      online();
      await checks(1);
      offline();
      cloud.state.waterTemp = waterTemp;
      await checks(6);
      await isGone(temp);
    }
    assert.equal(logged('keep changing').length, 0);
  });

  it('never ends a timer because of an old "off"', async () => {
    withClock();
    use({ offTimers: [{ equipmentId: 5, minutes: 30 }] });
    await discover();
    await checks(1);
    await write('Waterfall', 'Switch', 'On', true);
    const tile = platform.accessories.find((a) => a.displayName === 'Waterfall')!;
    assert.ok(tile.context.offAt);
    offline();
    cloud.state.relay = 0;
    await checks(50, 30_000);
    assert.ok(tile.context.offAt, 'the timer ended without proof');
  });

  it('opens Pool Offline', async () => {
    use({ showOfflineAlert: true });
    await launch();
    offline();
    for (let i = 0; i < 6 * 18; i++) {
      mock.timers.tick(10_000);
      await idle(6);
    }
    assert.equal(await read('Pool Offline', 'ContactSensor', 'ContactSensorState'), 1);
  });
});

describe('with the controller on the home network', () => {
  let pool: FakeController;
  afterEach(async () => {
    hb.signalShutdown();
    await idle(20);
    pool.close();
    assert.deepEqual(pool.violations, []);
  });

  it('uses that while Hayward shows it as offline, and goes back after', async () => {
    pool = await new FakeController(cloud).open();
    CONTROLLER.port = pool.port;
    const pass = async (ms: number) => {
      for (let left = ms; left > 0; left -= 1000) {
        mock.timers.tick(1000);
        await idle(40);
      }
    };
    use({ controllerAddress: '127.0.0.1' });
    await launch();
    await pass(2000);
    offline();
    await pass(3 * MIN);
    assert.equal((platform.network as any).route, 'home');
    assert.equal(logged('Hayward shows your controller as offline, so the plugin now controls').length, 1);
    await temp();
    online();
    await pass(6 * MIN);
    assert.equal((platform.network as any).route, 'cloud');
  });
});
