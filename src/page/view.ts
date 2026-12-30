import { colorOf, showsForLight } from '../light-shows';
import type { TelemetrySnapshot } from '../omnilogic-api';
import { fireReason, isServiced } from '../safety';
import { isLightOff, isWindingDown, saysOn } from '../status';
import type { BackyardTopology, BodyOfWater, EquipmentRef, LightRef } from '../xml-utils';

/**
 * What the pool page shows, in plain words and numbers. Undefined always means
 * "the controller didn't say", which is never the same as off.
 */
export interface PageItem {
  id: number;
  kind: 'heater' | 'light' | 'pump' | 'chlorinator' | 'relay' | 'fire';
  name: string;
  /** The pool or spa it belongs to. */
  water: number;
  on?: boolean;
  /** Pumps: percent. */
  speed?: number;
  /** Heaters: what it is set to, in °F, and whether it burns right now. */
  targetF?: number;
  heating?: boolean;
  /** Pumps: what the controller is doing with it, if that isn't simply on or off. */
  doing?: 'priming' | 'paused' | 'stopping' | 'kept on';
  /** Lights: the color or show it plays. */
  show?: string;
  /** The color of that, unless it moves: hue 0-360 and saturation 0-100. */
  color?: [hue: number, saturation: number];
  /** When the plugin turns it off. */
  offAt?: number;
}

export interface PageWater {
  id: number;
  name: string;
  isSpa: boolean;
  tempF?: number;
  /** When that was measured, if the water isn't being measured now. */
  tempFrom?: number;
}

export interface PageState {
  /** "old" is shown as it was, never as it is. */
  status: 'starting' | 'live' | 'old';
  now: number;
  seenAt?: number;
  /** Read from the controller at home, because Hayward can't be reached. */
  atHome: boolean;
  service: boolean;
  units: 'F' | 'C';
  pool?: string;
  airF?: number;
  waters: PageWater[];
  items: PageItem[];
}

export interface PageSource {
  topology: BackyardTopology | null;
  snap: TelemetrySnapshot | null;
  isCurrent: boolean;
  atHome: boolean;
  units: 'F' | 'C';
  hiddenIds: ReadonlySet<number>;
  notFireIds: ReadonlySet<number>;
  offAt: ReadonlyMap<number, number>;
  /** Equipment that was known to be a flame before, if a reply leaves that out. */
  fireIds: ReadonlySet<number>;
}

const num = (value: unknown): number | undefined => {
  const n = value === undefined || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : undefined;
};
const inRange = (value: unknown, min: number, max: number): number | undefined => {
  const n = num(value);
  return n !== undefined && n >= min && n <= max ? n : undefined;
};

/** Keeps the last water temperatures, because a still pump measures nothing. */
export class PageView {
  private readonly lastTemps = new Map<number, { f: number; at: number }>();

  /** Call this for every status, whether or not anyone looks at the page. */
  note(snap: TelemetrySnapshot): void {
    for (const [id, node] of snap.byId) {
      const f = measuredF(node);
      if (f !== undefined) this.lastTemps.set(id, { f, at: snap.timestamp });
    }
  }

  read(source: PageSource): PageState {
    const { topology, snap } = source;
    const state: PageState = {
      status: !topology || !snap ? 'starting' : source.isCurrent ? 'live' : 'old',
      now: Date.now(),
      atHome: source.atHome,
      service: isServiced(snap),
      units: source.units,
      waters: [],
      items: [],
    };
    if (!topology || !snap) return state;
    const air = inRange(snap.byId.get(0)?.['@_airTemp'], -40, 140);
    return {
      ...state,
      seenAt: snap.timestamp,
      pool: topology.backyardName,
      airF: air === -1 ? undefined : air,
      waters: topology.bows
        .filter((bow) => !source.hiddenIds.has(bow.systemId))
        .map((bow) => this.water(bow, snap)),
      items: topology.bows
        .flatMap((bow) => itemsOf(bow, snap, source))
        .filter((item) => !source.hiddenIds.has(item.id)),
    };
  }

