import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';

import { MSP } from './fake-cloud';
import {
  characteristic, cloud, discover, forgetSession, idle, launch, logged, logs, names, platform, poll, pushed, read, restart, storage, use, write,
} from './harness';
import { savedReport } from '../src/support-report';

const MIN = 60_000;
/** Time passes with a status check every 30 seconds. */
const wait = async (ms: number) => {
  for (let left = ms; left > 0; left -= 30_000) {
    mock.timers.tick(Math.min(left, 30_000));
    await idle(12);
  }
};
const heat = (v: number) => write('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState', v);
const heating = () => pushed('Pool Heater', 'Thermostat', 'CurrentHeatingCoolingState');
const target = () => pushed('Pool Heater', 'Thermostat', 'TargetHeatingCoolingState');
const count = (text: string) => logged(text).length;

describe('Heating only while it runs (#52)', () => {
  const machines = (...states: string[]) => {
    cloud.msp = MSP.replace(
      '<Heater><System-Id>3</System-Id>',
      `<Heater><System-Id>3</System-Id>${states
        .map((_, i) => `<Operation><Heater-Equipment><System-Id>${20 + i}</System-Id></Heater-Equipment></Operation>`)
        .join('')}`,
    );
    cloud.extraStatus = states.map((s, i) => `<Heater systemId="${20 + i}" heaterState="${s}"/>`).join('');
  };
  for (const [enable, states, wantTarget, wantHeating] of [
    ['yes', ['0'], 1, 0],
    ['yes', ['1'], 1, 1],
    ['no', ['1'], 0, 1],
    ['yes', ['2'], 1, 0],
    ['yes', ['3'], 1, 0],
    ['yes', ['0', '1'], 1, 1],
    ['yes', ['0', '0'], 1, 0],
  ] as const) {
    it(`switched ${enable === 'yes' ? 'on' : 'off'}, machine state ${states.join(' and ')}`, async () => {
      machines(...states);
      cloud.state.heater = enable;
      await discover();
      assert.deepEqual([target(), heating()], [wantTarget, wantHeating]);
      assert.equal(await read('Pool Heater', 'Thermostat', 'CurrentHeatingCoolingState'), wantHeating);
    });
  }

  it('shows an unknown state as heating, and says so once', async () => {
    machines('9');
    await discover();
    await poll();
    assert.equal(heating(), 1);
    assert.equal(count("doesn't know (9)"), 1);
  });

  it('follows the switch when no machine reports, and says so once', async () => {
    cloud.state.heater = 'yes';
    await discover();
    await poll();
    assert.deepEqual([target(), heating()], [1, 1]);
    assert.equal(count('does not say whether it is running'), 1);
  });

  it('keeps the machines when a reply leaves them out', async () => {
    machines('0');
    cloud.state.heater = 'yes';
    await discover();
    cloud.msp = MSP;
    restart();
    await discover();
    assert.equal(heating(), 0);
  });
});

describe('chlorinator commands (#53)', () => {
  const off = () => write('Chlorinator', 'Switch', 'On', false);
  it('goes back to the real state when nothing changed', async () => {
    cloud.state.chlorinator = 1;
    await discover();
    await off();
    await wait(MIN);
    assert.equal(pushed('Chlorinator', 'Switch', 'On'), true);
    assert.equal(count('Chlorinator: the controller accepted your last change but reports something else'), 1);
  });
  it('stays quiet when it worked', async () => {
    cloud.state.chlorinator = 1;
    await discover();
    await off();
    cloud.state.chlorinator = 0;
    await wait(MIN);
    assert.equal(pushed('Chlorinator', 'Switch', 'On'), false);
    assert.equal(logs.filter((l) => l.startsWith('warn: Chlorinator')).length, 0);
  });
  for (const answer of ['', ' enable=""']) it(`does not call a missing answer success (${answer || 'none'})`, async () => {
    const telemetry = cloud.telemetry.bind(cloud);
    cloud.telemetry = () => telemetry().replace(/(<Chlorinator[^>]*) enable="\d"/, `$1${answer}`);
    await discover();
    assert.equal(count("doesn't report whether it is on"), 0);
    await off();
    await wait(MIN);
    assert.equal(count("doesn't report whether it is on"), 1);
  });

  it('does not go on showing "on" when it stops saying so', async () => {
    cloud.state.chlorinator = 1;
    await discover();
    assert.equal(await read('Chlorinator', 'Switch', 'On'), true);
    const telemetry = cloud.telemetry.bind(cloud);
    cloud.telemetry = () => telemetry().replace(/(<Chlorinator[^>]*) enable="\d"/, '$1 enable=""');
    await poll();
    await assert.rejects(read('Chlorinator', 'Switch', 'On'));
  });
});

