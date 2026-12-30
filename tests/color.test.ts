import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { ALL_SHOW_NAMES, closestColor, colorOf, showsForLight } from '../src/light-shows';
import { MSP } from './fake-cloud';
import { cloud, discover, hb, idle, light, platform, poll, pushed, read, use, write } from './harness';

const useLight = async (type?: string, v2 = false, lightShows: string[] = []) => {
  cloud.msp = MSP.replace(
    '<Name>Pool Light</Name>',
    `<Name>Pool Light</Name>${type ? `<Type>${type}</Type>` : ''}<V2-Active>${v2 ? 'yes' : 'no'}</V2-Active>`,
  );
  use({ lightShows });
  await discover();
};
const set = (c: string, v: number | boolean) => write('Pool Light', 'Lightbulb', c, v);
const wheel = () => ['Hue', 'Saturation'].map((c) => pushed('Pool Light', 'Lightbulb', c));
const showSwitch = (name: string) =>
  platform.accessories
    .find((a) => a.displayName === 'Pool Light')!
    .services.find((s) => s.displayName === name)!
    .getCharacteristic(hb.hap.Characteristic.On);
/** Let the settle time pass, then finish. */
const finish = async (...writes: Promise<unknown>[]) => {
  const all = Promise.all(writes);
  for (let i = 0; i < 6; i++) {
    await idle(5);
    mock.timers.tick(100);
  }
  await all;
  await idle(2);
};
const sent = () => cloud.sent.map((c) => c.params.Show ?? `on=${c.params.IsOn}`);

