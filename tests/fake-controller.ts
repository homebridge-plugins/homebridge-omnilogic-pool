import dgram from 'node:dgram';
import { deflateSync } from 'node:zlib';
import type { FakeCloud } from './fake-cloud';

/**
 * A strict stand-in for a controller, on real UDP at 127.0.0.1. It accepts only
 * what python-omnilogic-local 0.21.0 would send. Agreeing with that library is
 * not proof of what a real controller does.
 */
type Rule = { type: string; ok: (v: number) => boolean; unit?: string; alias?: string };
const int = (min: number, max: number, extra = {}): Rule => ({ type: 'int', ok: (v) => v >= min && v <= max, ...extra });
const byte = (min: number, max: number): Rule => ({ ...int(min, max), type: 'byte' });
const bool = (extra = {}): Rule => ({ type: 'bool', ok: (v) => v === 0 || v === 1, ...extra });
const schedule: [string, Rule][] = [
  ['IsCountDownTimer', bool()], ['StartTimeHours', int(0, 23)], ['StartTimeMinutes', int(0, 59)],
  ['EndTimeHours', int(0, 23)], ['EndTimeMinutes', int(0, 59)], ['DaysActive', int(0, 127)], ['Recurring', bool()],
];
const id = (extra = {}) => int(1, 99, extra);
const REQUESTS: Record<number, [string, [string, Rule][]]> = {
  1: ['RequestConfiguration', []],
  300: ['RequestTelemetryData', []],
  11: ['SetUIHeaterCmd', [['poolId', id()], ['HeaterID', id({ alias: 'EquipmentID' })], ['Temp', int(50, 104, { unit: 'F', alias: 'Data' })]]],
  147: ['SetHeaterEnable', [['poolId', id()], ['HeaterID', id({ alias: 'EquipmentID' })], ['Enabled', bool({ alias: 'Data' })]]],
  164: ['SetUIEquipmentCmd', [['poolId', id()], ['equipmentId', id()], ['isOn', int(0, 100, { alias: 'Data' })], ...schedule]],
  308: ['SetStandAloneLightShow', [['poolId', id()], ['LightID', id({ alias: 'equipment_id' })], ['Show', byte(0, 26)],
    ['Speed', byte(0, 8)], ['Brightness', byte(0, 4)], ['Reserved', byte(0, 0)], ...schedule]],
  // Only "off": the plugin has no reason to send the others.
  121: ['SetCHLOREnable', [['poolId', id()], ['Enabled', { ...bool({ alias: 'Data' }), ok: (v) => v === 0 }]]],
  317: ['RunGroupCmd', [['GroupID', id()], ['Data', int(0, 1)], ...schedule]],
  311: ['SetUISpilloverCmd', [['poolId', id()], ['Speed', int(0, 0)], ...schedule]],
};
export const themeXml = (themeId: number, name: string, requests: string) =>
  `<Group><System-Id>${themeId}</System-Id><Name>${name}</Name><Icon-Id>1</Icon-Id>${requests}</Group>`;
export const step = (name: string, values: Record<string, number>) =>
  `<Request><Name>${name}</Name><Parameters>${Object.entries(values)
    .map(([k, v]) => `<Parameter name="${k}" dataType="int">${v}</Parameter>`).join('')}</Parameters></Request>`;

const LEAD = 1998;
const BLOCK = 1999;

export interface Packet { id: number; type: number; payload: Buffer; bytes: Buffer }

export class FakeController {
  readonly socket = dgram.createSocket('udp4');
  port = 0;
  /** Rules the plugin broke. The tests fail if there are any. */
  violations: string[] = [];
  /** Commands that were carried out, once per arrival, repeats included. */
  done: { name: string; params: Record<string, number> }[] = [];
  /** Different commands, however often each arrived. */
  get sent() {
    return this.unique;
  }
  private unique: { name: string; params: Record<string, number> }[] = [];
  reads: string[] = [];
  arrived = 0;
  firmware: string | null = 'R0502000';
  checksum: number | null = 111;
  /** Not reachable at all. */
  down = false;
  /** Acknowledges commands but does nothing. */
  ignores = false;
  /** XML of the themes, or null to leave the whole list out. */
  themes: string | null = null;
  themeStates: Record<number, number> = {};
  /** A theme's "off" only says that the theme is off, and leaves everything on. */
  offIsOnlyAFlag = false;
  /** Never says whether a theme is on. */
  hidesThemes = false;
  /** Return false to lose a packet that came in. */
  receives: (packet: Packet) => boolean = () => true;
  /** Change, repeat, reorder or drop what goes out. */
  sends: (packets: Buffer[]) => Buffer[] = (packets) => packets;
  /** Give another answer for a request. */
  answer: ((name: string) => string | undefined) | null = null;
  blockSize = 100;
  nextId = 0xfffffffc;
  unacked = new Map<number, Buffer>();
  acks = 0;
  private readonly seen = new Map<number, Buffer>();
  private last: dgram.RemoteInfo | null = null;

