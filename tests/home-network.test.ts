import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import Module from 'node:module';

import { CONTROLLER } from '../src/settings';
import { HaywardError, wasSent } from '../src/errors';
import { checkController } from '../src/check-controller';
import { readAddress, isAddress } from '../src/pool-api';
import { disagree } from '../src/status';
import { MSP } from './fake-cloud';
import { BIG_POOL } from './big-pool';
import { FakeController, step, themeXml } from './fake-controller';
import {
  clearLogs, cloud, discover, forgetSession, hb, idle, launch, logged, logs, names,
  platform, poll, read, restart, use, write,
} from './harness';

// The whole plugin with a fake cloud and a fake controller, which share one
// pool. The packets are real UDP to 127.0.0.1; the clock is not.

let pool: FakeController;
const EMAIL = 'me@example.com';
const HOME = { controllerAddress: '127.0.0.1' };
const pass = async (ms: number, step = 1000) => {
  for (let left = ms; left > 0; left -= step) {
    mock.timers.tick(Math.min(step, left));
    await idle(40);
  }
};
/** Real packets can be slower than the fake clock on a busy computer. */
const finish = async <T>(work: Promise<T>): Promise<T> => {
  let isDone = false;
  void work.then(() => (isDone = true), () => (isDone = true));
  await idle(5);
  for (let i = 0; i < 60 && !isDone; i++) await pass(500);
  assert.ok(isDone, 'still not finished');
  return work;
};
const MIN = 60_000;
const route = () => (platform.network as any)?.route;
const cloudDown = (code = 'ENOTFOUND') => {
  cloud.loginError = code;
  cloud.validToken = null;
  (platform.network?.cloud as any ?? platform.api).session.token = null;
  // A session that still works would hide the failure.
  (platform.network?.cloud as any ?? platform.api).data.defaults.adapter = async (config: any) => {
    throw Object.assign(new Error('pw'), { code, config });
  };
};
const cloudUp = () => {
  cloud.loginError = null;
  (platform.network!.cloud as any).data.defaults.adapter = (config: any) => cloud.answer(config);
};
const uuids = () => platform.accessories.map((a) => a.UUID).sort();
/** Start at home with a working cloud, then lose it and switch over. */
const startAndSwitch = async (config = {}, code = 'ENOTFOUND') => {
  use({ ...HOME, ...config });
  await launch();
  await pass(2000);
  cloudDown(code);
  await pass(3 * MIN);
  assert.equal(route(), 'home');
};
const tap = async (n: string, s: string, c: string, v: any) => {
  let outcome: unknown = 'done';
  const tapping = write(n, s, c, v).catch((err) => (outcome = err));
  await pass(9000, 500);
  await finish(tapping);
  return outcome;
};

beforeEach(async () => {
  pool = await new FakeController(cloud).open();
  CONTROLLER.port = pool.port;
});
afterEach(async () => {
  hb.signalShutdown();
  await idle(20);
  pool.close();
  assert.deepEqual(pool.violations, []);
});

describe('without a controller address, nothing changes', () => {
  /** Everything an owner or Hayward could notice. */
  async function record(config: object, isDown: boolean) {
    const requests: string[] = [];
    let sockets = 0;
    const real = dgram.createSocket;
    (dgram as any).createSocket = (...a: any[]) => {
      sockets += 1;
      return (real as any)(...a);
    };
    const loaded = Object.keys(require.cache).filter((f) => f.includes('/src/local/'));
    loaded.forEach((f) => delete require.cache[f]);
    try {
      forgetSession();
      clearLogs();
      cloud.loginError = null;
      use(config);
      assert.equal(platform.network, null);
      const api = platform.api as any;
      for (const http of [api.session.http, api.data]) {
        const { adapter } = http.defaults;
        http.defaults.adapter = (c: any) => {
          requests.push(`${c.url || c.baseURL} ${c.data}`);
          return adapter(c);
        };
      }
      await launch();
      await pass(MIN);
      if (isDown) cloudDown();
      await pass(6 * MIN);
      const tapped = String(await tap('Pool Light', 'Lightbulb', 'On', true));
      assert.equal(Object.keys(require.cache).some((f) => f.includes('/src/local/')), false);
      return { requests, sockets, tapped, logs: [...logs], names: names(), uuids: uuids() };
    } finally {
      (dgram as any).createSocket = real;
    }
  }

  for (const isDown of [false, true]) {
    it(`whatever is written there, while the cloud ${isDown ? 'is down' : 'works'}`, async () => {
      const plain = await record({}, isDown);
      assert.equal(plain.sockets, 0);
      assert.ok(plain.requests.length > 5 && plain.names.length === 6);
      for (const empty of ['', '   ', '\t\n', null, undefined, 0, 5, true, false, {}, [], ['192.168.1.5']]) {
        cloud.state.lightState = 0;
        const other = await record({ controllerAddress: empty }, isDown);
        assert.deepEqual(other, plain, JSON.stringify(empty));
      }
      assert.equal(pool.arrived, 0);
      assert.equal(plain.logs.filter((l) => /address|home network/i.test(l) && !/look up/.test(l)).length, 0);
    });
  }

  it('reads an address, and nothing that only looks like one', () => {
    assert.equal(readAddress(' 192.168.1.5 '), '192.168.1.5');
    for (const good of ['192.168.1.5', 'omnilogic', 'omnilogic.local', 'pool-1.lan']) assert.ok(isAddress(good), good);
    for (const bad of ['192.168.001.050', '10.0.0.08', 'http://192.168.1.5', '192.168.1.5:80', '192.168.1', '1.2.3.999', 'a b', 'x/y', '-x', '::1', 'a@b']) {
      assert.ok(!isAddress(bad), bad);
    }
  });
});

describe('an address that can\'t be used never touches the cloud route', () => {
  const cases: [string, object, () => void, RegExp][] = [
    ['nothing answers', HOME, () => (pool.down = true), /did not answer/],
    ['nothing listens', HOME, () => (CONTROLLER.port = 1), /ECONNREFUSED/],
    ['it is not an address', { controllerAddress: 'http://10.0.0.1' }, () => undefined, /is not an IP address/],
    ['it is outside the home', { controllerAddress: '8.8.8.8' }, () => undefined, /not one on a home network/],
    ['it is another pool', HOME, () => (pool.config = () => new FakeController(cloud).config().replace('Pool Light', 'Other Light')), /other equipment/],
    ['it answers nonsense', HOME, () => (pool.answer = () => '<b/>'), /does not understand/],
    ['its firmware is too old', HOME, () => (pool.firmware = 'R0408000'), /has firmware R0408000/],
    ['it hides its firmware', HOME, () => (pool.firmware = null), /did not say which firmware/],
  ];
  for (const [why, config, setup, message] of cases) {
    for (const isDown of [false, true]) {
      it(`${why}, cloud ${isDown ? 'down' : 'up'}`, async () => {
        const run = async (settings: object) => {
          forgetSession();
          clearLogs();
          cloud.loginError = null;
          cloud.sent = [];
          cloud.reads = [];
          use(settings);
          await launch();
          // Nothing has to pass for the tiles to be there.
          const first = names();
          await pass(MIN);
          if (isDown) cloudDown();
          await pass(5 * MIN);
          const tapped = String(await tap('Waterfall', 'Switch', 'On', true));
          const off = String(await tap('Waterfall', 'Switch', 'On', false));
          return { first, tapped, off, sent: cloud.sent, reads: cloud.reads, logs: [...logs] };
        };
        const plain = await run({});
        setup();
        const other = await run(config);
        const about = other.logs.filter((l) => l.startsWith('warn') && /address in your settings/.test(l));
        assert.equal(about.length, 1, other.logs.join('\n'));
        assert.match(about[0], message);
        assert.doesNotMatch(about[0], /127\.0|8\.8\.8|10\.0\.0/);
        other.logs = other.logs.filter((l) => l !== about[0] && !/debug: .*home network check/.test(l));
        assert.deepEqual(other, plain);
        assert.deepEqual(pool.sent, []);
      });
    }
  }

  it('never waits for the home network while the cloud works', async () => {
    pool.down = true;
    use(HOME);
    // No time passes at all in here.
    await discover();
    await poll();
    await write('Pool Light', 'Lightbulb', 'On', true);
    assert.equal(cloud.sent.length, 1);
  });

  it('still works when the local code can\'t be loaded', async () => {
    const real = (Module as any)._load;
    (Module as any)._load = function (name: string, ...rest: unknown[]) {
      if (/local\/home-network/.test(name)) throw new SyntaxError('broken file at /secret');
      return real.call(this, name, ...rest);
    };
    try {
      use(HOME);
    } finally {
      (Module as any)._load = real;
    }
    await launch();
    await write('Pool Light', 'Lightbulb', 'On', true);
    assert.equal(cloud.sent.length, 1);
    assert.equal(logged('could not start (SyntaxError)').length, 1);
    assert.equal(logged('/secret').length, 0);
  });

  it('still works when the local code throws', async () => {
    use(HOME);
    const { controller } = platform.network as any;
    for (const name of ['check', 'prepare', 'forget', 'topology']) {
      controller[name] = () => {
        throw new TypeError('a bug');
      };
    }
    await launch();
    await pass(2 * MIN);
    await write('Pool Light', 'Lightbulb', 'On', true);
    assert.equal(names().length, 6);
    assert.equal(cloud.sent.length, 1);
    assert.equal(logged('Something went wrong in the plugin').length, 1);
    assert.equal(logged('could not get the latest').length, 0);
  });
});

