import { Logger } from 'homebridge';
import { HaywardError, SignInError } from './errors';
import { colorOf, showsForLight } from './light-shows';
import { distinctNames } from './names';
import { OmniLogicApi } from './omnilogic-api';
import { fireReason, usableRange } from './safety';
import { RequestCheck } from './session';
import { OMNILOGIC_AUTH_URL, OMNILOGIC_DATA_URL, OMNILOGIC_REFRESH_URL } from './settings';
import { SignInHistory, TokenStore } from './token-store';
import { AccessoryContext } from './types';
import { BackyardTopology, EquipmentRef } from './xml-utils';

// The server side of the settings page. It signs in by itself, apart from the
// running plugin, and only reads.

/** Something the plugin can show in Apple Home, as the settings page needs it. */
export interface PageItem {
  id: number;
  kind: Exclude<AccessoryContext['kind'], 'filter'>;
  name: string;
  /** It has a tile in Apple Home now. */
  inUse: boolean;
  spa?: boolean;
  /** Why it may control a flame. By its name only, the owner can overrule it. */
  fire?: 'type' | 'name';
  /** A pump that can have a speed slider. */
  slider?: boolean;
  shows?: { name: string; moving: boolean }[];
}

export interface FindRequest {
  username?: unknown;
  password?: unknown;
  /** Tiles that exist now. */
  tiles?: AccessoryContext[];
}

export type FindReply =
  | { ok: true; items: PageItem[]; unsupported: string[] }
  | { ok: false; message: string };

const MINUTE = 60_000;
const MAX_REJECTIONS = 5;
const REJECTION_WINDOW_MS = 15 * MINUTE;
const READS = new Set(['GetSiteList', 'GetMspConfigFile', 'GetTelemetryData']);

const noop = () => undefined;
/** Homebridge logs everything the page's server prints, so print nothing. */
const silent = { info: noop, warn: noop, error: noop, debug: noop, log: noop } as unknown as Logger;

/** Lets only a sign-in and requests that read through. */
export const onlyReads: RequestCheck = (request) => {
  if (request.url === OMNILOGIC_AUTH_URL) return request;
  if (request.url === OMNILOGIC_REFRESH_URL) {
    // Looks like a refusal by Hayward, so the session signs in again instead.
    throw Object.assign(new Error('Not allowed here.'), { response: { status: 403 } });
  }
  const name = /^<Request><Name>(\w+)<\/Name>/.exec(String(request.data))?.[1];
  if (request.baseURL === OMNILOGIC_DATA_URL && !request.url && name && READS.has(name)) {
    return request;
  }
  throw new Error('Not allowed here.');
};

/**
 * Never touches the plugin's saved session. Rejected passwords are kept apart
 * too, so a typing mistake here doesn't make the plugin wait, but reopening the
 * page doesn't allow endless guesses either.
 */
class FindStore extends TokenStore {
  constructor(storageDir: string) {
    super(storageDir, silent, 'omnilogic-find');
  }

  async load(): Promise<null> {
    return null;
  }

  async save(): Promise<void> {}

  async saveHistory(history: SignInHistory): Promise<void> {
    await super.saveHistory({ ...history, recent: [...(await this.recent()), history.at] });
  }

  async requireFewRejections(): Promise<void> {
    const recent = await this.recent();
    if (recent.length < MAX_REJECTIONS) return;
    const wait = recent[recent.length - MAX_REJECTIONS] + REJECTION_WINDOW_MS - Date.now();
    const minutes = Math.ceil(wait / MINUTE);
    throw new SignInError(
      `Hayward rejected the last ${MAX_REJECTIONS} tries. To avoid locking your account, wait ${minutes} minute${minutes === 1 ? '' : 's'} before you try again.`,
      wait,
    );
  }

  private async recent(): Promise<number[]> {
    const recent = (await this.loadHistory())?.recent;
    const now = Date.now();
    return (Array.isArray(recent) ? recent : []).filter(
      (at) => at <= now && at > now - REJECTION_WINDOW_MS,
    );
  }
}

export class PoolFinder {
  private readonly store: FindStore;
  private busy = false;
  private last: { key: string; api: OmniLogicApi } | null = null;

  constructor(storageDir: string) {
    this.store = new FindStore(storageDir);
  }

