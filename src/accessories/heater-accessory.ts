import { CharacteristicValue, Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { OptimisticValue } from './optimistic-value';
import { TelemetrySnapshot } from '../omnilogic-api';

const F_MIN = 50;
const F_MAX = 104;

export class HeaterAccessory extends BaseAccessory {
  private service!: Service;
  private readonly targetTempC = new OptimisticValue(26);
  private readonly enabled = new OptimisticValue(false);

  protected setup(): void {
    this.service = this.getOrAddService(this.platform.Service.Thermostat);
    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      this.ctx.name,
    );

    this.service
      .getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          this.platform.Characteristic.TargetHeatingCoolingState.OFF,
          this.platform.Characteristic.TargetHeatingCoolingState.HEAT,
        ],
      })
      .onGet(() =>
        this.enabled.value
          ? this.platform.Characteristic.TargetHeatingCoolingState.HEAT
          : this.platform.Characteristic.TargetHeatingCoolingState.OFF,
      )
      .onSet(this.handleTargetStateSet.bind(this));

    this.service
      .getCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState)
      .setProps({
        validValues: [
          this.platform.Characteristic.CurrentHeatingCoolingState.OFF,
          this.platform.Characteristic.CurrentHeatingCoolingState.HEAT,
        ],
      });

    const minC = this.fToC(F_MIN);
    const maxC = this.fToC(F_MAX);
    this.service
      .getCharacteristic(this.platform.Characteristic.TargetTemperature)
      .setProps({ minValue: minC, maxValue: maxC, minStep: 0.5 })
      .onGet(() => this.targetTempC.value)
      .onSet(this.handleTargetTempSet.bind(this));

    this.service
      .getCharacteristic(this.platform.Characteristic.CurrentTemperature)
      .onGet(() => this.accessory.context.lastTempC ?? 20);

    const wantsF = (this.platform.config.temperatureUnits ?? 'F') === 'F';
    this.service.setCharacteristic(
      this.platform.Characteristic.TemperatureDisplayUnits,
      wantsF
        ? this.platform.Characteristic.TemperatureDisplayUnits.FAHRENHEIT
        : this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS,
    );
  }

  onTelemetry(snap: TelemetrySnapshot): void {
    const node = this.telemetryNode(snap);
    const bow = this.bowTelemetry(snap);
    if (!node && !bow) return;

    const reportedF =
      Number(node?.['@_temp']) ||
      Number(bow?.['@_waterTemp']) ||
      Number(bow?.['@_temp']);
    const setpointF =
      Number(node?.['@_Current-Set-Point']) ||
      Number(node?.['@_currentSetPoint']) ||
      Number(node?.['@_settingsTemp']);
    const enableStr = String(node?.['@_enable'] ?? '').toLowerCase();
    const enabled =
      Number(node?.['@_enable']) === 1 ||
      enableStr === 'true' ||
      enableStr === 'yes' ||
      enableStr === 'on' ||
      Number(node?.['@_heaterState']) === 1;

    if (Number.isFinite(reportedF) && reportedF > 0) {
      this.accessory.context.lastTempC = this.fToC(reportedF);
    }
    if (Number.isFinite(setpointF) && setpointF > 0) {
      this.targetTempC.report(this.fToC(setpointF));
    }
    if (node) this.enabled.report(enabled);
    this.publish();
  }

  protected publish(): void {
    const enabled = this.enabled.value;
    const currentTempC = this.accessory.context.lastTempC;
    if (currentTempC !== undefined) {
      this.service.updateCharacteristic(
        this.platform.Characteristic.CurrentTemperature,
        currentTempC,
      );
    }
    this.service.updateCharacteristic(
      this.platform.Characteristic.TargetTemperature,
      this.targetTempC.value,
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.CurrentHeatingCoolingState,
      enabled
        ? this.platform.Characteristic.CurrentHeatingCoolingState.HEAT
        : this.platform.Characteristic.CurrentHeatingCoolingState.OFF,
    );
    this.service.updateCharacteristic(
      this.platform.Characteristic.TargetHeatingCoolingState,
      enabled
        ? this.platform.Characteristic.TargetHeatingCoolingState.HEAT
        : this.platform.Characteristic.TargetHeatingCoolingState.OFF,
    );
  }

  private async handleTargetStateSet(value: CharacteristicValue): Promise<void> {
    const want =
      value === this.platform.Characteristic.TargetHeatingCoolingState.HEAT;
    await this.runApiSet('Heater enable', this.enabled, want, () =>
      this.platform.api.setHeaterEnable(
        this.ctx.mspSystemId,
        this.ctx.bowId,
        this.ctx.equipmentId,
        want,
      ),
    );
  }

  private async handleTargetTempSet(value: CharacteristicValue): Promise<void> {
    const tempF = this.cToF(Number(value));
    // Store it the way telemetry will report it back, so the two can match.
    const tempC = this.fToC(tempF);
    await this.runApiSet('Heater setpoint', this.targetTempC, tempC, () =>
      this.platform.api.setHeaterSetpoint(
        this.ctx.mspSystemId,
        this.ctx.bowId,
        this.ctx.equipmentId,
        tempF,
      ),
    );
  }

  private fToC(f: number): number {
    return Math.round((((f - 32) * 5) / 9) * 2) / 2;
  }

  private cToF(c: number): number {
    return Math.round((c * 9) / 5 + 32);
  }
}
