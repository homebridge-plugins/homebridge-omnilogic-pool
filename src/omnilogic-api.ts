import axios, { AxiosInstance } from 'axios';
import { Logger } from 'homebridge';
import {
  OMNILOGIC_APP_ID,
  OMNILOGIC_AUTH_URL,
  OMNILOGIC_DATA_URL,
  OMNILOGIC_REFRESH_URL,
  REQUEST_TIMEOUT_MS,
} from './settings';
import { TokenStore } from './token-store';
import {
  BackyardTopology,
  RequestParameter,
  buildRequestXml,
  buildTopology,
  collectTelemetryNodes,
  deepFind,
  extractEmbeddedPayload,
  extractParameters,
  firstNumber,
  firstString,
  namedChildren,
  parseXml,
} from './xml-utils';
import { SignInError, explainConnectionError, explainHttpStatus } from './errors';
import { describeXml, haywardMessage, maskSecrets } from './log-privacy';

export {
  BackyardTopology,
  BodyOfWater,
  EquipmentRef,
} from './xml-utils';

export interface TelemetrySnapshot {
  timestamp: number;
  byId: Map<number, any>;
  raw: any;
}

const TOKEN_TTL_MS = 23 * 60 * 60 * 1000;

const NO_SCHEDULE: RequestParameter[] = [
  { name: 'IsCountDownTimer', dataType: 'bool', value: false },
  { name: 'StartTimeHours', dataType: 'int', value: 0 },
  { name: 'StartTimeMinutes', dataType: 'int', value: 0 },
  { name: 'EndTimeHours', dataType: 'int', value: 0 },
  { name: 'EndTimeMinutes', dataType: 'int', value: 0 },
  { name: 'DaysActive', dataType: 'int', value: 0 },
  { name: 'Recurring', dataType: 'bool', value: false },
];

/**
 * Client for the Hayward OmniLogic Home Automation Service.
 *
 * Auth lives at services-gamma.haywardcloud.net (REST/JSON), data lives at
 * www.haywardomnilogic.com/HAAPI/.../API.ashx (XML POST). The `Token` and
 * `SiteID` are sent as HTTP headers; the request body is a plain
 * `<Request>...</Request>` XML doc with no SOAP envelope. See
 * djtimca/omnilogic-api for the reference implementation.
 */
export class OmniLogicApi {
  private readonly data: AxiosInstance;
  private readonly auth: AxiosInstance;