  async find(request: FindRequest): Promise<FindReply> {
    if (this.busy) return { ok: false, message: 'Still looking for your pool.' };
    this.busy = true;
    try {
      const api = this.signInAs(text(request.username), text(request.password));
      await this.store.requireFewRejections();
      const tiles = Array.isArray(request.tiles) ? request.tiles.filter(Boolean) : [];
      const sites = await api.getSites();
      const site = sites.find((id) => tiles.some((t) => t.mspSystemId === id)) ?? sites[0];
      const topology = await api.getMspConfig(site);
      return {
        ok: true,
        items: listItems(topology, tiles.filter((t) => t.mspSystemId === site)),
        unsupported: topology.yard.map((item) => item.name),
      };
    } catch (err) {
      return { ok: false, message: explain(err) };
    } finally {
      this.busy = false;
    }
  }

  /** The same login again keeps its session and its waits. */
  private signInAs(username: string, password: string): OmniLogicApi {
    const key = JSON.stringify([username, password]);
    if (this.last?.key !== key) {
      const api = new OmniLogicApi(username, password, silent, false, this.store, onlyReads);
      this.last = { key, api };
    }
    return this.last.api;
  }
}

function explain(err: unknown): string {
  // Other errors can hold part of Hayward's reply.
  if (!(err instanceof HaywardError)) {
    return 'Hayward sent an answer this plugin does not understand. Try again later.';
  }
  return err.message.startsWith('Hayward rejected the login')
    ? `${err.message} A corrected email or password can be tried right away.`
    : err.message;
}

/** Everything the plugin supports, whatever the settings say. */
export function listItems(topology: BackyardTopology, tiles: AccessoryContext[] = []): PageItem[] {
  const found: { item: PageItem; bowName: string }[] = [];
  const add = (
    kind: AccessoryContext['kind'],
    e: EquipmentRef,
    bow: { systemId: number; name: string },
    name: string,
    extra: (tile?: AccessoryContext) => Partial<PageItem> = () => ({}),
  ) => {
    const tile = tiles.find(
      (t) => t.kind === kind && t.bowId === bow.systemId && t.equipmentId === e.systemId,
    );
    const item: PageItem = {
      id: e.systemId,
      kind: kind === 'filter' ? 'pump' : kind,
      name: tile?.name || name,
      inUse: !!tile,
      ...extra(tile),
    };
    found.push({ item, bowName: bow.name });
  };

  for (const bow of topology.bows) {
    const flame = (e: EquipmentRef, tile?: AccessoryContext) =>
      fireReason(e, new Set()) ??
      (tile?.fire && e.function === undefined ? ('name' as const) : undefined);
    const slider = (e: EquipmentRef) =>
      !!e.variableSpeed && !!usableRange(e.min, e.max, { min: 1, max: 100 });

    for (const h of bow.heaters) add('heater', h, bow, `${bow.name} Heater`);
    for (const l of bow.lights) {
      add('light', l, bow, l.name || `${bow.name} Light`, (tile) => ({
        shows: showsForLight(l.type ?? tile?.lightType, !!(l.v2 ?? tile?.lightV2)).map((s) => ({
          name: s.name,
          moving: !colorOf(s),
        })),
      }));
    }
    for (const f of bow.filters) {
      add('filter', f, bow, f.name || `${bow.name} Pump`, () => ({
        slider: slider(f) && !fireReason(f, new Set()),
      }));
    }
    for (const p of bow.pumps) {
      add('pump', p, bow, p.name || `${bow.name} Pump`, (tile) => ({
        fire: flame(p, tile),
        slider: slider(p),
      }));
    }
    for (const c of bow.chlorinators) {
      add('chlorinator', c, bow, c.name || `${bow.name} Chlorinator`);
    }
    for (const r of bow.relays) {
      add('relay', r, bow, r.name || `${bow.name} Relay`, (tile) => ({ fire: flame(r, tile) }));
    }
    const type =
      bow.type ?? tiles.find((t) => t.bowId === bow.systemId && t.reported?.bowType)?.reported?.bowType;
    add('temperature', { systemId: bow.systemId, name: '' }, bow, `${bow.name} Water Temperature`, () => ({
      spa: type === 'BOW_SPA',
    }));
  }
  if (topology.airSensor) {
    add('airTemperature', topology.airSensor, { systemId: 0, name: '' }, 'Air Temperature');
  }

  const names = distinctNames(
    found.map(({ item, bowName }) => ({ name: item.name, bowName, fixed: item.inUse })),
  );
  return found.map(({ item }, i) => ({ ...item, name: names[i] }));
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
