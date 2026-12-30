import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PageItem, listItems } from '../src/find-pool';
import '../homebridge-ui/public/choices.js';
import { BIG_POOL } from './big-pool';
import { clearLogs, cloud, launch, logged, platform, restart, use } from './harness';

const choices = (globalThis as any).choices;
type Config = Record<string, any>;

const items = (): PageItem[] =>
  listItems(platform.topology!, platform.accessories.map((a) => a.context));
const item = (name: string) => items().find((i) => i.name === name)!;
const shown = (config: Config) =>
  items().filter((i) => choices.isShown(config, i)).map((i) => i.name).sort();
const tiles = () => platform.accessories.map((a) => a.displayName).sort();
const start = async (config: Config = {}) => {
  cloud.msp = BIG_POOL;
  use(config);
  await launch();
};
/** Tick or untick, then restart Homebridge with the new settings. */
const choose = async (config: Config, name: string, on: boolean): Promise<Config> => {
  const next = { ...config, ...choices.setShown(config, items(), item(name), on) };
  restart(next);
  await launch();
  return next;
};

describe('what the settings page ticks', () => {
  const SETTINGS: Config[] = [
    {},
    { exposeRelays: false },
    { exposeRelays: false, exposePumps: false, exposeHeaters: false, exposeLights: false, exposeChlorinator: false },
    { waterTemperatureSensors: 'pool' },
    { waterTemperatureSensors: 'none', showAirTemperature: true },
    { hideEquipmentIds: [1, 4, 5, 22, 99] },
    { hideEquipmentIds: [30], showAirTemperature: true },
    { showFireFeatures: true },
    { notFireEquipmentIds: [8, 9] },
    { showFireFeatures: true, exposeRelays: false },
    { spilloverIds: [20] },
    { spilloverIds: [20, 1], hideEquipmentIds: [20], waterTemperatureSensors: 'none' },
  ];
  for (const config of SETTINGS) {
    it(`matches the tiles for ${JSON.stringify(config)}`, async () => {
      await start(config);
      assert.deepEqual(shown(config), tiles());
      // The page looks at the settings before those tiles exist, too.
      const fresh = listItems(platform.topology!).filter((i) => choices.isShown(config, i));
      assert.equal(fresh.length, tiles().length);
    });
  }

  it('matches an off-only tile that was there before', async () => {
    await start({ notFireEquipmentIds: [9] });
    restart({});
    await launch();
    assert.ok(tiles().includes('Fire Truck Slide'));
    assert.deepEqual(shown({}), tiles());
  });

  it('hides an item and brings it back, for every item', async () => {
    const all = { showAirTemperature: true };
    await start(all);
    const before = tiles();
    for (const name of before) {
      const off = await choose(all, name, false);
      assert.deepEqual(tiles(), before.filter((n) => n !== name));
      await choose(off, name, true);
      assert.deepEqual(tiles(), before);
    }
  });

  it('shows only the ticked relay when relays were off', async () => {
    const off = { exposeRelays: false, showFireFeatures: true };
    await start(off);
    const before = tiles();
    const next = await choose(off, 'Waterfall', true);
    assert.deepEqual(tiles(), [...before, 'Waterfall'].sort());
    await choose(next, 'Deck Jets', true);
    assert.deepEqual(tiles(), [...before, 'Waterfall', 'Deck Jets'].sort());
  });

  it('shows only the ticked temperature when sensors were off', async () => {
    await start({ waterTemperatureSensors: 'none' });
    const before = tiles();
    await choose({ waterTemperatureSensors: 'none' }, 'Spa Water Temperature', true);
    assert.deepEqual(tiles(), [...before, 'Spa Water Temperature'].sort());
  });

  it('keeps Spa Ready when a water temperature is ticked or unticked', async () => {
    const on = { showSpaReady: true };
    await start(on);
    await choose(on, 'Spa Water Temperature', false);
    assert.ok(tiles().includes('Spa Ready'));
    const none = { showSpaReady: true, waterTemperatureSensors: 'none' };
    await start(none);
    await choose(none, 'Pool Water Temperature', true);
    assert.ok(tiles().includes('Spa Ready'));
    assert.ok(!tiles().includes('Spa Water Temperature'));
  });

  it('ticks spillover without touching the water temperature with the same ID', async () => {
    await start();
    const before = tiles();
    const on = await choose({}, 'Spa Spillover', true);
    assert.deepEqual(on, { spilloverIds: [20] });
    assert.deepEqual(tiles(), [...before, 'Spa Spillover'].sort());
    const noTemp = await choose(on, 'Spa Water Temperature', false);
    assert.ok(tiles().includes('Spa Spillover'));
    await choose(noTemp, 'Spa Spillover', false);
    assert.deepEqual(tiles(), before.filter((n) => n !== 'Spa Water Temperature'));
  });

  it('names every tile that a setting takes away', async () => {
    await start();
    const names = (config: Config) => choices.removed(config, items()).map((i: PageItem) => i.name);
    assert.deepEqual(names({}), []);
    assert.deepEqual(names({ exposePumps: false }), ['Filter Pump', 'Jets']);
    assert.deepEqual(choices.removed({ exposePumps: false }, listItems(platform.topology!)), []);
  });

  it('offers a slider for a filter pump named like a fire, once overruled', () => {
    const pump = { id: 4, kind: 'pump', slider: true, sliderFire: 'name' };
    assert.equal(choices.canChoose({}, pump), true);
    assert.equal(choices.canSlide({}, pump), false);
    assert.equal(choices.canSlide({ notFireEquipmentIds: [4] }, pump), true);
    assert.equal(choices.canSlide({ notFireEquipmentIds: [4] }, { ...pump, sliderFire: 'type' }), false);
  });

  it('keeps the numbers of equipment not found now', async () => {
    await start();
    const config = { hideEquipmentIds: [77, 5] };
    const off = choices.setShown(config, items(), item('Deck Jets'), false);
    assert.deepEqual(off, { hideEquipmentIds: [77, 5, 7] });
    assert.deepEqual(choices.setShown(config, items(), item('Waterfall'), true), { hideEquipmentIds: [77] });
  });

  it('never offers a fire feature, unless off-only tiles were asked for', async () => {
    await start();
    for (const name of ['Fire Pit', 'Torch Pump', 'Fire Truck Slide']) {
      assert.equal(choices.canChoose({}, item(name)), false);
      assert.deepEqual(choices.setShown({}, items(), item(name), true), {});
      assert.equal(choices.canSlide({}, item(name)), false);
    }
    assert.equal(choices.canChoose({ notFireEquipmentIds: [8, 9] }, item('Fire Pit')), false);
    assert.equal(choices.canChoose({ notFireEquipmentIds: [8, 9] }, item('Fire Truck Slide')), true);
    assert.equal(choices.canSlide({}, item('Filter Pump')), true);
    assert.equal(choices.canSlide({}, item('Jets')), false);
  });

  it('keeps settings the full form does not know, and drops emptied ones', () => {
    const { schema } = JSON.parse(readFileSync('config.schema.json', 'utf8'));
    const config = { name: 'P', maxSpaTemperature: 90, _bridge: { port: 1 }, extra: 1, disableLogs: true, spilloverIds: [20] };
    const next = { ...config, ...choices.fromForm(schema, { name: 'Q' }) };
    assert.deepEqual(JSON.parse(JSON.stringify(next)), {
      name: 'Q', _bridge: { port: 1 }, extra: 1, disableLogs: true, spilloverIds: [20],
    });
  });

  it('starts only a new setup with the chlorinator off', async () => {
    const config = choices.newSetup();
    await start(config);
    assert.ok(!tiles().includes('Chlorinator'));
    await choose(config, 'Chlorinator', true);
    assert.ok(tiles().includes('Chlorinator'));
  });
});

