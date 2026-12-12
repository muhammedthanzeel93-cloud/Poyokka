/**
 * Mobile Notification & Device Registration Service
 *
 * Handles:
 * - Cross-platform FCM registration token acquisition:
 *   - iOS: @react-native-firebase/messaging (APNs-to-FCM token mapping; raw APNs hex tokens rejected)
 *   - Android: @react-native-firebase/messaging or expo-notifications getDevicePushTokenAsync()
 * - Push notification permissions & Android notification channel setup
 * - Token refresh, cold-start sync, and logout device unregistration
 * - Real app foreground, background, tap response, and cold-start lifecycle listeners
 * - Durable display-before-ack client-side deduplication (at-least-once semantics)
 * - Deep-link payload validation and authoritative resource fetching
 */

import { api } from './api';
import { secureStorage } from './secure-storage';
import { RootScreenName } from '../navigation/types';

export type SupportedPlatformOS = 'ios' | 'android' | 'web' | 'unknown';

export function resolveRuntimePlatformOS(
  runtimeModuleLoader: () => unknown = () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('react-native');
  },
): SupportedPlatformOS {
  try {
    const rn = runtimeModuleLoader() as { Platform?: { OS?: unknown } } | null | undefined;
    const os = rn?.Platform?.OS;
    if (os === 'ios' || os === 'android' || os === 'web') {
      return os;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export type PermissionStatus = 'undetermined' | 'granted' | 'denied';

const REGISTERED_DEVICE_ID_KEY = 'kt_mobile_registered_device_id';
const REGISTERED_DEVICE_TOKEN_KEY = 'kt_mobile_registered_device_token';
const SEEN_NOTIFICATION_EVENTS_KEY = 'kt_mobile_seen_notification_events';
const BACKGROUND_PENDING_NOTIFICATIONS_KEY = 'kt_mobile_pending_background_notifications';
const MAX_SEEN_NOTIFICATION_EVENTS = 200;
const MAX_BACKGROUND_PENDING_NOTIFICATIONS = 50;
const MAX_HANDLED_RESPONSES = 100;
const ANDROID_NOTIFICATION_CHANNEL_ID = 'kerala_tourism_alerts';
const RAW_APNS_HEX_TOKEN_REGEX = /^[a-fA-F0-9]{64}$/;

export interface NativeNotificationSubscription {
  remove(): void;
}

export interface NativePermissionResponse {
  status?: string;
  granted?: boolean;
}

export interface NativeDevicePushToken {
  type?: string;
  data?: unknown;
}

export interface NativeExpoNotification {
  date?: number;
  request?: {
    identifier?: string;
    content?: {
      title?: string | null;
      body?: string | null;
      data?: Record<string, unknown> | null;
    };
    trigger?: {
      type?: string;
      remoteMessage?: {
        messageId?: string | null;
      };
    };
  };
}

export interface NativeExpoNotificationResponse {
  actionIdentifier?: string;
  notification?: NativeExpoNotification;
}

export interface INativeNotificationsModule {
  getPermissionsAsync?: () => Promise<NativePermissionResponse>;
  requestPermissionsAsync?: () => Promise<NativePermissionResponse>;
  getDevicePushTokenAsync?: () => Promise<NativeDevicePushToken>;
  setNotificationChannelAsync?: (
    channelId: string,
    channel: Record<string, unknown>,
  ) => Promise<unknown>;
  setNotificationHandler?: (handler: {
    handleNotification: () => Promise<Record<string, unknown>>;
  }) => void;
  addNotificationReceivedListener?: (
    listener: (notification: NativeExpoNotification) => void,
  ) => NativeNotificationSubscription;
  addNotificationResponseReceivedListener?: (
    listener: (response: NativeExpoNotificationResponse) => void,
  ) => NativeNotificationSubscription;
  getLastNotificationResponseAsync?: () => Promise<NativeExpoNotificationResponse | null>;
  addPushTokenListener?: (
    listener: (token: NativeDevicePushToken) => void,
  ) => NativeNotificationSubscription;
  AndroidImportance?: { HIGH?: number; MAX?: number; DEFAULT?: number };
}

export interface NativeRemoteMessage {
  messageId?: string;
  collapseKey?: string;
  data?: Record<string, unknown>;
  notification?: {
    title?: string;
    body?: string;
  };
}

export interface IFirebaseMessagingInstance {
  isDeviceRegisteredForRemoteMessages?: boolean;
  requestPermission?: () => Promise<number>;
  hasPermission?: () => Promise<number>;
  registerDeviceForRemoteMessages?: () => Promise<void>;
  getToken?: () => Promise<string>;
  deleteToken?: () => Promise<void>;
  onTokenRefresh?: (listener: (token: string) => void) => () => void;
  onMessage?: (listener: (message: NativeRemoteMessage) => void) => () => void;
  onNotificationOpenedApp?: (listener: (message: NativeRemoteMessage) => void) => () => void;
  getInitialNotification?: () => Promise<NativeRemoteMessage | null>;
  setBackgroundMessageHandler?: (
    handler: (message: NativeRemoteMessage) => Promise<void>,
  ) => void;
}

export type IFirebaseMessagingFactory = (() => IFirebaseMessagingInstance) & {
  AuthorizationStatus?: {
    NOT_DETERMINED?: number;
    DENIED?: number;
    AUTHORIZED?: number;
    PROVISIONAL?: number;
    EPHEMERAL?: number;
  };
};

export interface DeepLinkNavigationTarget {
  screen: RootScreenName;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params?: any;
}

export interface IncomingPushNotificationPayload {
  messageId?: string;
  title?: string;
  body?: string;
  data?: Record<string, string | undefined>;
}

export type BackgroundPushErrorCode =
  | 'MALFORMED_PUSH_PAYLOAD'
  | 'BACKGROUND_PERSISTENCE_FAILED'
  | 'BACKGROUND_HANDLER_FAILED';

export type BackgroundPushFailureOperation =
  | 'validate_payload'
  | 'read_dedup'
  | 'write_dedup'
  | 'persist_record'
  | 'handler_callback'
  | 'recovery';

const SAFE_BACKGROUND_ERROR_MESSAGES: Record<BackgroundPushErrorCode, string> = {
  MALFORMED_PUSH_PAYLOAD: 'Background push payload rejected due to invalid structure',
  BACKGROUND_PERSISTENCE_FAILED:
    'Background push persistence failed; notification queued for session recovery',
  BACKGROUND_HANDLER_FAILED:
    'Background push handler callback failed; notification queued for session recovery',
};

export class BackgroundPushError extends Error {
  public readonly code: BackgroundPushErrorCode;
  public readonly operation?: BackgroundPushFailureOperation;

  constructor(
    code: BackgroundPushErrorCode,
    message: string = SAFE_BACKGROUND_ERROR_MESSAGES[code],
    operation?: BackgroundPushFailureOperation,
  ) {
    super(message);
    this.name = 'BackgroundPushError';
    this.code = code;
    this.operation = operation;
  }
}

export interface BackgroundPushFailureSummary {
  code: BackgroundPushErrorCode;
  message: string;
  occurredAt: string;
  operation?: BackgroundPushFailureOperation;
}

export interface BackgroundRecoveryResult {
  attempted: number;
  recovered: number;
  remaining: number;
}

export interface PushIngestionResult {
  accepted: boolean;
  deduplicated: boolean;
  dedupKey: string | null;
  payload: IncomingPushNotificationPayload;
}

export interface PersistedBackgroundNotificationRecord {
  eventId: string | null;
  messageId?: string;
  title?: string;
  body?: string;
  data?: Record<string, string | undefined>;
  receivedAt: string;
}

export interface PushNotificationResponseContext {
  actionIdentifier: string;
  responseKey: string;
  isColdStart: boolean;
}

export interface PushLifecycleHandlers {
  onForegroundNotification?: (
    payload: IncomingPushNotificationPayload,
  ) => Promise<void> | void;
  onBackgroundNotification?: (
    payload: IncomingPushNotificationPayload,
  ) => Promise<void> | void;
  onNotificationResponse?: (
    payload: IncomingPushNotificationPayload,
    context: PushNotificationResponseContext,
  ) => Promise<void> | void;
  onTokenRefresh?: (newToken: string) => Promise<void> | void;
  onPermissionChange?: (status: PermissionStatus) => void;
}

export class MobileNotificationService {
  private permissionStatus: PermissionStatus = 'undetermined';
  private mockToken: string | null = null;
  private lastTokenError: string | null = null;

  private nativeModuleOverride: INativeNotificationsModule | null | undefined = undefined;
  private nativeModuleResolved = false;
  private cachedNativeModule: INativeNotificationsModule | null = null;

  private firebaseMessagingOverride:
    | IFirebaseMessagingFactory
    | IFirebaseMessagingInstance
    | null
    | undefined = undefined;
  private firebaseModuleResolved = false;
  private cachedFirebaseFactory: IFirebaseMessagingFactory | null = null;

  private platformOverrideForTesting: SupportedPlatformOS | null = null;
  private productionOverrideForTesting: boolean | null = null;

  private seenKeysCache: string[] | null = null;
  private seenSetCache: Set<string> | null = null;
  private volatileSeenKeys: Set<string> = new Set();
  private dedupMutex: Promise<void> = Promise.resolve();

  private handledResponseKeys: string[] = [];
  private handledResponseSet: Set<string> = new Set();
  private inFlightResponseKeys: Set<string> = new Set();

  private lifecycleAttached = false;
  private coldStartChecked = false;
  private notificationHandlerConfigured = false;
  private backgroundHandlerRegistered = false;
  private backgroundPersistMutex: Promise<void> = Promise.resolve();
  private lastBackgroundError: BackgroundPushFailureSummary | null = null;
  private pendingBackgroundRecoveryQueue: Array<{
    dedupKey: string | null;
    payload: IncomingPushNotificationPayload;
    failedAt: string;
    attempts: number;
  }> = [];
  private recoveryInFlightPromise: Promise<BackgroundRecoveryResult> | null = null;
  private lifecycleHandlers: PushLifecycleHandlers = {};
  private lifecycleCleanupFns: Array<() => void> = [];
  private registerPromise: Promise<string | null> | null = null;

  public isProductionRuntime(): boolean {
    if (this.productionOverrideForTesting !== null) {
      return this.productionOverrideForTesting;
    }
    if (typeof __DEV__ !== 'undefined') {
      return !__DEV__;
    }
    return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  }

  public getPlatformOS(): SupportedPlatformOS {
    if (this.platformOverrideForTesting !== null) {
      return this.platformOverrideForTesting;
    }
    return resolveRuntimePlatformOS();
  }

  public setPlatformForTesting(platform: SupportedPlatformOS | null): void {
    this.platformOverrideForTesting = platform;
  }

  public setProductionModeForTesting(isProd: boolean | null): void {
    this.productionOverrideForTesting = isProd;
  }

  public setNativeModuleForTesting(
    mockNative: INativeNotificationsModule | null | undefined,
  ): void {
    this.nativeModuleOverride = mockNative;
    this.notificationHandlerConfigured = false;
  }

  public setFirebaseMessagingForTesting(
    mockFirebase:
      | IFirebaseMessagingFactory
      | IFirebaseMessagingInstance
      | null
      | undefined,
  ): void {
    this.firebaseMessagingOverride = mockFirebase;
    this.backgroundHandlerRegistered = false;
  }

  private getNativeModule(): INativeNotificationsModule | null {
    if (this.nativeModuleOverride !== undefined) {
      return this.nativeModuleOverride;
    }
    if (this.nativeModuleResolved) {
      return this.cachedNativeModule;
    }

    try {
      // Dynamic require keeps headless Node test execution isolated unless native Expo runtime is present
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require('expo-notifications') as INativeNotificationsModule;
      if (mod && typeof mod.getDevicePushTokenAsync === 'function') {
        this.cachedNativeModule = mod;
      }
    } catch {
      this.cachedNativeModule = null;
    }

    this.nativeModuleResolved = true;
    return this.cachedNativeModule;
  }

  private resolveFirebaseMessagingInstance(): {
    instance: IFirebaseMessagingInstance | null;
    configMissingError: string | null;
  } {
    if (this.firebaseMessagingOverride !== undefined) {
      if (this.firebaseMessagingOverride === null) {
        return { instance: null, configMissingError: null };
      }
      if (typeof this.firebaseMessagingOverride === 'function') {
        try {
          return {
            instance: this.firebaseMessagingOverride(),
            configMissingError: null,
          };
        } catch (err) {
          return {
            instance: null,
            configMissingError: this.classifyFirebaseErrorCode(err),
          };
        }
      }
      return { instance: this.firebaseMessagingOverride, configMissingError: null };
    }

    if (!this.firebaseModuleResolved) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const raw = require('@react-native-firebase/messaging') as
          | IFirebaseMessagingFactory
          | { default?: IFirebaseMessagingFactory };
        const factory =
          typeof raw === 'function'
            ? raw
            : raw && typeof raw.default === 'function'
              ? raw.default
              : null;
        this.cachedFirebaseFactory = factory;
      } catch {
        this.cachedFirebaseFactory = null;
      }
      this.firebaseModuleResolved = true;
    }

    if (!this.cachedFirebaseFactory) {
      return { instance: null, configMissingError: null };
    }

    try {
      return {
        instance: this.cachedFirebaseFactory(),
        configMissingError: null,
      };
    } catch (err) {
      return {
        instance: null,
        configMissingError: this.classifyFirebaseErrorCode(err),
      };
    }
  }

  private classifyFirebaseErrorCode(err: unknown): string {
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    if (
      msg.includes('no firebase app') ||
      msg.includes('[default]') ||
      msg.includes('google-services') ||
      msg.includes('googleservice-info') ||
      msg.includes('firebase app') ||
      msg.includes('default app')
    ) {
      return 'FIREBASE_NATIVE_CONFIG_MISSING';
    }
    if (msg.includes('unregistered') || msg.includes('apns') || msg.includes('remote notifications')) {
      return 'IOS_REMOTE_NOTIFICATIONS_NOT_REGISTERED';
    }
    return 'NATIVE_TOKEN_ACQUISITION_FAILED';
  }

  /**
   * Explicitly isolated test/dev helper. Prohibited in production runtime.
   */
  public setMockToken(token: string | null): void {
    if (token !== null && this.isProductionRuntime()) {
      throw new Error('Mock push tokens are prohibited in production runtime');
    }
    this.mockToken = token;
  }

  public isBackgroundMessageHandlerRegistered(): boolean {
    return this.backgroundHandlerRegistered;
  }

  public getPermissionStatus(): PermissionStatus {
    return this.permissionStatus;
  }

  public getLastTokenError(): string | null {
    return this.lastTokenError;
  }

  public getLastBackgroundError(): BackgroundPushFailureSummary | null {
    return this.lastBackgroundError;
  }

  public getPendingBackgroundRecoveryCount(): number {
    return this.pendingBackgroundRecoveryQueue.length;
  }

  public setPermissionStatusForTesting(status: PermissionStatus): void {
    this.permissionStatus = status;
  }

  public resetDeduplicationCacheForTesting(): void {
    this.seenKeysCache = null;
    this.seenSetCache = null;
    this.volatileSeenKeys.clear();
    this.handledResponseKeys = [];
    this.handledResponseSet.clear();
    this.inFlightResponseKeys.clear();
    this.pendingBackgroundRecoveryQueue = [];
    this.lastBackgroundError = null;
    this.recoveryInFlightPromise = null;
  }

  public resetLifecycleForTesting(): void {
    this.detachPushLifecycle();
    this.coldStartChecked = false;
    this.notificationHandlerConfigured = false;
    this.backgroundHandlerRegistered = false;
    this.lastTokenError = null;
    this.lastBackgroundError = null;
    this.pendingBackgroundRecoveryQueue = [];
    this.recoveryInFlightPromise = null;
    this.nativeModuleOverride = undefined;
    this.nativeModuleResolved = false;
    this.cachedNativeModule = null;
    this.firebaseMessagingOverride = undefined;
    this.firebaseModuleResolved = false;
    this.cachedFirebaseFactory = null;
    this.platformOverrideForTesting = null;
    this.productionOverrideForTesting = null;
  }

  public isLifecycleAttached(): boolean {
    return this.lifecycleAttached;
  }

  public getActiveListenerCount(): number {
    return this.lifecycleCleanupFns.length;
  }

  /**
   * Validates that a token is usable by the backend FCM HTTP v1 endpoint.
   * Rejects Expo push tokens, raw Apple APNs hex device tokens, empty strings,
   * and production mock tokens.
   */
  public isValidFcmRegistrationToken(rawToken: unknown, tokenType?: unknown): string | null {
    if (typeof rawToken !== 'string') {
      return null;
    }
    const trimmed = rawToken.trim();
    if (trimmed.length < 10 || trimmed.length > 500) {
      return null;
    }
    if (
      tokenType === 'expo' ||
      trimmed.startsWith('ExponentPushToken[') ||
      trimmed.startsWith('ExpoPushToken[')
    ) {
      return null;
    }
    // expo-notifications returns a raw APNs device token when type === 'ios',
    // and raw APNs device tokens are 64-character hex strings. Never send them to FCM.
    if (tokenType === 'ios' || RAW_APNS_HEX_TOKEN_REGEX.test(trimmed)) {
      return null;
    }
    if (this.isProductionRuntime() && trimmed.startsWith('fcm_mobile_mock_')) {
      return null;
    }
    return trimmed;
  }

  public normalizeNativeNotification(
    nativeNotification?: NativeExpoNotification | null,
  ): IncomingPushNotificationPayload {
    const content = nativeNotification?.request?.content;
    const rawData = content?.data;
    const normalizedData: Record<string, string | undefined> = {};

    if (rawData && typeof rawData === 'object') {
      for (const [k, v] of Object.entries(rawData)) {
        if (v !== undefined && v !== null) {
          normalizedData[k] = String(v);
        }
      }
    }

    const messageId =
      nativeNotification?.request?.trigger?.remoteMessage?.messageId ||
      nativeNotification?.request?.identifier ||
      undefined;

    return {
      ...(messageId ? { messageId } : {}),
      ...(typeof content?.title === 'string' ? { title: content.title } : {}),
      ...(typeof content?.body === 'string' ? { body: content.body } : {}),
      ...(Object.keys(normalizedData).length > 0 ? { data: normalizedData } : {}),
    };
  }

  public normalizeFirebaseRemoteMessage(
    remoteMessage?: NativeRemoteMessage | null,
  ): IncomingPushNotificationPayload {
    const normalizedData: Record<string, string | undefined> = {};
    if (remoteMessage?.data && typeof remoteMessage.data === 'object') {
      for (const [k, v] of Object.entries(remoteMessage.data)) {
        if (v !== undefined && v !== null) {
          normalizedData[k] = String(v);
        }
      }
    }

    return {
      ...(typeof remoteMessage?.messageId === 'string'
        ? { messageId: remoteMessage.messageId }
        : {}),
      ...(typeof remoteMessage?.notification?.title === 'string'
        ? { title: remoteMessage.notification.title }
        : {}),
      ...(typeof remoteMessage?.notification?.body === 'string'
        ? { body: remoteMessage.notification.body }
        : {}),
      ...(Object.keys(normalizedData).length > 0 ? { data: normalizedData } : {}),
    };
  }

  private extractDeduplicationKey(payload: IncomingPushNotificationPayload): string | null {
    const eventId = payload.data?.eventId?.trim();
    if (eventId) {
      return `evt:${eventId}`;
    }
    const notificationId = payload.data?.notificationId?.trim();
    if (notificationId) {
      return `notif:${notificationId}`;
    }
    const messageId = payload.messageId?.trim();
    if (messageId) {
      return `msg:${messageId}`;
    }
    return null;
  }

  private recordInVolatileSession(dedupKey: string): void {
    if (!this.volatileSeenKeys.has(dedupKey)) {
      if (this.volatileSeenKeys.size >= MAX_SEEN_NOTIFICATION_EVENTS) {
        const oldest = this.volatileSeenKeys.values().next().value;
        if (oldest !== undefined) {
          this.volatileSeenKeys.delete(oldest);
        }
      }
      this.volatileSeenKeys.add(dedupKey);
    }
  }

  private recordInLoadedCache(dedupKey: string): string[] {
    const list = this.seenKeysCache!;
    const set = this.seenSetCache!;
    if (!set.has(dedupKey)) {
      list.push(dedupKey);
      if (list.length > MAX_SEEN_NOTIFICATION_EVENTS) {
        const evicted = list.splice(0, list.length - MAX_SEEN_NOTIFICATION_EVENTS);
        for (const oldKey of evicted) {
          set.delete(oldKey);
        }
      }
      set.add(dedupKey);
    }
    return list;
  }

  private async ensureSeenEventsLoaded(): Promise<{
    storageReadable: boolean;
    hasKey: (key: string) => boolean;
    recordKey: (key: string) => string[];
  }> {
    if (this.seenKeysCache !== null && this.seenSetCache !== null) {
      return {
        storageReadable: true,
        hasKey: (key) => this.seenSetCache!.has(key),
        recordKey: (key) => this.recordInLoadedCache(key),
      };
    }

    let parsed: string[] = [];
    let storageReadable = true;
    try {
      const raw = await secureStorage.getItemAsync(SEEN_NOTIFICATION_EVENTS_KEY);
      if (raw) {
        const candidate = JSON.parse(raw);
        if (Array.isArray(candidate)) {
          parsed = candidate.filter(
            (item): item is string => typeof item === 'string' && item.length > 0,
          );
        }
      }
    } catch {
      storageReadable = false;
      console.warn(
        '[NotificationService] Failed to read seen notification events from secureStorage (read_dedup); using volatile session deduplication without overwriting stored keys.',
      );
    }

    if (!storageReadable) {
      return {
        storageReadable: false,
        hasKey: (key) => this.volatileSeenKeys.has(key),
        recordKey: (key) => {
          this.recordInVolatileSession(key);
          return Array.from(this.volatileSeenKeys);
        },
      };
    }

    const merged = [...parsed];
    for (const vKey of this.volatileSeenKeys) {
      if (!merged.includes(vKey)) {
        merged.push(vKey);
      }
    }
    this.volatileSeenKeys.clear();

    const bounded = merged.slice(-MAX_SEEN_NOTIFICATION_EVENTS);
    this.seenKeysCache = bounded;
    this.seenSetCache = new Set(bounded);

    return {
      storageReadable: true,
      hasKey: (key) => this.seenSetCache!.has(key),
      recordKey: (key) => this.recordInLoadedCache(key),
    };
  }

  /**
   * Ingests an incoming FCM push payload under at-least-once backend delivery semantics.
   * Performs serialized client-side deduplication on `data.eventId` (falling back to
   * `data.notificationId` or `messageId`) persisted in `secureStorage` across app restarts.
   *
   * Failure guarantees:
   * - `dedupKey` is recorded ONLY AFTER `onDisplay` succeeds; if display throws,
   *   future retries are not suppressed.
   * - If `secureStorage` read fails, persisted keys on disk are never overwritten.
   * - If `secureStorage` write fails, bounded in-memory deduplication still suppresses
   *   same-session duplicates cleanly.
   * - Unkeyed payloads are passed through safely without false suppression.
   */
  public async ingestIncomingNotification(
    payload: IncomingPushNotificationPayload,
    onDisplay?: (acceptedPayload: IncomingPushNotificationPayload) => Promise<void> | void,
    options?: { requireDurableStorage?: boolean },
  ): Promise<PushIngestionResult> {
    const dedupKey = this.extractDeduplicationKey(payload);

    if (!dedupKey) {
      if (onDisplay) {
        await onDisplay(payload);
      }
      return {
        accepted: true,
        deduplicated: false,
        dedupKey: null,
        payload,
      };
    }

    let resolveOutcome!: (result: PushIngestionResult) => void;
    let rejectOutcome!: (err: unknown) => void;
    const outcomePromise = new Promise<PushIngestionResult>((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });

    const previous = this.dedupMutex;
    this.dedupMutex = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          const storeState = await this.ensureSeenEventsLoaded();

          if (options?.requireDurableStorage && !storeState.storageReadable) {
            throw new BackgroundPushError(
              'BACKGROUND_PERSISTENCE_FAILED',
              SAFE_BACKGROUND_ERROR_MESSAGES.BACKGROUND_PERSISTENCE_FAILED,
              'read_dedup',
            );
          }

          if (storeState.hasKey(dedupKey)) {
            resolveOutcome({
              accepted: false,
              deduplicated: true,
              dedupKey,
              payload,
            });
            return;
          }

          if (onDisplay) {
            await onDisplay(payload);
          }

          const updatedList = storeState.recordKey(dedupKey);

          if (storeState.storageReadable) {
            try {
              await secureStorage.setItemAsync(
                SEEN_NOTIFICATION_EVENTS_KEY,
                JSON.stringify(updatedList),
              );
            } catch {
              if (options?.requireDurableStorage) {
                this.seenKeysCache = this.seenKeysCache
                  ? this.seenKeysCache.filter((k) => k !== dedupKey)
                  : null;
                this.seenSetCache?.delete(dedupKey);
                this.volatileSeenKeys.delete(dedupKey);
                throw new BackgroundPushError(
                  'BACKGROUND_PERSISTENCE_FAILED',
                  SAFE_BACKGROUND_ERROR_MESSAGES.BACKGROUND_PERSISTENCE_FAILED,
                  'write_dedup',
                );
              }
              console.warn(
                '[NotificationService] Failed to persist seen notification event key (write_dedup); keeping in-session dedup state.',
              );
            }
          }

          resolveOutcome({
            accepted: true,
            deduplicated: false,
            dedupKey,
            payload,
          });
        } catch (err) {
          rejectOutcome(err);
        }
      });

    return outcomePromise;
  }

  private async ensureAndroidChannelConfigured(
    nativeMod: INativeNotificationsModule | null,
  ): Promise<void> {
    if (
      this.getPlatformOS() !== 'android' ||
      !nativeMod ||
      typeof nativeMod.setNotificationChannelAsync !== 'function'
    ) {
      return;
    }
    try {
      await nativeMod.setNotificationChannelAsync(ANDROID_NOTIFICATION_CHANNEL_ID, {
        name: 'Kerala Tourism Alerts',
        importance: nativeMod.AndroidImportance?.HIGH ?? 6,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#145C43',
      });
    } catch (err) {
      console.warn(
        '[NotificationService] Failed to configure Android notification channel:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Request push notification permission across iOS (@react-native-firebase/messaging + Expo)
   * and Android (expo-notifications / RNFB).
   * Fails closed ('denied' / false) on unsupported platforms, OS denial, or missing native SDKs in production.
   */
  public async requestPermission(): Promise<boolean> {
    const os = this.getPlatformOS();
    if (os !== 'ios' && os !== 'android') {
      this.permissionStatus = 'denied';
      this.lastTokenError = 'UNSUPPORTED_PUSH_PLATFORM';
      this.lifecycleHandlers.onPermissionChange?.(this.permissionStatus);
      return false;
    }

    const { instance: fb, configMissingError } = this.resolveFirebaseMessagingInstance();
    const expoMod = this.getNativeModule();

    if (configMissingError) {
      this.permissionStatus = 'denied';
      this.lastTokenError = configMissingError;
      this.lifecycleHandlers.onPermissionChange?.(this.permissionStatus);
      return false;
    }

    if (fb || expoMod) {
      try {
        await this.ensureAndroidChannelConfigured(expoMod);

        let granted = false;

        if (os === 'ios') {
          if (fb && typeof fb.requestPermission === 'function') {
            const fbStatus = await fb.requestPermission();
            granted = fbStatus === 1 || fbStatus === 2 || fbStatus === 3;
            if (granted && fb.registerDeviceForRemoteMessages && !fb.isDeviceRegisteredForRemoteMessages) {
              await fb.registerDeviceForRemoteMessages();
            }
          } else if (expoMod) {
            const existing = expoMod.getPermissionsAsync
              ? await expoMod.getPermissionsAsync()
              : undefined;
            granted = existing?.granted === true || existing?.status === 'granted';
            if (!granted && expoMod.requestPermissionsAsync) {
              const requested = await expoMod.requestPermissionsAsync();
              granted = requested?.granted === true || requested?.status === 'granted';
            }
          }
        } else {
          // Android: prefer expo-notifications for Android 13+ POST_NOTIFICATIONS, fallback to RNFB
          if (expoMod) {
            const existing = expoMod.getPermissionsAsync
              ? await expoMod.getPermissionsAsync()
              : undefined;
            granted = existing?.granted === true || existing?.status === 'granted';
            if (!granted && expoMod.requestPermissionsAsync) {
              const requested = await expoMod.requestPermissionsAsync();
              granted = requested?.granted === true || requested?.status === 'granted';
            }
          } else if (fb && typeof fb.requestPermission === 'function') {
            const fbStatus = await fb.requestPermission();
            granted = fbStatus === 1 || fbStatus === 2 || fbStatus === 3;
          }
        }

        this.permissionStatus = granted ? 'granted' : 'denied';
        this.lifecycleHandlers.onPermissionChange?.(this.permissionStatus);
        return granted;
      } catch (err) {
        console.warn(
          '[NotificationService] Native notification permission check failed:',
          err instanceof Error ? err.message : String(err),
        );
        this.permissionStatus = 'denied';
        this.lastTokenError = this.classifyFirebaseErrorCode(err);
        this.lifecycleHandlers.onPermissionChange?.(this.permissionStatus);
        return false;
      }
    }

    if (this.isProductionRuntime()) {
      this.permissionStatus = 'denied';
      this.lastTokenError = 'NATIVE_PUSH_UNAVAILABLE';
      this.lifecycleHandlers.onPermissionChange?.(this.permissionStatus);
      return false;
    }

    // Isolated non-production simulation fallback for headless tests without native modules
    this.permissionStatus = 'granted';
    this.lifecycleHandlers.onPermissionChange?.(this.permissionStatus);
    return true;
  }

  /**
   * Acquires an authentic FCM registration token for Android or iOS:
   * - iOS: strictly uses @react-native-firebase/messaging (APNs -> FCM token exchange).
   *   Never sends raw APNs device tokens to the FCM backend.
   * - Android: uses @react-native-firebase/messaging getToken() or expo-notifications getDevicePushTokenAsync().
   * - Production / unsupported platforms fail closed without mock token generation.
   */
  public async getDeviceToken(): Promise<string | null> {
    this.lastTokenError = null;
    const os = this.getPlatformOS();
    const isProd = this.isProductionRuntime();

    if (os !== 'ios' && os !== 'android') {
      this.lastTokenError = 'UNSUPPORTED_PUSH_PLATFORM';
      return null;
    }

    if (this.permissionStatus === 'denied') {
      this.lastTokenError = 'PERMISSION_DENIED';
      return null;
    }

    const { instance: fb, configMissingError } = this.resolveFirebaseMessagingInstance();
    if (configMissingError) {
      this.lastTokenError = configMissingError;
      return null;
    }

    const expoMod = this.getNativeModule();

    // 1. Primary path (both iOS & Android): @react-native-firebase/messaging yields genuine FCM token
    if (fb && typeof fb.getToken === 'function') {
      try {
        if (typeof fb.hasPermission === 'function') {
          const authStatus = await fb.hasPermission();
          if (authStatus === 0) {
            this.permissionStatus = 'denied';
            this.lastTokenError = 'PERMISSION_DENIED';
            return null;
          }
          if (authStatus === 1 || authStatus === 2 || authStatus === 3) {
            this.permissionStatus = 'granted';
          } else if (this.permissionStatus !== 'granted' && os === 'ios') {
            this.lastTokenError = 'PERMISSION_NOT_GRANTED';
            return null;
          }
        }

        if (os === 'ios' && fb.registerDeviceForRemoteMessages && !fb.isDeviceRegisteredForRemoteMessages) {
          await fb.registerDeviceForRemoteMessages();
        }

        const fcmToken = await fb.getToken();
        const validFcmToken = this.isValidFcmRegistrationToken(fcmToken, 'fcm');
        if (!validFcmToken) {
          this.lastTokenError = 'INVALID_NATIVE_PUSH_TOKEN';
          return null;
        }

        await secureStorage
          .setItemAsync(REGISTERED_DEVICE_TOKEN_KEY, validFcmToken)
          .catch(() => {});
        return validFcmToken;
      } catch (err) {
        this.lastTokenError = this.classifyFirebaseErrorCode(err);
        console.warn(
          '[NotificationService] Firebase Messaging token acquisition failed:',
          err instanceof Error ? err.message : String(err),
        );
        return null;
      }
    }

    // 2. iOS Fail-Closed Guard: expo-notifications getDevicePushTokenAsync() returns raw APNs on iOS.
    //    If @react-native-firebase/messaging is absent on iOS in native/prod runtime, refuse raw APNs.
    if (os === 'ios') {
      if (expoMod && typeof expoMod.getDevicePushTokenAsync === 'function') {
        try {
          const probe = await expoMod.getDevicePushTokenAsync();
          if (
            probe?.type === 'ios' ||
            (typeof probe?.data === 'string' && RAW_APNS_HEX_TOKEN_REGEX.test(probe.data.trim()))
          ) {
            this.lastTokenError = 'IOS_RAW_APNS_TOKEN_REJECTED';
            return null;
          }
        } catch {
          // Ignore probe error; fall through to IOS_FCM_SDK_UNAVAILABLE
        }
        this.lastTokenError = 'IOS_FCM_SDK_UNAVAILABLE';
        return null;
      }
      if (isProd) {
        this.lastTokenError = 'IOS_FCM_SDK_UNAVAILABLE';
        return null;
      }
      return this.acquireIsolatedDevOrTestToken();
    }

    // 3. Android Native Fallback via expo-notifications (getDevicePushTokenAsync returns FCM token on Android)
    if (expoMod && typeof expoMod.getDevicePushTokenAsync === 'function') {
      try {
        if (expoMod.getPermissionsAsync) {
          const perm = await expoMod.getPermissionsAsync();
          if (perm?.status === 'denied' && perm?.granted !== true) {
            this.permissionStatus = 'denied';
            this.lastTokenError = 'PERMISSION_DENIED';
            return null;
          }
          if (perm?.granted === true || perm?.status === 'granted') {
            this.permissionStatus = 'granted';
          } else if (this.permissionStatus !== 'granted') {
            this.lastTokenError = 'PERMISSION_NOT_GRANTED';
            return null;
          }
        }

        const nativeResult = await expoMod.getDevicePushTokenAsync();
        const validNativeToken = this.isValidFcmRegistrationToken(
          nativeResult?.data,
          nativeResult?.type,
        );
        if (!validNativeToken) {
          this.lastTokenError = 'INVALID_NATIVE_PUSH_TOKEN';
          return null;
        }

        await secureStorage
          .setItemAsync(REGISTERED_DEVICE_TOKEN_KEY, validNativeToken)
          .catch(() => {});
        return validNativeToken;
      } catch (err) {
        this.lastTokenError = 'NATIVE_TOKEN_ACQUISITION_FAILED';
        console.warn(
          '[NotificationService] Native push token acquisition failed:',
          err instanceof Error ? err.message : String(err),
        );
        return null;
      }
    }

    if (isProd) {
      // Production runtime strictly requires native push SDK — never fabricate or fall back to mock tokens
      this.lastTokenError = 'NATIVE_PUSH_UNAVAILABLE';
      return null;
    }

    return this.acquireIsolatedDevOrTestToken();
  }

  private async acquireIsolatedDevOrTestToken(): Promise<string> {
    const os = this.getPlatformOS();
    if (os !== 'ios' && os !== 'android') {
      this.lastTokenError = 'UNSUPPORTED_PUSH_PLATFORM';
      throw new Error('UNSUPPORTED_PUSH_PLATFORM');
    }

    if (this.mockToken) {
      return this.mockToken;
    }

    try {
      const stored = await secureStorage.getItemAsync(REGISTERED_DEVICE_TOKEN_KEY);
      if (stored) {
        return stored;
      }
    } catch {
      // Fall through to deterministic test/dev simulated token
    }

    const randomSuffix = Math.random().toString(36).substring(2, 10);
    const simulated = `fcm_mobile_mock_${os}_${Date.now()}_${randomSuffix}`;
    await secureStorage.setItemAsync(REGISTERED_DEVICE_TOKEN_KEY, simulated).catch(() => {});
    return simulated;
  }

  /**
   * Registers the current native FCM token with the backend API.
   * Deduplicates concurrent in-flight registrations and aborts safely if no valid FCM token exists.
   */
  public async registerDeviceWithBackend(overrideToken?: string): Promise<string | null> {
    if (this.registerPromise && !overrideToken) {
      return this.registerPromise;
    }

    const executeRegistration = async (): Promise<string | null> => {
      try {
        const os = this.getPlatformOS();
        if (os !== 'ios' && os !== 'android') {
          this.lastTokenError = 'UNSUPPORTED_PUSH_PLATFORM';
          return null;
        }

        if (this.permissionStatus === 'denied') {
          return null;
        }

        const token = overrideToken
          ? this.isValidFcmRegistrationToken(overrideToken, 'fcm')
          : await this.getDeviceToken();

        if (!token) {
          if (overrideToken && !this.lastTokenError) {
            this.lastTokenError = 'INVALID_NATIVE_PUSH_TOKEN';
          }
          return null;
        }

        const platform = os === 'ios' ? 'IOS' : 'ANDROID';
        const existingDeviceId = await secureStorage
          .getItemAsync(REGISTERED_DEVICE_ID_KEY)
          .catch(() => null);
        const deviceId = existingDeviceId || `dev_${os}_${Date.now()}`;

        const res = await api.devices.register({
          deviceToken: token,
          platform,
          deviceId,
        });

        if (res.data?.device?.id) {
          await secureStorage
            .setItemAsync(REGISTERED_DEVICE_ID_KEY, res.data.device.id)
            .catch(() => {});
          await secureStorage
            .setItemAsync(REGISTERED_DEVICE_TOKEN_KEY, token)
            .catch(() => {});
          return res.data.device.id;
        }
        return null;
      } catch (err) {
        console.warn(
          '[NotificationService] Device registration failed:',
          err instanceof Error ? err.message : String(err),
        );
        return null;
      }
    };

    if (overrideToken) {
      return executeRegistration();
    }

    this.registerPromise = executeRegistration();
    try {
      return await this.registerPromise;
    } finally {
      this.registerPromise = null;
    }
  }

  public async handlePushTokenRefresh(newToken: string): Promise<string | null> {
    const os = this.getPlatformOS();
    if (os !== 'ios' && os !== 'android') {
      this.lastTokenError = 'UNSUPPORTED_PUSH_PLATFORM';
      return null;
    }
    const validated = this.isValidFcmRegistrationToken(newToken, 'fcm');
    if (!validated) {
      this.lastTokenError = 'INVALID_NATIVE_PUSH_TOKEN';
      return null;
    }
    await secureStorage.setItemAsync(REGISTERED_DEVICE_TOKEN_KEY, validated).catch(() => {});
    return this.registerDeviceWithBackend(validated);
  }

  /**
   * Unregisters device on logout and purges local registration/token identifiers.
   */
  public async unregisterDeviceOnLogout(): Promise<void> {
    try {
      const storedDeviceId = await secureStorage
        .getItemAsync(REGISTERED_DEVICE_ID_KEY)
        .catch(() => null);
      if (storedDeviceId) {
        await api.devices.unregister(storedDeviceId).catch(() => {});
      }
    } catch (err) {
      console.warn(
        '[NotificationService] Device unregistration error:',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      await secureStorage.deleteItemAsync(REGISTERED_DEVICE_ID_KEY).catch(() => {});
      await secureStorage.deleteItemAsync(REGISTERED_DEVICE_TOKEN_KEY).catch(() => {});
      this.handledResponseKeys = [];
      this.handledResponseSet.clear();
      this.inFlightResponseKeys.clear();
    }
  }

  private trackHandledResponseKey(responseKey: string): boolean {
    if (this.handledResponseSet.has(responseKey)) {
      return false;
    }
    this.handledResponseKeys.push(responseKey);
    if (this.handledResponseKeys.length > MAX_HANDLED_RESPONSES) {
      const evicted = this.handledResponseKeys.splice(
        0,
        this.handledResponseKeys.length - MAX_HANDLED_RESPONSES,
      );
      for (const k of evicted) {
        this.handledResponseSet.delete(k);
      }
    }
    this.handledResponseSet.add(responseKey);
    return true;
  }

  private async handleForegroundEvent(payload: IncomingPushNotificationPayload): Promise<void> {
    try {
      await this.ingestIncomingNotification(payload, async (accepted) => {
        await this.lifecycleHandlers.onForegroundNotification?.(accepted);
      });
    } catch (err) {
      console.warn(
        '[NotificationService] Foreground push ingestion failed (retryable):',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private sanitizeBackgroundNotificationData(
    data?: Record<string, string | undefined>,
  ): Record<string, string | undefined> | undefined {
    if (!data) {
      return undefined;
    }
    const allowedKeys = new Set([
      'eventId',
      'notificationId',
      'route',
      'bookingId',
      'paymentId',
      'refundId',
      'type',
    ]);
    const sanitized: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(data)) {
      if (allowedKeys.has(k) && typeof v === 'string' && v.trim().length > 0) {
        sanitized[k] = v.trim();
      }
    }
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  private async persistBackgroundNotificationRecord(
    payload: IncomingPushNotificationPayload,
  ): Promise<void> {
    let resolveOp!: () => void;
    let rejectOp!: (err: unknown) => void;
    const opPromise = new Promise<void>((resolve, reject) => {
      resolveOp = resolve;
      rejectOp = reject;
    });

    const previous = this.backgroundPersistMutex;
    this.backgroundPersistMutex = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          let existing: PersistedBackgroundNotificationRecord[] = [];
          const raw = await secureStorage.getItemAsync(BACKGROUND_PENDING_NOTIFICATIONS_KEY);
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) {
                existing = parsed.filter(
                  (item): item is PersistedBackgroundNotificationRecord =>
                    Boolean(item && typeof item === 'object' && typeof item.receivedAt === 'string'),
                );
              }
            } catch {
              existing = [];
            }
          }

          const dedupKey = this.extractDeduplicationKey(payload);
          const sanitizedData = this.sanitizeBackgroundNotificationData(payload.data);
          const record: PersistedBackgroundNotificationRecord = {
            eventId: dedupKey,
            ...(payload.messageId ? { messageId: payload.messageId } : {}),
            ...(payload.title ? { title: payload.title } : {}),
            ...(payload.body ? { body: payload.body } : {}),
            ...(sanitizedData ? { data: sanitizedData } : {}),
            receivedAt: new Date().toISOString(),
          };

          const filtered = dedupKey
            ? existing.filter((entry) => entry.eventId !== dedupKey)
            : existing;
          const bounded = [...filtered, record].slice(-MAX_BACKGROUND_PENDING_NOTIFICATIONS);

          await secureStorage.setItemAsync(
            BACKGROUND_PENDING_NOTIFICATIONS_KEY,
            JSON.stringify(bounded),
          );
          resolveOp();
        } catch (err) {
          rejectOp(err);
        }
      });

    return opPromise;
  }

  public async getPendingBackgroundNotifications(): Promise<
    PersistedBackgroundNotificationRecord[]
  > {
    try {
      const raw = await secureStorage.getItemAsync(BACKGROUND_PENDING_NOTIFICATIONS_KEY);
      if (!raw) {
        return [];
      }
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter(
            (item): item is PersistedBackgroundNotificationRecord =>
              Boolean(item && typeof item === 'object' && typeof item.receivedAt === 'string'),
          )
        : [];
    } catch {
      return [];
    }
  }

  public async clearPendingBackgroundNotifications(): Promise<void> {
    await secureStorage.deleteItemAsync(BACKGROUND_PENDING_NOTIFICATIONS_KEY).catch(() => {});
  }

  private validateAndNormalizeBackgroundRemoteMessage(
    remoteMessage: unknown,
  ): IncomingPushNotificationPayload {
    if (!remoteMessage || typeof remoteMessage !== 'object' || Array.isArray(remoteMessage)) {
      throw new BackgroundPushError(
        'MALFORMED_PUSH_PAYLOAD',
        'MALFORMED_PUSH_PAYLOAD: Remote message must be a non-null object',
      );
    }

    const raw = remoteMessage as Record<string, unknown>;
    if (
      'data' in raw &&
      raw.data !== undefined &&
      raw.data !== null &&
      (typeof raw.data !== 'object' || Array.isArray(raw.data))
    ) {
      throw new BackgroundPushError(
        'MALFORMED_PUSH_PAYLOAD',
        'MALFORMED_PUSH_PAYLOAD: remoteMessage.data must be a key-value map',
      );
    }

    if (
      'notification' in raw &&
      raw.notification !== undefined &&
      raw.notification !== null &&
      (typeof raw.notification !== 'object' || Array.isArray(raw.notification))
    ) {
      throw new BackgroundPushError(
        'MALFORMED_PUSH_PAYLOAD',
        'MALFORMED_PUSH_PAYLOAD: remoteMessage.notification must be an object',
      );
    }

    const normalized = this.normalizeFirebaseRemoteMessage(remoteMessage as NativeRemoteMessage);
    const hasUsableContent = Boolean(
      (normalized.messageId && normalized.messageId.trim().length > 0) ||
        normalized.title !== undefined ||
        normalized.body !== undefined ||
        (normalized.data && Object.keys(normalized.data).length > 0),
    );
    if (!hasUsableContent) {
      throw new BackgroundPushError(
        'MALFORMED_PUSH_PAYLOAD',
        'MALFORMED_PUSH_PAYLOAD: Empty remoteMessage contains no messageId, notification, or data fields',
      );
    }

    return normalized;
  }

  private enqueueRetryableBackgroundEvent(payload: IncomingPushNotificationPayload): void {
    const sanitizedData = this.sanitizeBackgroundNotificationData(payload.data);
    const sanitizedPayload: IncomingPushNotificationPayload = {
      ...(payload.messageId ? { messageId: payload.messageId } : {}),
      ...(payload.title ? { title: payload.title } : {}),
      ...(payload.body ? { body: payload.body } : {}),
      ...(sanitizedData ? { data: sanitizedData } : {}),
    };
    const dedupKey = this.extractDeduplicationKey(sanitizedPayload);

    if (dedupKey) {
      const existing = this.pendingBackgroundRecoveryQueue.find((item) => item.dedupKey === dedupKey);
      if (existing) {
        existing.attempts += 1;
        existing.failedAt = new Date().toISOString();
        return;
      }
    }

    this.pendingBackgroundRecoveryQueue = [
      ...this.pendingBackgroundRecoveryQueue,
      {
        dedupKey,
        payload: sanitizedPayload,
        failedAt: new Date().toISOString(),
        attempts: 1,
      },
    ].slice(-MAX_BACKGROUND_PENDING_NOTIFICATIONS);
  }

  private buildSafeBackgroundFailureSummary(
    code: BackgroundPushErrorCode,
    operation?: BackgroundPushFailureOperation,
  ): BackgroundPushFailureSummary {
    return {
      code,
      message: SAFE_BACKGROUND_ERROR_MESSAGES[code],
      occurredAt: new Date().toISOString(),
      ...(operation ? { operation } : {}),
    };
  }

  private normalizeBackgroundError(
    err: unknown,
    fallbackCode: BackgroundPushErrorCode,
    fallbackOperation?: BackgroundPushFailureOperation,
  ): BackgroundPushError {
    if (err instanceof BackgroundPushError) {
      return new BackgroundPushError(
        err.code,
        SAFE_BACKGROUND_ERROR_MESSAGES[err.code],
        err.operation ?? fallbackOperation,
      );
    }
    return new BackgroundPushError(
      fallbackCode,
      SAFE_BACKGROUND_ERROR_MESSAGES[fallbackCode],
      fallbackOperation,
    );
  }

  private async persistAndNotifyBackgroundPayload(
    payload: IncomingPushNotificationPayload,
  ): Promise<PushIngestionResult> {
    return this.ingestIncomingNotification(
      payload,
      async (accepted) => {
        try {
          await this.persistBackgroundNotificationRecord(accepted);
        } catch (err) {
          throw this.normalizeBackgroundError(
            err,
            'BACKGROUND_PERSISTENCE_FAILED',
            'persist_record',
          );
        }
        try {
          await this.lifecycleHandlers.onBackgroundNotification?.(accepted);
        } catch (err) {
          throw this.normalizeBackgroundError(
            err,
            'BACKGROUND_HANDLER_FAILED',
            'handler_callback',
          );
        }
      },
      { requireDurableStorage: true },
    );
  }

  /**
   * Replays transiently failed in-process background push events once durable storage recovers.
   * Does not depend on undocumented Firebase automatic redelivery.
   */
  public async retryFailedBackgroundNotifications(): Promise<BackgroundRecoveryResult> {
    if (this.recoveryInFlightPromise) {
      return this.recoveryInFlightPromise;
    }

    const runRecovery = async (): Promise<BackgroundRecoveryResult> => {
      const snapshot = [...this.pendingBackgroundRecoveryQueue];
      if (snapshot.length === 0) {
        return { attempted: 0, recovered: 0, remaining: 0 };
      }

      let recovered = 0;
      for (const entry of snapshot) {
        try {
          await this.persistAndNotifyBackgroundPayload(entry.payload);
          recovered += 1;
          this.pendingBackgroundRecoveryQueue = this.pendingBackgroundRecoveryQueue.filter(
            (q) => q !== entry,
          );
        } catch (err) {
          entry.attempts += 1;
          const safeErr = this.normalizeBackgroundError(
            err,
            'BACKGROUND_PERSISTENCE_FAILED',
            'recovery',
          );
          this.lastBackgroundError = this.buildSafeBackgroundFailureSummary(
            safeErr.code,
            safeErr.operation ?? 'recovery',
          );
        }
      }

      const remaining = this.pendingBackgroundRecoveryQueue.length;
      if (remaining === 0) {
        this.lastBackgroundError = null;
      }
      return { attempted: snapshot.length, recovered, remaining };
    };

    this.recoveryInFlightPromise = runRecovery();
    try {
      return await this.recoveryInFlightPromise;
    } finally {
      this.recoveryInFlightPromise = null;
    }
  }

  /**
   * Headless background push handler invoked outside the mounted React UI lifecycle.
   * Propagates persistence and validation failures to the caller so failed writes
   * are never reported as successful, while buffering transient failures for
   * explicit in-process retry and relying on authoritative backend tray sync.
   */
  private async handleBackgroundEvent(payload: IncomingPushNotificationPayload): Promise<void> {
    try {
      await this.persistAndNotifyBackgroundPayload(payload);
    } catch (err) {
      const safeErr = this.normalizeBackgroundError(
        err,
        'BACKGROUND_PERSISTENCE_FAILED',
        'persist_record',
      );

      this.lastBackgroundError = this.buildSafeBackgroundFailureSummary(
        safeErr.code,
        safeErr.operation,
      );

      if (safeErr.code !== 'MALFORMED_PUSH_PAYLOAD') {
        this.enqueueRetryableBackgroundEvent(payload);
      }

      console.warn(
        `[NotificationService] Background push failed (${safeErr.code}${safeErr.operation ? `:${safeErr.operation}` : ''}): ${safeErr.message}`,
      );
      throw safeErr;
    }
  }

  private async handleNormalizedResponseEvent(
    payload: IncomingPushNotificationPayload,
    actionIdentifier: string,
    rawIdentifier: string | undefined,
    fallbackDate: number | undefined,
    isColdStart: boolean,
  ): Promise<void> {
    const dedupKey = this.extractDeduplicationKey(payload);
    // Prefer shared event/notification/message key so dual RNFB + Expo tap callbacks never double-navigate
    const canonicalId = dedupKey || rawIdentifier || `anon_${fallbackDate ?? 0}`;
    const responseKey = `${canonicalId}:${actionIdentifier}`;

    if (this.handledResponseSet.has(responseKey) || this.inFlightResponseKeys.has(responseKey)) {
      return;
    }

    this.inFlightResponseKeys.add(responseKey);
    try {
      try {
        await this.ingestIncomingNotification(payload, async (accepted) => {
          await this.lifecycleHandlers.onForegroundNotification?.(accepted);
        });
      } catch (err) {
        console.warn(
          '[NotificationService] Push response ingestion error:',
          err instanceof Error ? err.message : String(err),
        );
      }

      if (this.lifecycleHandlers.onNotificationResponse) {
        try {
          await this.lifecycleHandlers.onNotificationResponse(payload, {
            actionIdentifier,
            responseKey,
            isColdStart,
          });
          this.trackHandledResponseKey(responseKey);
        } catch (err) {
          console.warn(
            '[NotificationService] Notification tap navigation handler failed:',
            err instanceof Error ? err.message : String(err),
          );
        }
      } else {
        this.trackHandledResponseKey(responseKey);
      }
    } finally {
      this.inFlightResponseKeys.delete(responseKey);
    }
  }

  /**
   * Registers the headless Firebase background message handler when available.
   */
  public registerBackgroundMessageHandler(): boolean {
    if (this.backgroundHandlerRegistered) {
      return true;
    }
    const { instance: fb } = this.resolveFirebaseMessagingInstance();
    if (!fb || typeof fb.setBackgroundMessageHandler !== 'function') {
      return false;
    }
    fb.setBackgroundMessageHandler(async (remoteMessage) => {
      let payload: IncomingPushNotificationPayload;
      try {
        payload = this.validateAndNormalizeBackgroundRemoteMessage(remoteMessage);
      } catch (err) {
        const bgErr = this.normalizeBackgroundError(
          err,
          'MALFORMED_PUSH_PAYLOAD',
          'validate_payload',
        );
        this.lastBackgroundError = this.buildSafeBackgroundFailureSummary(
          bgErr.code,
          bgErr.operation,
        );
        console.warn(
          `[NotificationService] Rejected malformed background push (${bgErr.code}:${bgErr.operation ?? 'validate_payload'}): ${bgErr.message}`,
        );
        throw bgErr;
      }
      await this.handleBackgroundEvent(payload);
    });
    this.backgroundHandlerRegistered = true;
    return true;
  }

  /**
   * Attaches real application push listeners across both expo-notifications and
   * @react-native-firebase/messaging (foreground receipt, background handler,
   * notification tap response, token refresh, and cold-start recovery).
   * Safe across component remounts/rerenders: prevents duplicate subscriptions.
   */
  public attachPushLifecycle(handlers: PushLifecycleHandlers): () => void {
    this.lifecycleHandlers = handlers;

    if (this.lifecycleAttached) {
      return () => this.detachPushLifecycle();
    }

    this.lifecycleAttached = true;
    void this.retryFailedBackgroundNotifications().catch(() => {});
    const expoMod = this.getNativeModule();
    const { instance: fb } = this.resolveFirebaseMessagingInstance();

    if (expoMod) {
      if (
        !this.notificationHandlerConfigured &&
        typeof expoMod.setNotificationHandler === 'function'
      ) {
        expoMod.setNotificationHandler({
          handleNotification: async () => ({
            shouldShowAlert: true,
            shouldPlaySound: true,
            shouldSetBadge: true,
          }),
        });
        this.notificationHandlerConfigured = true;
      }

      void this.ensureAndroidChannelConfigured(expoMod);

      if (typeof expoMod.addNotificationReceivedListener === 'function') {
        const sub = expoMod.addNotificationReceivedListener((notification) => {
          const payload = this.normalizeNativeNotification(notification);
          void this.handleForegroundEvent(payload);
        });
        if (sub && typeof sub.remove === 'function') {
          this.lifecycleCleanupFns.push(() => sub.remove());
        }
      }

      if (typeof expoMod.addNotificationResponseReceivedListener === 'function') {
        const sub = expoMod.addNotificationResponseReceivedListener((response) => {
          if (!response?.notification) {
            return;
          }
          const payload = this.normalizeNativeNotification(response.notification);
          void this.handleNormalizedResponseEvent(
            payload,
            response.actionIdentifier || 'DEFAULT',
            response.notification.request?.identifier,
            response.notification.date,
            false,
          );
        });
        if (sub && typeof sub.remove === 'function') {
          this.lifecycleCleanupFns.push(() => sub.remove());
        }
      }

      if (typeof expoMod.addPushTokenListener === 'function') {
        const sub = expoMod.addPushTokenListener((tokenInfo) => {
          const refreshed = this.isValidFcmRegistrationToken(tokenInfo?.data, tokenInfo?.type);
          if (!refreshed) {
            return;
          }
          if (this.lifecycleHandlers.onTokenRefresh) {
            void this.lifecycleHandlers.onTokenRefresh(refreshed);
          } else {
            void this.handlePushTokenRefresh(refreshed);
          }
        });
        if (sub && typeof sub.remove === 'function') {
          this.lifecycleCleanupFns.push(() => sub.remove());
        }
      }
    }

    if (fb) {
      if (typeof fb.onMessage === 'function') {
        const unsub = fb.onMessage((remoteMessage) => {
          const payload = this.normalizeFirebaseRemoteMessage(remoteMessage);
          void this.handleForegroundEvent(payload);
        });
        if (typeof unsub === 'function') {
          this.lifecycleCleanupFns.push(unsub);
        }
      }

      if (typeof fb.onNotificationOpenedApp === 'function') {
        const unsub = fb.onNotificationOpenedApp((remoteMessage) => {
          const payload = this.normalizeFirebaseRemoteMessage(remoteMessage);
          void this.handleNormalizedResponseEvent(
            payload,
            'DEFAULT',
            remoteMessage?.messageId,
            undefined,
            false,
          );
        });
        if (typeof unsub === 'function') {
          this.lifecycleCleanupFns.push(unsub);
        }
      }

      if (typeof fb.onTokenRefresh === 'function') {
        const unsub = fb.onTokenRefresh((newToken) => {
          const refreshed = this.isValidFcmRegistrationToken(newToken, 'fcm');
          if (!refreshed) {
            return;
          }
          if (this.lifecycleHandlers.onTokenRefresh) {
            void this.lifecycleHandlers.onTokenRefresh(refreshed);
          } else {
            void this.handlePushTokenRefresh(refreshed);
          }
        });
        if (typeof unsub === 'function') {
          this.lifecycleCleanupFns.push(unsub);
        }
      }
    }

    if (!this.coldStartChecked) {
      this.coldStartChecked = true;

      if (fb && typeof fb.getInitialNotification === 'function') {
        void fb
          .getInitialNotification()
          .then((initialMessage) => {
            if (initialMessage && this.lifecycleAttached) {
              const payload = this.normalizeFirebaseRemoteMessage(initialMessage);
              return this.handleNormalizedResponseEvent(
                payload,
                'DEFAULT',
                initialMessage.messageId,
                undefined,
                true,
              );
            }
            return undefined;
          })
          .catch((err) => {
            console.warn(
              '[NotificationService] Failed to inspect Firebase cold-start notification:',
              err instanceof Error ? err.message : String(err),
            );
          });
      }

      if (expoMod && typeof expoMod.getLastNotificationResponseAsync === 'function') {
        void expoMod
          .getLastNotificationResponseAsync()
          .then((lastResponse) => {
            if (lastResponse?.notification && this.lifecycleAttached) {
              const payload = this.normalizeNativeNotification(lastResponse.notification);
              return this.handleNormalizedResponseEvent(
                payload,
                lastResponse.actionIdentifier || 'DEFAULT',
                lastResponse.notification.request?.identifier,
                lastResponse.notification.date,
                true,
              );
            }
            return undefined;
          })
          .catch((err) => {
            console.warn(
              '[NotificationService] Failed to inspect Expo cold-start notification response:',
              err instanceof Error ? err.message : String(err),
            );
          });
      }
    }

    return () => this.detachPushLifecycle();
  }

  public detachPushLifecycle(): void {
    const cleanups = this.lifecycleCleanupFns.splice(0, this.lifecycleCleanupFns.length);
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore teardown errors
      }
    }
    this.lifecycleAttached = false;
    this.lifecycleHandlers = {};
  }

  /**
   * Resolves deep-link notification data into an authoritative application screen.
   * Performs an authoritative backend lookup to confirm the resource still exists
   * and prevents navigation to deleted or inaccessible resources.
   */
  public async resolveDeepLinkTarget(
    dataPayload?: Record<string, string | undefined>,
  ): Promise<DeepLinkNavigationTarget> {
    if (!dataPayload) {
      return { screen: 'NotificationCenter' };
    }

    const route = dataPayload.route;
    const bookingId = dataPayload.bookingId;

    try {
      if ((route === 'booking_details' || route === 'payment_checkout') && bookingId) {
        const bookingRes = await api.bookings.getById(bookingId);
        if (bookingRes.data?.id) {
          return {
            screen: 'BookingDetails',
            params: { bookingId: bookingRes.data.id },
          };
        }
      }
    } catch {
      if (route === 'booking_details' || route === 'payment_checkout') {
        return { screen: 'BookingHistory' };
      }
      return { screen: 'NotificationCenter' };
    }

    return { screen: 'NotificationCenter' };
  }
}

export const mobileNotificationService = new MobileNotificationService();
