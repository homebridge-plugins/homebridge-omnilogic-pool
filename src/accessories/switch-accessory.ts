import { CharacteristicValue, Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { OptimisticValue } from './optimistic-value';
import { TelemetrySnapshot } from '../omnilogic-api';
import { clamp } from '../safety';

/**
 * Generic on/off equipment (pumps, chlorinator, relays).
 */
export class SwitchAccessory extends BaseAccessory {
  private service!: Service;
  private readonly on = new OptimisticValue(false);
  /** Speed to turn a pump on at: what it runs at now, or ran at last. */
  private pumpSpeed = 100;

  protected setup(): void {
    // If this accessory was previously a variable-speed Fan (beta-5 and
    // earlier), strip the orphaned Fan service so HomeKit shows just the
    // Switch.
    const oldFan = this.accessory.getService(this.platform.Service.Fan);
    if (oldFan) this.accessory.removeService(oldFan);

    this.service = this.getOrAddService(this.platform.Service.Switch);
    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      this.ctx.name,
    );
    this.service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(() => this.on.value)
      .onSet(this.handleOnSet.bind(this));
  }

  onTelemetry(snap: TelemetrySnapshot): void {
    const node = this.telemetryNode(snap);
    if (!node) return;
    const filterSpeed = Number(node['@_filterSpeed']);
    const speed = Number(node['@_speed']);
    const pumpState = Number(node['@_pumpState']);
    const relayState = Number(node['@_relayState']);
    // A relay that drives a valve is a relay in the config, but reports this.
    const valveState = Number(node['@_valveActuatorState']);
    const enableNum = Number(node['@_enable']);
    const enableStr = String(node['@_enable'] ?? '').toLowerCase();
    const on =
      (Number.isFinite(filterSpeed) && filterSpeed > 0) ||
      (Number.isFinite(speed) && speed > 0) ||
      (Number.isFinite(pumpState) && pumpState > 0) ||
      (Number.isFinite(relayState) && relayState > 0) ||
      (Number.isFinite(valveState) && valveState > 0) ||
      enableNum === 1 ||
      enableStr === 'yes' ||
      enableStr === 'true' ||
      enableStr === 'on';
    this.pumpSpeed =
      [filterSpeed, Number(node['@_pumpSpeed']), Number(node['@_lastSpeed'])].find(
        (s) => s > 0 && s <= 100,
      ) ?? this.pumpSpeed;
    this.on.report(on);
    this.publish();
  }

  protected publish(): void {
    this.service.updateCharacteristic(
      this.platform.Characteristic.On,
      this.on.value,
    );
  }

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
    const onValue = this.onValue();
    await this.runApiSet(this.ctx.name, this.on, on, () =>
      this.platform.api.setEquipmentState(
        this.ctx.mspSystemId,
        this.ctx.bowId,
        this.ctx.equipmentId,
        on ? onValue : 0,
      ),
    );
  }

  /** Pumps take a speed percentage; relays are plain 1/0. */
  private onValue(): number {
    switch (this.ctx.kind) {
      case 'relay':
        return 1;
      case 'filter':
      case 'pump':
        return clamp(this.pumpSpeed, {
          min: this.ctx.min ?? 1,
          max: this.ctx.max ?? 100,
        });
      default:
        return 100;
    }
  }
}