describe('light shows on the settings page', () => {
  it('lists what each light has, once for lights that are the same', async () => {
    await start();
    const lists = choices.showLists(items());
    assert.deepEqual(lists.map((l: any) => [l.lights, l.shows.length]), [
      [['Pool Light'], 17], [['Spa Light'], 27],
    ]);
    const twins = [{ ...item('Pool Light') }, { ...item('Pool Light'), name: 'Other Light' }];
    assert.deepEqual(choices.showLists(twins)[0].lights, ['Pool Light', 'Other Light']);
  });

  it('marks a saved show no light has, and keeps it', async () => {
    await start();
    const config = { lightShows: ['Party', 'USA', 'Gold'] };
    assert.deepEqual(choices.unavailableShows(config, items()), ['Party']);
    assert.deepEqual(choices.setShow(config, 'Twilight', true), {
      lightShows: ['Party', 'USA', 'Gold', 'Twilight'],
    });
    assert.deepEqual(choices.setShow(config, 'USA', false), { lightShows: ['Party', 'Gold'] });
  });

  it('logs shows no light has once at startup, and says nothing otherwise', async () => {
    await start({ lightShows: ['Party', 'USA'] });
    const warnings = logged('skipped these light shows');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^warn: .*has them: Party\.$/);
    clearLogs();
    restart({ lightShows: ['USA'] });
    await launch();
    assert.deepEqual(logged('skipped these light shows'), []);
  });
});