  constructor(private readonly cloud: FakeCloud) {}

  async open(): Promise<this> {
    this.socket.on('message', (data, from) => this.receive(data, from));
    this.socket.on('error', () => undefined);
    await new Promise<void>((resolve) => this.socket.bind(0, '127.0.0.1', resolve));
    this.port = this.socket.address().port;
    this.socket.unref();
    return this;
  }

  /** The sources say 0. The cloud sends the site's number. */
  yardId = 0;

  close(): void {
    this.socket.close();
  }

  config(): string {
    const inner = /<MSPConfig>([\s\S]*)<\/MSPConfig>/.exec(this.cloud.msp)?.[1] ?? '';
    const groups = this.themes === null ? '' : `<Groups>${this.themes}</Groups>`;
    return `<?xml version="1.0" encoding="UTF-8" ?><MSPConfig><System><Units>Standard</Units></System>${inner}${groups}</MSPConfig>`;
  }

  telemetry(): string {
    const extra = (this.firmware === null ? '' : ` mspVersion="${this.firmware}"`) +
      (this.checksum === null ? '' : ` ConfigChksum="${this.checksum}"`);
    const groups = Object.entries(this.hidesThemes ? {} : this.themeStates)
      .map(([n, state]) => `<Group systemId="${n}" groupState="${state}"/>`).join('');
    // The cloud says yes and no where the controller says 1 and 0.
    return this.cloud.telemetry()
      .replace(/<Backyard systemId="\d+" statusVersion="12"/, `<Backyard systemId="${this.yardId}" statusVersion="11"${extra}`)
      .replace(/enable="(yes|no)"/g, (_, v) => `enable="${v === 'yes' ? 1 : 0}"`)
      .replace('</STATUS>', `${groups}</STATUS>`);
  }

  private receive(bytes: Buffer, from: dgram.RemoteInfo): void {
    this.arrived += 1;
    if (this.down) return;
    this.last = from;
    const packet: Packet = { id: bytes.readUInt32BE(0), type: bytes.readUInt32BE(16), payload: bytes.subarray(24), bytes };
    this.checkHeader(packet);
    if (packet.type === 0) {
      this.acks += 1;
      if (!/<Name>Ack<\/Name>/.test(packet.payload.toString())) this.bad('an acknowledgement without its text');
      if (!this.sentIds.has(packet.id)) this.bad('an acknowledgement for something never sent');
      this.unacked.delete(packet.id);
      return;
    }
    const known = this.seen.get(packet.id);
    if (known && !known.equals(bytes)) this.bad('a message number used for two messages');
    if (!this.receives(packet)) return;
    this.seen.set(packet.id, bytes);
    this.handle(packet, !!known);
  }

  private readonly sentIds = new Set<number>();
  private bad(why: string): void {
    this.violations.push(why);
  }

  private checkHeader({ bytes, payload }: Packet): void {
    if (bytes.readUInt32BE(0) === 0) this.bad('message number 0');
    if (bytes.subarray(12, 16).toString() !== '1.19') this.bad('wrong protocol version');
    if (bytes[20] !== 0 || bytes[21] !== 0 || bytes[22] !== 0 || bytes[23] !== 0) this.bad('wrong flags');
    if (Math.abs(Number(bytes.readBigUInt64BE(4)) - Date.now() / 1000) > 60) this.bad('wrong time');
    if (payload.at(-1) !== 0 || payload.indexOf(0) !== payload.length - 1) this.bad('not ended by one zero');
  }

  private handle(packet: Packet, isRepeat: boolean): void {
    const xml = packet.payload.subarray(0, -1).toString();
    const [name, rules] = REQUESTS[packet.type] ?? ['?', []];
    if (!xml.includes('<Request xmlns="http://nextgen.hayward.com/api">')) this.bad(`${name}: wrong root`);
    if (/<Name>(\w+)<\/Name>/.exec(xml)?.[1] !== name) this.bad(`type ${packet.type} does not go with ${xml.slice(0, 160)}`);
    const params: Record<string, number> = {};
    const found = [...xml.matchAll(/<Parameter name="(\w+)" dataType="(\w+)"(?: unit="(\w+)")?(?: alias="(\w+)")?>([^<]*)</g)];
    if (found.map((m) => m[1]).join() !== rules.map(([n]) => n).join()) this.bad(`${name}: parameters ${found.map((m) => m[1])}`);
    found.forEach(([, n, type, unit, alias, value], i) => {
      const rule = rules[i]?.[1];
      params[n] = Number(value);
      if (!rule) return;
      if (type !== rule.type || unit !== rule.unit || alias !== rule.alias) this.bad(`${name}: ${n} is ${type} ${unit} ${alias}`);
      if (!/^\d+$/.test(value) || !rule.ok(Number(value))) this.bad(`${name}: ${n} is ${value}`);
    });

    const ack = this.pack(packet.id, 1002, Buffer.alloc(0), 1);
    if (name.startsWith('Request')) {
      if (!isRepeat) this.reads.push(name);
      const text = this.answer?.(name) ?? (name === 'RequestConfiguration' ? this.config() : this.telemetry());
      this.transmit([ack, ...this.reply(name === 'RequestConfiguration' ? 1003 : 1004, text)]);
      return;
    }
    this.done.push({ name, params });
    if (!isRepeat) this.unique.push({ name, params });
    if (!this.ignores) this.act(name, params);
    this.transmit([ack]);
  }