describe('when Hayward can\'t be reached (#64)', () => {
  it('shows real states and controls everything at home', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    assert.equal(logged('also answers on your home network (firmware R0502000)').length, 1);
    cloudDown();
    await pass(3 * MIN);
    assert.equal(route(), 'home');
    assert.equal(logged('controls your pool over your home network').length, 1);
    cloud.state.waterTemp = 77;
    cloud.state.relay = 1;
    await pass(MIN);
    assert.equal(await read('Pool Water Temperature', 'TemperatureSensor', 'CurrentTemperature'), 25);
    assert.equal(await read('Waterfall', 'Switch', 'On'), true);
    for (const [n, s, c, v] of [
      ['Pool Light', 'Lightbulb', 'On', true], ['Filter Pump', 'Switch', 'On', true], ['Waterfall', 'Switch', 'On', false],
      ['Chlorinator', 'Switch', 'On', false], ['Pool Heater', 'Thermostat', 'TargetTemperature', 30],
      ['Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1], ['Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0],
    ] as [string, string, string, any][]) assert.equal(await tap(n, s, c, v), 'done', `${n} ${c}`);
    assert.deepEqual(pool.sent.map((p) => [p.name, p.params.isOn ?? p.params.Temp ?? p.params.Enabled]), [
      ['SetUIEquipmentCmd', 1], ['SetUIEquipmentCmd', 100], ['SetUIEquipmentCmd', 0], ['SetCHLOREnable', 0],
      ['SetUIHeaterCmd', 86], ['SetHeaterEnable', 1], ['SetHeaterEnable', 0],
    ]);
    assert.deepEqual(cloud.sent, []);
    assert.equal(await read('Pool Heater', 'Thermostat', 'TargetTemperature'), 30);
  });

  it('sets a light show and brightness at home, also on a V2 light', async () => {
    cloud.msp = MSP.replace('<Name>Pool Light</Name>', '<Name>Pool Light</Name><Type>COLOR_LOGIC_UCL</Type><V2-Active>yes</V2-Active>');
    cloud.state.lightState = 6;
    await startAndSwitch();
    assert.equal(await tap('Pool Light', 'Lightbulb', 'Brightness', 40), 'done');
    assert.equal(pool.sent[0].name, 'SetStandAloneLightShow');
    assert.equal(pool.sent[0].params.Brightness, 1);
  });

  for (const [why, code] of [['a timeout', 'ETIMEDOUT'], ['a lost connection', 'ECONNRESET']]) {
    it(`switches after ${why} too`, () => startAndSwitch({}, code));
  }

  it('switches after repeated server errors, and never after one failure', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    cloud.faults = [{ status: 503, data: '' }];
    await pass(5 * MIN);
    assert.equal(route(), 'cloud');
    cloud.faults = Array.from({ length: 9 }, () => ({ status: 502, data: '' }));
    await pass(3 * MIN);
    assert.equal(route(), 'home');
  });

  it('switches at once when Hayward asks for a long wait, and keeps to it', async () => {
    use(HOME);
    await launch();
    await pass(30_000);
    const asked = () => cloud.reads.filter((r) => r === 'GetTelemetryData').length;
    cloud.retryAfter = '1800';
    cloud.faults = [{ status: 503, data: '' }];
    await pass(MIN);
    assert.equal(route(), 'home');
    cloud.retryAfter = null;
    const before = asked();
    await pass(20 * MIN);
    assert.equal(asked(), before);
    assert.equal(route(), 'home');
    await pass(15 * MIN);
    assert.equal(route(), 'cloud');
  });

  describe('while Hayward asks for a long break', () => {
    const goOnBreak = () => {
      const handle = cloud.handle.bind(cloud);
      let asked = 0;
      cloud.retryAfter = '1800';
      cloud.handle = () => {
        asked += 1;
        return { status: 503, data: '' };
      };
      return { asked: () => asked, end: () => ((cloud.handle = handle), (cloud.retryAfter = null)) };
    };

    it('starts at home after a restart', async () => {
      use(HOME);
      await launch();
      await pass(2000);
      const hayward = goOnBreak();
      hb.signalShutdown();
      restart(HOME);
      await launch();
      await pass(MIN);
      assert.equal(route(), 'home');
      assert.equal(await read('Waterfall', 'Switch', 'On'), false);
      await pass(20 * MIN);
      assert.equal(hayward.asked(), 1);
    });

    it('finds the controller soon after a restart, though both were away for long', async () => {
      use(HOME);
      await launch();
      await pass(2000);
      pool.down = true;
      const hayward = goOnBreak();
      hb.signalShutdown();
      restart({ ...HOME, printSupportReport: true });
      await launch();
      await pass(12 * MIN);
      assert.ok(logged('could not load your pool').length <= 2, logs.join('\n'));
      // Asked for, and still not loaded after some tries.
      assert.equal(logged('support report').length, 1);
      pool.down = false;
      await pass(MIN);
      assert.equal(route(), 'home');
      assert.equal(await read('Waterfall', 'Switch', 'On'), false);
      assert.equal(hayward.asked(), 1);
    });

    it('says each reason once per break, also when they take turns', async () => {
      use(HOME);
      await launch();
      await pass(2000);
      goOnBreak();
      pool.down = true;
      hb.signalShutdown();
      restart(HOME);
      await launch();
      await pass(MIN);
      clearLogs();
      let asked = 0;
      (platform.network as any).controller.check = async () => {
        throw new HaywardError(`Reason ${(asked += 1) % 2}.`);
      };
      await pass(5 * MIN);
      assert.ok(asked >= 4, `asked ${asked} times`);
      assert.equal(logged('could not load your pool').length, 2, logs.join('\n'));
    });

    it('finds the controller once it answers, though it was away when the break began', async () => {
      use(HOME);
      await launch();
      await pass(2000);
      pool.down = true;
      const hayward = goOnBreak();
      await pass(2 * MIN);
      assert.equal(route(), 'cloud');
      pool.down = false;
      await pass(MIN);
      assert.equal(route(), 'home');
      assert.equal(hayward.asked(), 1);
    });

    it('comes back home when the controller was away for a while', async () => {
      use(HOME);
      await launch();
      await pass(2000);
      const hayward = goOnBreak();
      await pass(MIN);
      assert.equal(route(), 'home');
      pool.down = true;
      await pass(8 * MIN);
      pool.down = false;
      await pass(MIN);
      assert.equal(route(), 'home');
      assert.equal(hayward.asked(), 1);
    });

    it('does not start one because of a single command', async () => {
      use(HOME);
      await launch();
      await pass(2000);
      const hayward = goOnBreak();
      const tapping = write('Waterfall', 'Switch', 'On', true).catch(() => 'failed');
      await idle(20);
      hayward.end();
      assert.equal(await finish(tapping), 'failed');
      await pass(3 * MIN);
      assert.equal(route(), 'cloud');
    });

    it('ends it early when Hayward takes a command after all', async () => {
      use(HOME);
      await launch();
      await pass(2000);
      const hayward = goOnBreak();
      await pass(MIN);
      assert.equal(route(), 'home');
      hayward.end();
      // An "off" also goes to Hayward when the controller doesn't take it.
      pool.down = true;
      await finish(write('Waterfall', 'Switch', 'On', false));
      pool.down = false;
      await pass(6 * MIN);
      assert.equal(route(), 'cloud');
    });
  });

  it('stays with Hayward after a rejected password, a refusal, or a busy signal', async () => {
    for (const setup of [
      () => { cloud.loginStatus = 401; },
      () => { cloud.loginStatus = 429; },
      () => { cloud.telemetryDown = true; },
      () => { cloud.faults = Array.from({ length: 60 }, () => ({ status: 429, data: '' })); },
    ]) {
      cloud.loginStatus = 200;
      cloud.faults = [];
      cloud.telemetryDown = false;
      forgetSession();
      use(HOME);
      await launch();
      await pass(2000);
      setup();
      if (cloud.loginStatus !== 200) {
        (platform.network!.cloud as any).session.token = null;
        (platform.network!.cloud as any).session.refreshToken = null;
      }
      await pass(10 * MIN);
      assert.equal(route(), 'cloud');
      assert.deepEqual(pool.sent, []);
    }
    cloud.loginStatus = 401;
    cloud.passwordLogins = 0;
    await pass(60 * MIN, 5000);
    assert.ok(cloud.passwordLogins <= 4, `${cloud.passwordLogins} logins`);
  });

  it('keeps the login waits while it is at home, and shows a rejected password', async () => {
    await startAndSwitch();
    cloudUp();
    cloud.loginStatus = 401;
    cloud.passwordLogins = 0;
    await pass(4 * MIN);
    assert.equal(cloud.passwordLogins, 1);
    await pass(30 * MIN, 5000);
    assert.ok(cloud.passwordLogins <= 4);
    // The pool works at home, so the owner only has to be told.
    assert.equal(route(), 'home');
    assert.equal(logged('Hayward rejected the login').length, 1);
  });

  it('goes back by itself, says each switch once, and does not flap', async () => {
    await startAndSwitch();
    await pass(20 * MIN, 5000);
    assert.equal(logged('controls your pool over your home network').length, 1);
    cloudUp();
    await pass(8 * MIN);
    assert.equal(route(), 'cloud');
    assert.equal(logged('uses Hayward again').length, 1);
    await write('Pool Light', 'Lightbulb', 'On', true);
    assert.equal(cloud.sent.length, 1);

    // It fails again at once, then answers every other time.
    cloudDown();
    await pass(4 * MIN);
    assert.equal(route(), 'home');
    clearLogs();
    for (let i = 0; i < 10; i++) {
      cloudUp();
      await pass(70_000);
      cloudDown();
      await pass(5 * MIN);
    }
    assert.equal(route(), 'home');
    assert.equal(logged('uses Hayward again').length, 0);
  });

  it('says so and shows No Response when home fails as well', async () => {
    await startAndSwitch();
    pool.down = true;
    await pass(8 * MIN);
    assert.equal(route(), 'cloud');
    assert.equal(logged('can\'t be used on your home network either').length, 1);
    await assert.rejects(read('Waterfall', 'Switch', 'On'));
    pool.down = false;
    await pass(12 * MIN);
    assert.equal(route(), 'home');
    assert.equal(typeof await read('Waterfall', 'Switch', 'On'), 'boolean');
  });
});