describe('turn off after a set time (#61)', () => {
  const timer = (equipmentId: number, minutes: number) => ({ offTimers: [{ equipmentId, minutes }] });
  const start = async (config: object) => {
    use(config);
    await launch();
  };
  const sent = () => cloud.sent.map((c) => c.params.IsOn ?? c.params.Enabled ?? `show ${c.params.Show}`);

  it('turns a relay off when its time is up, once', async () => {
    await start(timer(5, 10));
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    await wait(9 * MIN);
    assert.deepEqual(sent(), ['1']);
    await wait(MIN);
    cloud.state.relay = 0;
    assert.deepEqual(sent(), ['1', '0']);
    await wait(20 * MIN);
    assert.deepEqual(sent(), ['1', '0']);
  });

  it('works for a heater, a light and a pump too', async () => {
    use({ offTimers: [2, 3, 4].map((equipmentId) => ({ equipmentId, minutes: 5 })) });
    await launch();
    await write('Pool Light', 'Lightbulb', 'On', true);
    await write('Filter Pump', 'Switch', 'On', true);
    await heat(1);
    Object.assign(cloud.state, { heater: 'yes', lightState: 6, filterSpeed: 100 });
    cloud.sent = [];
    await wait(6 * MIN);
    assert.deepEqual(cloud.sent.map((c) => c.name).sort(), ['SetHeaterEnable', 'SetUIEquipmentCmd', 'SetUIEquipmentCmd']);
    assert.ok(sent().every((v) => v === '0' || v === 'False'));
  });

  it('survives a restart, and turns it off late rather than never', async () => {
    await start(timer(5, 10));
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    await wait(MIN);
    mock.timers.setTime(Date.now() + 60 * MIN);
    restart(timer(5, 10));
    await launch();
    await wait(30_000);
    assert.deepEqual(sent(), ['1', '0']);
  });

  it('tries again when the controller refuses', async () => {
    await start(timer(5, 1));
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    cloud.setStatus = 5;
    await wait(2 * MIN);
    assert.ok(count('The plugin keeps trying') === 1);
    cloud.setStatus = 0;
    cloud.sent = [];
    await wait(2 * MIN);
    assert.equal(sent()[0], '0');
  });

  it('forgets the timer when it was turned off, or the timer removed', async () => {
    await start(timer(5, 5));
    await write('Waterfall', 'Switch', 'On', true);
    await write('Waterfall', 'Switch', 'On', false);
    await wait(10 * MIN);
    assert.deepEqual(sent(), ['1', '0']);
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    restart();
    await launch();
    await wait(10 * MIN);
    assert.deepEqual(sent(), ['1', '0', '1']);
  });

  it('leaves alone what was turned on at the pool', async () => {
    await start(timer(5, 1));
    cloud.state.relay = 1;
    await wait(5 * MIN);
    assert.deepEqual(sent(), []);
  });

  it('ignores a timer that makes no sense', async () => {
    use({ offTimers: [null, {}, { equipmentId: 5, minutes: 0 }] });
    await launch();
    await write('Waterfall', 'Switch', 'On', true);
    cloud.state.relay = 1;
    await wait(5 * MIN);
    assert.deepEqual(sent(), ['1']);
  });
});

