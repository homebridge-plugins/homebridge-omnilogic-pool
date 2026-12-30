import {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  Service,
} from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME, DEFAULT_POLL_SECONDS } from './settings';
import {
  OmniLogicApi,
  TelemetrySnapshot,
  BackyardTopology,
} from './omnilogic-api';
import { AccessoryContext, OmniLogicPlatformConfig } from './types';
import { TokenStore } from './token-store';
import { showsForLight } from './light-shows';
import { HeaterAccessory } from './accessories/heater-accessory';
import { LightAccessory } from './accessories/light-accessory';
import { SwitchAccessory } from './accessories/switch-accessory';
import { TemperatureSensorAccessory } from './accessories/temperature-sensor-accessory';
import { BaseAccessory } from './accessories/base-accessory';
import { SignInError } from './errors';
import { F_MAX, F_MIN, fireReason, usableRange } from './safety';
import { BodyOfWater, EquipmentRef } from './xml-utils';

export class OmniLogicPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: PlatformAccessory<AccessoryContext>[] = [];
  private readonly handlers = new Map<string, BaseAccessory>();

  public readonly api: OmniLogicApi;
  public readonly config: OmniLogicPlatformConfig;
  public readonly log: Logger;
  public latestTelemetry: TelemetrySnapshot | null = null;
  public topology: BackyardTopology | null = null;

  private pollTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private mspSystemId: number | null = null;
  private shuttingDown = false;
  private telemetryFailing = false;
  private hiddenIds: Set<number>;
  private notFireIds: Set<number>;

  constructor(
    private readonly realLog: Logger,
    config: OmniLogicPlatformConfig,
    public readonly hbApi: API,
  ) {
    this.Service = hbApi.hap.Service;
    this.Characteristic = hbApi.hap.Characteristic;
    this.config = config;
    this.log = makeLogger(realLog, !!config?.disableLogs);
    this.hiddenIds = new Set(config?.hideEquipmentIds ?? []);
    this.notFireIds = new Set(config?.notFireEquipmentIds ?? []);

    if (!config?.username || !config?.password) {
      realLog.error(
        'OmniLogic: enter your OmniLogic email and password in the plugin settings, then restart Homebridge. Nothing works until then.',
      );
      this.api = new OmniLogicApi('', '', this.log);
      return;
    }

    const tokenStore = new TokenStore(hbApi.user.persistPath(), this.log);
    this.api = new OmniLogicApi(
      config.username,
      config.password,
      this.log,
      !!config.debug,
      tokenStore,
    );

    hbApi.on('didFinishLaunching', () => {
      this.discoverWithBackoff();
    });

    hbApi.on('shutdown', () => {
      this.shuttingDown = true;
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
    });
  }

  configureAccessory(accessory: PlatformAccessory<AccessoryContext>): void {
    this.accessories.push(accessory);
  }

  scheduleTelemetryRefresh(): void {
    if (this.shuttingDown || this.mspSystemId == null) return;
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refreshTelemetry().catch((err) => {
        this.log.debug('OmniLogic post-set refresh failed:', err.message);
      });
    }, 1500);
  }

  private async refreshTelemetry(): Promise<void> {
    if (this.mspSystemId == null) return;
    let snap: TelemetrySnapshot;
    try {
      snap = await this.api.getTelemetry(this.mspSystemId);
    } catch (err: any) {
      // Say it once per outage, not on every poll.
      if (!this.telemetryFailing) {
        this.telemetryFailing = true;
        this.log.warn(
          `OmniLogic: could not get the latest pool status. ${err.message} Apple Home shows the last known state until it recovers.`,
        );
      }
      throw err;
    }
    if (this.telemetryFailing) {
      this.telemetryFailing = false;
      this.log.info('OmniLogic: pool status is up to date again.');
    }
    this.broadcast(snap);
  }

  private broadcast(snap: TelemetrySnapshot): void {
    this.latestTelemetry = snap;
    for (const handler of this.handlers.values()) {
      try {
        handler.onTelemetry(snap);
      } catch (err: any) {
        this.log.error('OmniLogic: could not update a tile:', err.message);
      }
    }
  }

  /**
   * Run discovery, retrying with exponential backoff on failure. Many
   * Homebridge restarts happen overnight when the Hayward cloud may be
   * briefly down; we don't want a transient failure to permanently
   * disable the plugin until the next restart.
   */
  private discoverWithBackoff(): void {
    let attempt = 0;
    const run = async () => {
      if (this.shuttingDown) return;
      try {
        await this.discover();
      } catch (err: any) {
        if (this.shuttingDown) return;
        const delay = Math.min(5_000 * 2 ** attempt, 300_000);
        attempt += 1;
        // Sign-in problems need the owner, so they show even with logs off.
        const log = err instanceof SignInError ? this.realLog : this.log;
        log.error(
          `OmniLogic: could not load your pool. ${err.message} Trying again in ${Math.round(
            delay / 1000,
          )} seconds.`,
        );
        setTimeout(run, delay);
      }
    };
    run();
  }

  private async discover(): Promise<void> {
    const site = await this.api.getSiteList();
    this.mspSystemId = site.mspSystemId;
    const topology = await this.api.getMspConfig(site.mspSystemId);
    this.topology = topology;
    this.logEquipmentInventory(topology);

    try {
      this.latestTelemetry = await this.api.getTelemetry(site.mspSystemId);
    } catch (err: any) {
      this.log.warn(`OmniLogic: could not get the first pool status. ${err.message}`);
    }

    const desired = this.buildDesiredAccessories(topology);
    this.syncAccessories(desired);
    this.logSummary(desired, topology);
    this.startPolling();
  }

  /**
   * Print the discovered topology so users can copy IDs into
   * `hideEquipmentIds` if they want to suppress an accessory.
   */
  private logEquipmentInventory(topology: BackyardTopology): void {
    this.log.info(
      'OmniLogic: found this equipment:',
    );
    for (const bow of topology.bows) {
      this.log.info(`  ${bow.name} (Equipment ID ${bow.systemId}):`);
      for (const [kind, list] of [
        ['Heater', bow.heaters],
        ['Filter', bow.filters],
        ['Pump', bow.pumps],
        ['Light', bow.lights],
        ['Chlorinator', bow.chlorinators],
        ['Relay', bow.relays],
      ] as const) {
        for (const e of list) {
          this.log.info(`    ${kind} "${e.name}" (Equipment ID ${e.systemId})`);
        }
      }
      for (const l of bow.lights) {
        const shows = showsForLight(l.type, l.v2).map((s) => s.name);
        this.log.info(
          `    "${l.name}" is a ${l.type ?? 'light of unknown type'}${l.v2 ? ' (V2)' : ''}. ` +
            (shows.length
              ? `Shows: ${shows.join(', ')}.`
              : 'Its shows are not known to this plugin; please open an issue with this line.'),
        );
      }
    }
  }

  private logSummary(desired: AccessoryContext[], topology: BackyardTopology): void {
    const counts = new Map<string, number>();
    for (const { kind } of desired) {
      const label = kind === 'temperature' ? 'water temperature' : kind;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const list = [...counts].map(([label, n]) => `${label} ${n}`).join(', ');
    this.log.info(`OmniLogic: ${desired.length} tiles in Apple Home (${list || 'none'}).`);
    if (topology.unsupported.length) {
      this.log.info(
        `OmniLogic: found but not supported yet: ${topology.unsupported.join(', ')}.`,
      );
    }
  }

  /** What to send a heater: inside the controller's limits and the owner's. */
  private heaterLimits(heater: EquipmentRef, bow: BodyOfWater) {
    const label = `${bow.name} Heater`;
    const outer = { min: F_MIN, max: F_MAX };
    const range = usableRange(heater.min, heater.max, outer);
    if (!range) this.logNoLimits(label, `${F_MIN}-${F_MAX}°F`);
    const { min, max } = range ?? outer;
    const isSpa = bow.type === 'BOW_SPA';
    const setting = isSpa
      ? this.config.maxSpaTemperature
      : this.config.maxPoolTemperature;
    if (setting === undefined || setting === null) return { min, max };
    const ownerF =
      this.config.temperatureUnits === 'C' ? (setting * 9) / 5 + 32 : setting;
    if (!(ownerF >= min)) {
      this.log.warn(
        `OmniLogic: ignoring the maximum ${isSpa ? 'spa' : 'pool'} temperature of ${setting}, because it is below the lowest this heater accepts. Check it matches your Temperature Units setting.`,
      );
      return { min, max };
    }
    return { min, max: Math.min(max, Math.floor(ownerF)) };
  }

  private pumpLimits(pump: EquipmentRef) {
    const range = usableRange(pump.min, pump.max, { min: 1, max: 100 });
    if (!range) this.logNoLimits(pump.name, 'up to 100% speed');
    return range ?? {};
  }

  private logNoLimits(name: string, used: string): void {
    this.log.info(
      `OmniLogic: the controller gave no usable limits for ${name}, so it accepts ${used}.`,
    );
  }

  /** Leave out things that control a flame unless asked for. */
  private allowFire(e: EquipmentRef, ctx: AccessoryContext): boolean {
    const reason = fireReason(e, this.notFireIds);
    if (!reason) return true;
    ctx.fire = true;
    // Removing a tile someone already has would break their automations.
    const known = this.accessories.some((a) => a.UUID === this.uuidFor(ctx));
    const shown = known || !!this.config.showFireFeatures;
    this.log.warn(
      `OmniLogic: "${e.name}" (Equipment ID ${e.systemId}) looks like a fire feature by its ${reason}, so ` +
        (shown
          ? 'Apple Home can turn it off but not on.'
          : 'it is not in Apple Home. To add an off-only tile, turn on Show Fire Features.') +
        (reason === 'name'
          ? ' If it is not a fire feature, add its ID to Not a Fire Feature.'
          : ''),
    );
    return shown;
  }

  private buildDesiredAccessories(
    topology: BackyardTopology,
  ): AccessoryContext[] {
    const result: AccessoryContext[] = [];
    const cfg = this.config;
    const hidden = this.hiddenIds;
    const keep = (id: number) => !hidden.has(id);

    for (const bow of topology.bows) {
      if (cfg.exposeHeaters !== false) {
        for (const h of bow.heaters.filter((e) => keep(e.systemId))) {
          result.push({
            kind: 'heater',
            mspSystemId: topology.mspSystemId,
            bowId: bow.systemId,
            equipmentId: h.systemId,
            bowName: bow.name,
            name: `${bow.name} Heater`,
            ...this.heaterLimits(h, bow),
          });
        }
      }
      if (cfg.exposeLights !== false) {
        for (const l of bow.lights.filter((e) => keep(e.systemId))) {
          result.push({
            kind: 'light',
            mspSystemId: topology.mspSystemId,
            bowId: bow.systemId,
            equipmentId: l.systemId,
            bowName: bow.name,
            name: l.name || `${bow.name} Light`,
            lightType: l.type,
            lightV2: l.v2,
          });
        }
      }
      if (cfg.exposePumps !== false) {
        for (const f of bow.filters.filter((e) => keep(e.systemId))) {
          result.push({
            kind: 'filter',
            mspSystemId: topology.mspSystemId,
            bowId: bow.systemId,
            equipmentId: f.systemId,
            bowName: bow.name,
            name: f.name || `${bow.name} Pump`,
            ...this.pumpLimits(f),
          });
        }
        for (const p of bow.pumps.filter((e) => keep(e.systemId))) {
          const ctx: AccessoryContext = {
            kind: 'pump',
            mspSystemId: topology.mspSystemId,
            bowId: bow.systemId,
            equipmentId: p.systemId,
            bowName: bow.name,
            name: p.name || `${bow.name} Pump`,
            ...this.pumpLimits(p),
          };
          if (this.allowFire(p, ctx)) result.push(ctx);
        }
      }
      if (cfg.exposeChlorinator !== false) {
        for (const c of bow.chlorinators.filter((e) => keep(e.systemId))) {
          result.push({
            kind: 'chlorinator',
            mspSystemId: topology.mspSystemId,
            bowId: bow.systemId,
            equipmentId: c.systemId,
            bowName: bow.name,
            name: c.name || `${bow.name} Chlorinator`,
          });
        }
      }
      if (cfg.exposeRelays !== false) {
        for (const r of bow.relays.filter((e) => keep(e.systemId))) {
          const ctx: AccessoryContext = {
            kind: 'relay',
            mspSystemId: topology.mspSystemId,
            bowId: bow.systemId,
            equipmentId: r.systemId,
            bowName: bow.name,
            name: r.name || `${bow.name} Relay`,
          };
          if (this.allowFire(r, ctx)) result.push(ctx);
        }
      }
      const sensors = cfg.waterTemperatureSensors ?? 'all';
      const wantsSensor =
        sensors === 'all' || (sensors === 'pool' && bow.type !== 'BOW_SPA');
      if (wantsSensor && keep(bow.systemId)) {
        result.push({
          kind: 'temperature',
          mspSystemId: topology.mspSystemId,
          bowId: bow.systemId,
          equipmentId: bow.systemId,
          bowName: bow.name,
          name: `${bow.name} Water Temperature`,
        });
      }
    }
    return result;
  }

  private syncAccessories(desired: AccessoryContext[]): void {
    const desiredByUuid = new Map<string, AccessoryContext>();
    for (const ctx of desired) {
      desiredByUuid.set(this.uuidFor(ctx), ctx);
    }

    for (const [uuid, ctx] of desiredByUuid) {
      const existing = this.accessories.find((a) => a.UUID === uuid);
      if (existing) {
        existing.context = {
          ...ctx,
          lastTempC: existing.context.lastTempC,
        };
        existing.displayName = ctx.name;
        this.bindHandler(existing);
        this.hbApi.updatePlatformAccessories([existing]);
      } else {
        const accessory = new this.hbApi.platformAccessory<AccessoryContext>(
          ctx.name,
          uuid,
        );
        accessory.context = ctx;
        this.bindHandler(accessory);
        this.hbApi.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.accessories.push(accessory);
      }
    }

    const stale = this.accessories.filter((a) => !desiredByUuid.has(a.UUID));
    if (stale.length) {
      this.hbApi.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        stale,
      );
      for (const s of stale) {
        const idx = this.accessories.indexOf(s);
        if (idx >= 0) this.accessories.splice(idx, 1);
        this.handlers.delete(s.UUID);
      }
    }
  }

  private bindHandler(
    accessory: PlatformAccessory<AccessoryContext>,
  ): void {
    if (this.handlers.has(accessory.UUID)) return;
    const ctx = accessory.context;
    let handler: BaseAccessory | undefined;
    switch (ctx.kind) {
      case 'heater':
        handler = new HeaterAccessory(this, accessory);
        break;
      case 'light':
        handler = new LightAccessory(this, accessory);
        break;
      case 'filter':
      case 'pump':
      case 'chlorinator':
      case 'relay':
        handler = new SwitchAccessory(this, accessory);
        break;
      case 'temperature':
        handler = new TemperatureSensorAccessory(this, accessory);
        break;
    }
    if (handler) {
      handler.init();
      this.handlers.set(accessory.UUID, handler);
    }
  }

  private startPolling(): void {
    const seconds = this.config.pollIntervalSeconds ?? DEFAULT_POLL_SECONDS;
    this.pollTimer = setInterval(async () => {
      try {
        await this.refreshTelemetry();
      } catch (err: any) {
        this.log.debug('OmniLogic telemetry poll failed:', err.message);
      }
    }, seconds * 1000);
  }

  private uuidFor(ctx: AccessoryContext): string {
    return this.hbApi.hap.uuid.generate(
      `omnilogic:${ctx.mspSystemId}:${ctx.bowId}:${ctx.equipmentId}:${ctx.kind}`,
    );
  }
}

function makeLogger(realLog: Logger, disable: boolean): Logger {
  if (!disable) return realLog;
  const noop = () => undefined;
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    log: noop,
  } as unknown as Logger;
}