describe('one command, one route', () => {
  /** Hayward gets the command, but the answer never comes. */
  const lostAnswers = () => {
    (platform.network!.cloud as any).data.defaults.adapter = async (config: any) => {
      await cloud.answer(config);
      throw Object.assign(new Error('x'), { code: 'ECONNRESET', config });
    };
  };
  const begin = async (config = {}) => {
    use({ ...HOME, ...config });
    await launch();
    await pass(2000);
  };

  it('never repeats an "on" that may have worked', async () => {
    await begin();
    lostAnswers();
    for (let i = 0; i < 3; i++) {
      await assert.rejects(write('Waterfall', 'Switch', 'On', true));
      mock.timers.tick(5000);
    }
    assert.equal((platform.network as any).outages, 3);
    assert.equal(route(), 'cloud');
    assert.equal(cloud.sent.length, 3);
    assert.deepEqual(pool.sent, []);
  });

  it('repeats an "off" at home at once', async () => {
    await begin();
    lostAnswers();
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    assert.equal(await tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0), 'done');
    assert.deepEqual(pool.sent.map((c) => c.params.isOn ?? c.params.Enabled), [0, 0]);
  });

  it('gets an "off" through within 8 seconds when Hayward hangs', async () => {
    await begin();
    cloud.delay = (name) => (name.startsWith('Set') ? 60_000 : 0);
    const start = Date.now();
    let took = 0;
    const off = write('Waterfall', 'Switch', 'On', false).then(() => (took = Date.now() - start));
    await pass(9000, 250);
    await finish(off);
    assert.ok(took <= 8000, `${took}`);
    assert.equal(pool.sent.length, 1);
    let failed = 0;
    const on = write('Waterfall', 'Switch', 'On', true).catch(() => (failed = Date.now()));
    const began = Date.now();
    await pass(10_000, 250);
    await finish(on);
    assert.ok(failed - began <= 8250);
    assert.equal(pool.sent.length, 1);
  });

  it('sends an "on" at home when it certainly never left, once Hayward is down', async () => {
    await begin();
    cloudDown();
    assert.notEqual(await tap('Waterfall', 'Switch', 'On', true), 'done');
    assert.equal(await tap('Waterfall', 'Switch', 'On', true), 'done');
    assert.equal(pool.sent.length, 1);
    assert.deepEqual(cloud.sent, []);
  });

  it('never sends a refused "on" elsewhere, but does send an "off"', async () => {
    await begin();
    cloud.setStatus = 3;
    await tap('Waterfall', 'Switch', 'On', true);
    assert.deepEqual(pool.sent, []);
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    assert.deepEqual(pool.sent.map((c) => c.params.isOn), [0]);
  });

  it('needs an acknowledgement at home, and never sends the "on" to Hayward', async () => {
    await startAndSwitch();
    cloudUp();
    // Signed in already, so nothing but the rule keeps a command away from it.
    Object.assign((platform.network!.cloud as any).session, { token: 't', userIdValue: '1', expiresAt: Infinity });
    pool.receives = (p) => p.type !== 164;
    // The "off" goes to Hayward, which shows that an "on" could have, too.
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    assert.equal(cloud.sent.length, 1);
    assert.notEqual(await tap('Waterfall', 'Switch', 'On', true), 'done');
    assert.equal(logged('did not confirm the command on your home network').length, 1);
    assert.equal(cloud.sent.length, 1);
  });

  it('notices an acknowledged command that did nothing', async () => {
    await startAndSwitch();
    pool.ignores = true;
    assert.equal(await tap('Waterfall', 'Switch', 'On', true), 'done');
    await pass(MIN);
    assert.equal(await read('Waterfall', 'Switch', 'On'), false);
    assert.equal(logged('reports something else').length, 1);
  });

  it('keeps an "on" that waited behind an "off" from being sent late', async () => {
    await startAndSwitch();
    pool.receives = (p) => !/Data">1</.test(p.payload.toString());
    const on = write('Waterfall', 'Switch', 'On', true).catch(() => 'failed');
    await pass(500, 100);
    const off = write('Waterfall', 'Switch', 'On', false);
    await pass(9000, 250);
    assert.equal(await finish(on), 'failed');
    await finish(off);
    pool.receives = () => true;
    await pass(9000);
    assert.equal(cloud.state.relay, 0);
    assert.equal(pool.sent.length, 1);
  });
});