describe('Spa Ready (#60)', () => {
  const contact = () => pushed('Pool Ready', 'ContactSensor', 'ContactSensorState');
  const start = async () => {
    cloud.msp = MSP.replace('<Name>Pool</Name>', '<Name>Pool</Name><Type>BOW_SPA</Type>');
    use({ showSpaReady: true });
    await discover();
  };
  const check = async (state: object, n = 1) => {
    Object.assign(cloud.state, state);
    for (let i = 0; i < n; i++) {
      mock.timers.tick(1);
      await poll();
    }
  };

  it('opens once, after two warm readings in a row', async () => {
    cloud.state.heater = 'yes';
    await start();
    assert.equal(contact(), 0);
    await check({ waterTemp: 88 });
    assert.equal(contact(), 0);
    await check({});
    assert.equal(contact(), 1);
    await check({ waterTemp: -1 }, 2);
    await check({ waterTemp: 84 }, 2);
    assert.equal(contact(), 1, 'a pause or a small drop is not a new request');
  });

  it('starts over when heating is off, or asked to go higher', async () => {
    cloud.state.heater = 'yes';
    await start();
    await check({ waterTemp: 88 }, 2);
    await check({ setpoint: 95 });
    assert.equal(contact(), 0);
    await check({ waterTemp: 95 }, 2);
    assert.equal(contact(), 1);
    await check({ heater: 'no' });
    assert.equal(contact(), 0);
  });

  it('never opens for a missing reading or a heater that is off', async () => {
    await start();
    await check({ waterTemp: 100 }, 3);
    assert.equal(contact(), 0);
    await check({ heater: 'yes', waterTemp: -1 }, 3);
    assert.equal(contact(), 0);
  });

  it('does not alert again after a restart', async () => {
    cloud.state.heater = 'yes';
    await start();
    await check({ waterTemp: 88 }, 2);
    restart({ showSpaReady: true });
    await discover();
    assert.equal(contact(), 1);
  });

  it('is only added when asked for, and says when there is no spa', async () => {
    await discover();
    assert.ok(!names().includes('Pool Ready'));
    use({ showSpaReady: true });
    await discover();
    assert.equal(count('no spa with a heater'), 1);
  });
});

describe('Pool Needs Attention (#55)', () => {
  const NAME = 'Pool Needs Attention';
  const contact = () => read(NAME, 'ContactSensor', 'ContactSensorState');
  const start = async () => {
    use({ showPoolAlert: true });
    await launch();
    await wait(MIN);
  };

  it('opens for an alarm and closes when it is gone', async () => {
    await start();
    assert.equal(await contact(), 0);
    cloud.alarms = 2;
    await wait(11 * MIN);
    assert.equal(await contact(), 1);
    assert.equal(count('Hayward lists 2 alarms'), 1);
    cloud.alarms = 0;
    await wait(11 * MIN);
    assert.equal(await contact(), 0);
  });

  it('opens for service mode after two checks', async () => {
    await start();
    cloud.backyardState = '2';
    await poll();
    assert.equal(await contact(), 0);
    mock.timers.tick(1);
    await poll();
    assert.equal(await contact(), 1);
  });

  it('asks for alarms at most every 10 minutes, and not at all by default', async () => {
    await start();
    await wait(60 * MIN);
    const asked = cloud.reads.filter((r) => r === 'GetAlarmList').length;
    assert.ok(asked >= 5 && asked <= 7, `${asked}`);
    cloud.reads = [];
    use();
    await launch();
    await wait(20 * MIN);
    assert.ok(!cloud.reads.includes('GetAlarmList'));
  });

  it('shows No Response, not closed, when alarms cannot be read', async () => {
    cloud.alarmsDown = true;
    await start();
    await assert.rejects(contact());
    assert.equal(pushed('Waterfall', 'Switch', 'On'), false);
    await wait(75 * MIN);
    assert.equal(count('alarms are not being checked'), 1);
    cloud.alarmsDown = false;
    await wait(11 * MIN);
    assert.equal(await contact(), 0);
  });

  it('does not say closed after a restart until the alarms are known', async () => {
    await start();
    await wait(MIN);
    assert.equal(await contact(), 0);
    cloud.alarmsDown = true;
    restart({ showPoolAlert: true });
    await launch();
    await wait(MIN);
    await assert.rejects(contact());
  });

  it('still says open after a restart while the alarms are not known', async () => {
    cloud.alarms = 1;
    await start();
    await wait(MIN);
    assert.equal(await contact(), 1);
    cloud.alarmsDown = true;
    restart({ showPoolAlert: true });
    await launch();
    await wait(MIN);
    assert.equal(await contact(), 1);
    await wait(75 * MIN);
    await assert.rejects(contact());
  });

  it('does not let slow alarms delay the pool status', async () => {
    cloud.delay = (n) => (n === 'GetAlarmList' ? 15_000 : 0);
    use({ showPoolAlert: true });
    await launch();
    assert.equal(await read('Waterfall', 'Switch', 'On'), false);
  });
});

