import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { RefusedError } from '../src/errors';
import { CONTROLLER } from '../src/settings';
import { BIG_POOL } from './big-pool';
import { FakeController, step, themeXml } from './fake-controller';
import {
  clearLogs, cloud, forgetSession, hb, idle, launch, logged, names,
  platform, read, restart, use, write,
} from './harness';

// Themes on the whole plugin, with a fake cloud and a fake controller. What a
// theme really looks like, and what the controller does with it, is not confirmed.

let pool: FakeController;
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
const uuids = () => platform.accessories.map((a) => a.UUID).sort();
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

describe('themes (#65)', () => {
  const PARTY = themeXml(40, 'Party', step('SetUIEquipmentCmd', { PoolID: 1, EquipmentID: 5, IsOn: 1 }) +
    step('SetStandAloneLightShow', { PoolID: 1, LightID: 4, Show: 5, Speed: 4, Brightness: 4, Reserved: 0 }));
  const begin = async (themes = PARTY, config: object = {}) => {
    pool.themes = themes;
    // Without a use, a relay can't be part of a theme.
    cloud.msp = cloud.msp.replace('<Name>Waterfall</Name></Relay>', '<Name>Waterfall</Name><Function>RLY_WATERFALL</Function></Relay>');
    for (const m of themes.matchAll(/<Group><System-Id>(\d+)/g)) pool.themeStates[+m[1]] ??= 0;
    use({ ...HOME, themes: [{ id: 40 }], ...config });
    await launch();
    await pass(2000);
  };
  const on = () => read('Party', 'Switch', 'On');

  it('makes a switch for each ticked theme only, and controls it', async () => {
    await begin(PARTY + PARTY.replace('>40<', '>41<').replace('Party', 'Quiet'));
    assert.ok(names().includes('Party') && !names().includes('Quiet'));
    assert.equal(logged('found the theme "Quiet" (Theme ID 41)').length, 1);
    assert.equal(await on(), false);
    pool.themeStates[40] = 1;
    await pass(MIN);
    assert.equal(await on(), true);
    pool.themeStates[40] = 0;
    await pass(MIN);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    assert.deepEqual(pool.sent.map((c) => [c.name, c.params.GroupID, c.params.Data]), [['RunGroupCmd', 40, 1], ['RunGroupCmd', 40, 0]]);
    assert.deepEqual(cloud.sent, []);
    // The cloud never slowed down for any of this.
    assert.equal(route(), 'cloud');
  });

  it('works while Hayward is down, through the quiet time after a theme', async () => {
    await begin();
    cloudDown();
    await pass(3 * MIN);
    assert.equal(route(), 'home');
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    pool.down = true;
    await pass(12_000);
    pool.down = false;
    clearLogs();
    await pass(2 * MIN);
    assert.equal(route(), 'home');
    assert.equal(await on(), true);
    assert.equal(logged('could not get').length, 0);
  });

  const heat = (temp: number) => step('SetUIHeaterCmd', { PoolID: 1, HeaterID: 3, Temp: temp }) +
    step('SetHeaterEnable', { PoolID: 1, HeaterID: 3, Enabled: 1 });
  const refused: [string, string, object, RegExp][] = [
    ['a fire feature', step('SetUIEquipmentCmd', { PoolID: 1, EquipmentID: 8, IsOn: 1 }), {}, /"Fire Pit", which looks like a fire/],
    ['a fire feature it turns off', step('SetUIEquipmentCmd', { PoolID: 1, EquipmentID: 8, IsOn: 0 }), {}, /fire/],
    ['something named after fire', step('SetUIFilterSpeedCmd', { PoolID: 20, FilterID: 23, Speed: 50 }), {}, /Torch Pump/],
    ['nothing to read', '', {}, /can't read everything/],
    ['an unknown command', step('SetUISomethingCmd', { PoolID: 1, EquipmentID: 5 }), {}, /can't read everything/],
    ['a command without its equipment', step('SetUIEquipmentCmd', { PoolID: 1, IsOn: 1 }), {}, /can't read everything/],
    ['two pieces of equipment in one command', step('SetUIFilterSpeedCmd', { FilterID: 2, EquipmentID: 8, Speed: 5 }), {}, /can't read/],
    ['an unknown extra part', '<Extra>1</Extra>' + step('SetUIEquipmentCmd', { EquipmentID: 5, IsOn: 1 }), {}, /can't read everything/],
    ['an unknown parameter', step('SetUIEquipmentCmd', { EquipmentID: 5, AuxID: 8, IsOn: 1 }), {}, /can't read everything/],
    ['unknown equipment', step('SetUIEquipmentCmd', { PoolID: 1, EquipmentID: 90, IsOn: 1 }), {}, /doesn't know \(Equipment ID 90\)/],
    ['heat above the owner\'s maximum', heat(90), { maxPoolTemperature: 85 }, /to 90°F, above the maximum of 85/],
    ['the same in Celsius', heat(90), { maxPoolTemperature: 30, temperatureUnits: 'C' }, /above the maximum of 86/],
    ['heat above 104°F', heat(110), {}, /above the maximum of 104/],
    ['a heater already set too warm', step('SetHeaterEnable', { HeaterID: 3, Enabled: 1 }), { maxPoolTemperature: 85 }, /to 88°F/],
    ['a temperature that can\'t be °F', heat(30), {}, /can't read everything/],
  ];
  for (const [what, steps, config, why] of refused) {
    it(`never turns on a theme with ${what}, but can turn it off`, async () => {
      cloud.msp = BIG_POOL;
      await begin(themeXml(40, 'Party', steps), config);
      assert.match(logged('Apple Home can turn the theme "Party" off but not on').join(), why);
      assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
      assert.deepEqual(pool.sent, []);
      assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
      assert.equal(pool.sent.length, 1);
    });
  }

  it('allows heat within the maximum, and refuses during service mode', async () => {
    cloud.msp = BIG_POOL;
    await begin(themeXml(40, 'Party', heat(84)), { maxPoolTemperature: 85 });
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    cloud.backyardState = '2';
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.equal(pool.sent.length, 1);
  });

  it('allows a theme that only switches a warm heater off', async () => {
    cloud.msp = BIG_POOL;
    await begin(themeXml(40, 'Party', step('SetHeaterEnable', { HeaterID: 3, Enabled: 0 })), { maxPoolTemperature: 85 });
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('reads a theme again right before it starts it', async () => {
    cloud.msp = BIG_POOL;
    await begin();
    // The checksum stays the same: nobody knows whether it covers themes.
    pool.themes = themeXml(40, 'Party', step('SetUIEquipmentCmd', { EquipmentID: 8, IsOn: 1 }));
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
  });

  it('starts the owner\'s off timers for what the theme turns on', async () => {
    await begin(PARTY, { offTimers: [{ equipmentId: 5, minutes: 5 }] });
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    cloud.state.relay = 1;
    await pass(7 * MIN);
    assert.equal(cloud.state.relay === 0 || cloud.sent.some((c) => c.params.EquipmentID === '5' && c.params.IsOn === '0'), true);
  });

  it('keeps the tile when one reply leaves the theme out, and removes it when unticked', async () => {
    await begin();
    const before = uuids();
    for (const [i, gone] of ['', null].entries()) {
      pool.themes = gone;
      pool.checksum = 300 + i;
      await pass(4 * MIN);
      assert.deepEqual(uuids(), before);
    }
    pool.themes = PARTY;
    pool.checksum = 400;
    await pass(MIN);
    assert.equal(await on(), false);
    restart({ ...HOME, themes: [] });
    await launch();
    assert.ok(!names().includes('Party'));
    assert.equal(names().length, 6);
  });

  it('shows No Response when a theme is no longer listed or its state is not reported', async () => {
    await begin();
    pool.themeStates = {};
    await pass(3 * MIN);
    await assert.rejects(on());
    pool.themeStates = { 40: 0 };
    pool.themes = '';
    pool.checksum = 5;
    await pass(MIN);
    await assert.rejects(on());
    assert.equal(logged('does not list the theme "Party" now').length, 1);
  });

  it('keeps its tile, with one line in the log, after the address is removed', async () => {
    await begin();
    const before = uuids();
    for (const isDown of [false, true]) {
      clearLogs();
      restart({ themes: [{ id: 40 }] });
      if (isDown) cloudDown();
      const arrived = pool.arrived;
      await launch();
      await pass(3 * MIN);
      assert.deepEqual(uuids(), before);
      await assert.rejects(on());
      assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
      assert.equal(logged('themes need the controller address in the plugin settings').length, 1);
      assert.equal(pool.arrived, arrived);
    }
    cloud.loginError = null;
    restart({ ...HOME, themes: [{ id: 40 }] });
    await launch();
    await pass(2000);
    assert.deepEqual(uuids(), before);
    assert.equal(await on(), false);
  });

  it('keeps the tile through a restart without the internet', async () => {
    await begin();
    const before = uuids();
    restart({ ...HOME, themes: [{ id: 40 }] });
    cloudDown();
    forgetSession();
    await launch();
    await pass(MIN);
    assert.deepEqual(uuids(), before);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('names a theme apart from other tiles, and takes a new name once the owner chooses it', async () => {
    await begin(PARTY.replace('Party', 'Waterfall'));
    const before = uuids();
    assert.ok(names().includes('Theme Waterfall'));
    pool.themes = PARTY.replace('Party', 'Dinner');
    restart({ ...HOME, themes: [{ id: 40, name: 'Dinner' }] });
    await launch();
    await pass(2000);
    assert.ok(names().includes('Dinner'));
    assert.deepEqual(uuids(), before);
    assert.equal(await tap('Dinner', 'Switch', 'On', true), 'done');
  });
});

describe('what a theme may turn on (#65)', () => {
  const CHOSEN = { themes: [{ id: 40, name: 'Party' }] };
  const one = (steps: string) => themeXml(40, 'Party', steps);
  const flip = (EquipmentID: number, IsOn = 1) => step('SetUIEquipmentCmd', { EquipmentID, IsOn });
  const start = async (themes: string, config: object = {}, home = (xml: string) => xml, hayward = home) => {
    cloud.msp = hayward(BIG_POOL);
    pool.themes = themes;
    pool.themeStates = { 40: 0 };
    const real = pool.config.bind(pool);
    pool.config = () => home(real());
    use({ ...HOME, ...CHOSEN, ...config });
    await launch();
    await pass(2000);
  };
  const isRefused = async (why: RegExp) => {
    assert.match(logged('Apple Home can turn the theme "Party" off but not on').join(), why);
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
  };

  const same = (xml: string) => xml;
  const noUse = (xml: string) => xml.replace(/(<Name>Waterfall<\/Name>)<Function>\w+<\/Function>/, '$1');
  for (const [what, id, hayward, home] of [
    ['only Hayward says is a fire pit', 5, (x) => x.replace('RLY_WATERFALL', 'RLY_FIREPIT'), noUse],
    ['nobody knows the use of', 5, noUse, same],
    ['has a use this plugin doesn\'t know', 5, (x) => x.replace('RLY_WATERFALL', 'RLY_SOMETHING'), same],
    ['is a fire pit in the yard', 31, (x) => x.replace('<Name>Garden Lights</Name>', '$&<Function>RLY_FIREPIT</Function>'), same],
  ] as [string, number, (xml: string) => string, (xml: string) => string][]) {
    it(`never something that ${what}`, async () => {
      await start(one(flip(id)), {}, home, hayward);
      await isRefused(id === 5 && !/fire/.test(what) ? /doesn't say what that is for/ : /looks like a fire/);
    });
  }

  it('something without a known use once the owner says it is not a fire feature', async () => {
    await start(one(flip(5)), { notFireEquipmentIds: [5] }, noUse);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  const HIDDEN = '<Parameter name="EquipmentID" dataType="int">8</Parameter><Parameter name="IsOn" dataType="int">1</Parameter>';
  const surprises: [string, string][] = [
    ['two lists of parameters', flip(5).replace('</Parameters>', `</Parameters><Parameters>${HIDDEN}</Parameters>`)],
    ['something beside a parameter', flip(5).replace('</Parameters>', '<Other>8</Other></Parameters>')],
    ['something inside a parameter', flip(5).replace('>5<', '>5<Other>8</Other><')],
    ['an ID that this command never has', step('SetUIEquipmentCmd', { EquipmentID: 5, HeaterID: 8, IsOn: 1 })],
    ['a spillover', step('SetUISpilloverCmd', { EquipmentID: 5, Speed: 50 })],
    ['a chlorinator switched like a pump', flip(6)],
  ];
  for (const [what, steps] of surprises) {
    it(`never one with ${what}`, async () => {
      await start(one(steps));
      await isRefused(/can't read everything|doesn't know/);
    });
  }

  it('never one of two with the same ID', async () => {
    await start(one(flip(8)) + one(flip(5)));
    await isRefused(/can't read everything/);
  });

  it('never one that is too warm in between', async () => {
    const heat = (Temp: number) => step('SetUIHeaterCmd', { HeaterID: 3, Temp });
    await start(one(heat(103) + step('SetHeaterEnable', { HeaterID: 3, Enabled: 1 }) + heat(80)), { maxPoolTemperature: 85 });
    await isRefused(/to 103°F, above the maximum of 85/);
  });

  it('never a heater without a known temperature, or anything while the state is unclear', async () => {
    const real = pool.telemetry.bind(pool);
    pool.telemetry = () => real().replace(/ Current-Set-Point="\d+"/, '');
    await start(one(step('SetHeaterEnable', { HeaterID: 3, Enabled: 1 })));
    await isRefused(/has not said how warm/);
    pool.themes = one(flip(5));
    pool.telemetry = () => real().replace(/ state="1"/, ' state=""');
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
    pool.telemetry = real;
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('never another theme that took its place, until the owner chooses that one', async () => {
    await start(one(flip(5)));
    pool.themes = themeXml(40, 'Hot Spa', flip(7));
    // Even in the moment before the plugin has noticed.
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(MIN);
    assert.ok(names().includes('Party') && !names().includes('Hot Spa'));
    await assert.rejects(read('Party', 'Switch', 'On'));
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
    assert.equal(logged('was "Party" when you chose it, and is "Hot Spa" now').length, 1);
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    const before = uuids();
    restart({ ...HOME, themes: [{ id: 40, name: 'Hot Spa' }] });
    await launch();
    await pass(2000);
    assert.deepEqual(uuids(), before);
    assert.equal(await tap('Hot Spa', 'Switch', 'On', true), 'done');
  });

  it('never with a tile from another pool or account', async () => {
    await start(one(flip(5)));
    const { context } = platform.accessories.find((a) => a.context.kind === 'theme')!;
    for (const other of [{ mspSystemId: 77 }, { account: 'someone else' }]) {
      const saved = { ...context };
      Object.assign(context, other);
      for (const on of [true, false]) assert.notEqual(await tap('Party', 'Switch', 'On', on), 'done');
      Object.assign(context, saved);
    }
    assert.deepEqual(pool.sent, []);
  });

  it('shows No Response for a state that is neither on nor off', async () => {
    await start(one(flip(5)));
    assert.equal(await read('Party', 'Switch', 'On'), false);
    pool.themeStates[40] = 2;
    await pass(MIN);
    await assert.rejects(read('Party', 'Switch', 'On'));
  });

  it('counts a theme for the timers of what it turns on and off, also by the ID of a gas burner', async () => {
    const withBurner = (xml: string) => xml.replace('<Heater><System-Id>3</System-Id></Heater>',
      '<Heater><System-Id>3</System-Id><Operation><Heater-Equipment><System-Id>33</System-Id><Name>Gas</Name></Heater-Equipment></Operation></Heater>');
    cloud.msp = withBurner(BIG_POOL);
    pool.themes = one(flip(5) + step('SetHeaterEnable', { HeaterID: 33, Enabled: 1 }));
    pool.themeStates = { 40: 0 };
    use({ ...HOME, ...CHOSEN, offTimers: [{ equipmentId: 5, minutes: 30 }, { equipmentId: 3, minutes: 30 }] });
    await launch();
    await pass(2000);
    const offAt = (id: number) => platform.accessories.find((a) => a.context.equipmentId === id)!.context.offAt;
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    Object.assign(cloud.state, { relay: 1, heater: 'yes' });
    assert.ok(offAt(5) && offAt(3));
    await pass(MIN);
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    Object.assign(cloud.state, { relay: 0, heater: 'no' });
    // Two readings are enough after an "off", instead of ten minutes.
    await pass(2 * MIN);
    assert.deepEqual([offAt(5), offAt(3)], [undefined, undefined]);
  });

  it('an "off" for one nobody can read stops every "on" on its way', async () => {
    await start(one('<Extra>1</Extra>' + flip(5)));
    cloudDown();
    await pass(3 * MIN);
    assert.equal(route(), 'home');
    pool.receives = (p) => !/alias="Data"[^>]*>1</.test(p.payload.toString());
    const on = write('Waterfall', 'Switch', 'On', true).then(() => 'done', () => 'failed');
    await pass(500, 100);
    const off = write('Party', 'Switch', 'On', false);
    await pass(400, 100);
    pool.receives = () => true;
    await pass(10_000, 250);
    assert.equal(await finish(on), 'failed');
    await finish(off);
    assert.deepEqual(pool.sent.map((c) => c.name), ['RunGroupCmd']);
  });

  /** The controller ignores everything for a while after a theme. */
  const goQuiet = () => {
    let until = 0;
    pool.receives = (p) => {
      if (Date.now() < until) return false;
      if (p.type === 317) until = Date.now() + 15_000;
      return true;
    };
  };

  it('an "off" in the quiet time shows the truth, and is sent again after it', async () => {
    await start(one(flip(5)));
    cloudDown();
    await pass(3 * MIN);
    goQuiet();
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    assert.notEqual(await tap('Party', 'Switch', 'On', false), 'done');
    // It could be either now, so the tile must not say "off".
    await assert.rejects(read('Party', 'Switch', 'On'));
    assert.equal(pool.themeStates[40], 1);
    await pass(30_000);
    assert.equal(pool.themeStates[40], 0);
    await pass(30_000);
    assert.equal(await read('Party', 'Switch', 'On'), false);
  });

  it('a newer "on" ends that', async () => {
    await start(one(flip(5)));
    cloudDown();
    await pass(3 * MIN);
    goQuiet();
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    assert.notEqual(await tap('Party', 'Switch', 'On', false), 'done');
    await tap('Party', 'Switch', 'On', true);
    await pass(2 * MIN);
    assert.equal(pool.themeStates[40], 1);
  });

  it('stays calm after a theme command without an answer, too', async () => {
    await start(one(flip(5)), { pollIntervalSeconds: 15 });
    cloudDown();
    await pass(3 * MIN);
    // It starts, but every acknowledgement of that is lost.
    pool.sends = (packets) => packets.filter((p) => p.readUInt32BE(16) !== 1002);
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    pool.sends = (packets) => packets;
    const reads = pool.reads.length;
    // Long enough for one more check, which the controller would ignore.
    await pass(18_000);
    assert.equal(pool.reads.length, reads);
  });

  it('never another one either when the settings hold only the ID', async () => {
    await start(one(flip(5)), { themes: [{ id: 40 }] });
    pool.themes = themeXml(40, 'Hot Spa', flip(7));
    await pass(MIN);
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
  });
});

describe('without a chosen theme, nothing changes (#65)', () => {
  it('loads no theme code, asks for nothing more and says nothing', async () => {
    const run = async (themes: string | null, config: object) => {
      const isTheme = (f: string) => /\/src\/.*theme/.test(f);
      Object.keys(require.cache).filter(isTheme).forEach((f) => delete require.cache[f]);
      forgetSession();
      clearLogs();
      Object.assign(cloud, { sent: [], reads: [] });
      Object.assign(pool, { themes, reads: [] });
      use({ ...HOME, ...config });
      await launch();
      await pass(3 * MIN);
      const tapped = await tap('Pool Light', 'Lightbulb', 'On', true);
      await pass(MIN);
      const loaded = Object.keys(require.cache).filter(isTheme);
      return { tapped, loaded, sent: cloud.sent, reads: cloud.reads, home: pool.reads, names: names(), logs: logged('OmniLogic').filter((l) => !/debug/.test(l)) };
    };
    const party = themeXml(40, 'Party', step('SetUIEquipmentCmd', { EquipmentID: 5, IsOn: 1 }));
    const plain = await run(null, {});
    assert.deepEqual(plain.loaded, []);
    for (const config of [{}, { themes: [] }, { themes: 'all' }, { themes: [{}, { id: 'x' }, null] }]) {
      cloud.state.lightState = 0;
      assert.deepEqual(await run(party, config), plain, JSON.stringify(config));
    }
    // And the same test does notice one that is chosen.
    assert.equal((await run(party, { themes: [{ id: 40 }] })).loaded.length > 0, true);
  });
});

describe('a theme and the equipment in it (#65)', () => {
  const flip = (EquipmentID: number, IsOn = 1) => step('SetUIEquipmentCmd', { EquipmentID, IsOn });
  const fire = (HeaterID: number) => step('SetHeaterEnable', { HeaterID, Enabled: 1 });
  const burner = (xml: string, ...heaters: number[]) => heaters.reduce((x, id) => x.replace(
    `<Heater><System-Id>${id}</System-Id></Heater>`,
    `<Heater><System-Id>${id}</System-Id><Operation><Heater-Equipment><System-Id>33</System-Id><Name>Gas</Name></Heater-Equipment></Operation></Heater>`,
  ), xml);
  /** How fast the pump must run for the pool heater. */
  const needs = (xml: string, speed: number) => xml.replace('<Heater><System-Id>3</System-Id>',
    `$&<Min-Speed-For-Operation>${speed}</Min-Speed-For-Operation>`);
  const limit = (xml: string, max: number) => xml.replace('<Heater><System-Id>3</System-Id>',
    `$&<Min-Settable-Water-Temp>60</Min-Settable-Water-Temp><Max-Settable-Water-Temp>${max}</Max-Settable-Water-Temp>`);
  const start = async (steps: string, { msp = BIG_POOL, isDown = false, config = {}, more = '' } = {}) => {
    cloud.msp = msp;
    pool.themes = themeXml(40, 'Party', steps) + more;
    pool.themeStates = { 40: 0, 41: 0 };
    use({ ...HOME, themes: [{ id: 40, name: 'Party' }, { id: 41, name: 'Dinner' }], ...config });
    await launch();
    await pass(2000);
    if (!isDown) return;
    cloudDown();
    await pass(3 * MIN);
    assert.equal(route(), 'home');
  };
  const isThemeOn = (p: { type: number; payload: Buffer }) => p.type === 317 && /"Data"[^>]*>1</.test(p.payload.toString());
  const later = (n: string, s: string, c: string, v: any) => write(n, s, c, v).then(() => 'done', () => 'failed');
  const party = (on: boolean) => later('Party', 'Switch', 'On', on);

  for (const id of [3, 33]) {
    it(`an old theme never beats a newer "off" to a heater it calls ${id}`, async () => {
      await start(fire(id), { msp: burner(BIG_POOL, 3), isDown: true });
      pool.receives = (p) => !isThemeOn(p);
      const on = party(true);
      await pass(1500, 100);
      const off = later('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0);
      await pass(400, 100);
      pool.receives = () => true;
      await pass(10_000, 250);
      assert.equal(await finish(on), 'failed');
      assert.equal(await finish(off), 'done');
      await pass(3 * MIN);
      assert.deepEqual(new Set(pool.sent.map((c) => `${c.name} ${c.params.Enabled}`)), new Set(['SetHeaterEnable 0']));
      assert.equal(cloud.state.heater, 'no');
    });
  }

  it('never heats above what the heater itself allows, whoever says so', async () => {
    const heat = (Temp: number) => step('SetUIHeaterCmd', { HeaterID: 3, Temp });
    const real = pool.config.bind(pool);
    for (const home of [(x: string) => x, (x: string) => x.replace(/<M\w+-Settable-Water-Temp>\d+<\/M\w+-Settable-Water-Temp>/g, '')]) {
      forgetSession();
      clearLogs();
      pool.config = () => home(real());
      await start(heat(90) + fire(3), { msp: limit(BIG_POOL, 88) });
      assert.match(logged('off but not on').join(), /to 90°F, above the maximum of 88°F/);
      assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
      assert.deepEqual(pool.sent, []);
    }
    forgetSession();
    await start(heat(88) + fire(3), { msp: limit(BIG_POOL, 88) });
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('refuses a burner that two heaters share, but not one of those heaters', async () => {
    const msp = burner(BIG_POOL, 3, 21);
    await start(fire(33), { msp });
    assert.match(logged('off but not on').join(), /a burner that heats more than one pool or spa \(Equipment ID 33\)/);
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    forgetSession();
    await start(fire(3), { msp });
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('waits for an "off" on its way through Hayward before it starts a theme with the same equipment', async () => {
    await start(flip(5));
    const order: string[] = [];
    const { data } = (platform.network!.cloud as any);
    data.defaults.adapter = async (config: any) => {
      if (/SetUIEquipmentCmd/.test(config.data)) {
        await new Promise((resolve) => setTimeout(resolve, 3500));
        order.push('off');
      }
      return cloud.answer(config);
    };
    pool.receives = (p) => (isThemeOn(p) && order.push('theme'), true);
    const off = later('Waterfall', 'Switch', 'On', false);
    await pass(500, 100);
    const on = party(true);
    await pass(9000, 250);
    assert.deepEqual([await finish(off), await finish(on)], ['done', 'done']);
    assert.deepEqual(order, ['off', 'theme']);
    await pass(3 * MIN);
    assert.deepEqual(pool.sent.map((c) => c.name), ['RunGroupCmd']);
    assert.equal(cloud.state.relay, 1);
  });

  it('drops the copy to Hayward of an "off" that already worked at home', async () => {
    await start(flip(5));
    let late = 0;
    (platform.network!.cloud as any).data.defaults.adapter = async (config: any) => {
      if (!/SetUIEquipmentCmd/.test(config.data)) return cloud.answer(config);
      await new Promise((resolve, reject) => {
        setTimeout(resolve, 7500);
        config.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      late += 1;
      return cloud.answer(config);
    };
    const off = later('Waterfall', 'Switch', 'On', false);
    await pass(5500, 250);
    assert.equal(await finish(off), 'done');
    const on = party(true);
    await pass(9000, 250);
    assert.equal(await finish(on), 'done');
    assert.deepEqual(pool.sent.map((c) => c.name), ['SetUIEquipmentCmd', 'RunGroupCmd']);
    assert.equal(late, 0);
  });

  it('starts nothing while such an "off" has no end', async () => {
    await start(flip(5));
    (platform.network!.cloud as any).data.defaults.adapter = () => new Promise(() => undefined);
    pool.receives = (p) => p.type !== 164;
    const off = later('Waterfall', 'Switch', 'On', false);
    await pass(300, 100);
    const on = party(true);
    await pass(9000, 250);
    assert.equal(await finish(on), 'failed');
    await finish(off);
    assert.equal(logged('still being turned off. Try again').length, 1);
    pool.receives = () => true;
    cloud.state.relay = 1;
    // Nothing newer was sent, so that "off" still counts.
    await pass(3 * MIN);
    assert.deepEqual(pool.sent.map((c) => c.name), ['SetUIEquipmentCmd']);
    assert.equal(cloud.state.relay, 0);
  });

  it('an "off" goes on when a newer theme "on" never got as far as being sent', async () => {
    await start(flip(5), { isDown: true });
    cloud.state.relay = 1;
    pool.ignores = true;
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    pool.down = true;
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    pool.down = pool.ignores = false;
    await pass(2 * MIN);
    assert.equal(cloud.state.relay, 0);
  });

  it('a newer theme "on" also ends an "off" that is still being repeated', async () => {
    await start(flip(5), { isDown: true });
    cloud.state.relay = 1;
    pool.ignores = true;
    assert.equal(await tap('Waterfall', 'Switch', 'On', false), 'done');
    pool.ignores = false;
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(4 * MIN);
    assert.equal(cloud.state.relay, 1);
    assert.equal(pool.sent.at(-1)!.name, 'RunGroupCmd');
  });

  it('turning on one item leaves the rest of a failed theme "off" going', async () => {
    await start(flip(5) + flip(2, 50) + fire(33), { msp: needs(burner(BIG_POOL, 3), 40), isDown: true });
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual([cloud.state.relay, cloud.state.filterSpeed, cloud.state.heater], [1, 50, 'yes']);
    await pass(MIN);
    pool.receives = (p) => p.type !== 317;
    assert.notEqual(await tap('Party', 'Switch', 'On', false), 'done');
    pool.receives = () => true;
    assert.equal(await tap('Waterfall', 'Switch', 'On', true), 'done');
    await pass(4 * MIN);
    assert.deepEqual([cloud.state.relay, cloud.state.filterSpeed, cloud.state.heater], [1, 0, 'no']);
    // The theme as a whole would have turned the waterfall off again.
    assert.equal(pool.sent.filter((c) => c.name === 'RunGroupCmd').length, 1);
  });

  it('the same for a theme that nobody can read, as a whole', async () => {
    await start('<Extra>1</Extra>' + flip(2, 50), { isDown: true });
    pool.themeStates[40] = 1;
    pool.receives = (p) => p.type !== 317;
    assert.notEqual(await tap('Party', 'Switch', 'On', false), 'done');
    pool.receives = () => true;
    assert.equal(await tap('Pool Light', 'Lightbulb', 'On', true), 'done');
    await pass(2 * MIN);
    assert.equal(pool.themeStates[40], 0);
  });

  it('an old "on" that arrives after a theme "off" does not last', async () => {
    await start(flip(5), { isDown: true });
    pool.sends = (packets) => packets.filter((p) => p.readUInt32BE(16) !== 1002);
    pool.receives = (p) => p.type !== 164;
    assert.notEqual(await tap('Waterfall', 'Switch', 'On', true), 'done');
    pool.sends = (packets) => packets;
    pool.receives = () => true;
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    cloud.state.relay = 1;
    await pass(3 * MIN);
    assert.equal(cloud.state.relay, 0);
  });

  it('an "off" to a theme stops the "on" of something in it', async () => {
    await start(flip(5) + fire(33), { msp: burner(BIG_POOL, 3), isDown: true });
    pool.receives = (p) => p.type !== 164;
    const on = later('Waterfall', 'Switch', 'On', true);
    await pass(500, 100);
    const off = party(false);
    await pass(400, 100);
    pool.receives = () => true;
    await pass(10_000, 250);
    assert.equal(await finish(on), 'failed');
    assert.equal(await finish(off), 'done');
    assert.ok(pool.sent.every((c) => c.name === 'RunGroupCmd'));
  });

  /** The controller acknowledges everything, and does nothing. */
  const ignoreAfterTheme = (ms = 20_000) => {
    let until = 0;
    pool.receives = (p) => {
      if (p.type === 317 && Date.now() >= until) {
        until = Date.now() + ms;
        pool.ignores = false;
      } else pool.ignores = Date.now() < until;
      return true;
    };
  };
  const DINNER = themeXml(41, 'Dinner', step('SetUIEquipmentCmd', { EquipmentID: 7, IsOn: 1 }));
  const SLOW = { pollIntervalSeconds: 600 };

  it('shows the truth after an "on" that was acknowledged and then ignored', async () => {
    await start(flip(5), { more: DINNER, config: SLOW });
    ignoreAfterTheme();
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    assert.equal(await tap('Dinner', 'Switch', 'On', true), 'done');
    assert.equal(pool.themeStates[41], 0);
    // Long before the next regular check.
    await pass(45_000);
    assert.equal(await read('Dinner', 'Switch', 'On'), false);
    assert.equal(await read('Party', 'Switch', 'On'), true);
    assert.equal(logged('Dinner: the controller accepted your last change but reports something else').length, 1);
  });

  it('sends an "off" that was acknowledged and then ignored again, and shows the truth', async () => {
    await start(flip(5), { config: SLOW });
    ignoreAfterTheme();
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    assert.equal(pool.themeStates[40], 1);
    await pass(45_000);
    assert.equal(pool.themeStates[40], 0);
    assert.equal(await read('Party', 'Switch', 'On'), false);
  });

  it('shows that a theme stays on when the controller ignores every "off"', async () => {
    await start(flip(5), { config: SLOW });
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(MIN);
    pool.ignores = true;
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    await pass(MIN);
    assert.equal(await read('Party', 'Switch', 'On'), true);
    await pass(3 * MIN);
    assert.equal(logged('the theme "Party" was still on after several "off" commands').length, 1);
  });

  it('does not start a theme that was changed since the plugin last read it', async () => {
    await start(flip(5));
    pool.themes = themeXml(40, 'Party', flip(5) + flip(7));
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
    assert.equal(logged('was just changed at the controller').length, 1);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('removes the tile of a theme that is no longer ticked before Hayward answers', async () => {
    await start(flip(5));
    assert.ok(names().includes('Party'));
    restart(HOME);
    cloudDown();
    pool.down = true;
    await launch();
    assert.ok(!names().includes('Party'));
  });
});

describe('which tap was last (#65)', () => {
  const flip = (EquipmentID: number, IsOn = 1) => step('SetUIEquipmentCmd', { EquipmentID, IsOn });
  const fire = step('SetHeaterEnable', { HeaterID: 3, Enabled: 1 });
  const DINNER = themeXml(41, 'Dinner', flip(7));
  const start = async (steps: string, { isDown = true, config = {}, msp = BIG_POOL } = {}) => {
    cloud.msp = msp;
    pool.themes = themeXml(40, 'Party', steps) + DINNER;
    pool.themeStates = { 40: 0, 41: 0 };
    use({ ...HOME, themes: [{ id: 40, name: 'Party' }, { id: 41, name: 'Dinner' }], ...config });
    await launch();
    await pass(2000);
    if (!isDown) return;
    cloudDown();
    await pass(3 * MIN);
    assert.equal(route(), 'home');
  };
  const tapNow = (n: string, s: string, c: string, v: any) => write(n, s, c, v).then(() => 'done', () => 'failed');
  const party = (on: boolean) => tapNow('Party', 'Switch', 'On', on);
  const heater = (on: boolean) => tapNow('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', on ? 1 : 0);
  const waterfall = (on: boolean) => tapNow('Waterfall', 'Switch', 'On', on);
  const isTheme = (c: { name: string }) => c.name === 'RunGroupCmd';
  /** Loses commands of this type, so that one takes long, until told otherwise. */
  const slow = (type: number) => {
    pool.receives = (p) => p.type !== type;
    return () => (pool.receives = () => true);
  };

  for (const first of [true, false]) {
    it(`an "on" waiting behind a slow "${first ? 'on' : 'off'}" at a theme's tile loses to a newer heater "off"`, async () => {
      cloud.state.heater = 'yes';
      await start(fire);
      const goOn = slow(317);
      const one = party(first);
      await pass(300, 100);
      const two = party(true);
      await pass(300, 100);
      const off = heater(false);
      await pass(1500, 100);
      goOn();
      await pass(10_000, 250);
      await finish(one);
      assert.equal(await finish(two), 'failed');
      assert.equal(await finish(off), 'done');
      await pass(3 * MIN);
      assert.equal(cloud.state.heater, 'no');
      assert.ok(!pool.sent.slice(pool.sent.findIndex((c) => c.name === 'SetHeaterEnable')).some((c) => isTheme(c) && c.params.Data === 1));
    });
  }

  for (const isDown of [true, false]) {
    it(`a heater "on" that first lowers its temperature loses to a newer theme "off", ${isDown ? 'at home' : 'over Hayward'}`, async () => {
      await start(fire, { isDown, config: { maxPoolTemperature: 85 } });
      if (!isDown) cloud.delay = (name) => (name === 'SetUIHeaterCmd' ? 3000 : 0);
      const goOn = isDown ? slow(11) : () => undefined;
      const on = heater(true);
      await pass(1000, 100);
      const off = party(false);
      await pass(1000, 100);
      goOn();
      await pass(10_000, 250);
      assert.equal(await finish(on), 'failed');
      assert.equal(await finish(off), 'done');
      cloud.delay = () => 0;
      await pass(3 * MIN);
      assert.equal(cloud.state.heater, 'no');
      const enabled = [...cloud.sent.map((c) => [c.name, c.params.Enabled]), ...pool.sent.map((c) => [c.name, String(!!c.params.Enabled)])];
      assert.deepEqual(enabled.filter(([n, v]) => n === 'SetHeaterEnable' && /true/i.test(String(v))), []);
    });
  }

  it('a theme "off" that had to wait spares what was turned on after it, and turns off the rest', async () => {
    await start(flip(5) + step('SetStandAloneLightShow', { LightID: 4, Show: 3 }));
    cloud.state.lightState = 6;
    const goOn = slow(317);
    const on = party(true);
    await pass(400, 100);
    const off = party(false);
    await pass(400, 100);
    assert.equal(await tapSoon(waterfall(true)), 'done');
    goOn();
    await pass(9000, 250);
    await finish(on);
    assert.equal(await finish(off), 'done');
    await pass(4 * MIN);
    assert.deepEqual([cloud.state.relay, cloud.state.lightState], [1, 0]);
    assert.ok(!pool.sent.some((c) => isTheme(c) && c.params.Data === 0));
  });
  /** Without waiting long enough for anything else to give up. */
  const tapSoon = async (work: Promise<string>) => {
    await pass(600, 100);
    return finish(work);
  };

  for (const isSent of [true, false]) {
    it(`the same while that newer "on" is still being sent${isSent ? '' : ', and "off" counts if it never is'}`, async () => {
      await start(flip(5) + step('SetStandAloneLightShow', { LightID: 4, Show: 3 }));
      Object.assign(cloud.state, { relay: 1, lightState: 6 });
      const { controller } = platform.network as any;
      const real = controller.setEquipmentState.bind(controller);
      controller.setEquipmentState = async (bow: number, id: number, value: number, d: any) => {
        if (id !== 5 || !value) return real(bow, id, value, d);
        await new Promise((resolve) => setTimeout(resolve, 4000));
        if (!isSent) throw new RefusedError('not sent');
        return real(bow, id, value, d);
      };
      const goOn = slow(317);
      const on = party(true);
      await pass(400, 100);
      const off = party(false);
      await pass(400, 100);
      const newer = waterfall(true);
      await pass(2500, 100);
      goOn();
      await pass(9000, 250);
      await finish(on);
      assert.equal(await finish(off), 'done');
      assert.equal(await finish(newer), isSent ? 'done' : 'failed');
      await pass(4 * MIN);
      assert.deepEqual([cloud.state.relay, cloud.state.lightState], [isSent ? 1 : 0, 0]);
    });
  }

  it('a heater "off" that had to wait does not undo a newer theme "on"', async () => {
    await start(fire, { isDown: false });
    cloud.delay = (name) => (name === 'SetHeaterEnable' ? 5000 : 0);
    const on = heater(true);
    await pass(300, 100);
    const off = heater(false);
    await pass(300, 100);
    const newer = party(true);
    await pass(9000, 100);
    await finish(on);
    assert.equal(await finish(newer), 'done');
    assert.equal(await finish(off), 'failed');
    assert.equal(logged('Something newer turned it on').length, 1);
    cloud.delay = () => 0;
    await pass(4 * MIN);
    assert.equal(cloud.state.heater, 'yes');
    assert.ok(![...cloud.sent, ...pool.sent].some((c) => c.name === 'SetHeaterEnable' && /^(0|false)$/i.test(String(c.params.Enabled))));
  });

  it('a theme lets an older "off" go first that arrives while it is still being checked', async () => {
    await start(fire);
    const goOn = slow(147);
    const on = heater(true);
    await pass(300, 100);
    const off = heater(false);
    await pass(300, 100);
    const newer = party(true);
    await pass(3000, 100);
    goOn();
    await pass(9000, 250);
    await finish(on);
    assert.equal(await finish(off), 'done');
    assert.equal(await finish(newer), 'done');
    await pass(4 * MIN);
    assert.equal(cloud.state.heater, 'yes');
    assert.deepEqual(pool.sent.map((c) => [c.name, c.params.Enabled ?? c.params.Data]).slice(-2), [['SetHeaterEnable', 0], ['RunGroupCmd', 1]]);
  });

  for (const isServiced of [true, false]) {
    it(`a second theme that is ${isServiced ? 'refused' : 'started'} does not end the older "off" of the first`, async () => {
      await start(flip(5) + flip(7) + fire);
      pool.themes = pool.themes!.replace(DINNER, themeXml(41, 'Dinner', flip(5)));
      pool.checksum! += 1;
      await pass(MIN);
      Object.assign(cloud.state, { relay: 1, heater: 'yes' });
      pool.themeStates[40] = 1;
      await pass(MIN);
      const goOn = slow(317);
      const first = party(true);
      await pass(300, 100);
      const off = party(false);
      await pass(1200, 100);
      if (isServiced) {
        const real = pool.telemetry.bind(pool);
        // Only once the older "off" has got to the front.
        setTimeout(() => (pool.telemetry = () => real().replace(/ state="1"/, ' state="2"')), 2500);
      }
      const dinner = tapNow('Dinner', 'Switch', 'On', true);
      await pass(3500, 100);
      goOn();
      await pass(9000, 250);
      await finish(first);
      await finish(off);
      assert.equal(await finish(dinner), isServiced ? 'failed' : 'done');
      await pass(3 * MIN);
      assert.equal(cloud.state.heater, 'no');
      assert.equal(cloud.state.relay, isServiced ? 0 : 1);
    });
  }

  it('drops the copy to Hayward of an older "off" that arrived while a theme was being checked', async () => {
    await start(flip(5), { isDown: false });
    let late = 0;
    (platform.network!.cloud as any).data.defaults.adapter = async (config: any) => {
      if (!/SetUIEquipmentCmd/.test(config.data)) return cloud.answer(config);
      const isOff = /"IsOn"[^>]*>(0|False)</i.test(config.data);
      await new Promise((resolve, reject) => {
        setTimeout(resolve, isOff ? 5500 : 3000);
        config.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      if (isOff) late += 1;
      return cloud.answer(config);
    };
    const on = waterfall(true);
    await pass(300, 100);
    const off = waterfall(false);
    await pass(1200, 100);
    // Reading the theme takes until after the "off" has left its tile.
    pool.receives = (p) => p.type !== 1;
    const newer = party(true);
    await pass(1500, 100);
    pool.receives = () => true;
    await pass(12_000, 100);
    await finish(on);
    await finish(off);
    assert.equal(await finish(newer), 'done');
    assert.equal(pool.sent.at(-1)!.name, 'RunGroupCmd');
    assert.equal(late, 0);
  });

  it('counts a heater whose "on" is still on its way', async () => {
    const msp = BIG_POOL.replace('<Heater><System-Id>3</System-Id>', '$&<Min-Speed-For-Operation>50</Min-Speed-For-Operation>');
    await start(step('SetUIFilterSpeedCmd', { FilterID: 2, Speed: 20 }), { isDown: false, msp });
    cloud.delay = (name) => (name === 'SetHeaterEnable' ? 5000 : 0);
    const isOn = heater(true);
    await pass(300, 100);
    const on = party(true);
    await pass(3000, 100);
    assert.equal(await finish(on), 'failed');
    assert.deepEqual(pool.sent, []);
    await finish(isOn);
    cloud.delay = () => 0;
  });

  // Over Hayward this needs the heater's own mark. At home the theme waits behind
  // the temperature command anyway; that case only guards against a regression.
  for (const isDown of [true, false]) {
    it(`counts a heater whose temperature is still being lowered before it goes on, ${isDown ? 'at home' : 'over Hayward'}`, async () => {
      const msp = BIG_POOL.replace('<Heater><System-Id>3</System-Id>', '$&<Min-Speed-For-Operation>50</Min-Speed-For-Operation>');
      await start(step('SetUIFilterSpeedCmd', { FilterID: 2, Speed: 20 }), { isDown, msp, config: { maxPoolTemperature: 85 } });
      if (!isDown) cloud.delay = (name) => (name === 'SetUIHeaterCmd' ? 3000 : 0);
      const goOn = isDown ? slow(11) : () => undefined;
      const isOn = heater(true);
      await pass(300, 100);
      const on = party(true);
      await pass(1500, 100);
      goOn();
      await pass(6000, 250);
      assert.equal(await finish(on), 'failed');
      assert.equal(await finish(isOn), 'done');
      assert.ok(!pool.sent.some(isTheme));
      cloud.delay = () => 0;
    });
  }

  it('forgets a heater that was going on once that failed', async () => {
    const msp = BIG_POOL.replace('<Heater><System-Id>3</System-Id>', '$&<Min-Speed-For-Operation>50</Min-Speed-For-Operation>');
    await start(step('SetUIFilterSpeedCmd', { FilterID: 2, Speed: 20 }), { isDown: false, msp, config: { maxPoolTemperature: 85 } });
    const { api } = platform;
    const lower = api.setHeaterSetpoint;
    api.setHeaterSetpoint = async () => {
      throw new RefusedError('no');
    };
    assert.equal(await finish(heater(true)), 'failed');
    api.setHeaterSetpoint = lower;
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('counts a heater that was just turned on, before any status shows it', async () => {
    const msp = BIG_POOL.replace('<Heater><System-Id>3</System-Id>', '$&<Min-Speed-For-Operation>50</Min-Speed-For-Operation>');
    await start(step('SetUIFilterSpeedCmd', { FilterID: 2, Speed: 20 }), { isDown: false, msp });
    const isOn = heater(true);
    await pass(600, 100);
    assert.equal(await finish(isOn), 'done');
    assert.equal(cloud.state.heater, 'no');
    assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    assert.deepEqual(pool.sent, []);
    // Still, once an "off" for it is confirmed, it no longer counts.
    assert.equal(await tap('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', 0), 'done');
    await pass(1000);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('an "off" while the plugin still asks what a theme does is not lost', async () => {
    await start(fire);
    cloud.state.heater = 'yes';
    const { network } = platform as any;
    const real = network.controller;
    const { config } = real;
    real.config = null;
    let goOn = () => {};
    const check = real.check.bind(real);
    real.check = async () => {
      real.check = check;
      await new Promise<void>((resolve) => (goOn = resolve));
      return real.snapshot;
    };
    const on = party(true);
    await idle(20);
    // It isn't known yet what is in the theme, so this can't find it either.
    real.config = config;
    const off = heater(false);
    await pass(2000, 250);
    assert.equal(await finish(off), 'done');
    goOn();
    await pass(9000, 250);
    assert.equal(await finish(on), 'failed');
    await pass(3 * MIN);
    assert.equal(cloud.state.heater, 'no');
    assert.ok(!pool.sent.some(isTheme));
  });

  it('counts a speed slider and a light from the tap, not from when they settle', async () => {
    await start(flip(2, 60), { config: { pumpSliderEquipmentIds: [2] } });
    const on = tapNow('Filter Pump', 'Fan', 'RotationSpeed', 60);
    await pass(200, 100);
    const off = party(false);
    await pass(9000, 100);
    assert.equal(await finish(on), 'failed');
    assert.equal(await finish(off), 'done');
    await pass(3 * MIN);
    assert.equal(cloud.state.filterSpeed, 0);
    // Moved again after the "off", so it is meant to run.
    void tapNow('Filter Pump', 'Fan', 'RotationSpeed', 60);
    await pass(200, 100);
    const again = party(false);
    await pass(200, 100);
    const last = tapNow('Filter Pump', 'Fan', 'RotationSpeed', 70);
    await pass(9000, 100);
    await finish(again);
    assert.equal(await finish(last), 'done');
    await pass(3 * MIN);
    assert.equal(cloud.state.filterSpeed, 70);
  });

  it('a light changed again after a theme "off" stays on', async () => {
    await start(step('SetStandAloneLightShow', { LightID: 4, Show: 3 }));
    const goOn = slow(164);
    const first = tapNow('Pool Light', 'Lightbulb', 'On', true);
    await pass(500, 100);
    const second = tapNow('Pool Light', 'Lightbulb', 'On', true);
    await pass(200, 100);
    const off = party(false);
    await pass(200, 100);
    const third = tapNow('Pool Light', 'Lightbulb', 'On', true);
    await pass(500, 100);
    goOn();
    await pass(9000, 250);
    await Promise.all([finish(first), finish(second), finish(off)]);
    assert.equal(await finish(third), 'done');
    await pass(3 * MIN);
    assert.equal(cloud.state.lightState, 6);
  });

  for (const ms of [2500, 9000]) {
    it(`an "on" that Hayward accepted and that works only ${ms / 1000} s after a theme "off" does not last`, async () => {
      await start(flip(5), { isDown: false });
      const { data } = (platform.network!.cloud as any);
      const real = data.defaults.adapter;
      const answer = cloud.answer.bind(cloud);
      let late = false;
      data.defaults.adapter = async (config: any) => {
        const reply = await answer(config);
        // Accepted, but nothing has happened yet.
        if (/SetUIEquipmentCmd/.test(config.data) && />(1|True)</.test(config.data)) cloud.state.relay = late ? 1 : 0;
        return reply;
      };
      assert.equal(await tapSoon(waterfall(true)), 'done');
      cloud.state.relay = 0;
      const off = party(false);
      await pass(ms, 250);
      late = true;
      cloud.state.relay = 1;
      await finish(off);
      await pass(3 * MIN);
      data.defaults.adapter = real;
      assert.equal(cloud.state.relay, 0);
    });
  }

  it('a theme that turns something on half a minute later loses to an "off" from before that', async () => {
    await start(flip(5));
    pool.ignores = true;
    assert.equal(await tapSoon(party(true)), 'done');
    pool.ignores = false;
    pool.themeStates[40] = 1;
    await pass(4000, 500);
    const off = waterfall(false);
    await pass(26_000, 500);
    cloud.state.relay = 1;
    await finish(off);
    await pass(3 * MIN);
    assert.equal(cloud.state.relay, 0);
  });

  for (const [what, steps] of [
    ['unknown equipment', flip(90)],
    ['equipment said to be in another pool', step('SetUIEquipmentCmd', { PoolID: 20, EquipmentID: 7, IsOn: 1 })],
  ]) it(`a theme "off" with ${what} in it stops every "on" on its way`, async () => {
    await start(steps);
    const goOn = slow(164);
    const on = waterfall(true);
    await pass(500, 100);
    const off = party(false);
    await pass(400, 100);
    goOn();
    await pass(10_000, 250);
    assert.equal(await finish(on), 'failed');
    assert.equal(await finish(off), 'done');
    assert.deepEqual(pool.sent.map((c) => c.name), ['RunGroupCmd']);
  });

  it('turns off what a theme turned on when its own "off" only changes the flag', async () => {
    await start(flip(5) + flip(7) + fire);
    pool.offIsOnlyAFlag = true;
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(5 * MIN);
    assert.deepEqual([cloud.state.relay, cloud.state.heater], [1, 'yes']);
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    await pass(2 * MIN);
    assert.deepEqual([cloud.state.relay, cloud.state.heater], [0, 'no']);
    assert.equal(logged('is still on').length, 0);
  });

  it('only warns about what was on before the theme, and leaves what was turned on after it', async () => {
    await start(flip(5) + fire);
    pool.offIsOnlyAFlag = true;
    // Turned on at the controller.
    cloud.state.heater = 'yes';
    await pass(MIN);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(5 * MIN);
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    assert.equal(await tapSoon(waterfall(true)), 'done');
    await pass(3 * MIN);
    assert.equal(cloud.state.relay, 1);

    forgetSession();
    cloud.state.relay = 0;
    await pass(3 * MIN);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(5 * MIN);
    cloud.state.heater = 'yes';
    clearLogs();
    pool.sent.length = 0;
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    await pass(3 * MIN);
    assert.equal(cloud.state.relay, 0);
    assert.equal(logged('but Pool Heater is still on. The plugin leaves it on').length <= 1, true);
  });

  it('does not blame an old "on" from Apple Home once it was turned off at the controller', async () => {
    await start(flip(5));
    pool.offIsOnlyAFlag = true;
    assert.equal(await tap('Waterfall', 'Switch', 'On', true), 'done');
    cloud.state.relay = 0;
    await pass(3 * MIN);
    cloud.state.relay = 1;
    await pass(MIN);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(5 * MIN);
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    await pass(3 * MIN);
    assert.equal(cloud.state.relay, 1);
    assert.equal(logged('Waterfall is still on. The plugin leaves it on').length, 1);
  });

  it('leaves on, with one warning, a heater that was on before the theme', async () => {
    await start(flip(5) + fire);
    pool.offIsOnlyAFlag = true;
    cloud.state.heater = 'yes';
    await pass(MIN);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(5 * MIN);
    assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
    await pass(3 * MIN);
    assert.deepEqual([cloud.state.relay, cloud.state.heater], [0, 'yes']);
    assert.equal(logged('the theme "Party" was turned off, but Pool Heater is still on. The plugin leaves it on').length, 1);
  });

  describe('and what a theme may turn on', () => {
    const speed = (Speed: number) => step('SetUIFilterSpeedCmd', { FilterID: 2, Speed });
    const heaterMin = (n: number) => (xml: string) => xml.replace('<Heater><System-Id>3</System-Id>', `$&<Min-Speed-For-Operation>${n}</Min-Speed-For-Operation>`);
    const same = (x: string) => x;
    const noLimits = (x: string) => x.replace(/<M\w\w-Pump-Speed>\d+<\/M\w\w-Pump-Speed>/g, '');
    const noType = (x: string) => x.replace('<Filter-Type>FMT_VARIABLE_SPEED_PUMP</Filter-Type>', '');
    const JETS = (IsOn: number) => step('SetUIEquipmentCmd', { EquipmentID: 22, IsOn });
    const inJets = (x: string) => x.replace('<Type>PMP_SINGLE_SPEED</Type>', '<Type>PMP_SINGLE_SPEED</Type><Function>PMP_JETS</Function>');
    const cases: [string, string, RegExp | null, { msp?: (x: string) => string; heater?: string }?][] = [
      ['5% on a pump that runs at 18 to 100%', speed(5), /to 5%, outside its limits of 18 to 100%/],
      ['250%', speed(250), /to 250%, outside/],
      ['60%', speed(60), null],
      ['stopping it', speed(0), null],
      ['5% by the other command', flip(2, 5), /to 5%, outside/],
      ['"on" without a speed', flip(2, 1), /without a clear speed/],
      ['a speed on a pump without known limits', speed(60), /doesn't say how fast that may run/, { msp: noLimits }],
      ['a speed on a pump of an unknown kind', speed(60), /doesn't say how fast that may run/, { msp: noType }],
      ['20% while the heater is on', speed(20), /to 20%, and the heater needs at least 50%/, { msp: heaterMin(50), heater: 'yes' }],
      ['20% while the heater is off', speed(20), null, { msp: heaterMin(50) }],
      ['20% before it turns on the heater', speed(20) + fire, /needs at least 50%/, { msp: heaterMin(50) }],
      ['55% with the heater', fire + speed(55), null, { msp: heaterMin(50) }],
      ['60% with a heater whose need is unknown', speed(60) + fire, /doesn't say how fast it must run for the heater/],
      ['full speed with such a heater', speed(100) + fire, null],
      ['a pump with one speed', JETS(1), null, { msp: inJets }],
      ['the same at half speed', JETS(50), /has only one speed/, { msp: inJets }],
      ['a relay that is only called an accessory', flip(5), /doesn't say what that is for/, { msp: (x) => x.replace('RLY_WATERFALL', 'RLY_ACCESSORY') }],
      ['equipment said to be in the spa', step('SetUIEquipmentCmd', { PoolID: 20, EquipmentID: 5, IsOn: 1 }), /can't read everything/],
      ['a burner with the ID of a relay', step('SetHeaterEnable', { HeaterID: 5, Enabled: 1 }), /doesn't know \(Equipment ID 5\)/, {
        msp: (x) => x.replace('<Heater><System-Id>3</System-Id></Heater>', '<Heater><System-Id>3</System-Id><Operation><Heater-Equipment><System-Id>5</System-Id></Heater-Equipment></Operation></Heater>'),
      }],
    ];
    for (const [what, steps, why, { msp = same, heater: state = 'no' } = {}] of cases) {
      it(`${why ? 'refuses' : 'allows'} ${what}`, async () => {
        cloud.state.heater = state;
        cloud.msp = msp(BIG_POOL);
        pool.themes = themeXml(40, 'Party', steps);
        pool.themeStates = { 40: 0 };
        use({ ...HOME, themes: [{ id: 40, name: 'Party' }] });
        await launch();
        await pass(2000);
        if (why) assert.match(logged('off but not on').join(), why);
        assert.equal((await tap('Party', 'Switch', 'On', true)) === 'done', !why);
        assert.equal(pool.sent.length, why ? 0 : 1);
        assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
      });
    }

    it('uses the saved limits of a pump when a reply leaves them out', async () => {
      await start(speed(60), { isDown: false });
      const real = pool.config.bind(pool);
      pool.config = () => noLimits(noType(real()));
      pool.checksum = 222;
      assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
      pool.themes = themeXml(40, 'Party', speed(5));
      await pass(MIN);
      assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
    });
  });

  it('never says more than the controller did', async () => {
    await start(flip(5));
    const shown = () => {
      const { S, C } = { S: platform.Service.Switch, C: platform.Characteristic.On };
      const c = platform.accessories.find((a) => a.context.equipmentId === 40 && a.context.kind === 'theme')!.getService(S)!.getCharacteristic(C) as any;
      return c.statusCode === 0 ? c.value : 'No Response';
    };
    assert.equal(shown(), false);
    pool.hidesThemes = true;
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    assert.equal(await read('Party', 'Switch', 'On'), true);
    await pass(MIN);
    // Also without asking, which would hide a tile that was never told.
    assert.equal(shown(), 'No Response');
    await assert.rejects(read('Party', 'Switch', 'On'));
    pool.hidesThemes = false;
    await pass(MIN);
    assert.equal(shown(), true);
    // Another theme in its place, and then none.
    for (const themes of [themeXml(40, 'Other', flip(7)), DINNER]) {
      pool.themes = themes;
      pool.checksum! += 1;
      await pass(2 * MIN);
      assert.equal(shown(), 'No Response');
      await assert.rejects(read('Party', 'Switch', 'On'));
    }
  });

  it('says nothing for a theme whose state was never reported', async () => {
    pool.hidesThemes = true;
    await start(flip(5));
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
    await pass(3 * MIN);
    await assert.rejects(read('Party', 'Switch', 'On'));
  });

  it('makes one tile for a theme that is in the settings twice', async () => {
    await start(flip(5), { isDown: false, config: { themes: [{ id: 40, name: 'Party' }, { id: 40 }, { id: '40', name: 'Other' }] } });
    assert.equal(names().filter((n) => n === 'Party').length, 1);
    assert.equal(new Set(uuids()).size, uuids().length);
    assert.equal(await tap('Party', 'Switch', 'On', true), 'done');
  });

  it('a mistake in the theme code costs no other tile, and "off" still works', async () => {
    await start(flip(5), { isDown: false });
    // The class that the plugin itself uses. On Node 20, import() makes a second one here.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ThemeBook } = require('../src/local/themes') as typeof import('../src/local/themes');
    const oops = () => {
      throw new Error('oops');
    };
    const { read: realRead, whyNot } = ThemeBook.prototype;
    try {
      ThemeBook.prototype.whyNot = oops;
      assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
      assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
      ThemeBook.prototype.read = oops;
      restart({ ...HOME, themes: [{ id: 40, name: 'Party' }] });
      await launch();
      await pass(2000);
      const before = pool.sent.length;
      assert.equal(await tap('Party', 'Switch', 'On', false), 'done');
      assert.equal(pool.sent.length, before + 1);
      assert.notEqual(await tap('Party', 'Switch', 'On', true), 'done');
      assert.equal(pool.sent.length, before + 1);
      await pass(MIN);
      await assert.rejects(read('Party', 'Switch', 'On'));
      assert.equal(await tap('Waterfall', 'Switch', 'On', true), 'done');
      assert.equal(await read('Waterfall', 'Switch', 'On'), true);
      assert.ok(logged('could not read the themes').length > 0);
    } finally {
      Object.assign(ThemeBook.prototype, { read: realRead, whyNot });
    }
    cloud.state.relay = 1;
    const tiles = (platform as any).themeTiles;
    tiles.match = oops;
    clearLogs();
    await pass(MIN);
    assert.ok(logged('could not update the themes').length > 0);
    assert.equal(await read('Waterfall', 'Switch', 'On'), true);
    assert.equal(route(), 'cloud');
  });
});