describe('an old "on" never lands after a newer "off"', () => {
  const later = (n: string, on: boolean) => write(n, 'Switch', 'On', on).then(() => 'done', () => 'failed');

  it('when the "on" is still stuck on the way to Hayward', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    (platform.network as any).outages = 2;
    (platform.network!.cloud as any).data.defaults.adapter = async (config: any) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      throw Object.assign(new Error('x'), { code: 'ENOTFOUND', config });
    };
    const on = later('Waterfall', true);
    await pass(250, 50);
    const off = later('Waterfall', false);
    await pass(12_000, 250);
    assert.equal(await finish(on), 'failed');
    assert.equal(await finish(off), 'done');
    assert.deepEqual(pool.sent.map((c) => c.params.isOn), [0]);
  });

});

describe('only the pool it knows', () => {
  const changes: [string, (xml: string) => string][] = [
    ['another ID', (x) => x.replace('<System-Id>5<', '<System-Id>55<')],
    ['another name', (x) => x.replace('Waterfall', 'Bubbler')],
    ['another kind', (x) => x.replace(/Relay>/g, 'Pump>')],
    ['no heater', (x) => x.replace('<Heater><System-Id>3</System-Id></Heater>', '')],
    ['another pool name', (x) => x.replace('<Name>Pool</Name>', '<Name>Lagoon</Name>')],
  ];
  for (const [what, change] of changes) {
    it(`sends nothing after the controller there turns out to have ${what}`, async () => {
      await startAndSwitch();
      const real = pool.config.bind(pool);
      pool.config = () => change(real());
      pool.checksum = 222;
      await pass(MIN);
      assert.equal(route(), 'cloud');
      for (const on of [true, false]) assert.notEqual(await tap('Waterfall', 'Switch', 'On', on), 'done');
      assert.deepEqual(pool.sent, []);
      assert.ok(logged('has other equipment than your pool').length >= 1);
    });
  }

  it('looks again before a command when it has not heard from it for a while', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    await pass(5 * MIN);
    const real = pool.config.bind(pool);
    pool.config = () => real().replace('Waterfall', 'Bubbler');
    pool.checksum = 222;
    cloudDown();
    assert.notEqual(await tap('Waterfall', 'Switch', 'On', false), 'done');
    assert.deepEqual(pool.sent, []);
  });

  it('accepts more equipment than it knows, and reads the description again without a checksum', async () => {
    pool.checksum = null;
    await startAndSwitch();
    const before = pool.reads.filter((r) => r === 'RequestConfiguration').length;
    const real = pool.config.bind(pool);
    pool.config = () => real().replace('<Relay>', '<Relay><System-Id>77</System-Id><Name>New</Name></Relay><Relay>');
    await pass(11 * MIN, 5000);
    assert.equal(route(), 'home');
    assert.ok(pool.reads.filter((r) => r === 'RequestConfiguration').length > before);
  });
});

describe('a restart without the internet', () => {
  it('brings the same tiles back to life', async () => {
    use();
    await launch();
    const before = { uuids: uuids(), names: names() };
    restart(HOME);
    cloudDown();
    forgetSession();
    await launch();
    await pass(MIN);
    assert.equal(route(), 'home');
    assert.deepEqual({ uuids: uuids(), names: names() }, before);
    cloud.state.relay = 1;
    await pass(MIN);
    assert.equal(await read('Waterfall', 'Switch', 'On'), true);
    assert.equal(await tap('Filter Pump', 'Switch', 'On', true), 'done');
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    assert.equal(logged('no longer lists').length, 0);
    // And Hayward takes over again, with the same tiles.
    cloudUp();
    await pass(8 * MIN);
    assert.equal(route(), 'cloud');
    assert.deepEqual(uuids(), before.uuids);
    assert.equal(await read('Waterfall', 'Switch', 'On'), false);
  });

  it('knows the pool, and can turn things off, with every extra tile on', async () => {
    const all = {
      ...HOME, showAirTemperature: true, showSpaReady: true, showPoolAlert: true, spilloverIds: [1],
      pumpAlertHours: 24, heaterAlertHours: 6, showOfflineAlert: true,
    };
    use(all);
    await launch();
    assert.ok(['Pool Pump Stopped', 'Pool Heater Left On', 'Pool Offline'].every((n) => names().includes(n)));
    cloud.state.heater = 'yes';
    restart(all);
    cloudDown();
    forgetSession();
    await launch();
    await pass(MIN);
    assert.equal(route(), 'home');
    assert.equal(await tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0), 'done');
    assert.equal(cloud.state.heater, 'no');
  });

  it('keeps tiles that the home network leaves out', async () => {
    cloud.msp = BIG_POOL;
    use({ showAirTemperature: true });
    await launch();
    const before = uuids();
    const real = pool.config.bind(pool);
    pool.config = () => real().replace(/<Sensor>.*<\/Sensor>/, '');
    restart({ ...HOME, showAirTemperature: true });
    cloudDown();
    forgetSession();
    await launch();
    await pass(MIN);
    assert.equal(route(), 'home');
    assert.deepEqual(uuids(), before);
  });

  it('does not use a controller that is not the saved pool, or that it has never seen', async () => {
    use();
    await launch();
    const before = uuids();
    const real = pool.config.bind(pool);
    pool.config = () => real().replace('Waterfall', 'Bubbler');
    restart(HOME);
    cloudDown();
    forgetSession();
    await launch();
    await pass(5 * MIN);
    assert.equal(route(), 'cloud');
    assert.deepEqual(uuids(), before);
    assert.equal(logged('has other equipment').filter((l) => l.startsWith('warn')).length, 1);

    pool.config = real;
    use(HOME);
    cloudDown();
    forgetSession();
    clearLogs();
    await launch();
    await pass(5 * MIN);
    assert.deepEqual(names(), []);
    assert.equal(logged('has to load your pool from Hayward once').filter((l) => l.startsWith('warn')).length, 1);
  });

  it('does not use the tiles of another account', async () => {
    use();
    await launch();
    restart({ ...HOME, username: 'other@example.com' });
    cloudDown();
    forgetSession();
    await launch();
    await pass(3 * MIN);
    assert.equal(route(), 'cloud');
  });

  it('is not blocked by a tile whose equipment was already gone', async () => {
    use();
    await launch();
    cloud.msp = MSP.replace('<Relay><System-Id>5</System-Id><Name>Waterfall</Name></Relay>', '');
    restart(HOME);
    await launch();
    assert.equal(logged('no longer lists "Waterfall"').length, 1);
    restart(HOME);
    cloudDown();
    forgetSession();
    await launch();
    await pass(MIN);
    assert.equal(route(), 'home');
    assert.ok(names().includes('Waterfall'));
  });
});

