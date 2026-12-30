import { CharacteristicValue, Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { OptimisticValue } from './optimistic-value';
import { TelemetrySnapshot } from '../omnilogic-api';
import { Deadline } from '../settings';
import { LightShow, showsForLight } from '../light-shows';

/** lightState values that mean dark: off, powering off, cooldown. */
const OFF_STATES = new Set([0, 1, 7]);
const SHOW_SUBTYPE = 'show-';
const NORMAL_SPEED = 4;
const FULL_BRIGHTNESS = 4;

interface LightChange {
  on?: boolean;
  show?: number;
  /** Controller level, 0 (20%) to 4 (100%). */
  brightness?: number;
}

/**
 * ColorLogic light: a Lightbulb with on/off, brightness where the light
 * supports it, and one Switch for each show picked in the settings.
 *
 * Plain on/off goes through the equipment command, not the light-show
 * command: show 0 is a real show (Voodoo Lounge), so it can't be used as
 * "off". Turning on without naming a show leaves the choice to the
 * controller, which keeps the last one.
 */
export class LightAccessory extends BaseAccessory {
  private service!: Service;
  private readonly on = new OptimisticValue(false);
  private readonly show = new OptimisticValue<number | null>(null);
  private readonly brightness = new OptimisticValue(FULL_BRIGHTNESS);
  private speed = NORMAL_SPEED;
  private readonly showSwitches: { show: LightShow; service: Service }[] = [];

  private waiting: LightChange = {};
  private nextSend: Promise<void> | null = null;

  protected setup(): void {
    const { Service: S, Characteristic: C } = this.platform;
    this.service = this.getOrAddService(S.Lightbulb);
    this.service.setPrimaryService(true);
    this.service.setCharacteristic(C.Name, this.ctx.name);
    this.service
      .getCharacteristic(C.On)
      .onGet(() => this.readValue(this.on))
      .onSet((v) => this.setPower(v));

    if (this.ctx.lightV2) {
      this.service
        .getCharacteristic(C.Brightness)
        .onGet(() => toPercent(this.readValue(this.brightness)))
        .onSet((v) => this.setBrightness(v));
    } else if (this.service.testCharacteristic(C.Brightness)) {
      this.service.removeCharacteristic(
        this.service.getCharacteristic(C.Brightness),
      );
    }
    this.setupShowSwitches();
  }

  private setupShowSwitches(): void {
    const { Service: S, Characteristic: C } = this.platform;
    const wanted = new Set(this.platform.config.lightShows ?? []);
    const shows = showsForLight(this.ctx.lightType, !!this.ctx.lightV2).filter(
      (s) => wanted.has(s.name),
    );

    const keep = new Set(shows.map((s) => SHOW_SUBTYPE + s.id));
    for (const old of [...this.accessory.services]) {
      if (old.subtype?.startsWith(SHOW_SUBTYPE) && !keep.has(old.subtype)) {
        this.accessory.removeService(old);
      }
    }

    this.showSwitches.length = 0;
    for (const show of shows) {
      const subtype = SHOW_SUBTYPE + show.id;
      let service = this.accessory.getServiceById(S.Switch, subtype);
      if (!service) {
        service = this.accessory.addService(S.Switch, show.name, subtype);
        // Only when new, so a name the user changes in the Home app stays.
        service.addOptionalCharacteristic(C.ConfiguredName);
        service.setCharacteristic(C.ConfiguredName, show.name);
      }
      service
        .getCharacteristic(C.On)
        .onGet(() => this.readValue(this.on) && this.isPlaying(show))
        .onSet((v) => this.setShow(show, v));
      this.showSwitches.push({ show, service });
    }
  }

  onTelemetry(snap: TelemetrySnapshot): void {
    const node = this.telemetryNode(snap);
    // currentShow, speed and brightness keep their values while the light is
    // off, so only the power state says whether it is on.
    const state = Number(node?.['@_lightState'] ?? node?.['@_state']);
    if (!Number.isFinite(state)) return;
    this.report(this.on, !OFF_STATES.has(state));

    const show = Number(node['@_currentShow'] ?? NaN);
    if (Number.isInteger(show)) this.report(this.show, show);
    const speed = Number(node['@_speed'] ?? NaN);
    if (Number.isInteger(speed)) this.speed = speed;
    const level = Number(node['@_brightness'] ?? NaN);
    if (Number.isInteger(level) && level >= 0 && level <= FULL_BRIGHTNESS) {
      this.report(this.brightness, level);
    }
    this.publish();
  }

  protected publish(): void {
    const { Characteristic: C } = this.platform;
    if (!this.on.known && !this.on.isHeld) return;
    this.service.updateCharacteristic(C.On, this.on.value);
    if (this.ctx.lightV2) {
      this.service.updateCharacteristic(
        C.Brightness,
        toPercent(this.brightness.value),
      );
    }
    for (const { show, service } of this.showSwitches) {
      service.updateCharacteristic(C.On, this.isPlaying(show));
    }
  }

  private isPlaying(show: LightShow): boolean {
    return this.on.value && this.show.value === show.id;
  }

  private async setPower(value: CharacteristicValue): Promise<void> {
    const on = !!value;
    if (on) this.requireInService();
    await this.applySet(this.ctx.name, this.on, on, () =>
      this.request({ on }),
    );
    this.publish();
  }

  private async setBrightness(value: CharacteristicValue): Promise<void> {
    // HomeKit turns the light off separately; there is no 0% level.
    if (Number(value) <= 0) return;
    this.requireInService();
    const brightness = toLevel(Number(value));
    await this.applySet(
      `${this.ctx.name} brightness`,
      this.brightness,
      brightness,
      () => this.request({ brightness }),
    );
    this.publish();
  }

  private async setShow(
    show: LightShow,
    value: CharacteristicValue,
  ): Promise<void> {
    if (value) {
      this.requireInService();
      const change = { on: true, show: show.id };
      const label = `${this.ctx.name} show "${show.name}"`;
      await Promise.all([
        this.applySet(label, this.show, show.id, () => this.request(change)),
        this.on.set(true, () => this.request(change)),
      ]);
    } else if (this.isPlaying(show)) {
      await this.setPower(false);
    }
    // Picking one show turns the other show switches off, and the light on.
    this.publish();
  }

  /**
   * Queue a change. Changes made together (a scene setting power, show and
   * brightness), or while an earlier command is still being sent (dragging
   * the brightness slider), go out as one command with the latest values.
   */
  private request(change: LightChange): Promise<void> {
    Object.assign(this.waiting, change);
    if (this.nextSend) return this.nextSend;
    const send = this.runSet(async (deadline) => {
      await new Promise((resolve) => setImmediate(resolve));
      const next = this.waiting;
      this.waiting = {};
      this.nextSend = null;
      await this.send(next, deadline);
    });
    this.nextSend = send;
    // If its turn came too late, it was dropped without getting this far.
    const forget = () => {
      if (this.nextSend !== send) return;
      this.nextSend = null;
      this.waiting = {};
    };
    send.then(forget, forget);
    return send;
  }

  private async send(change: LightChange, deadline: Deadline): Promise<void> {
    const { mspSystemId, bowId, equipmentId } = this.ctx;
    const picksLook =
      change.show !== undefined || change.brightness !== undefined;
    if (change.on === false || !picksLook) {
      await this.platform.api.setEquipmentState(
        mspSystemId,
        bowId,
        equipmentId,
        change.on ? 1 : 0,
        deadline,
      );
      return;
    }
    const show = change.show ?? this.show.value;
    if (show === null) {
      // Guessing would switch the light to some other show.
      throw new Error('The controller has not reported the current show yet');
    }
    await this.platform.api.setLightShow(mspSystemId, bowId, equipmentId, {
      show,
      speed: this.speed,
      brightness: change.brightness ?? this.brightness.value,
      v2: !!this.ctx.lightV2,
    }, deadline);
  }
}

function toPercent(level: number): number {
  return (level + 1) * 20;
}

function toLevel(percent: number): number {
  return Math.max(0, Math.min(FULL_BRIGHTNESS, Math.ceil(percent / 20) - 1));
}
