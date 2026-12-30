import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { cloud, hb, launch, logs, names, settle, use } from './harness';

for (const slow of ['GetSiteList', 'GetMspConfigFile', 'GetTelemetryData']) {
  test(`stopped while ${slow} is on its way: nothing more is sent or logged`, async () => {
    cloud.delay = (name) => (name === slow ? 1000 : 0);
    await launch();
    assert.equal(cloud.reads.at(-1), slow);
    const before = { reads: [...cloud.reads], logs: [...logs] };
    hb.signalShutdown();
    mock.timers.tick(1000);
    await settle();
    mock.timers.tick(600_000);
    await settle();
    assert.deepEqual({ reads: cloud.reads, logs }, before);
  });
}

test('one ID instead of a list still works', async () => {
  use({ hideEquipmentIds: 5, notFireEquipmentIds: 5, pumpSliderEquipmentIds: 2 });
  await launch();
  assert.ok(names().length > 0);
  assert.ok(!names().includes('Waterfall'));
});