describe('the same rules on both routes', () => {
  it('keeps limits, fire and service mode', async () => {
    cloud.msp = BIG_POOL;
    cloud.state.setpoint = 100;
    await startAndSwitch({ maxPoolTemperature: 85, showFireFeatures: true });
    assert.equal(await tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1), 'done');
    assert.deepEqual(pool.sent.map((c) => c.params.Temp ?? c.params.Enabled), [85, 1]);
    assert.notEqual(await tap('Fire Pit', 'Switch', 'On', true), 'done');
    assert.equal(await tap('Fire Pit', 'Switch', 'On', false), 'done');
    // Once more at the look 5 seconds later: this pool never reports its state.
    assert.deepEqual(pool.sent.slice(2).map((c) => [c.params.equipmentId, c.params.isOn]), [[8, 0], [8, 0]]);
    for (const state of ['2', '3', '4']) {
      cloud.backyardState = state;
      await pass(MIN);
      assert.notEqual(await tap('Waterfall', 'Switch', 'On', true), 'done');
      assert.equal(pool.sent.length, 4);
    }
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
  });

  it('notices service mode that began after Hayward was last heard', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    cloudDown();
    await tap('Waterfall', 'Switch', 'On', true);
    cloud.backyardState = '2';
    await pass(MIN);
    (platform as any).latestTelemetry.byId.get(0)['@_state'] = 1;
    (platform.network as any).controller.snapshot.timestamp = 0;
    const count = pool.sent.length;
    assert.notEqual(await tap('Waterfall', 'Switch', 'On', true), 'done');
    assert.equal(pool.sent.length, count);
  });

  for (const yardId of [0, 9]) {
    it(`reads the controller's own state when its ID is ${yardId}, not that of a missing CSAD`, async () => {
      cloud.msp = BIG_POOL;
      pool.yardId = yardId;
      // Whichever comes last must not win.
      cloud.extraStatus = '<CSAD systemId="0" state="1" airTemp="1" status="0" mode="0"/>';
      await startAndSwitch({ showAirTemperature: true });
      cloud.airTemp = '50';
      await pass(MIN);
      assert.equal(await read('Air Temperature', 'TemperatureSensor', 'CurrentTemperature'), 10);
      cloud.backyardState = '2';
      await pass(MIN);
      assert.notEqual(await tap('Waterfall', 'Switch', 'On', true), 'done');
      assert.deepEqual(pool.sent, []);
    });
  }

  it('does not take a reply without the controller\'s own state', async () => {
    const real = pool.telemetry.bind(pool);
    pool.telemetry = () => real().replace(/<Backyard[^>]*>/, '');
    use(HOME);
    await launch();
    await pass(3 * MIN);
    assert.equal(logged('does not understand').filter((l) => l.startsWith('warn')).length, 1);
  });

  it('shows no invented temperature for a closed pool', async () => {
    cloud.state.waterTemp = -1;
    cloud.state.filterSpeed = 0;
    await startAndSwitch();
    await assert.rejects(read('Pool Water Temperature', 'TemperatureSensor', 'CurrentTemperature'));
    assert.equal(await read('Filter Pump', 'Switch', 'On'), false);
  });

  it('runs an off timer to its end at home', async () => {
    await startAndSwitch({ offTimers: [{ equipmentId: 5, minutes: 5 }] });
    assert.equal(await tap('Waterfall', 'Switch', 'On', true), 'done');
    await pass(7 * MIN);
    assert.equal(cloud.state.relay, 0);
    assert.deepEqual(pool.sent.map((c) => c.params.isOn), [1, 0]);
  });

  it('announces Spa Ready at home', async () => {
    cloud.msp = MSP.replace('<Name>Pool</Name>', '<Name>Pool</Name><Type>BOW_SPA</Type>');
    cloud.state.heater = 'yes';
    await startAndSwitch({ showSpaReady: true });
    assert.equal(await read('Pool Ready', 'ContactSensor', 'ContactSensorState'), 0);
    cloud.state.waterTemp = 88;
    await pass(2 * MIN);
    assert.equal(await read('Pool Ready', 'ContactSensor', 'ContactSensorState'), 1);
  });

  it('calls alarms unknown, not none', async () => {
    use({ ...HOME, showPoolAlert: true });
    await launch();
    await pass(2 * MIN);
    assert.equal(await read('Pool Needs Attention', 'ContactSensor', 'ContactSensorState'), 0);
    cloudDown();
    await pass(4 * MIN);
    assert.equal(route(), 'home');
    await assert.rejects(read('Pool Needs Attention', 'ContactSensor', 'ContactSensorState'));
    assert.equal(logged('alarms are not being checked, because Hayward can\'t be reached').length, 1);
    cloudUp();
    await pass(15 * MIN);
    assert.equal(await read('Pool Needs Attention', 'ContactSensor', 'ContactSensorState'), 0);
    cloudDown();
    await pass(4 * MIN);
    cloud.backyardState = '2';
    await pass(2 * MIN);
    assert.equal(await read('Pool Needs Attention', 'ContactSensor', 'ContactSensorState'), 1);
  });

  it('keeps the address out of the log and the report', async () => {
    await startAndSwitch({ debug: true, printSupportReport: true });
    await tap('Pool Light', 'Lightbulb', 'On', true);
    pool.down = true;
    await pass(5 * MIN);
    // The port is random, so it must not match part of a longer number, such
    // as the 50200 in firmware R0502000.
    const port = new RegExp(`(?<!\\d)${pool.port}(?!\\d)`);
    assert.deepEqual(logs.filter((l) => l.includes('127.0.0.1') || port.test(l)), []);
    assert.equal(logged('controllerAddress: set').length, 1);
  });
});

describe('several commands at once, with an old status', () => {
  const EQUIPMENT: [string, string, string][] = [
    ['Waterfall', 'Switch', 'On'], ['Filter Pump', 'Switch', 'On'], ['Chlorinator', 'Switch', 'On'], ['Pool Light', 'Lightbulb', 'On'],
  ];
  const begin = async () => {
    cloud.msp = BIG_POOL;
    await startAndSwitch();
    (platform.network as any).controller.snapshot.timestamp = Date.now() - 50_000;
  };
  const all = async (taps: [string, string, string, any][]) => {
    const results = taps.map(([n, s, c, v]) => write(n, s, c, v).then(() => 'done', () => 'failed'));
    await pass(9000, 250);
    return finish(Promise.all(results));
  };

  for (const on of [false, true]) {
    it(`turns everything ${on ? 'on' : 'off'}`, async () => {
      await begin();
      const results = await all(EQUIPMENT.map(([n, s, c]) => [n, s, c, on]));
      // The chlorinator can only be turned off at home.
      assert.deepEqual(results, ['done', 'done', on ? 'failed' : 'done', 'done']);
      assert.equal(pool.sent.length, on ? 3 : 4);
    });
  }

  it('does not let one command stop the check that another one waits for', async () => {
    await begin();
    // The answers take a moment, and a check by the plugin itself has begun.
    const { controller } = platform.network as any;
    const answer = pool.transmit.bind(pool);
    pool.transmit = (packets) => void setTimeout(answer, 400, packets);
    const checks: Promise<unknown>[] = [controller.check({ at: Date.now() + 10_000 })];
    const count = pool.reads.length;
    await pass(50, 50);
    checks.push(...EQUIPMENT.map(([n, s, c]) => write(n, s, c, false)));
    // Before the first look whether they worked, which reads again.
    await pass(4500, 250);
    assert.ok(pool.reads.length - count <= 3);
    await finish(Promise.all(checks));
    assert.equal(pool.sent.length, 4);
  });

});

