import { CharacteristicValue, Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { OptimisticValue } from './optimistic-value';
import { TelemetrySnapshot } from '../omnilogic-api';
import { F_MAX, F_MIN, Range, clamp } from '../safety';

export class HeaterAccessory extends BaseAccessory {
  private service!: Service;
  private readonly targetTempC = new OptimisticValue(26);
  private readonly enabled = new OptimisticValue(false);
  private limitsF: Range = { min: F_MIN, max: F_MAX };
  /** Last setpoint the controller reported. */
  private reportedF: number | null = null;

  protected setup(): void {
    this.limitsF = { min: this.ctx.min ?? F_MIN, max: this.ctx.max ?? F_MAX };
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

    const minC = this.fToC(this.limitsF.min);
    const maxC = this.fToC(this.limitsF.max);
    const target = this.service.getCharacteristic(
      this.platform.Characteristic.TargetTemperature,
    );
    // A tile restored from an older version may hold a value outside the range.
    target.value = this.shownTarget();
    target
      .setProps({ minValue: minC, maxValue: maxC, minStep: 0.5 })
      .onGet(() => this.shownTarget())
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
      this.reportedF = setpointF;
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
      this.shownTarget(),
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
    const { mspSystemId, bowId, equipmentId, name } = this.ctx;
    await this.runApiSet(name, this.enabled, want, async () => {
      if (want && this.reportedF !== null && this.reportedF > this.limitsF.max) {
        // Otherwise turning it on would heat past the owner's limit.
        await this.platform.api.setHeaterSetpoint(
          mspSystemId,
          bowId,
          equipmentId,
          this.limitsF.max,
        );
        this.reportedF = this.limitsF.max;
      }
      await this.platform.api.setHeaterEnable(mspSystemId, bowId, equipmentId, want);
    });
  }

  private async handleTargetTempSet(value: CharacteristicValue): Promise<void> {
    const tempF = clamp(this.cToF(Number(value)), this.limitsF);
    // Store it the way telemetry will report it back, so the two can match.
    const tempC = this.fToC(tempF);
    await this.runApiSet(this.ctx.name, this.targetTempC, tempC, async () => {
      await this.platform.api.setHeaterSetpoint(
        this.ctx.mspSystemId,
        this.ctx.bowId,
        this.ctx.equipmentId,
        tempF,
      );
      this.reportedF = tempF;
    });
  }

  /** HomeKit rejects a value outside the range it was given. */
  private shownTarget(): number {
    return clamp(this.targetTempC.value, {
      min: this.fToC(this.limitsF.min),
      max: this.fToC(this.limitsF.max),
    });
  }

  private fToC(f: number): number {
    return Math.round((((f - 32) * 5) / 9) * 2) / 2;
  }

  private cToF(c: number): number {
    return Math.round((c * 9) / 5 + 32);
  }
}
