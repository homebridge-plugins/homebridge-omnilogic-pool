import { Service } from 'homebridge';
import { BaseAccessory } from './base-accessory';
import { TelemetrySnapshot } from '../omnilogic-api';

/** A contact sensor, because Apple Home can notify when one opens. */
abstract class AlertAccessory extends BaseAccessory {
  private service!: Service;
  protected isOpen = false;

  protected setup(): void {
    const { Service: S, Characteristic: C } = this.platform;
    this.service = this.getOrAddService(S.ContactSensor);
    this.service.setCharacteristic(C.Name, this.ctx.name);
    this.service.getCharacteristic(C.ContactSensorState).onGet(() => {
      this.assertCurrent();
      if (!this.isKnown()) throw this.noResponse();
      return this.state;
    });
  }

  private get state(): number {
    const { CONTACT_DETECTED, CONTACT_NOT_DETECTED } =
      this.platform.Characteristic.ContactSensorState;
    return this.isOpen ? CONTACT_NOT_DETECTED : CONTACT_DETECTED;
  }

  protected isKnown(): boolean {
    return true;
  }

  protected publish(): void {
    if (!this.isKnown()) return;
    this.service.updateCharacteristic(
      this.platform.Characteristic.ContactSensorState,
      this.state,
    );
  }
}

/** Opens once for each time the spa is asked to heat, when it gets there. */
export class SpaReadyAccessory extends AlertAccessory {
  private warmChecks = 0;

  onTelemetry(snap: TelemetrySnapshot): void {
    const heater = (this.ctx.heaterIds ?? [])
      .map((id) => snap.byId.get(id))
      .find((n) => /^(yes|true|on|1)$/i.test(String(n?.['@_enable'])));
    const targetF = Number(heater?.['@_Current-Set-Point']);
    const { context } = this.accessory;
    if (!(targetF > 0)) {
      this.warmChecks = 0;
      context.announcedF = undefined;
    } else {
      // Asking for a higher temperature is a new request.
      if (targetF > (context.announcedF ?? Infinity)) {
        context.announcedF = undefined;
        this.warmChecks = 0;
      }
      const bow = this.bowTelemetry(snap);
      // The reading is -1, or stops being live, while no water flows.
      const flows = Number(bow?.['@_flow'] ?? 1) > 0;
      const isWarm = flows && Number(bow?.['@_waterTemp']) >= targetF;
      this.warmChecks = isWarm ? this.warmChecks + 1 : 0;
      if (this.warmChecks >= 2) context.announcedF ??= targetF;
    }
    this.isOpen = context.announcedF !== undefined;
    this.publish();
  }
}

/** Opens when the controller is being serviced or Hayward lists an alarm. */
export class PoolAlertAccessory extends AlertAccessory {
  private lastReason: string | null = null;
  private sameChecks = 0;

  protected isKnown(): boolean {
    return this.lastReason !== null || this.platform.alarms.count !== undefined;
  }

  onTelemetry(): void {
    const { count } = this.platform.alarms;
    const reason = this.platform.isBeingServiced()
      ? 'the controller is in service or configuration mode'
      : count
        ? `Hayward lists ${count} alarm${count === 1 ? '' : 's'}. See the OmniLogic app for details`
        : count === undefined
          ? null
          : '';
    this.sameChecks = !!reason === !!this.lastReason && reason !== null ? this.sameChecks + 1 : 1;
    this.lastReason = reason;
    if (reason !== null && this.sameChecks >= 2 && this.isOpen !== !!reason) {
      this.isOpen = !!reason;
      this.platform.log.info(`${this.ctx.name}: ${reason || 'nothing is reported any more'}.`);
    }
    this.publish();
  }
}
