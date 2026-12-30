import { CharacteristicValue, Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { OptimisticValue } from './optimistic-value';
import { TelemetrySnapshot } from '../omnilogic-api';
import { clamp } from '../safety';

const LEVELS = ['filterSpeed', 'speed', 'pumpState', 'valveActuatorState'];

export function isEquipmentOn(node: any): boolean {
  // 0 and 3 to 5 are kinds of off for a relay; 2 is on, waiting for the pump.
  const relay = node['@_relayState'] ?? node['@_switchState'];
  if (relay !== undefined) return [1, 2].includes(Number(relay));
  // A relay that drives a valve is a relay in the config, but reports the last.
  if (LEVELS.some((key) => Number(node[`@_${key}`]) > 0)) return true;
  return /^(1|yes|true|on)$/i.test(String(node['@_enable'] ?? ''));
}

/** On or off if it clearly says so. A suspended pump comes back by itself. */
export function saysOn(node: any): boolean | undefined {
  if (!node || Number(node['@_filterState']) === 7) return undefined;
  const relay = node['@_relayState'] ?? node['@_switchState'];
  if (relay !== undefined && ![0, 1, 2].includes(Number(relay))) return undefined;
  const says = [relay, ...LEVELS.map((key) => node[`@_${key}`]), node['@_enable']];
  return says.some((v) => v !== undefined && v !== '') ? isEquipmentOn(node) : undefined;
}

export function isPriming(node: any): boolean {
  return [2, 10].includes(Number(node['@_filterState']));
}

/** What a pump runs at now, or ran at last. Priming speed isn't its own. */
export function pumpSpeedToUse(node: any): number | undefined {
  const now = isPriming(node) ? [] : [node['@_filterSpeed'], node['@_pumpSpeed']];
  return [...now, node['@_lastSpeed']].map(Number).find((s) => s > 0 && s <= 100);
}

/**
 * Generic on/off equipment (pumps, chlorinator, relays).
 */
export class SwitchAccessory extends BaseAccessory {
  private service!: Service;
  private readonly on = new OptimisticValue(false);
  /** Speed to turn a pump on at: what it runs at now, or ran at last. */
  private pumpSpeed: number | null = null;

  protected setup(): void {
    // Left over if this pump had a speed slider before.
    const oldFan = this.accessory.getService(this.platform.Service.Fan);
    if (oldFan) this.accessory.removeService(oldFan);

    this.service = this.getOrAddService(this.platform.Service.Switch);
    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      this.ctx.name,
    );
    this.service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(() => this.readValue(this.on))
      .onSet(this.handleOnSet.bind(this));
  }

  protected turnOff(): Promise<void> {
    return this.handleOnSet(false);
  }

  onTelemetry(snap: TelemetrySnapshot): void {
    const node = this.telemetryNode(snap);
    if (!node) return;
    if (this.ctx.kind === 'chlorinator' && node['@_enable'] === undefined) {
      this.reportUnconfirmed();
      return;
    }
    this.pumpSpeed = pumpSpeedToUse(node) ?? this.pumpSpeed ?? 100;
    this.report(this.on, isEquipmentOn(node));
    this.publish();
  }

  protected reportsOn(snap: TelemetrySnapshot): boolean | undefined {
    return saysOn(this.telemetryNode(snap));
  }

  protected publish(): void {
    if (!this.on.known && !this.on.isHeld) return;
    this.service.updateCharacteristic(
      this.platform.Characteristic.On,
      this.on.value,
    );
  }

  /** Don't let a missing answer look like success. */
  private reportUnconfirmed(): void {
    if (!this.on.wasSet || this.saidUnconfirmed) return;
    this.saidUnconfirmed = true;
    this.platform.log.warn(
      `${this.ctx.name}: the controller accepted the command but doesn't report whether it is on. Check it in the OmniLogic app.`,
    );
  }
  private saidUnconfirmed = false;

  private async handleOnSet(value: CharacteristicValue): Promise<void> {
    const on = !!value;
    if (on && this.ctx.fire) {
      this.platform.log.warn(
        `${this.ctx.name}: not turned on. This plugin can only turn fire features off, because nobody may be watching the flame.`,
      );
      this.publish();
      const { HapStatusError, HAPStatus } = this.platform.hbApi.hap;
      throw new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }
    if (on) this.requireReady();
    const command = on ? this.onValue() : 0;
    if (on) this.offTimer.start();
    await this.runApiSet(this.ctx.name, this.on, on, (deadline) =>
      this.platform.api.setEquipmentState(
        this.ctx.mspSystemId,
        this.ctx.bowId,
        this.ctx.equipmentId,
        command,
        deadline,
      ),
      !on,
    );
    if (!on) this.offTimer.offAccepted();
  }

  /** Pumps take a speed percentage; relays are plain 1/0. */
  private onValue(): number {
    switch (this.ctx.kind) {
      case 'relay':
        return 1;
      case 'filter':
      case 'pump':
        // Before the first status, full speed would be a guess. A pump that
        // never reports a speed only knows on and off.
        if (this.pumpSpeed === null && !this.platform.latestTelemetry) {
          this.refuse('The controller has not reported its speed yet.');
        }
        return clamp(this.pumpSpeed ?? 100, {
          min: this.ctx.min ?? 1,
          max: this.ctx.max ?? 100,
        });
      default:
        return 100;
    }
  }
}
