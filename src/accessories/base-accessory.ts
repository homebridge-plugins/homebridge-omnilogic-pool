import { PlatformAccessory, Service } from 'homebridge';
import { OmniLogicPlatform } from '../platform';
import { AccessoryContext } from '../types';
import { TelemetrySnapshot } from '../omnilogic-api';
import { OptimisticValue } from './optimistic-value';
import { COMMAND_TIMEOUT_MS } from '../settings';

export abstract class BaseAccessory {
  private setQueue: Promise<unknown> = Promise.resolve();

  constructor(
    protected readonly platform: OmniLogicPlatform,
    protected readonly accessory: PlatformAccessory<AccessoryContext>,
  ) {}

  /** False while the controller doesn't list this equipment. */
  listed = true;
  /** When the controller last reported this equipment. */
  private seenAt: number | null = null;
  private saidSilent = false;

  /** Always the current one: discovery replaces the restored context. */
  protected get ctx(): AccessoryContext {
    return this.accessory.context;
  }

  /**
   * Must be called after construction, and again when the context changes.
   * This can't happen in the constructor: subclass fields are (re)initialized after `super()` returns,
   * which would wipe whatever setup() had just assigned.
   */
  init(): void {
    this.setInformation();
    this.setup();
    if (this.platform.latestTelemetry) {
      this.receive(this.platform.latestTelemetry);
    }
  }

  receive(snap: TelemetrySnapshot): void {
    if (this.telemetryNode(snap)) {
      this.seenAt = snap.timestamp;
    } else if (this.seenAt === null && this.listed && !this.saidSilent) {
      this.saidSilent = true;
      this.platform.log.info(
        `OmniLogic: the controller doesn't report the state of ${this.ctx.name}, so Apple Home shows what you last asked for.`,
      );
    }
    this.onTelemetry(snap);
  }

  /** Fail a read rather than show old or invented data as if it were live. */
  protected assertCurrent(): void {
    const current =
      this.seenAt === null
        ? this.listed && this.platform.isCurrent(this.platform.latestTelemetry?.timestamp)
        : this.platform.isCurrent(this.seenAt);
    if (!current) throw this.noResponse();
  }

  protected readValue<T>(source: OptimisticValue<T>): T {
    if (source.isHeld) return source.value;
    this.assertCurrent();
    if (this.seenAt !== null && !source.known) throw this.noResponse();
    return source.value;
  }

  protected noResponse(): Error {
    const { HapStatusError, HAPStatus } = this.platform.hbApi.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /** Record a reported value, and say so if a change didn't last. */
  protected report<T>(target: OptimisticValue<T>, value: T): void {
    if (target.report(value)) {
      this.platform.log.warn(
        `${this.ctx.name}: the controller accepted your last change but reports something else, so Apple Home shows what it reports.`,
      );
    }
  }

  /** Refuse to turn something on while a fact needed to do it safely is missing. */
  protected refuse(why: string): never {
    this.platform.log.warn(`${this.ctx.name}: not changed. ${why}`);
    this.publish();
    throw this.noResponse();
  }

  /** Leave the equipment to whoever is working on it. "Off" is always sent. */
  protected requireInService(): void {
    if (this.platform.isBeingServiced()) {
      this.refuse('The controller is in service or configuration mode, so someone may be working on the equipment.');
    }
  }

  protected requireReady(): void {
    this.requireInService();
    if (!this.ctx.checked) {
      this.refuse('The plugin is still loading your pool, so it does not know the limits yet.');
    }
  }

  protected setInformation(): void {
    const info =
      this.accessory.getService(this.platform.Service.AccessoryInformation) ??
      this.accessory.addService(this.platform.Service.AccessoryInformation);

    info
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Hayward')
      .setCharacteristic(
        this.platform.Characteristic.Model,
        `OmniLogic ${this.ctx.kind}`,
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber,
        `${this.ctx.mspSystemId}-${this.ctx.equipmentId}`,
      );
  }

  protected getOrAddService(type: typeof Service | any): Service {
    return (
      this.accessory.getService(type) ?? this.accessory.addService(type)
    );
  }

  protected telemetryNode(snap: TelemetrySnapshot): any | undefined {
    // The air temperature is reported by the controller, not by its sensor.
    if (this.ctx.kind === 'airTemperature') return snap.byId.get(0);
    return snap.byId.get(this.ctx.equipmentId);
  }

  protected bowTelemetry(snap: TelemetrySnapshot): any | undefined {
    return snap.byId.get(this.ctx.bowId);
  }

  /**
   * Serialize SET operations on this accessory. HomeKit can fire concurrent
   * SETs for related characteristics (e.g. TargetState + TargetTemperature)
   * which race over OmniLogic's serial protocol; we queue them per accessory
   * so each completes before the next begins. HomeKit's time limit starts now,
   * so a command still waiting when it passes is dropped, not sent late.
   */
  protected runSet<T>(fn: (deadline: number) => Promise<T>): Promise<T> {
    const deadline = Date.now() + COMMAND_TIMEOUT_MS;
    const next = this.setQueue.then(() => {
      if (Date.now() >= deadline) {
        throw new Error('An earlier command took too long, so this one was not sent.');
      }
      return fn(deadline);
    });
    // Swallow errors from queue chain so a failure doesn't poison later sets.
    this.setQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Kick a telemetry refresh shortly after a successful SET so HomeKit
   * doesn't show stale state for the full poll interval.
   */
  protected requestPostSetRefresh(): void {
    this.platform.scheduleTelemetryRefresh();
  }

  /**
   * Standard wrapper for a HomeKit SET handler: serialize via the
   * per-accessory mutex, log+rethrow on failure (putting the last reported
   * state back in HomeKit), then fetch the real state either way.
   */
  protected async runApiSet<T>(
    label: string,
    target: OptimisticValue<T>,
    value: T,
    fn: (deadline: number) => Promise<void>,
  ): Promise<void> {
    await this.applySet(label, target, value, () => this.runSet(fn));
  }

  /** runApiSet for accessories that do their own queueing. */
  protected async applySet<T>(
    label: string,
    target: OptimisticValue<T>,
    value: T,
    send: () => Promise<void>,
  ): Promise<void> {
    try {
      await target.set(value, send);
    } catch (err: any) {
      this.platform.log.error(`${label} failed:`, err.message);
      this.publish();
      throw this.noResponse();
    } finally {
      this.requestPostSetRefresh();
    }
  }

  protected abstract setup(): void;
  /** Push the current values to HomeKit. */
  protected abstract publish(): void;
  abstract onTelemetry(snap: TelemetrySnapshot): void;
}