describe('yard equipment (#57)', () => {
  it('is listed in the log, with no tile and no command', async () => {
    cloud.msp = MSP.replace(
      '<Name>Home</Name>',
      `<Name>Home</Name><Relay><System-Id>30</System-Id><Name>Path Light</Name><Type>RLY_HIGH_VOLTAGE_RELAY</Type><Function>RLY_LIGHT</Function></Relay>
       <Relay><System-Id>31</System-Id><Name>Fire Pit</Name></Relay>
       <ColorLogic-Light><System-Id>32</System-Id><Name>Garden</Name><Type>COLOR_LOGIC_UCL</Type></ColorLogic-Light>`,
    );
    await discover();
    assert.equal(count('Relay "Path Light" (Equipment ID 30, RLY_HIGH_VOLTAGE_RELAY, RLY_LIGHT)'), 1);
    assert.equal(count('Light "Garden" (Equipment ID 32, COLOR_LOGIC_UCL)'), 1);
    assert.match(logged('"Fire Pit"').join(), /looks like a fire feature/);
    assert.equal(count('"Waterfall" (Equipment ID 5'), 1, 'pool equipment is listed once');
    assert.ok(!names().some((n) => /Path|Garden|Fire/.test(n)));
  });

  it('leaves existing tiles as they are when yard equipment appears', async () => {
    const ids = () => platform.accessories.map((a) => `${a.displayName} ${a.UUID}`).sort();
    await discover();
    const before = ids();
    cloud.msp = MSP.replace('<Name>Home</Name>', '<Name>Home</Name><Relay><System-Id>30</System-Id><Name>Path Light</Name></Relay>');
    restart();
    await discover();
    assert.deepEqual(ids(), before);
  });

  for (const [node, on] of [
    ['relayState="1"', true], ['relayState="2"', true], ['relayState="3"', false],
    ['relayState="5"', false], ['switchState="1"', true], ['relayState="0" switchState="1"', false],
  ] as const) {
    it(`reads ${node} as ${on ? 'on' : 'off'}`, async () => {
      cloud.relayNode = `<Relay systemId="5" ${node}/>`;
      await discover();
      assert.equal(characteristic('Waterfall', 'Switch', 'On').value, on);
    });
  }
});