  private token: string | null = null;
  private refreshTokenValue: string | null = null;
  private userId: string | null = null;
  private tokenExpiresAt = 0;
  private loginInFlight: Promise<void> | null = null;
  private cacheLoaded = false;
  private siteId: number | null = null;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly log: Logger,
    private readonly debug = false,
    private readonly tokenStore: TokenStore | null = null,
  ) {
    this.data = axios.create({
      baseURL: OMNILOGIC_DATA_URL,
      timeout: REQUEST_TIMEOUT_MS,
      responseType: 'text',
      transformResponse: [(d) => d],
      validateStatus: () => true,
    });
    this.auth = axios.create({
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'X-HAYWARD-APP-ID': OMNILOGIC_APP_ID,
      },
    });
  }

  async ensureLogin(): Promise<void> {
    if (this.token && Date.now() < this.tokenExpiresAt) return;
    if (!this.cacheLoaded && this.tokenStore) {
      this.cacheLoaded = true;
      const cached = await this.tokenStore.load(this.username);
      if (cached) {
        this.token = cached.token;
        this.refreshTokenValue = cached.refreshToken;
        this.userId = cached.userId;
        this.tokenExpiresAt = cached.expiresAt;
        this.log.info('OmniLogic: still signed in from last time.');
        if (Date.now() < this.tokenExpiresAt) return;
      }
    }
    if (this.refreshTokenValue) {
      try {
        await this.doRefresh();
        return;
      } catch (err: any) {
        this.log.debug(
          `OmniLogic: token refresh failed (${err.message}); falling back to full login.`,
        );
      }
    }
    await this.login();
  }

  private async login(): Promise<void> {
    if (this.loginInFlight) return this.loginInFlight;
    this.loginInFlight = this.doLogin().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  private async doLogin(): Promise<void> {
    let data: any;
    try {
      const resp = await this.auth.post(OMNILOGIC_AUTH_URL, {
        email: this.username,
        password: this.password,
      });
      data = resp.data;
    } catch (err: any) {
      // No `cause`: the axios error carries the password.
      if (err?.response?.status === 401) {
         
        throw new SignInError(
          'Hayward rejected the login. Sign in to the OmniLogic app to check your email and password, then update them in the plugin settings.',
        );
      }
       
      throw new SignInError(`Could not sign in. ${explainConnectionError(err)}`);
    }
    this.applyAuthResponse(data, 'login');
  }

  private async doRefresh(): Promise<void> {
    const resp = await this.auth.post(OMNILOGIC_REFRESH_URL, {
      refresh_token: this.refreshTokenValue,
    });
    this.applyAuthResponse(resp.data, 'refresh');
  }

  private applyAuthResponse(data: any, source: 'login' | 'refresh'): void {
    if (this.debug) {
      const keys = data && typeof data === 'object' ? Object.keys(data) : [];
      this.log.info(`OmniLogic ${source} response fields: ${keys.length}`);
    }
    const token = coerceString(data?.token);
    const refreshToken = coerceString(data?.refreshToken);
    const userId = coerceString(data?.userID ?? data?.userId);
    if (!token) {
      throw new SignInError('Hayward answered the sign-in without a session.');
    }
    this.token = token;
    this.refreshTokenValue = refreshToken ?? this.refreshTokenValue;
    this.userId = userId ?? this.userId;
    this.tokenExpiresAt = Date.now() + TOKEN_TTL_MS;
    this.log[source === 'login' ? 'info' : 'debug']('OmniLogic: signed in to Hayward.');

    if (this.tokenStore) {
      void this.tokenStore.save({
        v: 3,
        token,
        refreshToken: this.refreshTokenValue,
        userId: this.userId,
        expiresAt: this.tokenExpiresAt,
        username: this.username,
      });
    }
  }

  async getSiteList(): Promise<{ mspSystemId: number; backyardName: string }> {
    await this.ensureLogin();
    const xml = await this.callWithAuthRetry('GetSiteList', [
      { name: 'UserID', dataType: 'String', value: this.userId ?? '' },
    ]);
    const parsed = parseXml(xml);
    const items = deepFind(parsed, 'Item');
    const item = Array.isArray(items) ? items[0] : items;
    if (!item) {
      this.log.warn(
        'OmniLogic: Hayward sent no site. Its answer was:\n' +
          this.describe(xml).slice(0, 1000),
      );
      throw new SignInError(
        'This Hayward account has no pool controller. Check that the same login shows your pool in the OmniLogic app.',
      );
    }
    const fields = namedChildren(item);
    const mspSystemId =
      firstNumber(fields, 'MspSystemID') ?? firstNumber(fields, 'MspSystemId');
    if (mspSystemId == null) {
      this.log.warn(
        'OmniLogic: the site has no controller ID. Hayward answered:\n' +
          this.describe(xml).slice(0, 1000),
      );
      throw new Error('Hayward sent no controller ID.');
    }
    const backyardName = firstString(fields, 'BackyardName') ?? 'OmniLogic';
    this.siteId = mspSystemId;
    return { mspSystemId, backyardName };
  }

  async getMspConfig(mspSystemId: number): Promise<BackyardTopology> {
    await this.ensureLogin();
    const xml = await this.callWithAuthRetry('GetMspConfigFile', [
      { name: 'MspSystemID', dataType: 'int', value: mspSystemId },
      { name: 'Version', dataType: 'String', value: '0' },
    ]);
    const inner = extractEmbeddedPayload(xml, ['MSPConfig', 'Backyard']);
    if (!inner) {
      throw new Error('OmniLogic: unable to parse MSP config response.');
    }
    const topology = buildTopology(mspSystemId, inner);
    if (topology.bows.length === 0) {
      // Accepting this would unregister every accessory, and with them the
      // user's rooms, scenes and automations. Fail so discovery retries.
      throw new Error('OmniLogic: MSP config contained no bodies of water.');
    }
    return topology;
  }

  async getTelemetry(mspSystemId: number): Promise<TelemetrySnapshot> {
    await this.ensureLogin();
    const xml = await this.callWithAuthRetry('GetTelemetryData', [
      { name: 'MspSystemID', dataType: 'int', value: mspSystemId },
    ]);
    const inner =
      extractEmbeddedPayload(xml, ['STATUS', 'Status', 'Backyard']) ??
      parseXml(xml);
    const byId = collectTelemetryNodes(inner);
    if (byId.size === 0) {
      throw new Error('OmniLogic: telemetry response contained no equipment.');
    }
    return { timestamp: Date.now(), byId, raw: inner };
  }

  async setHeaterEnable(
    mspSystemId: number,
    bowId: number,
    heaterId: number,
    enabled: boolean,
  ): Promise<void> {
    await this.callMutation('SetHeaterEnable', [
      { name: 'MspSystemID', dataType: 'int', value: mspSystemId },
      { name: 'PoolID', dataType: 'int', value: bowId },
      { name: 'HeaterID', dataType: 'int', value: heaterId },
      { name: 'Version', dataType: 'String', value: '0' },
      { name: 'Enabled', dataType: 'bool', value: enabled },
    ]);
  }

  async setHeaterSetpoint(
    mspSystemId: number,
    bowId: number,
    heaterId: number,
    temperature: number,
  ): Promise<void> {
    await this.callMutation('SetUIHeaterCmd', [
      { name: 'MspSystemID', dataType: 'int', value: mspSystemId },
      { name: 'PoolID', dataType: 'int', value: bowId },
      { name: 'HeaterID', dataType: 'int', value: heaterId },
      { name: 'Version', dataType: 'String', value: '0' },
      { name: 'Temp', dataType: 'int', value: Math.round(temperature) },
    ]);
  }

  async setEquipmentState(
    mspSystemId: number,
    bowId: number,
    equipmentId: number,
    value: number,
  ): Promise<void> {
    await this.callMutation('SetUIEquipmentCmd', [
      { name: 'MspSystemID', dataType: 'int', value: mspSystemId },
      { name: 'PoolID', dataType: 'int', value: bowId },
      { name: 'EquipmentID', dataType: 'int', value: equipmentId },
      { name: 'IsOn', dataType: 'int', value },
      ...NO_SCHEDULE,
    ]);
  }

  /**
   * Pick a show. This also turns the light on. The two commands differ in
   * more than their name: only V2 takes Version, only V1 takes Reserved.
   */
  async setLightShow(
    mspSystemId: number,
    bowId: number,
    lightId: number,
    look: { show: number; speed: number; brightness: number; v2: boolean },
  ): Promise<void> {
    const version: RequestParameter[] = [
      { name: 'Version', dataType: 'String', value: '0' },
    ];
    const reserved: RequestParameter[] = [
      { name: 'Reserved', dataType: 'byte', value: 0 },
    ];
    await this.callMutation(
      look.v2 ? 'SetStandAloneLightShowV2' : 'SetStandAloneLightShow',
      [
        { name: 'MspSystemID', dataType: 'int', value: mspSystemId },
        ...(look.v2 ? version : []),
        { name: 'PoolID', dataType: 'int', value: bowId },
        { name: 'LightID', dataType: 'int', value: lightId },
        { name: 'Show', dataType: 'byte', value: look.show },
        { name: 'Speed', dataType: 'byte', value: look.speed },
        { name: 'Brightness', dataType: 'byte', value: look.brightness },
        ...(look.v2 ? [] : reserved),
        ...NO_SCHEDULE,
      ],
    );
  }

  // ----- internals ---------------------------------------------------------

  private async callMutation(
    name: string,
    params: RequestParameter[],
  ): Promise<void> {
    const xml = await this.callWithAuthRetry(name, params);
    const parameters = extractParameters(xml);
    const status = firstNumber(parameters, 'Status');
    if (status === null) {
      // An error page or empty body is not a yes. Claiming success here could
      // show a heater as off while it is still running.
      throw new Error(
        'Hayward did not confirm the command, so it may not have happened.',
      );
    }
    if (status !== 0) {
      const reason = haywardMessage(parameters, this.secrets());
      throw new Error(
        `The controller refused the command (status ${status}${reason && `: ${reason}`}).`,
      );
    }
  }

  private async callWithAuthRetry(
    name: string,
    params: RequestParameter[],
  ): Promise<string> {
    const tryOnce = () => this.post(name, params);

    let { status, body } = await tryOnce();
    if (status === 401 || status === 403) {
      this.log.debug(`OmniLogic: ${name} got HTTP ${status}, refreshing token.`);
      await this.invalidateTokenAndReauth();
      ({ status, body } = await tryOnce());
    }
    if (status < 200 || status >= 300) {
      this.log.debug(`OmniLogic: ${name} got HTTP ${status}: ${this.describe(body).slice(0, 300)}`);
      throw new Error(explainHttpStatus(status));
    }
    return body;
  }

  private async invalidateTokenAndReauth(): Promise<void> {
    this.tokenExpiresAt = 0;
    this.token = null;
    if (this.tokenStore) await this.tokenStore.clear();
    if (this.refreshTokenValue) {
      try {
        await this.doRefresh();
        return;
      } catch {
        this.refreshTokenValue = null;
      }
    }
    await this.login();
  }

  private async post(
    name: string,
    params: RequestParameter[],
  ): Promise<{ status: number; body: string }> {
    const body = buildRequestXml(name, params);
    const headers: Record<string, string> = {
      'Content-Type': 'text/xml',
      'cache-control': 'no-cache',
    };
    if (this.token) headers['Token'] = this.token;
    const siteParam = params.find((p) => p.name === 'MspSystemID');
    if (siteParam !== undefined) headers['SiteID'] = String(siteParam.value);

    if (this.debug) {
      this.log.info(`OmniLogic ${name} request:\n` + this.describe(body));
    }
    try {
      const resp = await this.data.post('', body, { headers });
      const text =
        typeof resp.data === 'string' ? resp.data : String(resp.data);
      if (this.debug) {
        this.log.info(
          `OmniLogic ${name} response (HTTP ${resp.status}):\n` +
            this.describe(text),
        );
      }
      return { status: resp.status, body: text };
    } catch (err: any) {
      // No `cause`: the axios error carries the session token in its headers.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(explainConnectionError(err));
    }
  }

  private secrets(): unknown[] {
    return [
      this.password,
      this.username,
      this.token,
      this.refreshTokenValue,
      this.userId,
      this.siteId,
    ];
  }

  private describe(xml: string): string {
    return maskSecrets(describeXml(xml), this.secrets());
  }
}

function coerceString(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v === '' ? null : v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}
