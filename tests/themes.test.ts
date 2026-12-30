import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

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
    await start(flip(5) + flip(2, 50) + fire(33), { msp: burner(BIG_POOL, 3), isDown: true });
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