  private act(name: string, p: Record<string, number>): void {
    const { state } = this.cloud;
    if (name === 'SetHeaterEnable') state.heater = p.Enabled ? 'yes' : 'no';
    if (name === 'SetUIHeaterCmd') state.setpoint = p.Temp;
    if (name === 'RunGroupCmd') this.runTheme(p.GroupID, p.Data);
    if (name === 'SetCHLOREnable') state.chlorinator = p.Enabled;
    if (name === 'SetUISpilloverCmd') state.filterSpeed = p.Speed;
    if (name === 'SetStandAloneLightShow') Object.assign(state, { lightState: 6, currentShow: p.Show, brightness: p.Brightness });
    if (name !== 'SetUIEquipmentCmd') return;
    if (p.equipmentId === 6) this.bad('a chlorinator switched like a pump');
    else this.turn(p.equipmentId, p.isOn);
  }

  private turn(equipmentId: number, level: number): void {
    const { state } = this.cloud;
    if (equipmentId === 2) state.filterSpeed = level;
    if (equipmentId === 4) state.lightState = level ? 6 : 0;
    if (equipmentId === 5) state.relay = level;
  }

  /** An assumption: "off" turns off everything in it. */
  private runTheme(themeId: number, on: number): void {
    this.themeStates[themeId] = on;
    if (!on && this.offIsOnlyAFlag) return;
    const group = (this.themes ?? '').split('</Group>').find((g) => g.includes(`<System-Id>${themeId}<`)) ?? '';
    for (const [, name, parameters] of group.matchAll(/<Request><Name>(\w+)<\/Name>(.*?)<\/Request>/gs)) {
      const [equipment, level] = [/"(?:Equipment|Heater|Filter|Light)ID"[^>]*>(\d+)</, /"(?:IsOn|Enabled|Speed|Show)"[^>]*>(\d+)</]
        .map((find) => Number(find.exec(parameters)?.[1]));
      if (name === 'SetHeaterEnable') this.cloud.state.heater = on && level ? 'yes' : 'no';
      else if (name !== 'SetUIHeaterCmd') this.turn(equipment, on ? level : 0);
    }
  }

  /** Telemetry fits in one packet; a longer answer comes as a lead and blocks. */
  reply(type: number, text: string): Buffer[] {
    const data = deflateSync(Buffer.from(`${text}\0`));
    if (type === 1004 && data.length < 1200) return [this.remember(1004, data, 0, 0)];
    const blocks: Buffer[] = [];
    for (let i = 0; i < data.length; i += this.blockSize) blocks.push(data.subarray(i, i + this.blockSize));
    const lead = `<?xml version="1.0" encoding="UTF-8" ?><Response xmlns="http://nextgen.hayward.com/api"><Name>LeadMessage</Name><Parameters>${
      Object.entries({ SourceOpId: type, MsgSize: data.length, MsgBlockCount: blocks.length, Type: 0 })
        .map(([n, v]) => `<Parameter name="${n}" dataType="int">${v}</Parameter>`).join('')
    }</Parameters></Response>\0`;
    return [
      this.remember(LEAD, Buffer.from(lead), 0, 1),
      ...blocks.map((b) => this.remember(BLOCK, Buffer.concat([Buffer.alloc(8), b]), 0, 1)),
    ];
  }

  private remember(type: number, payload: Buffer, client: number, compressed: number): Buffer {
    const n = this.nextId;
    this.nextId = (this.nextId + 1) >>> 0 || 1;
    this.sentIds.add(n);
    const packet = this.pack(n, type, payload, client, compressed);
    this.unacked.set(n, packet);
    return packet;
  }

  pack(n: number, type: number, payload: Buffer, client = 0, compressed = 0): Buffer {
    const header = Buffer.alloc(24);
    header.writeUInt32BE(n, 0);
    header.write('1.19', 12);
    header.writeUInt32BE(type, 16);
    header[20] = client;
    header[22] = compressed;
    return Buffer.concat([header, payload]);
  }

  transmit(packets: Buffer[]): void {
    for (const p of this.sends(packets)) this.socket.send(p, this.last!.port, this.last!.address, () => undefined);
  }

  /** What a controller does with messages nobody acknowledged. */
  repeatUnacked(): void {
    for (const p of this.unacked.values()) this.socket.send(p, this.last!.port, this.last!.address, () => undefined);
  }
}