describe('light color wheel (#19)', () => {
  const UCL = showsForLight('COLOR_LOGIC_UCL', false);
  const OLD = showsForLight('COLOR_LOGIC_4_0', false);
  const V2 = showsForLight('COLOR_LOGIC_UCL', true);
  for (const [said, hue, saturation, ucl, old, v2] of [
    ['blue', 240, 100, 'Deep Blue Sea', 'Deep Blue Sea', 'Deep Blue Sea'],
    ['red', 0, 100, 'Warm Red', 'Sangria', 'Warm Red'],
    ['green', 120, 100, 'Emerald', 'Emerald', 'Emerald'],
    ['purple', 280, 100, 'Vivid Violet', undefined, 'Vivid Violet'],
    ['pale pink', 350, 25, 'Flamingo', undefined, undefined],
    ['orange', 30, 100, undefined, undefined, 'Orange'],
    ['white', 0, 0, 'Cloud White', 'Cloud White', 'Cloud White'],
    ['warm white', 30, 30, undefined, undefined, 'Warm White'],
  ] as const) {
    it(`understands ${said}`, () => {
      for (const [shows, expected] of [[UCL, ucl], [OLD, old], [V2, v2]] as const) {
        if (expected) assert.equal(closestColor({ hue, saturation }, shows)?.name, expected);
      }
    });
  }

  it('returns every distinct color to itself, on every model', () => {
    for (const type of ['COLOR_LOGIC_4_0', 'COLOR_LOGIC_UCL', 'CL_P_COLOR', 'CL_Z_COLOR']) {
      for (const v2 of [false, true]) {
        const shows = showsForLight(type, v2);
        for (const s of shows.filter(colorOf)) {
          assert.deepEqual(colorOf(closestColor(colorOf(s)!, shows)), colorOf(s), s.name);
        }
      }
    }
  });

  it('never picks a moving show, wherever you touch', () => {
    const moving = ['Voodoo Lounge', 'Twilight', 'Tranquility', 'Gemstone', 'USA', 'Mardi Gras', 'Cool Cabaret'];
    assert.ok(moving.every((name) => ALL_SHOW_NAMES.includes(name)));
    for (const shows of [UCL, OLD, V2]) {
      for (let hue = 0; hue <= 360; hue += 5) {
        for (let saturation = 0; saturation <= 100; saturation += 5) {
          assert.ok(!moving.includes(closestColor({ hue, saturation }, shows)!.name));
        }
      }
    }
  });

  it('sends hue and saturation as one command, and shows the real color', async () => {
    await useLight('COLOR_LOGIC_UCL');
    await finish(set('Hue', 236), set('Saturation', 88));
    assert.deepEqual(sent(), ['1']);
    assert.equal(light(), true);
    assert.deepEqual(wheel(), [240, 100]);
  });

  it('waits for the end of a drag', async () => {
    await useLight('COLOR_LOGIC_UCL');
    const writes: Promise<unknown>[] = [];
    for (const hue of [0, 60, 120, 200, 240]) {
      writes.push(set('Hue', hue), set('Saturation', 100));
      await idle(5);
      mock.timers.tick(150);
    }
    await finish(...writes);
    assert.deepEqual(sent(), ['1']);
  });

  it('"off" during a drag wins', async () => {
    await useLight('COLOR_LOGIC_UCL');
    const color = [set('Hue', 240), set('Saturation', 100)];
    await idle(5);
    mock.timers.tick(100);
    await finish(...color, set('On', false));
    assert.deepEqual(sent(), ['on=0']);
    assert.equal(light(), false);
  });

  it('follows a color picked at the pool, and keeps it during a moving show', async () => {
    await useLight('COLOR_LOGIC_UCL');
    cloud.state.lightState = 6;
    cloud.state.currentShow = 7;
    await poll();
    assert.deepEqual(wheel(), [0, 100]);
    cloud.state.currentShow = 15;
    await poll();
    assert.deepEqual(wheel(), [0, 100]);
    assert.equal(await read('Pool Light', 'Lightbulb', 'Hue'), 0);
  });

  for (const order of ['first', 'last']) {
    it(`a show in a scene beats the saved color, sent ${order}`, async () => {
      await useLight('COLOR_LOGIC_UCL', true, ['Mardi Gras']);
      const show = () => showSwitch('Mardi Gras').handleSetRequest(true);
      const writes = order === 'first' ? [show()] : [];
      writes.push(set('On', true) as any, set('Brightness', 40) as any, set('Hue', 240) as any, set('Saturation', 100) as any);
      if (order === 'last') writes.push(show());
      await finish(...writes);
      assert.deepEqual(sent(), ['15']);
      assert.equal(cloud.sent[0].params.Brightness, '1');
      assert.equal(showSwitch('Mardi Gras').value, true);
    });
  }

  it('a scene with a color replaces the show that is playing', async () => {
    await useLight('COLOR_LOGIC_UCL', false, ['Mardi Gras']);
    cloud.state.lightState = 6;
    cloud.state.currentShow = 15;
    await poll();
    await finish(
      set('On', true), set('Hue', 0), set('Saturation', 100),
      showSwitch('Mardi Gras').handleSetRequest(false) as any,
    );
    assert.deepEqual(sent(), ['7']);
    assert.equal(light(), true);
  });

  it('a scene that only turns the light on leaves it on', async () => {
    await useLight('COLOR_LOGIC_UCL', false, ['Mardi Gras']);
    cloud.state.lightState = 6;
    cloud.state.currentShow = 15;
    await poll();
    await finish(set('On', true), showSwitch('Mardi Gras').handleSetRequest(false) as any);
    assert.deepEqual(sent(), ['on=1']);
    assert.equal(light(), true);
  });

  it('does nothing in service mode', async () => {
    await useLight('COLOR_LOGIC_UCL');
    cloud.backyardState = '2';
    await poll();
    await assert.rejects(set('Hue', 240));
    assert.equal(cloud.sent.length, 0);
  });

  it('is only there when the light model is known', async () => {
    const { Service: S, Characteristic: C } = hb.hap;
    await useLight();
    const bulb = platform.accessories.find((a) => a.displayName === 'Pool Light')!.getService(S.Lightbulb)!;
    assert.equal(bulb.testCharacteristic(C.Hue), false);
    assert.equal(bulb.testCharacteristic(C.Saturation), false);
  });
});
