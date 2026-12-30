import { beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { MSP } from './fake-cloud';
import { cloud, discover, idle, launch, logged, names, poll, pushed, read, restart, use, write } from './harness';

const LIMITS = '<Filter-Type>FMT_VARIABLE_SPEED_PUMP</Filter-Type><Min-Pump-Speed>30</Min-Pump-Speed><Max-Pump-Speed>80</Max-Pump-Speed>';
const pool = (supports = 'yes', filter = LIMITS) =>
  MSP.replace('<Name>Pool</Name>', `<Name>Pool</Name><Supports-Spillover>${supports}</Supports-Spillover>`)
    .replace('<Name>Filter Pump</Name>', `<Name>Filter Pump</Name>${filter}`);
const TILE = 'Pool Spillover';
const ON = { spilloverIds: [1] };
const set = (v: boolean) => write(TILE, 'Switch', 'On', v);
const shows = () => pushed(TILE, 'Switch', 'On');
const speeds = () => cloud.sent.filter((c) => c.name === 'SetUISpilloverCmd').map((c) => c.params.Speed);
const pump = (speed: number, valve?: number, reason?: number) => {
  cloud.state.filterSpeed = speed;
  cloud.filterMore = [
    valve !== undefined && `valvePosition="${valve}"`,
    reason !== undefined && `whyFilterIsOn="${reason}"`,
  ].filter(Boolean).join(' ');
};
const start = async (config: object = ON) => {
  use(config);
  await discover();
};

describe('Spillover (#59)', () => {
  beforeEach(() => {
    cloud.msp = pool();
    pump(0, 1, 0);
  });

  it('has no tile unless it was chosen', async () => {
    await start({});
    assert.ok(!names().includes(TILE));
  });

  for (const [why, msp] of [
    ['does not list spillover', pool('no')],
    ['no usable speed limits', pool('yes', '')],
    ['not clear which pump', pool().replace('<Heater>', '<Filter><System-Id>8</System-Id><Name>Two</Name></Filter><Heater>')],
    ['may control a flame', pool().replace('Filter Pump', 'Fire Bowl')],
  ]) {
    it(`has no tile, and says why: ${why}`, async () => {
      cloud.msp = msp;
      await start();
      assert.ok(!names().includes(TILE));
      assert.equal(logged(why).filter((l) => l.includes('no spillover switch')).length, 1);
    });
  }

  for (const [last, sent] of [[100, '80'], [10, '30'], [55, '55']] as const) {
    it(`turns on inside the pump's limits, from ${last}%`, async () => {
      cloud.state.lastSpeed = last;
      await start();
      await set(true);
      await set(false);
      assert.deepEqual(speeds(), [sent, '0']);
    });
  }

  for (const [speed, valve, reason, want] of [
    [50, 3, 11, true],
    [50, 1, 12, true],
    [50, 1, 11, false],
    [50, 2, 14, false],
    [0, 3, 0, false],
    // Spillover is what stops it here, not what runs it.
    [50, 1, 19, false],
  ] as const) {
    it(`shows ${want ? 'on' : 'off'} at speed ${speed}, valve ${valve}, reason ${reason}`, async () => {
      pump(speed, valve, reason);
      await start();
      assert.equal(shows(), want);
    });
  }

  it('waits while the valve turns', async () => {
    pump(50, 3, 12);
    await start();
    pump(0, 1, 6);
    await poll();
    assert.equal(shows(), true);
    pump(50, 1, 11);
    await poll();
    assert.equal(shows(), false);
  });

  it('goes back to the real state and says why when nothing happens', async () => {
    await start();
    await set(true);
    assert.equal(shows(), true);
    mock.timers.tick(31_000);
    await poll();
    assert.equal(shows(), false);
    assert.equal(logged('plumbed in reverse').length, 1);
  });

  it('says so when the controller reports nothing about it', async () => {
    pump(0);
    await start();
    await set(true);
    await poll();
    assert.equal(logged("doesn't report whether it is on").length, 1);
  });

  it('logs what the controller reports, only when it changes', async () => {
    await start();
    await poll();
    pump(50, 3, 12);
    await poll();
    assert.deepEqual(logged('controller reports valve').map((l) => l.split('reports ')[1]), [
      'valve position 1, pump state 0, reason 0.',
      'valve position 3, pump state 1, reason 12.',
    ]);
  });

  it('turns off, but not on, during service mode', async () => {
    cloud.backyardState = '2';
    await start();
    await assert.rejects(set(true));
    await set(false);
    assert.deepEqual(speeds(), ['0']);
  });

  it('turns off by itself after a set time', async () => {
    use({ ...ON, offTimers: [{ equipmentId: 1, minutes: 1 }] });
    await launch();
    await set(true);
    pump(50, 3, 12);
    for (let i = 0; i < 5; i++) {
      mock.timers.tick(15_000);
      await idle(12);
    }
    assert.equal(speeds().at(-1), '0');
    assert.ok(speeds().length >= 2);
  });

  const TIMER = { ...ON, offTimers: [{ equipmentId: 1, minutes: 30 }] };
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes * 4; i++) {
      mock.timers.tick(15_000);
      await idle(12);
    }
  };

  it('keeps its timer while the pump is suspended', async () => {
    use(TIMER);
    await launch();
    await set(true);
    pump(0, 3, 5);
    cloud.filterState = 7;
    await pass(15);
    cloud.filterState = null;
    pump(80, 3, 12);
    await pass(20);
    assert.equal(speeds().at(-1), '0');
  });

  it('keeps its timer when the pump runs but the valve does not follow', async () => {
    use(TIMER);
    await launch();
    await set(true);
    pump(80, 1, 11);
    await pass(32);
    assert.equal(shows(), false);
    assert.equal(speeds().at(-1), '0');
  });

  const offs = () => speeds().filter((s) => s === '0').length;

  it('ends its timer with the owner\'s own "off", even before the valve had turned', async () => {
    pump(50, 1, 11);
    use(TIMER);
    await launch();
    await set(true);
    pump(0, 1, 6);
    await pass(1);
    await set(false);
    pump(50, 1, 11);
    await pass(60);
    assert.equal(offs(), 1);
  });

  it('keeps its timer when an "on" may arrive after the "off" that passed it', async () => {
    pump(50, 1, 11);
    use(TIMER);
    await launch();
    cloud.delay = (n) => (n === 'SetUISpilloverCmd' && speeds().length === 0 ? 7000 : 0);
    const on = set(true).catch(() => undefined);
    mock.timers.tick(2500);
    await idle(12);
    const off = set(false).catch(() => undefined);
    for (let i = 0; i < 12; i++) {
      mock.timers.tick(1000);
      await idle(12);
    }
    await Promise.all([on, off]);
    assert.equal(offs(), 1);
    await pass(40);
    assert.ok(offs() > 1);
  });

  it('ends its timer when the pump stops, though nothing is said about the valve', async () => {
    pump(0);
    use(TIMER);
    await launch();
    await set(true);
    pump(80);
    await pass(1);
    await set(false);
    pump(0);
    await pass(5);
    pump(50);
    await pass(60);
    assert.equal(offs(), 1);
  });

  it('leaves a scheduled pump alone after a restart, once spillover ended elsewhere', async () => {
    use(TIMER);
    await launch();
    await set(true);
    pump(80, 3, 12);
    await pass(3);
    pump(50, 1, 11);
    restart(TIMER);
    await launch();
    await pass(60);
    assert.equal(offs(), 0);
  });

  it('ends its timer when spillover was on and is turned off elsewhere', async () => {
    use(TIMER);
    await launch();
    await set(true);
    pump(80, 3, 12);
    await pass(3);
    pump(50, 1, 11);
    await pass(40);
    assert.ok(!speeds().includes('0'));
  });

  for (const [how, more] of [['disappear', ''], ['are empty', 'valvePosition="" whyFilterIsOn=""']]) {
    it(`shows No Response, not an old state, when the fields ${how}`, async () => {
      pump(50, 3, 12);
      await start();
      assert.equal(await read(TILE, 'Switch', 'On'), true);
      cloud.filterMore = more;
      await poll();
      await assert.rejects(read(TILE, 'Switch', 'On'));
    });
  }

  it('does not complain while the valve turns', async () => {
    await start();
    await set(true);
    pump(0, undefined, 6);
    await poll();
    assert.equal(logged("doesn't report whether it is on").length, 0);
  });

  it('is a guess until the first status, so it shows No Response', async () => {
    pump(0);
    await start();
    await assert.rejects(read(TILE, 'Switch', 'On'));
  });

  it('keeps its tile when a reply leaves spillover out, and removes it when unticked', async () => {
    await start();
    cloud.msp = MSP;
    restart(ON);
    await discover();
    assert.ok(names().includes(TILE));
    assert.equal(logged('spilloverIds in config.json').length, 1);
    restart({});
    await discover();
    assert.ok(!names().includes(TILE));
    assert.ok(names().includes('Pool Water Temperature'));
  });
});
