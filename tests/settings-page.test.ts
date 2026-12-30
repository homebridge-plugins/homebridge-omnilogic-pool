import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, execFileSync, fork } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import axios from 'axios';

import { PoolFinder, onlyReads } from '../src/find-pool';
import { OMNILOGIC_AUTH_URL, OMNILOGIC_DATA_URL, OMNILOGIC_REFRESH_URL } from '../src/settings';
import { saveReport } from '../src/support-report';
import { TokenStore } from '../src/token-store';
import { FakeCloud, status } from './fake-cloud';
import { BIG_POOL } from './big-pool';

const folder = fs.mkdtempSync(path.join(tmpdir(), 'omnilogic-page-'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));
const LOGIN = { username: 'me@example.com', password: 'pw' };
const silent = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((l) => [l, () => undefined])) as any;

describe('Find my pool', () => {
  let cloud: FakeCloud;
  let urls: string[];
  let storage: string;
  let finder: PoolFinder;
  const message = async (request: object = LOGIN) => {
    const reply = await finder.find(request);
    assert.equal(reply.ok, false);
    return reply.ok ? '' : reply.message;
  };

  beforeEach(() => {
    storage = fs.mkdtempSync(path.join(folder, 'storage-'));
    cloud = new FakeCloud();
    cloud.msp = BIG_POOL;
    urls = [];
    axios.defaults.adapter = (config) => {
      urls.push(config.url || config.baseURL!);
      return config.url ? cloud.answerSignIn(config) : cloud.answer(config);
    };
    finder = new PoolFinder(storage);
  });
  after(() => delete axios.defaults.adapter);

  it('lists everything supported, and names what is not', async () => {
    const reply = await finder.find(LOGIN);
    assert.ok(reply.ok);
    assert.deepEqual(reply.items.map((i) => i.name), [
      'Pool Heater', 'Pool Light', 'Filter Pump', 'Chlorinator', 'Waterfall', 'Deck Jets', 'Fire Pit',
      'Fire Truck Slide', 'Pool Water Temperature', 'Spa Heater', 'Spa Light', 'Step Light', 'Jets',
      'Torch Pump', 'Spa Water Temperature', 'Spa Spillover', 'Air Temperature',
    ]);
    assert.deepEqual(reply.unsupported, ['Garden Lights']);
    assert.deepEqual(cloud.violations, []);
    assert.deepEqual(cloud.sent, []);
  });

  it('knows the shows of each light', async () => {
    const reply = await finder.find(LOGIN);
    assert.ok(reply.ok);
    const count = (name: string) => reply.items.find((i) => i.name === name)!.shows!.length;
    assert.deepEqual([count('Pool Light'), count('Spa Light'), count('Step Light')], [17, 27, 0]);
  });

  it('explains a wrong password, no controller, no internet and an odd answer', async () => {
    cloud.loginStatus = 401;
    assert.match(await message(), /^Hayward rejected the login\..*can be tried right away\.$/);
    cloud.loginStatus = 200;
    cloud.sites = [];
    assert.match(await message({ ...LOGIN, password: 'b' }), /has no pool controller/);
    cloud.loginError = 'ENOTFOUND';
    assert.match(await message({ ...LOGIN, password: 'c' }), /Check its internet connection/);
    cloud.loginError = null;
    cloud.sites = [9];
    cloud.msp = '<Response><Owner>secret street 5</Owner></Response>';
    assert.match(await message({ ...LOGIN, password: 'd' }), /does not understand/);
    cloud.msp = status(1, 'secret street 5');
    assert.match(await message({ ...LOGIN, password: 'e' }), /^Hayward refused to describe your pool \(status 1\)\.$/);
    assert.match(await message({}), /Enter your OmniLogic email and password/);
  });

  it('checks the password even when the plugin is signed in, and leaves its files alone', async () => {
    const saved = new TokenStore(storage, silent);
    await saved.save({
      v: 3, token: 'saved', refreshToken: 'r', userId: '1', username: LOGIN.username,
      expiresAt: Date.now() + 9e7,
    });
    await saved.saveHistory({ salt: 's', key: 'k', count: 2, at: 1 });
    const read = () => ['omnilogic-token.json', 'omnilogic-signin.json']
      .map((f) => fs.readFileSync(path.join(storage, f), 'utf8'));
    const before = read();
    cloud.loginStatus = 401;
    assert.match(await message(), /rejected the login/);
    cloud.loginStatus = 200;
    assert.ok((await finder.find({ ...LOGIN, password: 'right' })).ok);
    assert.equal(cloud.passwordLogins, 2);
    assert.deepEqual(read(), before);
  });

  it('never repeats a rejected login, and stops after five, even when reopened', async () => {
    cloud.loginStatus = 401;
    for (const password of ['a', 'a', 'b', 'c', 'd', 'e']) {
      await message({ ...LOGIN, password });
      finder = new PoolFinder(storage);
    }
    assert.equal(cloud.passwordLogins, 5);
    assert.match(await message({ ...LOGIN, password: 'f' }), /wait 15 minutes before you try again/);
    assert.equal(cloud.passwordLogins, 5);
    const file = fs.readFileSync(path.join(storage, 'omnilogic-find-signin.json'), 'utf8');
    assert.doesNotMatch(file, /example\.com/);
  });

  it('forgets the rejections after the right password', async () => {
    cloud.loginStatus = 401;
    await message({ ...LOGIN, password: 'typo' });
    cloud.loginStatus = 200;
    assert.ok((await finder.find(LOGIN)).ok);
    assert.deepEqual(fs.readdirSync(storage), []);
  });

  it('signs in once however often the button is pressed', async () => {
    const [a, b] = await Promise.all([finder.find(LOGIN), finder.find(LOGIN)]);
    assert.deepEqual([a.ok, b.ok], [false, true]);
    assert.ok((await finder.find(LOGIN)).ok);
    assert.equal(cloud.passwordLogins, 1);
  });

  it('looks again with a login corrected during a search', async () => {
    cloud.loginStatus = 401;
    const first = finder.find({ ...LOGIN, password: 'typo' });
    while (!cloud.passwordLogins) await new Promise((r) => setTimeout(r, 1));
    const second = finder.find(LOGIN);
    assert.equal((await first).ok, false);
    cloud.loginStatus = 200;
    assert.ok((await second).ok);
  });

  it('stops after five rejections when the file cannot be written', async () => {
    fs.writeFileSync(path.join(storage, 'file'), '');
    finder = new PoolFinder(path.join(storage, 'file'));
    cloud.loginStatus = 401;
    for (const password of 'abcdefg') await message({ ...LOGIN, password });
    assert.equal(cloud.passwordLogins, 5);
  });

  it('looks at the pool the plugin controls, when there are several', async () => {
    cloud.sites = [7, 9];
    const asked: string[] = [];
    const answer = cloud.answer.bind(cloud);
    cloud.answer = (config: any) => {
      if (/GetMspConfigFile/.test(config.data)) asked.push(/MspSystemID[^>]*>(\d+)</.exec(config.data)![1]);
      return answer(config);
    };
    const tile = (mspSystemId: number, account?: string) => ({ mspSystemId, account }) as any;
    await finder.find({ ...LOGIN, tiles: [tile(7), tile(9), tile(9)] });
    await finder.find({ ...LOGIN, tiles: [tile(9, 'other'), tile(9, 'other'), tile(7)] });
    assert.deepEqual(asked, ['9', '7']);
  });

  it('signs in again instead of renewing a refused session', async () => {
    assert.ok((await finder.find(LOGIN)).ok);
    cloud.validToken = 'new';
    assert.ok((await finder.find(LOGIN)).ok);
    assert.deepEqual([cloud.passwordLogins, cloud.refreshes], [2, 0]);
    assert.deepEqual([...new Set(urls)], [OMNILOGIC_AUTH_URL, OMNILOGIC_DATA_URL]);
  });

  it('can send nothing but a sign-in and reads', async () => {
    const api = (finder as any).signInAs(LOGIN.username, LOGIN.password);
    await assert.rejects(api.setEquipmentState(9, 1, 5, 1));
    await assert.rejects(api.setHeaterEnable(9, 1, 3, true));
    assert.deepEqual(cloud.sent, []);
    const data = (name: string) => ({
      baseURL: OMNILOGIC_DATA_URL, url: '', data: `<Request><Name>${name}</Name></Request>`,
    });
    for (const name of ['GetSiteList', 'GetMspConfigFile', 'GetTelemetryData']) onlyReads(data(name) as any);
    for (const request of [
      data('SetUIEquipmentCmd'), data('GetAnythingElse'), { url: OMNILOGIC_REFRESH_URL },
      { url: 'https://example.com' }, { ...data('GetSiteList'), baseURL: 'https://example.com' },
    ]) assert.throws(() => onlyReads(request as any), /Not allowed/);
  });
});

