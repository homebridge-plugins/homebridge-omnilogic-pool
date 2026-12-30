import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { PlatformAccessory } from 'homebridge';

import { AccessoryContext } from '../src/types';
import { BIG_POOL } from './big-pool';
import { cloud, hb, launch, logged, platform, read, use } from './harness';

/**
 * What the published packages really saved, on Homebridge 1.11.4 with the
 * same made-up pool. Made once, by running each one from npm.
 */
const VERSIONS = ['1.0.4', '1.1.0', '1.2.0-beta.1'];
/** 1.0.4 made these without being asked, for equipment that can be a flame. */
const FIRE = ['Fire Pit', 'Fire Truck Slide', 'Torch Pump'];

/* eslint-disable @typescript-eslint/no-require-imports */
const { PlatformAccessory: Accessory } = require(
  path.join(path.dirname(require.resolve('homebridge')), 'platformAccessory.js'),
);
/* eslint-enable @typescript-eslint/no-require-imports */

type Tile = PlatformAccessory<AccessoryContext>;
const services = (tile: Tile) =>
  tile.services.map((s) => `${s.UUID} ${s.subtype ?? ''}`).sort();
const facts = (tile: Tile) => ({ UUID: tile.UUID, name: tile.displayName, services: services(tile) });

describe('tiles made by an earlier version', () => {
  for (const version of VERSIONS) {
    it(`stay the same after an update from ${version}`, async () => {
      const saved = JSON.parse(readFileSync(`tests/caches/${version}.json`, 'utf8'));
      const tiles: Tile[] = saved.map((s: unknown) => Accessory.deserialize(s));
      const before = tiles.map(facts);
      use();
      cloud.msp = BIG_POOL;
      const removed: string[] = [];
      hb.on('unregisterPlatformAccessories' as any, (list: Tile[]) =>
        removed.push(...list.map((a) => a.displayName)));
      tiles.forEach((tile) => platform.configureAccessory(tile));
      await launch();

      assert.deepEqual(removed, []);
      for (const old of before) {
        const tile = platform.accessories.find((a) => a.UUID === old.UUID);
        assert.ok(tile, old.name);
        assert.equal(tile.displayName, old.name);
        for (const service of old.services) assert.ok(services(tile).includes(service), `${old.name}: ${service}`);
      }
      assert.equal(await read('Waterfall', 'Switch', 'On'), false);
      assert.equal(logged('error:').length, 0);
      for (const name of FIRE.filter((n) => before.some((t) => t.name === n))) {
        assert.equal(platform.accessories.find((a) => a.displayName === name)!.context.fire, true, name);
      }
    });
  }
});
