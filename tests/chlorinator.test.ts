import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chlorinatorNews } from '../src/chlorinator-codes';
import { cloud, discover, logged, logs, poll, read, use } from './harness';

const codes = (alert: unknown, error: unknown = 0) => chlorinatorNews({ '@_chlrAlert': alert, '@_chlrError': error });
const NONE = { problems: [], normal: [] };
const set = (alert: number, error = 0) => {
  cloud.chlorinatorNode = `<Chlorinator systemId="6" operatingMode="1" enable="1" scMode="0" chlrAlert="${alert}" chlrError="${error}"/>`;
};
const said = () => logged('seems to report');

describe('chlorinator codes (#55)', () => {
  for (const [alert, error, problems, normal] of [
    [1, 0, ['low salt'], []],
    [2, 0, ['very low salt'], []],
    [4, 0, ['high cell current'], []],
    [8, 0, ['low cell voltage'], []],
    [16, 0, [], ['cold water']],
    [32, 0, [], ['less chlorine because of the water temperature']],
    [48, 0, ['water too warm for the cell'], []],
    [64, 0, ['circuit board too hot'], []],
    [128, 0, [], ['circuit board cooling down']],
    [256, 0, ['chlorine feed ran too long'], []],
    [512, 0, [], ['superchlorinating']],
    [1024, 0, ['superchlorination ran out of time'], []],
    [2048, 0, ['the cell needs cleaning'], []],
    [2 + 16 + 512, 0, ['very low salt'], ['cold water', 'superchlorinating']],
    [0, 1, ['cell current sensor shorted'], []],
    [0, 2 << 6, ['board temperature sensor not connected'], []],
    [0, 1 << 10, ['relay K2 shorted'], []],
    [0, 2 << 12, ['the cell could not be identified'], []],
    [3, 0, ['unknown chlrAlert 3'], []],
    [1 + 8192, 1 << 14, ['low salt', 'unknown chlrAlert 8192', 'unknown chlrError 16384'], []],
  ] as const) {
    it(`reads alert ${alert} and error ${error}`, () => {
      assert.deepEqual(codes(String(alert), String(error)), { problems, normal });
    });
  }

  it('says nothing without a usable number', () => {
    for (const v of [undefined, '', 'yes', '-1', '1.5', '99999999999']) assert.deepEqual(codes(v, v), NONE);
    assert.deepEqual(chlorinatorNews(undefined), NONE);
  });

  it('says a problem once, after two statuses in a row, and opens no alert', async () => {
    use({ showPoolAlert: true });
    await discover();
    set(1);
    await poll();
    assert.equal(said().length, 0);
    for (let i = 0; i < 4; i++) await poll();
    assert.equal(said().length, 1);
    assert.match(said()[0], /Chlorinator: .*low salt \(chlrAlert 1, chlrError 0\)/);
    assert.equal(await read('Pool Needs Attention', 'ContactSensor', 'ContactSensorState'), 0);
    set(0);
    await poll();
    set(1);
    await poll();
    await poll();
    assert.equal(said().length, 1);
    set(2);
    await poll();
    await poll();
    assert.equal(said().length, 2);
  });

  it('says nothing about cold water or superchlorinating', async () => {
    set(16 + 512);
    await discover();
    for (let i = 0; i < 3; i++) await poll();
    assert.equal(said().length, 0);
  });

  it('puts all of it in the support report', async () => {
    set(1 + 512);
    use({ printSupportReport: true });
    await discover();
    assert.match(logs.join('\n'), /Its codes seem to mean: low salt, superchlorinating/);
  });
});