describe('the controller address on the settings page', () => {
  it('presents the address as optional everywhere, and requires only the login', () => {
    const schema = JSON.parse(readFileSync('config.schema.json', 'utf8'));
    assert.deepEqual(schema.schema.required, ['name', 'username', 'password']);
    assert.match(schema.schema.properties.controllerAddress.title, /Optional/);
    assert.equal(schema.schema.properties.controllerAddress.default, undefined);
    const page = readFileSync('homebridge-ui/public/index.html', 'utf8');
    assert.match(page, /<details id="home">\s*<summary>[^<]*\(optional\)/);
    assert.doesNotMatch(/<input id="address"[^>]*>/.exec(page)![0], /required/);
    // Save depends on the login and nothing else.
    const script = readFileSync('homebridge-ui/public/page.js', 'utf8');
    assert.match(script, /const ready = !form && config\(\)\.username && config\(\)\.password;/);
  });
});

describe('themes on the settings page (#65)', () => {
  const listed = [{ id: 40, name: 'Party', offOnly: null }];

  it('ticks themes, and keeps showing chosen ones that are not listed', () => {
    assert.deepEqual(choices.themeRows({}, [], []), []);
    const tiles = [
      { kind: 'theme', equipmentId: 42, name: 'Old', equipmentName: 'Old' },
      { kind: 'theme', equipmentId: 44, name: 'Gone', equipmentName: 'Gone' }, { kind: 'light', equipmentId: 4 },
    ];
    assert.deepEqual(
      choices.themeRows({ themes: [{ id: 42 }, { id: 43 }] }, listed, tiles).map((r: any) => [r.id, r.name, r.on, r.isLeaving]),
      [[40, 'Party', false, false], [42, 'Old', true, false], [43, 'Theme ID 43', true, false], [44, 'Gone', false, true]],
    );
    const old = { id: 42, name: 'Old' };
    assert.deepEqual(choices.setTheme({ themes: [old] }, { id: 40, realName: 'Party' }, true), { themes: [old, { id: 40, name: 'Party' }] });
    assert.deepEqual(choices.setTheme({ themes: [old] }, { id: 42 }, false), { themes: [] });
  });

  it('asks again when another theme has taken the place of the chosen one', () => {
    const tiles = [{ kind: 'theme', equipmentId: 40, name: 'Party', equipmentName: 'Party' }];
    const now = [{ id: 40, name: 'Hot Spa', offOnly: null }];
    for (const choice of [{ id: 40, name: 'Party' }, { id: 40 }]) {
      const [row] = choices.themeRows({ themes: [choice] }, now, tiles);
      assert.deepEqual([row.name, row.was, row.on, row.isLeaving], ['Hot Spa', 'Party', false, false]);
      const next = choices.setTheme({ themes: [choice] }, row, true);
      assert.deepEqual(next, { themes: [{ id: 40, name: 'Hot Spa' }] });
      assert.equal(choices.themeRows(next, now, tiles)[0].on, true);
    }
  });
});
