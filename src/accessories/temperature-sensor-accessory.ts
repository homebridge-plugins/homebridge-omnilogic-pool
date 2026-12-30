import { Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { TelemetrySnapshot } from '../omnilogic-api';

export class TemperatureSensorAccessory extends BaseAccessory {
  private service!: Service;

  protected setup(): void {
    this.service = this.getOrAddService(
      this.platform.Service.TemperatureSensor,
    );
    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      this.ctx.name,
    );
    this.service
      .getCharacteristic(this.platform.Characteristic.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100, minStep: 0.1 })
      .onGet(() => {
        const tempC = this.accessory.context.lastTempC;
        if (tempC === undefined) {
          // Never had a reading: say so instead of inventing one.
          throw new this.platform.hbApi.hap.HapStatusError(
            this.platform.hbApi.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
          );
        }
        return tempC;
      });
    this.publish();
  }

  onTelemetry(snap: TelemetrySnapshot): void {
    const bow = this.bowTelemetry(snap);
    if (!bow) return;
    const tempF =
      Number(bow['@_waterTemp']) ||
      Number(bow['@_temp']) ||
      Number(bow['@_currentTemp']);
    // The controller reports -1 while no water flows past the sensor; keep
    // the last real reading.
    if (!Number.isFinite(tempF) || tempF <= 0) return;
    this.accessory.context.lastTempC =
      Math.round((((tempF - 32) * 5) / 9) * 10) / 10;
    this.publish();
  }

  protected publish(): void {
    const tempC = this.accessory.context.lastTempC;
    if (tempC === undefined) return;
    this.service.updateCharacteristic(
      this.platform.Characteristic.CurrentTemperature,
      tempC,
    );
  }
}