describe('Hayward and the controller don\'t agree (#64)', () => {
  /** Hayward goes on sending this, with a new time. */
  let frozen: string | null = null;
  const begin = async (config = {}) => {
    frozen = null;
    use({ ...HOME, ...config });
    const real = cloud.telemetry.bind(cloud);
    // Only the fake controller asks without going through answer().
    cloud.handle = new Proxy(cloud.handle, {
      apply: (run, self, args) => {
        const reply = Reflect.apply(run, self, args);
        return frozen && /GetTelemetryData/.test(args[0]) && reply.status === 200 ? { status: 200, data: frozen } : reply;
      },
    });
    await launch();
    await pass(2000);
    return () => (frozen = real());
  };
  const offAt = () => platform.accessories.find((a) => a.context.kind === 'heater')!.context.offAt;

  it('says once that Hayward keeps sending an old status, and goes on using it', async () => {
    const freeze = await begin();
    freeze();
    cloud.state.relay = 1;
    await pass(30 * MIN, 5000);
    assert.equal(route(), 'cloud');
    assert.equal(logged('Hayward has shown something else than the controller').length, 1);
    assert.equal(await read('Waterfall', 'Switch', 'On'), false);
  });

  it('compares only what both clearly say', () => {
    const differ = (a: object, b: object) => {
      const [one, two] = [a, b].map((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`@_${k}`, v])));
      return disagree(new Map([[5, one]]), new Map([[5, two]]));
    };
    for (const [a, b] of [
      [{ relayState: '1' }, { relayState: '0' }], [{ enable: 'yes' }, { enable: '0' }], [{ filterSpeed: '50' }, { filterSpeed: '0' }],
      [{ lightState: '6' }, { lightState: '0' }], [{ 'Current-Set-Point': '80' }, { 'Current-Set-Point': '88' }],
    ]) assert.ok(differ(a, b), JSON.stringify([a, b]));
    for (const [a, b] of [
      [{ groupState: '1', enable: '1' }, { groupState: '0', enable: '0' }], [{ enable: 'yes' }, { enable: '1' }],
      [{ enable: 'enabled' }, { enable: '1' }], [{ enable: '1' }, { enable: '' }], [{ relayState: '2' }, { relayState: '1' }],
      [{ lightState: '0' }, { lightState: '7' }], [{ filterState: '7', filterSpeed: '0' }, { filterSpeed: '50' }],
      [{ 'Current-Set-Point': '88' }, { 'Current-Set-Point': '31' }], [{ 'Current-Set-Point': '88' }, { 'Current-Set-Point': '88.0' }],
    ]) assert.ok(!differ(a, b), JSON.stringify([a, b]));
  });

  it('stays with Hayward when it is only a moment behind', async () => {
    const freeze = await begin();
    for (const relay of [1, 0, 1]) {
      freeze();
      cloud.state.relay = relay;
      await pass(100_000);
      frozen = null;
      await pass(MIN);
    }
    assert.equal(route(), 'cloud');
  });

  it('does not go back to an old status after an outage, or end a timer because of it', async () => {
    const freeze = await begin({ offTimers: [{ equipmentId: 3, minutes: 60 }] });
    freeze();
    cloudDown();
    await pass(3 * MIN);
    assert.equal(await tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1), 'done');
    assert.equal(cloud.state.heater, 'yes');
    cloudUp();
    await pass(30 * MIN, 5000);
    assert.equal(route(), 'home');
    assert.ok(offAt());
    await pass(35 * MIN, 5000);
    assert.equal(cloud.state.heater, 'no');
  });

  it('takes only the controller\'s own word that something with a timer is off', async () => {
    const freeze = await begin({ offTimers: [{ equipmentId: 3, minutes: 30 }] });
    freeze();
    assert.equal(await tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1), 'done');
    cloud.state.heater = 'yes';
    await pass(15 * MIN, 5000);
    assert.ok(offAt());
    // Also after an accepted "off", when two readings are enough.
    const { offTimer } = (platform as any).handlers.get(platform.accessories.find((a) => a.context.kind === 'heater')!.UUID);
    offTimer.offAccepted(offTimer.starts);
    for (let i = 0; i < 3; i++) (platform as any).broadcast({ ...platform.latestTelemetry });
    assert.ok(offAt());
  });

  it('sends an "off" home when Hayward accepted it but it never arrived', async () => {
    await begin();
    cloud.state.relay = 1;
    await pass(MIN);
    const accepts = cloud.handle;
    cloud.handle = (xml: string, headers: any) => {
      const reply = accepts.call(cloud, xml, headers);
      if (/SetUIEquipmentCmd/.test(xml)) cloud.state.relay = 1;
      return reply;
    };
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    await pass(MIN);
    assert.equal(cloud.state.relay, 0);
    assert.deepEqual(pool.sent.map((c) => c.params.isOn), [0]);
  });

  it('sends "off" home after 429, 401, 403 and a refusal', async () => {
    await begin();
    const real = (platform.network!.cloud as any).data.defaults.adapter;
    for (const status of [429, 401, 403]) {
      (platform.network!.cloud as any).data.defaults.adapter = async (config: any) =>
        /<Name>Set/.test(config.data) ? { status, data: '', headers: {}, config } : real(config);
      cloud.state.heater = 'yes';
      const count = pool.sent.length;
      assert.equal(await tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0), 'done', `${status}`);
      assert.equal(pool.sent.length, count + 1);
      assert.equal(cloud.state.heater, 'no');
    }
  });

  it('gives a slow Hayward all the time it has without an address', async () => {
    await begin();
    pool.down = true;
    cloud.delay = (name) => (name.startsWith('Set') ? 6000 : 0);
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    assert.equal(cloud.sent.length, 1);
  });

  it('takes a page about maintenance for an outage', async () => {
    await begin();
    (platform.network!.cloud as any).data.defaults.adapter = async (config: any) =>
      ({ status: 200, data: '<html><body>Down for maintenance</body></html>', headers: {}, config });
    await pass(4 * MIN);
    assert.equal(route(), 'home');
  });

  it('stays home while Hayward is only too busy', async () => {
    await begin();
    cloudDown();
    await pass(3 * MIN);
    (platform.network!.cloud as any).data.defaults.adapter = async (config: any) => ({ status: 429, data: '', headers: {}, config });
    Object.assign((platform.network!.cloud as any).session, { token: 't', userIdValue: '1', expiresAt: Infinity });
    await pass(20 * MIN, 5000);
    assert.equal(route(), 'home');
  });

  for (const isDuring of [true, false]) {
    it(`turns it off again when an "on" lands ${isDuring ? 'while' : 'after'} the "off" is sent`, async () => {
      await begin();
      const real = (platform.network!.cloud as any).data.defaults.adapter;
      let aborted = false;
      (platform.network!.cloud as any).data.defaults.adapter = async (config: any) => {
        if (!/<Name>Set/.test(config.data)) return real(config);
        if (!/"IsOn"[^>]*>1</.test(config.data)) throw Object.assign(new Error('x'), { code: 'ECONNRESET', config });
        // Hayward passes it on much later, whatever happens to the request.
        setTimeout(() => (cloud.state.relay = 1), 14_000);
        return new Promise((_, reject) => {
          config.signal.addEventListener('abort', () => {
            aborted = true;
            reject(Object.assign(new Error('x'), { code: 'ERR_CANCELED' }));
          });
        });
      };
      const on = write('Waterfall', 'Switch', 'On', true).catch(() => 'failed');
      await pass(isDuring ? 500 : 9000, 250);
      const off = write('Waterfall', 'Switch', 'On', false);
      await pass(4000, 250);
      assert.equal(aborted, true);
      await finish(off);
      assert.equal(await finish(on), 'failed');
      await pass(2 * MIN);
      assert.equal(cloud.state.relay, 0);
      assert.ok(pool.sent.length >= 2 && pool.sent.every((c) => c.params.isOn === 0));
    });
  }
});

describe('a careful home route (#64)', () => {
  it('takes a lost network for "never sent" only while it was connecting', () => {
    const code = 'EHOSTUNREACH';
    assert.equal(wasSent({ code: 'ENOTFOUND' }), 'not sent');
    for (const err of [{ code, syscall: 'connect' }, { code, cause: { syscall: 'connect' } }, { code, errors: [{ syscall: 'connect' }] }]) {
      assert.equal(wasSent(err), 'not sent');
    }
    for (const syscall of ['read', 'write', undefined]) assert.equal(wasSent({ code, syscall }), 'maybe');
  });

  const heatOn = () => tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 1);

  it('turns a heater on only after it read back a temperature within the maximum', async () => {
    cloud.state.setpoint = 100;
    await startAndSwitch({ maxPoolTemperature: 85 });
    const real = pool.telemetry.bind(pool);
    pool.telemetry = () => real().replace(/Current-Set-Point="\d+"/, 'Current-Set-Point="100"');
    assert.notEqual(await heatOn(), 'done');
    assert.equal(pool.sent.some((c) => c.name === 'SetHeaterEnable'), false);
    pool.telemetry = real;
    assert.equal(await heatOn(), 'done');
  });

  it('warns once when a heater that is on is set above the maximum', async () => {
    Object.assign(cloud.state, { setpoint: 100, heater: 'yes' });
    use({ ...HOME, maxPoolTemperature: 85 });
    await launch();
    await pass(5 * MIN);
    assert.equal(logged('set to 100°F, above the maximum of 85°F').length, 1);
  });

  it('turns off with an earlier check when only the reading fails', async () => {
    await startAndSwitch();
    pool.receives = (p) => p.type !== 300 && p.type !== 1;
    await pass(3000);
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    await pass(4 * MIN);
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    assert.ok(pool.sent.every((c) => c.params.isOn === 0));
    assert.notEqual(await tap('Waterfall', 'Switch', 'On', true), 'done');
  });

  it('never sends a command for another pool to this controller', async () => {
    await startAndSwitch();
    platform.accessories.find((a) => a.displayName === 'Waterfall')!.context.mspSystemId = 77;
    for (const on of [true, false]) assert.notEqual(await tap('Waterfall', 'Switch', 'On', on), 'done');
    assert.deepEqual(pool.sent, []);
  });

  it('notices another device at the address before it turns something on', async () => {
    await startAndSwitch();
    await pass(3000);
    const real = pool.config.bind(pool);
    pool.config = () => real().replace('Waterfall', 'Bubbler');
    pool.checksum = 222;
    for (const on of [true, false]) assert.notEqual(await tap('Waterfall', 'Switch', 'On', on), 'done');
    assert.deepEqual(pool.sent, []);
  });

  it('says at most once a day that the home network comes and goes', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    for (let i = 0; i < 6; i++) {
      pool.down = true;
      await pass(5 * MIN, 2000);
      pool.down = false;
      await pass(12 * MIN, 2000);
    }
    assert.equal(logged('also answers on your home network').length, 1);
    assert.equal(logged('address in your settings can\'t be used').length, 1);
  });

  it('saves nothing new for people without an address', async () => {
    use();
    await launch();
    cloud.msp = MSP.replace('<Relay><System-Id>5</System-Id><Name>Waterfall</Name></Relay>', '');
    restart();
    await launch();
    assert.equal(logged('no longer lists "Waterfall"').length, 1);
    assert.ok(platform.accessories.every((a) => !('unlisted' in a.context)));
  });
});

