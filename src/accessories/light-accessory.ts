import { CharacteristicValue, Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { OptimisticValue } from './optimistic-value';
import { TelemetrySnapshot } from '../omnilogic-api';

/** lightState values that mean dark: off, powering off, cooldown. */
const OFF_STATES = new Set([0, 1, 7]);

/**
 * ColorLogic light, modeled as a Lightbulb with on/off.
 *
 * Power goes through the equipment command, not the light-show command:
 * show 0 is a real show (Voodoo Lounge), so it can't be used as "off".
 * Turning on without naming a show leaves the choice to the controller,
 * which keeps the last one.
 */
export class LightAccessory extends BaseAccessory {
  private service!: Service;
  private readonly on = new OptimisticValue(false);

  protected setup(): void {
    this.service = this.getOrAddService(this.platform.Service.Lightbulb);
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
    // currentShow, speed and brightness keep their values while the light is
    // off, so only the power state says whether it is on.
    const state = Number(node?.['@_lightState'] ?? node?.['@_state']);
    if (!Number.isFinite(state)) return;
    this.on.report(!OFF_STATES.has(state));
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
    await this.runApiSet(`${this.ctx.name} set`, this.on, on, () =>
      this.platform.api.setEquipmentState(
        this.ctx.mspSystemId,
        this.ctx.bowId,
        this.ctx.equipmentId,
        on ? 1 : 0,
      ),
    );
  }
}