describe('support report (#50)', () => {
  const report = () => logs.filter((l) => l.includes('support report')).join('\n');
  const on = { printSupportReport: true };

  it('says what helps, and nothing private', async () => {
    cloud.msp = MSP.replace('<Name>Pool Light</Name>', '<Name>Pool Light</Name><Type>COLOR_LOGIC_UCL</Type><V2-Active>yes</V2-Active>');
    cloud.extraStatus = '<Extra systemId="4" secretNote="Smith Family" serial="ABC123"/>';
    use({ ...on, hideEquipmentIds: [6543], password: 'hunter2-secret', name: 'Smith' });
    await discover();
    const text = report();
    for (const part of ['plugin 1.', 'Homebridge ', 'Node.js ', 'Light 1 (COLOR_LOGIC_UCL, V2)', 'Relay 1', 'lightState=0', 'hideEquipmentIds: 1', 'GetTelemetryData HTTP 200']) {
      assert.ok(text.includes(part), `missing ${part} in\n${text}`);
    }
    for (const secret of ['me@example.com', 'hunter2', '424242', 'Home\n', 'Pool Light', 'Waterfall', 'Filter Pump', 'Smith', 'ABC123', '6543', 'systemId']) {
      assert.ok(!text.includes(secret), `leaked ${secret} in\n${text}`);
    }
  });

  it('names models and what it does not support', async () => {
    cloud.msp = MSP.replace('<Heater><System-Id>3</System-Id>', '<Heater><System-Id>3</System-Id><Operation><Heater-Equipment><System-Id>20</System-Id><Heater-Type>PET_HEATER_GAS</Heater-Type></Heater-Equipment></Operation>')
      .replace('<Name>Chlorinator</Name>', '<Name>Chlorinator</Name><Cell-Type>CELL_TYPE_T15</Cell-Type>')
      .replace('<Relay>', '<CSAD><System-Id>40</System-Id><Name>Smith Acid</Name></CSAD><Relay>')
      .replace('<Name>Home</Name>', '<Name>Home</Name><Relay><System-Id>30</System-Id><Name>Smith Path</Name></Relay>');
    use(on);
    await discover();
    for (const part of ['Heater 1 (PET_HEATER_GAS', 'Chlorinator 1 (CELL_TYPE_T15)', 'Unknown to this plugin: CSAD', '[not supported yet]']) {
      assert.ok(report().includes(part), `missing ${part} in\n${report()}`);
    }
    assert.ok(!report().includes('Smith'));
    assert.equal(count("doesn't know what it is: CSAD"), 1);
  });

  it('is always ready for the settings page, and says what went wrong last', async () => {
    const saved = () => savedReport(path.join(storage, 'persist'));
    assert.deepEqual(saved(), { ok: false });
    cloud.loginStatus = 401;
    use();
    await launch();
    const text = () => {
      const s = saved();
      return s.ok ? s.report : '';
    };
    assert.match(text(), /Problem: Hayward rejected[^]*not loaded/);
    forgetSession();
    cloud.loginStatus = 200;
    use();
    await discover();
    assert.match(text(), /Relay 1: [^\n]*relayState=0/);
    assert.doesNotMatch(text(), /Problem|me@example|Waterfall/);
    cloud.state.relay = 1;
    await poll();
    assert.match(text(), /relayState=0/);
    mock.timers.setTime(Date.now() + 61 * 60_000);
    await poll();
    assert.match(text(), /relayState=1/);
    cloud.faults = Array.from({ length: 9 }, () => ({ status: 503, data: '' }));
    await poll().catch(() => undefined);
    assert.match(text(), /Problem: Hayward's service has a problem/);
    const requests = () => text().match(/Last requests: .*/)![0];
    const first = requests();
    await poll().catch(() => undefined);
    assert.equal(requests(), first);
    mock.timers.setTime(Date.now() + 61 * 60_000);
    await poll().catch(() => undefined);
    assert.notEqual(requests(), first);
    cloud.faults = [];
    await poll();
    assert.doesNotMatch(text(), /Problem/);
    // Only in the log when asked for.
    assert.equal(count('support report'), 0);
  });

  it('keeps a failing status in it at the start', async () => {
    const report = () => savedReport(path.join(storage, 'persist')) as { report: string };
    use();
    const handle = cloud.handle.bind(cloud);
    cloud.handle = (xml, headers) =>
      xml.includes('GetTelemetryData') ? { status: 503, data: '' } : handle(xml, headers);
    await discover();
    assert.match(report().report, /Problem: Hayward's service[^]*no status/);
    cloud.handle = handle;
    await poll();
    assert.doesNotMatch(report().report, /Problem/);
    assert.match(report().report, /relayState=0/);
  });

  it('never quotes a reply that was cut off', async () => {
    const cut = [
      '<Response><Parameters><Parameter name="List"><Item><P name="Address">12 Secret Street</P><P name="x"',
      '<STATUS><Backyard systemId="1234567" name="Smith home"',
    ];
    for (const data of cut) {
      for (const run of [() => discover(), () => launch(), () => poll()]) {
        forgetSession();
        use();
        if (run.toString().includes('poll')) await discover();
        // Signing in doesn't count as one of these.
        cloud.faults = Array.from({ length: 4 }, () => ({ status: 200, data }));
        await run().catch(() => undefined);
        cloud.faults = [];
        const saved = savedReport(path.join(storage, 'persist'));
        const all = logs.join('\n') + (saved.ok ? saved.report : '');
        assert.doesNotMatch(all, /Secret|1234567|Smith/);
      }
    }
    assert.ok(logged('could not be read').length > 0);
  });

  it('comes once while sign-in fails, and in full once it works', async () => {
    cloud.loginStatus = 401;
    for (let i = 0; i < 3; i++) {
      use(on);
      await launch();
    }
    assert.equal(count('support report'), 1);
    cloud.loginStatus = 200;
    forgetSession();
    use(on);
    await launch();
    assert.equal(count('support report'), 2);
  });

  it('is printed once per request, not at every start', async () => {
    use(on);
    await discover();
    restart(on);
    await discover();
    assert.equal(count('support report'), 1);
    restart();
    await discover();
    restart(on);
    await discover();
    assert.equal(count('support report'), 2);
  });

  it('still comes when sign-in fails, with the reason', async () => {
    cloud.loginStatus = 401;
    use(on);
    await launch();
    assert.match(report(), /Problem: .*rejected the login/);
    assert.ok(!report().includes('me@example.com'));
    assert.ok(platform);
  });
});