describe('an "off" is only sure once the controller shows it (#64)', () => {
  const offs = () => pool.sent.map((c) => c.params.isOn ?? c.params.Enabled ?? c.params.Speed);

  it('is sent again when the controller acknowledged it and did nothing', async () => {
    await startAndSwitch();
    cloud.state.relay = 1;
    pool.ignores = true;
    assert.equal(await finish(write('Waterfall', 'Switch', 'On', false).then(() => 'done')), 'done');
    assert.deepEqual(offs(), [0]);
    pool.ignores = false;
    await pass(30_000);
    assert.equal(cloud.state.relay, 0);
    assert.deepEqual(offs(), [0, 0]);
    await pass(3 * MIN);
    assert.deepEqual(offs(), [0, 0]);
  });

  it('is sent once when it worked', async () => {
    await startAndSwitch();
    cloud.state.relay = 1;
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    await pass(3 * MIN);
    assert.deepEqual(offs(), [0]);
  });

  it('gives up after a few tries, and says so', async () => {
    await startAndSwitch();
    cloud.state.relay = 1;
    pool.ignores = true;
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    await pass(10 * MIN);
    assert.deepEqual(offs(), [0, 0, 0, 0, 0]);
    assert.equal(logged('Equipment ID 5 was still on after several "off" commands').length, 1);
  });

  for (const state of [3, 4, 5, 6, 8, 11]) {
    it(`leaves a pump alone that is winding down (state ${state})`, async () => {
      await startAndSwitch();
      cloud.state.filterSpeed = 50;
      cloud.filterState = state;
      pool.ignores = true;
      assert.equal(await tap('Filter Pump', 'Switch', 'On', false), 'done');
      await pass(4 * MIN);
      assert.deepEqual(offs(), [0]);
    });
  }

  it('is not forgotten while the description of the pool is read again', async () => {
    await startAndSwitch();
    cloud.state.relay = 1;
    pool.ignores = true;
    await finish(write('Waterfall', 'Switch', 'On', false));
    pool.ignores = false;
    pool.checksum = 222;
    pool.receives = (p) => p.type !== 1;
    // The first look fails, because the plugin can't compare the pool.
    await pass(18_000);
    assert.equal(cloud.state.relay, 1);
    pool.receives = () => true;
    await pass(2 * MIN);
    assert.equal(cloud.state.relay, 0);
    assert.deepEqual(offs(), [0, 0]);
  });

  it('is looked at once the controller answers again', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    pool.down = true;
    await pass(MIN);
    cloud.state.relay = 1;
    // Hayward says yes, and nothing happens.
    assert.equal(await finish(write('Waterfall', 'Switch', 'On', false).then(() => 'done')), 'done');
    pool.down = false;
    await pass(2 * MIN);
    assert.equal(cloud.state.relay, 0);
    assert.deepEqual(offs(), [0]);
  });

  it('is looked at once for two in a row', async () => {
    await startAndSwitch();
    cloud.state.relay = 1;
    pool.ignores = true;
    await finish(Promise.all([write('Waterfall', 'Switch', 'On', false), write('Waterfall', 'Switch', 'On', false)]));
    pool.ignores = false;
    const { length } = pool.sent;
    await pass(3 * MIN);
    assert.equal(cloud.state.relay, 0);
    assert.equal(pool.sent.length, length + 1);
  });

  it('is looked at when the first of two hangs and the second gets lost', async () => {
    use(HOME);
    await launch();
    await pass(2000);
    cloud.state.relay = 1;
    let sent = 0;
    const http = (platform.network!.cloud as any).data.defaults;
    const { adapter } = http;
    http.adapter = async (config: any) => {
      if (!config.data.includes('SetUIEquipmentCmd')) return adapter(config);
      if (!sent++) await new Promise((resolve) => setTimeout(resolve, 60_000));
      return { status: 200, data: '<Response><Parameters><Parameter name="Status">0</Parameter></Parameters></Response>', headers: {}, config };
    };
    const first = write('Waterfall', 'Switch', 'On', false).catch(() => undefined);
    await pass(500, 100);
    const second = write('Waterfall', 'Switch', 'On', false).catch(() => undefined);
    await pass(12_000, 500);
    await finish(Promise.all([first, second]));
    await pass(MIN);
    assert.equal(cloud.state.relay, 0);
  });

  it('ends as soon as the second "off" worked, so a schedule can turn it on again', async () => {
    await startAndSwitch();
    cloud.state.relay = 1;
    pool.ignores = true;
    await finish(write('Waterfall', 'Switch', 'On', false));
    pool.ignores = false;
    await pass(9000, 500);
    assert.equal(cloud.state.relay, 0);
    cloud.state.relay = 1;
    await pass(3 * MIN);
    assert.equal(cloud.state.relay, 1);
    assert.deepEqual(offs(), [0, 0]);
  });

  it('keeps looking for a late "on" while the pump winds down', async () => {
    await startAndSwitch();
    cloud.state.filterSpeed = 50;
    cloud.filterState = 3;
    pool.receives = (p) => !/isOn/i.test(p.payload.toString());
    await tap('Filter Pump', 'Switch', 'On', true);
    pool.receives = () => true;
    pool.ignores = true;
    await finish(write('Filter Pump', 'Switch', 'On', false).catch(() => undefined));
    await pass(8000);
    pool.ignores = false;
    cloud.filterState = null;
    cloud.state.filterSpeed = 50;
    await pass(MIN);
    assert.equal(cloud.state.filterSpeed, 0);
  });

  it('is not ended by a new temperature for a heater that is off', async () => {
    await startAndSwitch();
    cloud.state.heater = 'yes';
    pool.ignores = true;
    await finish(write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0));
    await finish(write('Pool Heater', 'Thermostat', 'TargetTemperature', 28));
    pool.ignores = false;
    await pass(MIN);
    assert.equal(cloud.state.heater, 'no');
  });
});

