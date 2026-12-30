import { PlatformConfig } from 'homebridge';

export interface OmniLogicPlatformConfig extends PlatformConfig {
  username: string;
  password: string;
  pollIntervalSeconds?: number;
  temperatureUnits?: 'F' | 'C';
  waterTemperatureSensors?: 'all' | 'pool' | 'none';
  /** Names from light-shows.ts; each becomes a switch on lights that have it. */
  lightShows?: string[];
  exposeChlorinator?: boolean;
  exposeRelays?: boolean;
  exposePumps?: boolean;
  exposeLights?: boolean;
  exposeHeaters?: boolean;
  /** Upper limits in the unit of temperatureUnits; they can only lower. */
  maxPoolTemperature?: number;
  maxSpaTemperature?: number;
  /** Show relays that control a flame. They can only be turned off. */
  showFireFeatures?: boolean;
  /** Equipment treated as a flame because of its name, but which isn't. */
  notFireEquipmentIds?: number[];
  hideEquipmentIds?: number[];
  debug?: boolean;
  disableLogs?: boolean;
}

export interface AccessoryContext {
  kind: 'heater' | 'light' | 'pump' | 'filter' | 'chlorinator' | 'relay' | 'temperature';
  mspSystemId: number;
  bowId: number;
  equipmentId: number;
  bowName: string;
  name: string;
  lightType?: string;
  /** The light supports brightness and the extended UCL colors. */
  lightV2?: boolean;
  /** Controls a flame, so it may only be turned off. */
  fire?: boolean;
  /** Limits for what is sent: °F for heaters, percent for pumps. */
  min?: number;
  max?: number;
  /** Last real temperature reading, kept across restarts. */
  lastTempC?: number;
}
