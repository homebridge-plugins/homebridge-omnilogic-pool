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
  /** Last real temperature reading, kept across restarts. */
  lastTempC?: number;
}
