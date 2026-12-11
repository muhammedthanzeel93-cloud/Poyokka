import crypto from 'crypto';
import { NOTIFICATION_PROVIDERS } from '@kerala-tourism/constants';
import { PushDeliveryResult } from '@kerala-tourism/shared-types';
import {
  INotificationProvider,
  SendPushNotificationInput,
} from './notification-provider.interface';

export interface FirebaseProviderOptions {
  fetchFn?: typeof fetch;
  tokenEndpoint?: string;
  fcmBaseUrl?: string;
  requestTimeoutMs?: number;
}

interface FcmErrorPayload {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{
      '@type'?: string;
      errorCode?: string;
      fieldViolations?: Array<{ field?: string; description?: string }>;
    }>;
  };
}

const DEFAULT_OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DEFAULT_FCM_BASE_URL = 'https://fcm.googleapis.com/v1';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TIMEOUT_MS = 10000;

const base64UrlEncode = (input: Buffer | string): string => {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
};

const combineAbortSignals = (
  timeoutMs: number,
  externalSignal?: AbortSignal,
): AbortSignal => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) {
    return timeoutSignal;
  }
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === 'function') {
    return anyFn([timeoutSignal, externalSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal.aborted || timeoutSignal.aborted) {
    controller.abort();
  } else {
    externalSignal.addEventListener('abort', onAbort, { once: true });
    timeoutSignal.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
};

export class FirebaseNotificationProvider implements INotificationProvider {
  public readonly providerName = NOTIFICATION_PROVIDERS.FCM;

  private readonly fetchFn: typeof fetch;
  private readonly tokenEndpoint: string;
  private readonly fcmBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly parsedKeyObject: crypto.KeyObject | null = null;
  private readonly configError: string | null = null;

  private cachedAccessToken: string | null = null;
  private cachedTokenExpiresAtMs = 0;
  private tokenInFlightPromise: Promise<string> | null = null;

  constructor(
    private readonly projectId: string = 'kerala-tourism-dev',
    private readonly _clientEmail: string = 'firebase-adminsdk@kerala-tourism.iam.gserviceaccount.com',
    private readonly privateKey?: string,
    private readonly isSimulated: boolean = true,
    options: FirebaseProviderOptions = {},
  ) {
    this.fetchFn = options.fetchFn || fetch;
    this.tokenEndpoint = options.tokenEndpoint || DEFAULT_OAUTH_TOKEN_ENDPOINT;
    this.fcmBaseUrl = (options.fcmBaseUrl || DEFAULT_FCM_BASE_URL).replace(/\/+$/, '');
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    if (!this.isSimulated) {
      const validation = this.validateLiveCredentials();
      this.configError = validation.error || null;
      this.parsedKeyObject = validation.keyObject || null;
    }
  }

  public get clientEmail(): string {
    return this._clientEmail;
  }

  public isSimulatedMode(): boolean {
    return this.isSimulated;
  }

  public validateConfiguration(): { valid: boolean; mode: 'simulated' | 'live'; error?: string } {
    if (this.isSimulated) {
      return { valid: true, mode: 'simulated' };
    }
    if (this.configError || !this.parsedKeyObject) {
      return {
        valid: false,
        mode: 'live',
        error: this.configError || 'Invalid Firebase configuration',
      };
    }
    return { valid: true, mode: 'live' };
  }

  private validateLiveCredentials(): { error?: string; keyObject?: crypto.KeyObject } {
    const proj = (this.projectId || '').trim();
    if (!proj || proj === 'kerala-tourism-dev' || proj.toLowerCase().includes('placeholder')) {
      return { error: 'FIREBASE_PROJECT_ID must be set to a valid non-placeholder Firebase project ID' };
    }

    const email = (this._clientEmail || '').trim();
    if (
      !email ||
      !email.includes('@') ||
      email.toLowerCase().includes('placeholder') ||
      email === 'firebase-adminsdk@kerala-tourism-dev.iam.gserviceaccount.com'
    ) {
      return { error: 'FIREBASE_CLIENT_EMAIL must be set to a valid service account email' };
    }

    const rawKey = (this.privateKey || '').trim();
    if (!rawKey) {
      return { error: 'FIREBASE_PRIVATE_KEY is missing' };
    }

    const normalizedPem = rawKey.replace(/\\n/g, '\n');
    try {
      const keyObject = crypto.createPrivateKey({ key: normalizedPem, format: 'pem' });
      return { keyObject };
    } catch {
      return { error: 'FIREBASE_PRIVATE_KEY is not a valid PEM-encoded private key' };
    }
  }

  public clearAccessTokenCache(): void {
    this.cachedAccessToken = null;
    this.cachedTokenExpiresAtMs = 0;
  }

  private async getAccessToken(abortSignal?: AbortSignal): Promise<string> {
    const nowMs = Date.now();
    if (this.cachedAccessToken && nowMs < this.cachedTokenExpiresAtMs - 60_000) {
      return this.cachedAccessToken;
    }

    if (this.tokenInFlightPromise) {
      return this.tokenInFlightPromise;
    }

    this.tokenInFlightPromise = this.exchangeServiceAccountToken(abortSignal);
    try {
      return await this.tokenInFlightPromise;
    } finally {
      this.tokenInFlightPromise = null;
    }
  }

  private async exchangeServiceAccountToken(abortSignal?: AbortSignal): Promise<string> {
    if (!this.parsedKeyObject) {
      throw new Error('FCM_CONFIG_ERROR: Missing parsed service account private key');
    }

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 3600;

    const headerSegment = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claimsSegment = base64UrlEncode(
      JSON.stringify({
        iss: this._clientEmail.trim(),
        scope: FCM_SCOPE,
        aud: this.tokenEndpoint,
        iat,
        exp,
      }),
    );

    const signingInput = `${headerSegment}.${claimsSegment}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signatureSegment = base64UrlEncode(signer.sign(this.parsedKeyObject));
    const assertion = `${signingInput}.${signatureSegment}`;

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString();

    const response = await this.fetchFn(this.tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: combineAbortSignals(this.requestTimeoutMs, abortSignal),
    });

    if (!response.ok) {
      let oauthErrCode = `HTTP_${response.status}`;
      try {
        const errJson = (await response.json()) as { error?: string };
        if (errJson?.error && typeof errJson.error === 'string') {
          oauthErrCode = `${oauthErrCode}:${errJson.error}`;
        }
      } catch {
        // Ignore parse failure on error body
      }
      throw new Error(`FCM_AUTH_ERROR:${oauthErrCode}`);
    }

    const tokenJson = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };

    if (!tokenJson?.access_token || typeof tokenJson.access_token !== 'string') {
      throw new Error('FCM_AUTH_ERROR:MISSING_ACCESS_TOKEN');
    }

    const expiresInSec =
      typeof tokenJson.expires_in === 'number' && tokenJson.expires_in > 0
        ? tokenJson.expires_in
        : 3600;

    this.cachedAccessToken = tokenJson.access_token;
    this.cachedTokenExpiresAtMs = Date.now() + expiresInSec * 1000;
    return this.cachedAccessToken;
  }

  private classifyHttpError(
    status: number,
    errBody: FcmErrorPayload | null,
  ): {
    isInvalidToken: boolean;
    isAuthError: boolean;
    isRateLimit: boolean;
    isProviderFatal: boolean;
    errorCode: string;
  } {
    const fcmDetails = errBody?.error?.details || [];
    const detailErrorCode = fcmDetails.find((d) => typeof d.errorCode === 'string')?.errorCode;
    const statusStr = errBody?.error?.status || '';
    const messageStr = (errBody?.error?.message || '').toLowerCase();

    if (
      status === 401 ||
      status === 403 ||
      statusStr === 'UNAUTHENTICATED' ||
      statusStr === 'PERMISSION_DENIED'
    ) {
      return {
        isInvalidToken: false,
        isAuthError: true,
        isRateLimit: false,
        isProviderFatal: true,
        errorCode:
          detailErrorCode && detailErrorCode.length > 0
            ? `FCM_AUTH_ERROR:HTTP_${status}:${detailErrorCode}`
            : `FCM_AUTH_ERROR:HTTP_${status}`,
      };
    }

    const pointsToTokenViolation = fcmDetails.some(
      (d) =>
        Array.isArray(d.fieldViolations) &&
        d.fieldViolations.some((fv) => fv.field === 'message.token'),
    );

    const hasExplicitTokenError =
      detailErrorCode === 'UNREGISTERED' ||
      (status === 400 &&
        (pointsToTokenViolation ||
          messageStr.includes('not a valid fcm registration token') ||
          messageStr.includes('invalid registration token') ||
          (messageStr.includes('registration token') && messageStr.includes('invalid'))));

    if (hasExplicitTokenError) {
      return {
        isInvalidToken: true,
        isAuthError: false,
        isRateLimit: false,
        isProviderFatal: false,
        errorCode: detailErrorCode || 'FCM_TOKEN_INVALID',
      };
    }

    // Generic HTTP 404 or NOT_FOUND without UNREGISTERED indicates a wrong project ID,
    // wrong endpoint URL, or provider configuration issue — never deactivate device tokens for it.
    if (status === 404 || statusStr === 'NOT_FOUND') {
      return {
        isInvalidToken: false,
        isAuthError: false,
        isRateLimit: false,
        isProviderFatal: true,
        errorCode: `FCM_PROJECT_OR_ENDPOINT_NOT_FOUND:HTTP_${status}`,
      };
    }

    if (
      status === 429 ||
      detailErrorCode === 'QUOTA_EXCEEDED' ||
      statusStr === 'RESOURCE_EXHAUSTED'
    ) {
      return {
        isInvalidToken: false,
        isAuthError: false,
        isRateLimit: true,
        isProviderFatal: true,
        errorCode: 'FCM_RATE_LIMITED:HTTP_429',
      };
    }

    if (status >= 500 || statusStr === 'UNAVAILABLE' || statusStr === 'INTERNAL') {
      return {
        isInvalidToken: false,
        isAuthError: false,
        isRateLimit: false,
        isProviderFatal: false,
        errorCode: `FCM_TRANSIENT_ERROR:HTTP_${status}`,
      };
    }

    return {
      isInvalidToken: false,
      isAuthError: false,
      isRateLimit: false,
      isProviderFatal: false,
      errorCode: `FCM_REJECTED:HTTP_${status}${detailErrorCode ? `:${detailErrorCode}` : ''}`,
    };
  }

  public async sendPush(input: SendPushNotificationInput): Promise<PushDeliveryResult> {
    if (!input.deviceTokens || input.deviceTokens.length === 0) {
      return {
        success: true,
        deliveredCount: 0,
        failedCount: 0,
        invalidTokens: [],
      };
    }

    // Hermetic development & test simulation mode (explicitly disabled in production)
    if (this.isSimulated) {
      const invalidTokens: string[] = [];
      let deliveredCount = 0;
      let failedCount = 0;

      for (const token of input.deviceTokens) {
        if (
          token.includes('invalid') ||
          token.includes('unregistered') ||
          token.startsWith('fcm_mock_invalid')
        ) {
          invalidTokens.push(token);
          failedCount++;
        } else if (token.includes('transient_fail')) {
          return {
            success: false,
            deliveredCount: 0,
            failedCount: input.deviceTokens.length,
            invalidTokens: [],
            error: 'FCM_TRANSIENT_NETWORK_TIMEOUT',
          };
        } else {
          deliveredCount++;
        }
      }

      return {
        success: failedCount === 0 || deliveredCount > 0,
        deliveredCount,
        failedCount,
        invalidTokens,
      };
    }

    // Fail closed if Firebase credentials/configuration are invalid in live mode
    if (this.configError || !this.parsedKeyObject) {
      return {
        success: false,
        deliveredCount: 0,
        failedCount: input.deviceTokens.length,
        invalidTokens: [],
        error: `FIREBASE_CONFIGURATION_INVALID: ${this.configError || 'Missing credentials'}`,
      };
    }

    if (input.abortSignal?.aborted) {
      return {
        success: false,
        deliveredCount: 0,
        failedCount: input.deviceTokens.length,
        invalidTokens: [],
        error: 'FCM_ABORTED',
      };
    }

    let accessToken: string;
    try {
      accessToken = await this.getAccessToken(input.abortSignal);
    } catch (authErr: unknown) {
      const classified = this.classifyThrownError(authErr, input.abortSignal);
      return {
        success: false,
        deliveredCount: 0,
        failedCount: input.deviceTokens.length,
        invalidTokens: [],
        error: classified,
      };
    }

    const enrichedData: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.data || {})) {
      if (value !== undefined && value !== null) {
        enrichedData[key] = String(value);
      }
    }
    if (input.idempotencyKey) {
      enrichedData.eventId = input.idempotencyKey;
    }
    if (input.notificationId) {
      enrichedData.notificationId = input.notificationId;
    }
    if (input.eventType) {
      enrichedData.eventType = input.eventType;
    }

    const collapseKey = input.idempotencyKey
      ? input.idempotencyKey.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)
      : undefined;

    const endpoint = `${this.fcmBaseUrl}/projects/${encodeURIComponent(this.projectId.trim())}/messages:send`;

    const invalidTokens: string[] = [];
    let deliveredCount = 0;
    let failedCount = 0;
    let lastError: string | undefined;
    let fatalError = false;

    for (let i = 0; i < input.deviceTokens.length; i++) {
      if (input.abortSignal?.aborted) {
        failedCount += input.deviceTokens.length - i;
        lastError = 'FCM_ABORTED';
        fatalError = true;
        break;
      }

      const token = input.deviceTokens[i];
      const trimmedToken = typeof token === 'string' ? token.trim() : '';
      if (
        !trimmedToken ||
        trimmedToken.startsWith('ExponentPushToken[') ||
        trimmedToken.startsWith('ExpoPushToken[') ||
        /^[a-fA-F0-9]{64}$/.test(trimmedToken)
      ) {
        invalidTokens.push(token);
        failedCount++;
        lastError = 'FCM_UNSUPPORTED_TOKEN_FORMAT';
        continue;
      }

      const fcmRequestBody = {
        message: {
          token,
          notification: {
            title: input.title,
            body: input.body,
          },
          data: enrichedData,
          android: {
            priority: 'HIGH',
            ...(collapseKey ? { collapse_key: collapseKey } : {}),
            notification: {
              channel_id: 'kerala_tourism_alerts',
              default_sound: true,
            },
          },
          apns: {
            ...(collapseKey ? { headers: { 'apns-collapse-id': collapseKey } } : {}),
            payload: {
              aps: {
                sound: 'default',
                badge: 1,
              },
            },
          },
        },
      };

      try {
        const response = await this.fetchFn(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(fcmRequestBody),
          signal: combineAbortSignals(this.requestTimeoutMs, input.abortSignal),
        });

        if (response.ok) {
          const okBody = (await response.json().catch(() => null)) as { name?: unknown } | null;
          if (okBody && typeof okBody.name === 'string' && okBody.name.trim().length > 0) {
            deliveredCount++;
          } else {
            failedCount++;
            fatalError = true;
            lastError = 'FCM_INVALID_RESPONSE:MISSING_MESSAGE_NAME';
          }
          continue;
        }

        const errJson = (await response.json().catch(() => null)) as FcmErrorPayload | null;
        const classified = this.classifyHttpError(response.status, errJson);
        failedCount++;
        lastError = classified.errorCode;

        if (classified.isAuthError) {
          this.clearAccessTokenCache();
          failedCount += input.deviceTokens.length - (i + 1);
          fatalError = true;
          break;
        }

        if (classified.isInvalidToken) {
          invalidTokens.push(token);
        } else {
          fatalError = true;
          if (classified.isProviderFatal || classified.isRateLimit) {
            failedCount += input.deviceTokens.length - (i + 1);
            break;
          }
        }
      } catch (err: unknown) {
        failedCount++;
        fatalError = true;
        lastError = this.classifyThrownError(err, input.abortSignal);
        if (input.abortSignal?.aborted) {
          failedCount += input.deviceTokens.length - (i + 1);
          break;
        }
      }
    }

    const overallSuccess = deliveredCount > 0 && !fatalError;

    return {
      success: overallSuccess,
      deliveredCount,
      failedCount,
      invalidTokens,
      ...(!overallSuccess && lastError ? { error: lastError } : {}),
    };
  }

  private classifyThrownError(err: unknown, externalSignal?: AbortSignal): string {
    if (externalSignal?.aborted) {
      return 'FCM_ABORTED';
    }
    if (err instanceof Error) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message.toLowerCase().includes('timed out')) {
        return 'FCM_REQUEST_TIMEOUT';
      }
      if (err.message.startsWith('FCM_')) {
        return err.message;
      }
      return `FCM_NETWORK_ERROR:${err.message}`;
    }
    return 'FCM_NETWORK_ERROR:UNKNOWN';
  }
}
