import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';

import { isHomeAddress, isHomeHost } from '../src/page/server';
import { clearLogs, cloud, launch, logged, logs, platform, poll, storage, use, write, idle, hb } from './harness';

// The whole plugin with a fake cloud, asked over real HTTP on this computer.

const PASSCODE = 'blue heron 42';
let port = 0;
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, () => {
      const { port: free } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(free));
    });
  });
const open = async (config = {}) => {
  port = await freePort();
  clearLogs();
  use({ showPoolPage: true, poolPagePasscode: PASSCODE, poolPagePort: port, ...config });
  await launch();
  // Making the key takes real time, and the plugin's clock stands still.
  const start = performance.now();
  while (!logged('the pool page is').length && performance.now() - start < 10_000) await new Promise((r) => setImmediate(r));
};

interface Answer { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }
const ask = (url: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: object; body?: string } = {}) =>
  new Promise<Answer>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, agent: false, headers: { ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          // A page or a script.
        }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
const pair = (passcode: unknown = PASSCODE, headers = {}) =>
  ask('/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, ...headers },
    body: JSON.stringify({ passcode }),
  });
const cookieOf = (a: Answer) => a.headers['set-cookie']![0].split(';')[0];
const state = async (cookie?: string) => ask('/state', { headers: { Cookie: cookie ?? cookieOf(await pair()) } });
const item = (a: Answer, name: string) => a.json.items.find((i: any) => i.name === name);

afterEach(() => hb.signalShutdown());

describe('the pool page only opens when asked for', () => {
  it('is off without the setting, and loads none of its code', async () => {
    const loaded = () => Object.keys(require.cache).filter((f) => f.includes('/src/page/'));
    const before = loaded().length;
    use({});
    await launch();
    assert.equal(platform.page, null);
    assert.equal(loaded().length, before);
    assert.equal(logged('pool page').length, 0);
  });

  for (const [what, config, why] of [
    ['no passcode', { poolPagePasscode: undefined }, 'at least 8 characters'],
    ['a short one', { poolPagePasscode: '1234567' }, 'at least 8 characters'],
    ['the Hayward password', { poolPagePasscode: 'long password', password: 'long password' }, 'must not be your OmniLogic password'],
    ['a port that needs root', { poolPagePort: 80 }, 'from 1024 to 65535'],
  ] as const) {
    it(`stays off with ${what}, and the tiles still work`, async () => {
      await open(config);
      assert.equal(platform.page, null);
      assert.equal(logged(why).length, 1);
      assert.ok(platform.accessories.length > 3);
    });
  }

  it('says so when the port is taken, and the tiles still work', async () => {
    const other = net.createServer().listen(0);
    await new Promise((r) => other.once('listening', r));
    const taken = (other.address() as net.AddressInfo).port;
    await open({ poolPagePort: taken });
    assert.equal(logged(`already uses port ${taken}`).length, 1);
    assert.ok(platform.accessories.length > 3);
    other.close();
  });

  it('closes with Homebridge', async () => {
    await open();
    hb.signalShutdown();
    await assert.rejects(ask('/'));
  });
});

describe('who may see the pool page', () => {
  it('shows nothing about the pool without the passcode', async () => {
    await open();
    const page = await ask('/');
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'.*frame-ancestors 'none'/);
    for (const cookie of ['', 'omnilogic-page=1', `omnilogic-page=${Date.now() + 1e9}.${'a'.repeat(18)}.${'b'.repeat(64)}`]) {
      const answer = await state(cookie);
      assert.equal(answer.status, 401);
      assert.deepEqual(answer.json, { error: 'passcode' });
    }
  });

  it('pairs a phone, for 90 days, with a cookie that scripts and other sites can\'t use', async () => {
    await open();
    const answer = await pair();
    assert.equal(answer.status, 200);
    assert.match(answer.headers['set-cookie']![0], /; HttpOnly; SameSite=Strict$/);
    const cookie = cookieOf(answer);
    assert.equal((await state(cookie)).status, 200);
    mock.timers.setTime(Date.now() + 91 * 24 * 60 * 60_000);
    assert.equal((await state(cookie)).status, 401);
  });

  it('keeps a phone paired over a restart, and signs it out with a new passcode', async () => {
    await open();
    const cookie = cookieOf(await pair());
    await open();
    assert.equal((await state(cookie)).status, 200);
    await open({ poolPagePasscode: 'a new passcode' });
    assert.equal((await state(cookie)).status, 401);
  });

  it('slows down guessing, also with many at once, and leaves paired phones alone', async () => {
    await open();
    const cookie = cookieOf(await pair());
    const many = await Promise.all(Array.from({ length: 20 }, () => pair('a wrong guess')));
    assert.ok(many.filter((a) => a.status === 401).length < 5);
    for (let i = 0; i < 6; i++) await pair('a wrong guess');
    const right = await pair();
    assert.equal(right.status, 429);
    assert.ok(Number(right.headers['retry-after']) >= 25);
    assert.equal((await state(cookie)).status, 200);
    mock.timers.setTime(Date.now() + 16 * 60_000);
    assert.equal((await pair()).status, 200);
  });

  it('refuses other websites, other names and proxies', async () => {
    await open();
    const cookie = cookieOf(await pair());
    assert.equal((await pair(PASSCODE, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await pair(PASSCODE, { 'Content-Type': 'text/plain' })).status, 400);
    for (const headers of [{ Host: 'evil.example' }, { Host: `pool.evil.example:${port}` }, { 'X-Forwarded-For': '8.8.8.8' }, { 'CF-Connecting-IP': '8.8.8.8' }]) {
      assert.equal((await ask('/state', { headers: { Cookie: cookie, ...headers } })).status, 403);
    }
    assert.equal(logged('proxy or tunnel').length, 1);
  });

  it('refuses odd requests', async () => {
    await open();
    assert.equal((await pair(12345678)).status, 400);
    assert.equal((await pair('x'.repeat(5000))).status, 400);
    for (const url of ['/../package.json', '/%2e%2e/package.json', '/constructor', '/page.js.map', '/state/']) {
      assert.equal((await ask(url)).status, 404, url);
    }
    for (const method of ['PUT', 'DELETE', 'POST']) assert.equal((await ask('/state', { method })).status, 404);
  });

  it('knows a home address and name from the internet', () => {
    for (const a of ['127.0.0.1', '::1', '::ffff:192.168.1.5', '10.1.2.3', '172.31.0.1', '100.100.1.1', 'fd00::1', 'fe80::1%eth0']) assert.ok(isHomeAddress(a), a);
    for (const a of ['8.8.8.8', '::ffff:8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', '', undefined, 'x']) assert.ok(!isHomeAddress(a), String(a));
    for (const h of ['homebridge', 'homebridge.local:8588', '192.168.1.5:8588', '[::1]:8588', 'localhost']) assert.ok(isHomeHost(h), h);
    for (const h of ['evil.com', 'evil.local.com', '8.8.8.8', '', undefined, 'a.b.local', '192.168.1.5.evil.com']) assert.ok(!isHomeHost(h), String(h));
  });

  it('saves only a random number, for its owner only, and never logs the passcode', async () => {
    await open({ debug: true });
    await pair();
    const file = path.join(storage, 'persist', 'omnilogic-pool-page.json');
    assert.ok(existsSync(file));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['salt']);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(!logs.join('\n').includes(PASSCODE));
  });
});

