import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import zlib, { deflateSync } from 'node:zlib';

import { GarbledError, InterruptedError, LIMITS, LocalError, LocalLink, Type, buildXml, isHomeAddress } from '../src/local/protocol';
import { statusById } from '../src/xml-utils';
import { FakeCloud } from './fake-cloud';
import { FakeController, Packet } from './fake-controller';

// Real time and real UDP, only ever to 127.0.0.1.

const inMs = (ms: number) => ({ at: Date.now() + ms });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pool: FakeController;
let link: LocalLink;
const status = (ms = 4000) => link.read(Type.requestTelemetry, buildXml('RequestTelemetryData'), Type.telemetry, inMs(ms));
const config = (ms = 4000) => link.read(Type.requestConfiguration, buildXml('RequestConfiguration'), Type.configuration, inMs(ms));
const light = (on: number, ms = 4000, isOff = false) => link.command(Type.setEquipment, buildXml('SetUIEquipmentCmd', [
  { name: 'poolId', dataType: 'int', value: 1 }, { name: 'equipmentId', dataType: 'int', value: 4 },
  { name: 'isOn', dataType: 'int', value: on, alias: 'Data' },
  { name: 'IsCountDownTimer', dataType: 'bool', value: 0 }, { name: 'StartTimeHours', dataType: 'int', value: 0 },
  { name: 'StartTimeMinutes', dataType: 'int', value: 0 }, { name: 'EndTimeHours', dataType: 'int', value: 0 },
  { name: 'EndTimeMinutes', dataType: 'int', value: 0 }, { name: 'DaysActive', dataType: 'int', value: 0 },
  { name: 'Recurring', dataType: 'bool', value: 0 },
]), inMs(ms), isOff);

beforeEach(async () => {
  pool = await new FakeController(new FakeCloud()).open();
  link = new LocalLink('127.0.0.1', pool.port);
});
afterEach(() => {
  link.stop();
  pool.close();
  assert.deepEqual(pool.violations, []);
});

describe('talking to a controller', () => {
  it('reads one packet and many blocks, and acknowledges each', async () => {
    assert.match(await status(), /^<STATUS/);
    assert.match(await config(), /<MSPConfig>.*<\/MSPConfig>$/s);
    await sleep(30);
    assert.equal(pool.unacked.size, 0);
    assert.ok(pool.acks > 3);
  });

  it('keeps nothing of earlier answers while it runs', async () => {
    for (let i = 0; i < 3; i++) {
      await status();
      await light(0, 4000, true);
    }
    assert.deepEqual([await (link as any).tail, await (link as any).lastCommand], [undefined, undefined]);
  });

  it('copes with reordered, repeated and lost packets', async () => {
    pool.sends = (p) => [...p.slice(1).reverse(), p[0], ...p.slice(1)];
    assert.equal(await config(), pool.config());
    let lose = 1;
    pool.sends = (p) => p.filter((_, i) => i !== 2 || lose-- <= 0);
    const reading = config();
    await sleep(60);
    pool.sends = (p) => p;
    pool.repeatUnacked();
    assert.equal(await reading, pool.config());
  });

  it('reads an uncompressed answer and ignores padding', async () => {
    pool.reply = (type) => [(pool as any).remember(type, Buffer.from('<STATUS a="1"/>\0'), 0, 0)];
    assert.equal(await status(), '<STATUS a="1"/>');
  });

  it('counts a command as done only with an acknowledgement for that command', async () => {
    const other = (p: Buffer, type: number, id: number) => {
      const copy = Buffer.from(p);
      copy.writeUInt32BE(type, 16);
      copy.writeUInt32BE(id, 0);
      return copy;
    };
    for (const wrong of [
      (p: Buffer) => other(p, 1002, 5),
      (p: Buffer) => other(p, 1004, p.readUInt32BE(0)),
      (p: Buffer) => other(p, 1998, p.readUInt32BE(0)),
      (p: Buffer) => p.subarray(0, 23),
    ]) {
      pool.sends = (packets) => packets.map(wrong);
      await assert.rejects(light(1, 300), (err: any) => err instanceof LocalError && err.sent);
    }
  });

  it('also takes an acknowledgement of type 0, as one of the sources does', async () => {
    pool.sends = (packets) => packets.map((packet) => {
      packet.writeUInt32BE(0, 16);
      return packet;
    });
    await light(1, 1500);
    assert.equal(pool.sent.length, 1);
  });

  for (const code of ['EACCES', 'ENETUNREACH']) {
    it(`survives ${code} when it connects, which Node reports in its own way`, async () => {
      const real = dgram.Socket.prototype.connect;
      dgram.Socket.prototype.connect = function (_port: number, _host: any, done: any) {
        process.nextTick(done, Object.assign(new Error('connect 10.0.0.5'), { code }));
      } as typeof real;
      try {
        await assert.rejects(status(1000), (err: Error) => err.message.includes(code) && !err.message.includes('10.0'));
      } finally {
        dgram.Socket.prototype.connect = real;
      }
    });
  }

  it('repeats a lost command under the same number, at most five times', async () => {
    let drops = 1;
    pool.receives = () => drops-- <= 0;
    await light(1);
    assert.equal(pool.sent.length, 1);
    assert.equal(pool.arrived, 2);
    // Lost acknowledgements: it arrives twice, and "on" twice is still on.
    drops = 0;
    let lost = 1;
    pool.sends = (p) => (lost-- > 0 ? [] : p);
    await light(1);
    assert.equal(pool.sent.length, 2);
    assert.equal(pool.done.length, 3);
    pool.receives = () => false;
    const before = pool.arrived;
    await assert.rejects(light(1, 9000), /did not answer/);
    assert.equal(pool.arrived - before, 5);
  });

  it('keeps to its deadline when nothing answers', async () => {
    pool.down = true;
    const start = Date.now();
    await assert.rejects(status(500));
    assert.ok(Date.now() - start < 900);
    await assert.rejects(light(1, 0), /too long|did not answer/);
  });

  it('fails fast and without the address when nothing listens', async () => {
    pool.close();
    const closed = pool;
    pool = await new FakeController(new FakeCloud()).open();
    link = new LocalLink('127.0.0.1', closed.port);
    await assert.rejects(status(), (err: Error) => /ECONNREFUSED/.test(err.message) && !/127\.0/.test(err.message));
  });

  it('lets a command cut a status check short, and an "off" pass a stuck one', async () => {
    pool.receives = (p: Packet) => p.type !== 300;
    const reading = assert.rejects(status(), InterruptedError);
    await sleep(20);
    await light(1);
    await reading;
    pool.receives = (p: Packet) => !p.payload.toString().includes('alias="Data">1<');
    const stuck = assert.rejects(light(1, 6000));
    const start = Date.now();
    await light(0, 6000, true);
    assert.ok(Date.now() - start < 2500);
    link.stop();
    await stuck;
  });

  it('sends nothing once stopped', async () => {
    link.stop();
    await assert.rejects(light(0, 1000, true), /shutting down/);
    assert.equal(pool.arrived, 0);
  });
});