describe('the page server in the packed plugin', () => {
  const root = path.join(__dirname, '..');
  const plugin = path.join(folder, 'unpacked', 'package');

  before(() => {
    const source = path.join(folder, 'source');
    fs.mkdirSync(source);
    const run = (cmd: string, args: string[], cwd: string) => execFileSync(cmd, args, { cwd, stdio: 'pipe' });
    run(process.execPath, [require.resolve('typescript/bin/tsc'), '--outDir', path.join(source, 'dist')], root);
    for (const f of ['package.json', 'config.schema.json', 'CHANGELOG.md', 'README.md', 'LICENSE', 'homebridge-ui']) {
      fs.cpSync(path.join(root, f), path.join(source, f), { recursive: true });
    }
    run('npm', ['pack', '--ignore-scripts', '--silent'], source);
    const tgz = fs.readdirSync(source).find((f) => f.endsWith('.tgz'))!;
    fs.mkdirSync(path.dirname(plugin));
    run('tar', ['xzf', path.join(source, tgz), '-C', path.dirname(plugin)], root);
    // Only what package.json lists, so a forgotten dependency fails here.
    const { dependencies } = JSON.parse(fs.readFileSync(path.join(plugin, 'package.json'), 'utf8'));
    for (const name of Object.keys(dependencies)) {
      const link = path.join(plugin, 'node_modules', name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(root, 'node_modules', name), link);
    }
  });

  function open(storagePath = fs.mkdtempSync(path.join(folder, 'hb-'))): { child: ChildProcess; output: () => string; next: () => Promise<any>; ended: Promise<unknown[]> } {
    let output = '';
    const child = fork(path.join(plugin, 'homebridge-ui', 'server.js'), [], {
      silent: true,
      execArgv: ['--require', require.resolve('tsx/cjs'), '--require', path.join(__dirname, 'fake-hayward.ts')],
      env: { ...process.env, HOMEBRIDGE_STORAGE_PATH: storagePath },
    });
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (d) => (output += d));
    return {
      child,
      output: () => output,
      next: () => new Promise((resolve) => child.once('message', resolve)),
      ended: new Promise((resolve) => child.once('exit', (...how) => resolve(how))),
    };
  }
  const ask = (body: object) => ({ action: 'request', requestId: '1', path: '/find', body });

  it('has the page and answers it, printing nothing private', async () => {
    const files = fs.readdirSync(path.join(plugin, 'homebridge-ui', 'public')).sort();
    assert.deepEqual(files, ['choices.js', 'index.html', 'page.css', 'page.js']);
    const { child, next, output, ended } = open();
    assert.equal((await next()).action, 'ready');
    const seen: string[] = [];
    for (const [username, password] of [
      ['me@example.com', 'hunter2'], ['offline@example.com', 'pw'], ['empty@example.com', 'pw'], ['me@example.com', 'pw'],
    ]) {
      child.send(ask({ username, password }));
      const { payload } = await next();
      seen.push(payload.data.ok ? `${payload.data.items.length} items` : payload.data.message);
    }
    assert.match(seen.join('\n'), /^Hayward rejected.*\n.*could not look up.*\n.*no pool controller.*\n17 items$/);
    child.disconnect();
    await ended;
    assert.match(output(), /^(Incoming Request: \/find\n){4}$/);
  });

  it('shows the same logo as the README', () => {
    const drawing = (file: string) => fs.readFileSync(file, 'utf8')
      .match(/<svg[^>]*viewBox="0 0 512 512"[^]*<\/svg>/)![0]
      .replace(/^<svg[^>]*>|<\/svg>$|<title[^]*<\/title>/g, '').replace(/\s*\n\s*/g, '');
    assert.equal(drawing('homebridge-ui/public/index.html'), drawing('assets/logo.svg'));
  });

  it('checks a controller address without repeating it, and never needs one', async () => {
    const { child, next, output, ended } = open();
    await next();
    const messages: string[] = [];
    for (const address of ['', '8.8.8.8', 'http://10.1.2.3']) {
      child.send({ action: 'request', requestId: '1', path: '/check', body: { address, tiles: [] } });
      const { payload } = await next();
      messages.push(payload.data.message);
    }
    assert.match(messages[0], /leave it empty to use only Hayward/);
    assert.match(messages[1], /not one on a home network/);
    assert.match(messages[2], /not an IP address/);
    assert.doesNotMatch(messages.join(), /8\.8|10\.1/);
    child.send(ask({ username: 'me@example.com', password: 'pw' }));
    assert.equal((await next()).payload.data.items.length, 17);
    child.disconnect();
    await ended;
    assert.match(output(), /^(Incoming Request: \/check\n){3}Incoming Request: \/find\n$/);
  });

  it('hands over the saved report, or says there is none', async () => {
    const hb = fs.mkdtempSync(path.join(folder, 'hb-'));
    const report = async () => {
      const { child, next, ended } = open(hb);
      await next();
      child.send({ action: 'request', requestId: '1', path: '/report' });
      const { payload } = await next();
      child.disconnect();
      await ended;
      return payload.data;
    };
    assert.deepEqual(await report(), { ok: false });
    saveReport(path.join(hb, 'persist'), 'the report');
    const { at, ...reply } = await report();
    assert.deepEqual(reply, { ok: true, report: 'the report' });
    assert.ok(Math.abs(at - Date.now()) < 60_000);
  });

  it('ends quietly when closed in the middle of a search', async () => {
    const { child, next, output, ended } = open();
    await next();
    child.send(ask({ username: 'me@example.com', password: 'slow' }));
    while (!output()) await new Promise((r) => setTimeout(r, 20));
    child.disconnect();
    assert.deepEqual(await ended, [null, 'SIGTERM']);
    assert.equal(output(), 'Incoming Request: /find\n');
  });
});
