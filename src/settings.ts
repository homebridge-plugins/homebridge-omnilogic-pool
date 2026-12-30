export const PLATFORM_NAME = 'OmniLogicPool';
export const PLUGIN_NAME = 'homebridge-omnilogic-pool';

export const OMNILOGIC_DATA_URL =
  'https://www.haywardomnilogic.com/HAAPI/HomeAutomation/API.ashx';
export const OMNILOGIC_AUTH_URL =
  'https://services-gamma.haywardcloud.net/auth-service/v2/login';
export const OMNILOGIC_REFRESH_URL =
  'https://services-gamma.haywardcloud.net/auth-service/v2/refresh';
export const OMNILOGIC_APP_ID = 'tzwqg83jvkyurxblidnepmachs';

export const DEFAULT_POLL_SECONDS = 30;
// The same limits as the settings page (config.schema.json).
export const MIN_POLL_SECONDS = 15;
export const MAX_POLL_SECONDS = 600;
// A timer can't wait longer than about 24 days; a day is slow enough.
export const SLOWEST_POLL_SECONDS = 86_400;
export const REQUEST_TIMEOUT_MS = 20_000;