describe('spillover and the chlorinator at home (#64)', () => {
  const SPILL = MSP.replace('<Name>Pool</Name>', '<Name>Pool</Name><Supports-Spillover>yes</Supports-Spillover>')
    .replace('<Name>Filter Pump</Name>', '<Name>Filter Pump</Name><Filter-Type>FMT_VARIABLE_SPEED_PUMP</Filter-Type><Min-Pump-Speed>30</Min-Pump-Speed><Max-Pump-Speed>80</Max-Pump-Speed>');
  const SPILLING = 'valvePosition="3" whyFilterIsOn="12"';
  const commands = () => pool.sent.map((c) => [c.name, c.params.Speed ?? c.params.isOn ?? c.params.Enabled]);
  beforeEach(() => {
    cloud.msp = SPILL;
    cloud.filterMore = 'valvePosition="1" whyFilterIsOn="0"';
  });

  it('turns spillover off, never on', async () => {
    await startAndSwitch({ spilloverIds: [1] });
    assert.notEqual(await tap('Pool Spillover', 'Switch', 'On', true), 'done');
    assert.equal(logged('can only turn spillover off over your home network').length, 1);
    assert.deepEqual(commands(), []);
    cloud.state.filterSpeed = 50;
    cloud.filterMore = SPILLING;
    assert.equal(await tap('Pool Spillover', 'Switch', 'On', false), 'done');
    await pass(3 * MIN);
    assert.deepEqual(commands(), [['SetUISpilloverCmd', 0]]);
  });

  it('starts from the saved tiles without the internet, spillover included', async () => {
    use({ spilloverIds: [1] });
    await launch();
    assert.ok(names().includes('Pool Spillover'));
    restart({ ...HOME, spilloverIds: [1] });
    cloudDown();
    forgetSession();
    await launch();
    await pass(MIN);
    assert.equal(route(), 'home');
    assert.ok(names().includes('Pool Spillover'));
  });

  it('sends "off" for spillover to Hayward when the controller at home does not answer', async () => {
    await startAndSwitch({ spilloverIds: [1] });
    cloudUp();
    Object.assign((platform.network!.cloud as any).session, { token: 't', userIdValue: '1', expiresAt: Infinity });
    pool.receives = (p) => p.type !== 311;
    assert.equal(await tap('Pool Spillover', 'Switch', 'On', false), 'done');
    assert.deepEqual(cloud.sent.map((c) => [c.name, c.params.Speed]), [['SetUISpilloverCmd', '0']]);
  });

  it('looks at the pump, and waits while the valve turns', async () => {
    await startAndSwitch({ spilloverIds: [1] });
    cloud.state.filterSpeed = 50;
    cloud.filterMore = 'valvePosition="3" whyFilterIsOn="6"';
    pool.ignores = true;
    assert.equal(await tap('Pool Spillover', 'Switch', 'On', false), 'done');
    assert.equal(pool.sent.length, 1);
    cloud.filterMore = SPILLING;
    pool.ignores = false;
    await pass(MIN);
    assert.equal(cloud.state.filterSpeed, 0);
    assert.equal(pool.sent.length, 2);
  });

  it('turns the chlorinator off with its own command, never on', async () => {
    await startAndSwitch();
    assert.notEqual(await tap('Chlorinator', 'Switch', 'On', true), 'done');
    assert.equal(logged('can only turn a chlorinator off over your home network').length, 1);
    cloud.state.chlorinator = 1;
    assert.equal(await tap('Chlorinator', 'Switch', 'On', false), 'done');
    assert.deepEqual(pool.sent, [{ name: 'SetCHLOREnable', params: { poolId: 1, Enabled: 0 } }]);
    assert.equal(cloud.state.chlorinator, 0);
  });

  const begin = async () => {
    use({ ...HOME, spilloverIds: [1] });
    cloud.state.filterSpeed = 50;
    await launch();
    await pass(2000);
  };

  it('sends no second "off" for the pump once spillover was turned on after it', async () => {
    await begin();
    cloud.delay = (name) => (name === 'SetUIEquipmentCmd' ? 60_000 : 0);
    const off = write('Filter Pump', 'Switch', 'On', false).catch(() => 'failed');
    await pass(1000, 250);
    const on = write('Pool Spillover', 'Switch', 'On', true).then(() => 'done');
    await pass(9000, 250);
    assert.equal(await finish(on), 'done');
    assert.equal(await finish(off), 'failed');
    await pass(3 * MIN);
    assert.deepEqual(pool.sent, []);
    assert.equal(cloud.state.filterSpeed, 50);
  });

  it('does not look at a pump again once spillover was turned on after it', async () => {
    await begin();
    // Hayward says yes, and nothing happens.
    assert.equal(await finish(write('Filter Pump', 'Switch', 'On', false).then(() => 'done')), 'done');
    assert.equal(await finish(write('Pool Spillover', 'Switch', 'On', true).then(() => 'done')), 'done');
    await pass(3 * MIN);
    assert.deepEqual(pool.sent, []);
  });

  it('still looks at the pump when that "on" was refused at home', async () => {
    await startAndSwitch({ spilloverIds: [1] });
    cloud.state.filterSpeed = 50;
    pool.ignores = true;
    assert.equal(await finish(write('Filter Pump', 'Switch', 'On', false).then(() => 'done')), 'done');
    await assert.rejects(finish(write('Pool Spillover', 'Switch', 'On', true)));
    pool.ignores = false;
    await pass(MIN);
    assert.equal(cloud.state.filterSpeed, 0);
    assert.deepEqual(commands(), [['SetUIEquipmentCmd', 0], ['SetUIEquipmentCmd', 0]]);
  });

  it('lets an "off" for spillover pass a pump that is being turned on', async () => {
    await begin();
    cloud.delay = (name) => (name === 'SetUIEquipmentCmd' ? 3000 : 0);
    const on = write('Filter Pump', 'Switch', 'On', true).then(() => 'done', () => 'failed');
    await pass(500, 100);
    const off = write('Pool Spillover', 'Switch', 'On', false).then(() => 'done', () => 'failed');
    await pass(5000, 250);
    assert.deepEqual([await finish(on), await finish(off)], ['done', 'done']);
  });
});

describe('the Check button', () => {
  const check = async (request: object) => {
    let reply: any;
    // Acknowledgements of an earlier answer can still come in.
    await idle(50);
    const { arrived } = pool;
    void checkController({ username: EMAIL, ...request }).then((r) => (reply = r));
    // It loads its parts in real time, which the fake clock knows nothing about.
    const start = performance.now();
    while (!reply && pool.arrived === arrived && performance.now() - start < 5000) await idle(5);
    for (let i = 0; i < 60 && !reply; i++) await pass(1000);
    return reply;
  };
  const tiles = () => platform.accessories.map((a) => a.context);

  it('says what is wrong in plain words, and only reads', async () => {
    use();
    await launch();
    for (const [address, message] of [
      ['', /leave it empty/], [null, /leave it empty/], ['http://x', /not an IP address/], ['8.8.8.8', /home network/],
    ] as const) assert.match((await check({ address, tiles: tiles() })).message, message);
    assert.deepEqual(await check({ address: '127.0.0.1', tiles: tiles() }), { ok: true, themes: [] });
    use({ pumpAlertHours: 24, heaterAlertHours: 6, showOfflineAlert: true });
    await launch();
    assert.deepEqual(await check({ address: '127.0.0.1', tiles: tiles() }), { ok: true, themes: [] });
    pool.themes = themeXml(40, 'Party', step('SetUIEquipmentCmd', { EquipmentID: 5, IsOn: 1 })) + themeXml(41, 'Odd', '');
    assert.deepEqual(await check({ address: '127.0.0.1', tiles: tiles(), config: { notFireEquipmentIds: [5] } }), {
      ok: true,
      themes: [
        { id: 40, name: 'Party', offOnly: null },
        { id: 41, name: 'Odd', offOnly: 'The plugin can\'t read everything this theme does, so it can\'t rule out a fire feature.' },
      ],
    });
    assert.match((await check({ address: '127.0.0.1', tiles: [] })).message, /from Hayward once/);
    // Another account's tiles say nothing about this one.
    assert.match((await check({ address: '127.0.0.1', tiles: tiles(), username: 'x@y.z' })).message, /from Hayward once/);
    pool.down = true;
    const { message } = await check({ address: '127.0.0.1', tiles: tiles() });
    assert.match(message, /did not answer/);
    assert.deepEqual(pool.sent, []);
  });
});
