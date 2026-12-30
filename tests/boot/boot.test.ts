// Packs the plugin as npm would, installs it next to real Homebridge and
// starts it. Run with: npm run test:boot (after npm run build).
// BOOT_HOMEBRIDGE picks the Homebridge versions, such as "1.8.0,2".
import assert from 'node:assert/strict';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(__dirname, '../..');
const preload = path.join(__dirname, 'preload.cjs');
const versions = (process.env.BOOT_HOMEBRIDGE ?? '1.8.0,2').split(',');
const work = mkdtempSync(path.join(tmpdir(), 'omnilogic-boot-'));
const running = new Set<ChildProcess>();
let tarball = '';

before(async () => {
  const { stdout } = await run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work], { cwd: root });
  const [{ filename, files }] = JSON.parse(stdout);
  tarball = path.join(work, filename);
  const names: string[] = files.map((f: { path: string }) => f.path);
  assert.ok(names.includes('dist/index.js'), 'run npm run build first');
  const extra = names.filter((f) => !/^(dist\/|(package|config\.schema)\.json$|(README|CHANGELOG)\.md$|LICENSE$)/.test(f));
  assert.deepEqual(extra, [], 'the package has files that users do not need');
});

after(() => {
  for (const child of running) child.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as { port: number };
  await new Promise((r) => server.close(r));
  return port;
}

for (const version of versions) {
  describe(`Homebridge ${version}`, { concurrency: true }, () => {
    const home = path.join(work, `homebridge-${version}`);
    const modules = path.join(home, 'node_modules');
    let bridges = 0;

    before(async () => {
      mkdirSync(home);
      writeFileSync(path.join(home, 'package.json'), '{"private":true}');
      await run('npm', ['install', '--no-audit', '--no-fund', `homebridge@${version}`, tarball], { cwd: home });
    });

    async function start(platforms: unknown[], env: Record<string, string> = {}) {
      const storage = path.join(home, `storage-${++bridges}`);
      mkdirSync(storage);
      const id = `0E:00:00:00:0${version[0]}:${bridges + 10}`;
      writeFileSync(
        path.join(storage, 'config.json'),
        JSON.stringify({
          bridge: { name: `Boot ${id}`, username: id, port: await freePort(), pin: '031-45-154' },
          accessories: [],
          platforms,
        }),
      );
      const { bin } = JSON.parse(readFileSync(path.join(modules, 'homebridge/package.json'), 'utf8'));
      const child = spawn(
        process.execPath,
        ['--require', preload, path.join(modules, 'homebridge', typeof bin === 'string' ? bin : bin.homebridge),
          '-U', storage, '-P', modules, '--strict-plugin-resolution', '-T', '-Q'],
        { env: { PATH: process.env.PATH, HOME: storage, ...env } },
      );
      running.add(child);
      let output = '';
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      const exited = new Promise<void>((resolve) => child.once('close', () => {
        running.delete(child);
        resolve();
      }));

      const waitFor = async (text: string | RegExp) => {
        const found = () => (typeof text === 'string' ? output.includes(text) : text.test(output));
        for (let i = 0; i < 300 && !found() && child.exitCode === null; i++) await sleep(100);
        assert.ok(found(), `did not see ${text} in:\n${output}`);
      };
      const stop = async () => {
        assert.equal(child.exitCode, null, `Homebridge stopped by itself:\n${output}`);
        const asked = Date.now();
        child.kill('SIGTERM');
        await exited;
        // Homebridge 1 always takes 5 seconds. Version 2 stops at once unless
        // something, such as a forgotten timer, holds it up.
        const limit = version.startsWith('1') ? 12_000 : 4_000;
        assert.ok(Date.now() - asked < limit, 'slow to stop, so something is still running');
        assert.match(output, /Got SIGTERM/);
        assert.doesNotMatch(output, /\[boot-test\] (UNHANDLED|request)|^\s+at .+:\d+/m);
        assert.doesNotMatch(output.split(/Got SIGTERM.*\n/)[1] ?? '', /OmniLogic|\[Pool\]/, 'busy after the stop');
        assert.doesNotMatch(output, /hunter2-secret|me@example/, 'the log has the email or password');
        assert.doesNotMatch(output, /ERROR (LOADING|INITIALIZING)|Error loading/);
        return output;
      };
      await waitFor(/Homebridge v\S+ .*is running on port/);
      return { waitFor, stop };
    }

    test('loads, without an entry in the settings', async () => {
      const hb = await start([]);
      const log = await hb.stop();
      assert.match(log, /Loaded plugin: homebridge-omnilogic-pool/);
      assert.match(log, new RegExp(`homebridge-omnilogic-pool@${JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version.replace(/\./g, '\\.')}`));
    });

    test('starts without an email and password, and reaches no server', async () => {
      const hb = await start([{ platform: 'OmniLogicPool', name: 'Pool' }]);
      await hb.waitFor('username and password are required');
      await sleep(1000);
      await hb.stop();
    });
    const account = { platform: 'OmniLogicPool', name: 'Pool', username: 'me@example.com', password: 'hunter2-secret' };

    test('without a network: tries again later, and stops when asked', async () => {
      const hb = await start([{ ...account, debug: true }], { BOOT_OFFLINE: '1' });
      await hb.waitFor(/discovery failed .*Retrying in 5s/);
      await hb.waitFor(/discovery failed .*Retrying in 10s/);
      assert.match(await hb.stop(), /\[boot-test\] offline, so no address for services-gamma\.haywardcloud\.net/);
    });

    test('stops in time while Hayward does not answer', async () => {
      const silent = createServer(() => undefined).listen(0, '127.0.0.1');
      await new Promise((r) => silent.once('listening', r));
      try {
        const { port } = silent.address() as { port: number };
        const hb = await start([account], { BOOT_HANG: String(port) });
        await hb.waitFor('[boot-test] services-gamma.haywardcloud.net does not answer');
        await sleep(500);
        assert.doesNotMatch(await hb.stop(), /discovery failed/);
      } finally {
        silent.close();
      }
    });

    test('with settings of the wrong kind', async () => {
      const wrong = {
        ...account, username: 5, password: 12345678, pollIntervalSeconds: 'often', temperatureUnits: 7,
        hideEquipmentIds: 5, waterTemperatureSensors: 3, debug: 'yes',
      };
      const hb = await start([wrong], { BOOT_OFFLINE: '1' });
      await hb.waitFor('Hide Equipment IDs must be a list');
      await hb.waitFor(/discovery failed .*Retrying in 5s/);
      await hb.stop();
    });
  });
}
