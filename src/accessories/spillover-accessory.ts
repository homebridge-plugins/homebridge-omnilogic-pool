import { TelemetrySnapshot } from '../omnilogic-api';
import { Deadline } from '../settings';
import { isSpillingOver } from '../spillover';
import { isEquipmentOn, pumpSpeedToUse, SwitchAccessory } from './switch-accessory';

/**
 * Water spilling from the spa into the pool. Not yet confirmed on a real pool,
 * so it logs what the controller reports whenever that changes.
 */
export class SpilloverAccessory extends SwitchAccessory {
  private saidStatus = '';

  /** The pump reports it. */
  protected telemetryNode(snap: TelemetrySnapshot): any | undefined {
    return snap.byId.get(this.ctx.pumpId ?? -1);
  }

  onTelemetry(snap: TelemetrySnapshot): void {
    const node = this.telemetryNode(snap);
    if (!node) return;
    this.pumpSpeed = pumpSpeedToUse(node) ?? this.pumpSpeed ?? 100;
    this.logStatus(node);
    const isOn = isSpillingOver(node, isEquipmentOn(node));
    if (isOn === undefined) {
      if (node['@_valvePosition'] === undefined) this.reportUnconfirmed();
      return;
    }
    if (this.on.report(isOn)) {
      this.platform.log.warn(
        `${this.ctx.name}: the controller accepted your last change but still reports spillover ${isOn ? 'on' : 'off'}, so Apple Home shows that. If the water does the opposite of the switch, the valve may be plumbed in reverse. In that case, don't use this switch.`,
      );
    }
    this.publish();
  }

  protected reportsOn(snap: TelemetrySnapshot): boolean | undefined {
    const node = this.telemetryNode(snap);
    return node && isSpillingOver(node, isEquipmentOn(node));
  }

  protected send(speed: number, deadline: Deadline): Promise<void> {
    return this.platform.api.setSpillover(
      this.ctx.mspSystemId,
      this.ctx.bowId,
      speed,
      deadline,
    );
  }

  private logStatus(node: any): void {
    const [valve, state, reason] = ['valvePosition', 'filterState', 'whyFilterIsOn'].map(
      (key) => Number(node[`@_${key}`] ?? NaN),
    );
    const status = `valve position ${valve}, pump state ${state}, reason ${reason}`.replace(/NaN/g, 'not given');
    if (status === this.saidStatus) return;
    this.saidStatus = status;
    this.platform.log.info(`${this.ctx.name}: the controller reports ${status}.`);
  }
}