describe('what the pool page says', () => {
  it('shows what the controller reports, and nothing private', async () => {
    cloud.state.filterSpeed = 55;
    cloud.state.heater = 'yes';
    await open({ poolPagePasscode: PASSCODE });
    const answer = await state();
    assert.equal(answer.json.status, 'live');
    assert.deepEqual(answer.json.waters, [{ id: 1, name: 'Pool', isSpa: false, tempF: 85 }]);
    assert.equal(answer.json.airF, 77);
    assert.equal(item(answer, 'Pool Heater').on, true);
    assert.equal(item(answer, 'Pool Heater').targetF, 88);
    assert.equal(item(answer, 'Pool Heater').heating, undefined);
    assert.equal(item(answer, 'Filter Pump').on, true);
    assert.equal(item(answer, 'Waterfall').on, false);
    for (const secret of ['me@example.com', '424242', 'mspSystemId', PASSCODE, '"t"']) assert.ok(!answer.text.includes(secret), secret);
  });

  it('never sends a command or asks Hayward more', async () => {
    await open();
    const cookie = cookieOf(await pair());
    const asked = cloud.reads.length;
    for (let i = 0; i < 20; i++) await state(cookie);
    assert.equal(cloud.reads.length, asked);
    assert.deepEqual(cloud.sent, []);
  });

  it('calls old what is old', async () => {
    await open();
    const cookie = cookieOf(await pair());
    const seenAt = (await state(cookie)).json.seenAt;
    cloud.telemetryDown = true;
    mock.timers.setTime(Date.now() + 121_000);
    const answer = await state(cookie);
    assert.equal(answer.json.status, 'old');
    assert.equal(answer.json.seenAt, seenAt);
  });

  it('is waiting, not empty or off, until the first answer', async () => {
    cloud.loginError = 'ENOTFOUND';
    await open();
    assert.deepEqual((await state()).json.items, []);
    assert.equal((await state()).json.status, 'starting');
  });

  it('keeps the last water temperature with its time while no water flows', async () => {
    await open();
    const cookie = cookieOf(await pair());
    const { seenAt } = (await state(cookie)).json;
    cloud.state.waterTemp = -1;
    mock.timers.setTime(Date.now() + 30_000);
    await poll();
    assert.deepEqual((await state(cookie)).json.waters, [{ id: 1, name: 'Pool', isSpa: false, tempF: 85, tempFrom: seenAt }]);
  });

  it('shows fire as fire, a timer, service mode and what is hidden', async () => {
    cloud.msp = cloud.msp.replace('Waterfall', 'Fire Bowls');
    cloud.state.relay = 1;
    cloud.backyardState = '2';
    await open({ hideEquipmentIds: [6], offTimers: [{ equipmentId: 4, minutes: 10 }] });
    const cookie = cookieOf(await pair());
    let answer = await state(cookie);
    assert.equal(answer.json.service, true);
    assert.equal(item(answer, 'Fire Bowls').kind, 'fire');
    assert.equal(item(answer, 'Fire Bowls').on, true);
    assert.equal(item(answer, 'Chlorinator'), undefined);
    cloud.backyardState = '1';
    await poll();
    const now = Date.now();
    const tapping = write('Pool Light', 'Lightbulb', 'On', true);
    await idle(200);
    await tapping;
    await poll();
    assert.equal(item(await state(cookie), 'Pool Light').offAt, undefined);
    cloud.state.lightState = 6;
    await poll();
    answer = await state(cookie);
    assert.equal(item(answer, 'Pool Light').on, true);
    assert.equal(item(answer, 'Pool Light').offAt, now + 10 * 60_000);
  });

  it('doesn\'t say off when the controller doesn\'t say', async () => {
    cloud.relayNode = '<Relay systemId="5"/>';
    await open();
    const waterfall = item(await state(), 'Waterfall');
    assert.equal(waterfall.on, undefined);
  });
});