  private water(bow: BodyOfWater, snap: TelemetrySnapshot): PageWater {
    const water = { id: bow.systemId, name: bow.name, isSpa: bow.type === 'BOW_SPA' };
    const tempF = measuredF(snap.byId.get(bow.systemId));
    if (tempF !== undefined) return { ...water, tempF };
    const last = this.lastTemps.get(bow.systemId);
    return last ? { ...water, tempF: last.f, tempFrom: last.at } : water;
  }
}

/**
 * The controller reports -1 while no water flows past the sensor, or keeps its
 * last value and says that nothing flows.
 */
const measuredF = (node: any): number | undefined =>
  num(node?.['@_flow']) === 0 ? undefined : inRange(node?.['@_waterTemp'], 1, 140);

function itemsOf(bow: BodyOfWater, snap: TelemetrySnapshot, source: PageSource): PageItem[] {
  const item = (kind: PageItem['kind'], e: EquipmentRef, more: Partial<PageItem>, fallback: string): PageItem => {
    const isFire = (kind === 'pump' || kind === 'relay') &&
      (!!fireReason(e, source.notFireIds) || source.fireIds.has(e.systemId));
    const about: PageItem = {
      id: e.systemId,
      kind: isFire ? 'fire' : kind,
      name: kind === 'heater' ? `${bow.name} Heater` : e.name || `${bow.name} ${fallback}`,
      water: bow.systemId,
      on: saysOn(snap.byId.get(e.systemId)),
      offAt: source.offAt.get(e.systemId),
      ...more,
    };
    // Nothing is left to turn off.
    return about.on === false ? { ...about, offAt: undefined } : about;
  };
  const node = (e: EquipmentRef) => snap.byId.get(e.systemId);
  const pump = (e: EquipmentRef) => {
    const speed = inRange(node(e)?.['@_filterSpeed'] ?? node(e)?.['@_pumpSpeed'], 1, 100);
    const doing = pumpPhase(node(e));
    // While it primes, it reports the speed of that and not the one it is set to.
    return item('pump', e, { doing, speed: e.variableSpeed && doing !== 'priming' ? speed : undefined }, 'Pump');
  };
  return [
    ...bow.heaters.map((h) => item('heater', h, {
      on: heaterOn(node(h)),
      targetF: inRange(node(h)?.['@_Current-Set-Point'], 32, 120),
      heating: burning(h, snap),
    }, 'Heater')),
    ...bow.lights.map((l) => item('light', l, lightState(l, node(l)), 'Light')),
    ...[...bow.filters, ...bow.pumps].map(pump),
    ...bow.chlorinators.map((c) => item('chlorinator', c, {}, 'Chlorinator')),
    ...bow.relays.map((r) => item('relay', r, {}, 'Relay')),
  ];
}

function pumpPhase(node: any): PageItem['doing'] {
  const state = num(node?.['@_filterState']);
  if (state === 2 || state === 10) return 'priming';
  if (state === 7) return 'paused';
  if (state === 3 || state === 4 || state === 6) return 'stopping';
  return isWindingDown(node) ? 'kept on' : undefined;
}

function heaterOn(node: any): boolean | undefined {
  const enable = String(node?.['@_enable'] ?? '');
  if (/^(yes|true|on|1)$/i.test(enable)) return true;
  return /^(no|false|off|0)$/i.test(enable) ? false : undefined;
}

/** 0 is off, 2 paused and 3 cooling down. */
function burning(heater: EquipmentRef, snap: TelemetrySnapshot): boolean | undefined {
  const states = (heater.burnerIds ?? []).map((id) => inRange(snap.byId.get(id)?.['@_heaterState'], 0, 3));
  if (states.includes(1)) return true;
  return states.length && !states.includes(undefined) ? false : undefined;
}

function lightState(light: LightRef, node: any): Partial<PageItem> {
  const state = inRange(node?.['@_lightState'], 0, 7);
  if (state === undefined) return { on: undefined };
  const id = num(node?.['@_currentShow']);
  const show = showsForLight(light.type, !!light.v2).find((s) => s.id === id);
  const color = colorOf(show);
  return { on: !isLightOff(state), show: show?.name, color: color && [color.hue, color.saturation] };
}