describe('a hostile or broken device', () => {
  it('ignores packets from another port or address', async () => {
    pool.down = true;
    const stranger = dgram.createSocket('udp4');
    pool.socket.on('message', (data, from) => {
      const ack = pool.pack(data.readUInt32BE(0), 1002, Buffer.alloc(0));
      stranger.send(ack, from.port, '127.0.0.1');
    });
    await assert.rejects(light(1, 400), /did not answer/);
    stranger.close();
  });

  it('refuses addresses outside a home', async () => {
    for (const ip of ['8.8.8.8', '255.255.255.255', '224.0.0.1', '172.32.0.1', '192.169.1.1', '0.0.0.0']) {
      assert.equal(isHomeAddress(ip), false, ip);
      await assert.rejects(new LocalLink(ip, 10444).command(164, '<x/>', inMs(500)), /not one on a home network/);
    }
    for (const ip of ['10.0.0.5', '172.16.0.1', '192.168.1.50']) assert.equal(isHomeAddress(ip), true);
  });

  const lead = (count: unknown) => Buffer.from(
    `<Response><Parameters><Parameter name="MsgBlockCount">${count}</Parameter></Parameters></Response>\0`);
  const bad: [string, () => Buffer[]][] = [
    ['random bytes', () => [(pool as any).remember(1004, Buffer.from('nonsense'), 0, 0)]],
    ['an empty answer', () => [(pool as any).remember(1004, Buffer.alloc(0), 0, 0)]],
    ['a zip bomb', () => [(pool as any).remember(1004, deflateSync(Buffer.alloc(30_000_000)), 0, 0)]],
    ['a document type', () => [(pool as any).remember(1004, Buffer.from('<!DOCTYPE a [<!ENTITY b "c">]><STATUS/>'), 0, 0)]],
    ['no block count', () => [(pool as any).remember(1998, lead(''), 0, 0)]],
    ['a negative block count', () => [(pool as any).remember(1998, lead(-1), 0, 0)]],
    ['too many blocks', () => [(pool as any).remember(1998, lead(1e9), 0, 0)]],
    ['a huge lead message', () => [(pool as any).remember(1998, Buffer.alloc(9000, 65), 0, 0)]],
    ['a corrupted block', () => {
      const packets = FakeController.prototype.reply.call(pool, 1003, pool.config());
      packets[1][60] ^= 0xff;
      packets[1][61] ^= 0xff;
      return packets;
    }],
  ];
  for (const [what, packets] of bad) {
    it(`survives ${what}, and asks once more`, async () => {
      pool.reply = packets;
      await assert.rejects(status(3000), GarbledError);
      assert.equal(pool.reads.length, 2);
      delete (pool as any).reply;
      assert.match(await status(), /STATUS/);
    });
  }

  it('stops at a flood of blocks', async () => {
    const { blocks } = LIMITS;
    LIMITS.blocks = 20;
    pool.reply = () => Array.from({ length: 60 }, () => (pool as any).remember(1999, Buffer.alloc(100), 0, 0));
    await assert.rejects(status(3000), GarbledError);
    LIMITS.blocks = blocks;
  });

  it('puts many nodes with one ID together quickly', () => {
    const nodes = Array.from({ length: 15_000 }, (_, i) => ({ '@_systemId': 5, [`@_a${i}`]: i }));
    const start = Date.now();
    const node = statusById({ Relay: nodes }).get(5);
    assert.ok(Date.now() - start < 1000, `${Date.now() - start} ms`);
    assert.equal(Object.keys(node).length, 15_001);
  });

  it('refuses an answer with far too many parts', async () => {
    pool.answer = () => `<STATUS>${'<a/>'.repeat(30_000)}</STATUS>`;
    await assert.rejects(status(), GarbledError);
  });

  it('stops unpacking at the limit, not afterwards', async () => {
    const inflate = mock.method(zlib, 'inflateSync');
    try {
      await status();
      assert.ok(inflate.mock.callCount() > 0);
      for (const { arguments: [, options] } of inflate.mock.calls) {
        assert.ok((options as any)?.maxOutputLength <= LIMITS.xmlBytes);
      }
    } finally {
      inflate.mock.restore();
    }
  });
});
