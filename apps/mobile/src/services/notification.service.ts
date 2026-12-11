/**
 * Mobile Notification & Device Registration Service
 *
 * Handles:
 * - Native push notification permission checks via expo-notifications
 * - Native FCM device push token acquisition & token refresh lifecycle
 * - Device registration / unregistration with backend API
 * - Real app foreground, tap response, and cold-start listener lifecycle
 * - Durable display-before-ack client-side deduplication (at-least-once semantics)
 * - Deep-link payload validation and authoritative resource fetching
 */

import { api } from './api';
import { secureStorage } from './secure-storage';
import { RootScreenName } from '../navigation/types';

function getPlatformOS(): 'ios' | 'android' {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const rn = require('react-native');
    return rn?.Platform?.OS === 'ios' ? 'ios' : 'android';
  } catch {
    return 'android';
  }
}

export type PermissionStatus = 'undetermined' | 'granted' | 'denied';

const REGISTERED_DEVICE_ID_KEY = 'kt_mobile_registered_device_id';
const REGISTERED_DEVICE_TOKEN_KEY = 'kt_mobile_registered_device_token';
const SEEN_NOTIFICATION_EVENTS_KEY = 'kt_mobile_seen_notification_events';
const MAX_SEEN_NOTIFICATION_EVENTS = 200;
const MAX_HANDLED_RESPONSES = 100;
const ANDROID_NOTIFICATION_CHANNEL_ID = 'kerala_tourism_alerts';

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

export interface PushIngestionResult {
  accepted: boolean;
  deduplicated: boolean;
  dedupKey: string | null;
  payload: IncomingPushNotificationPayload;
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
  private productionOverrideForTesting: boolean | null = null;

  private seenKeysCache: string[] | null = null;
  private seenSetCache: Set<string> | null = null;
  private volatileSeenKeys: Set<string> = new Set();
  private dedupMutex: Promise<void> = Promise.resolve();

  private handledResponseKeys: string[] = [];
  private handledResponseSet: Set<string> = new Set();

  private lifecycleAttached = false;
  private coldStartChecked = false;
  private notificationHandlerConfigured = false;
  private lifecycleHandlers: PushLifecycleHandlers = {};
  private lifecycleSubscriptions: NativeNotificationSubscription[] = [];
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

  public setProductionModeForTesting(isProd: boolean | null): void {
    this.productionOverrideForTesting = isProd;
  }

  public setNativeModuleForTesting(mockNative: INativeNotificationsModule | null | undefined): void {
    this.nativeModuleOverride = mockNative;
    this.notificationHandlerConfigured = false;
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

  /**
   * Explicitly isolated test/dev helper. Prohibited in production runtime.
   */
  public setMockToken(token: string | null): void {
    if (token !== null && this.isProductionRuntime()) {
      throw new Error('Mock push tokens are prohibited in production runtime');
    }
    this.mockToken = token;
  }

  public getPermissionStatus(): PermissionStatus {
    return this.permissionStatus;
  }

  public getLastTokenError(): string | null {
    return this.lastTokenError;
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
  }

  public resetLifecycleForTesting(): void {
    this.detachPushLifecycle();
    this.coldStartChecked = false;
    this.notificationHandlerConfigured = false;
    this.lastTokenError = null;
    this.nativeModuleOverride = undefined;
    this.nativeModuleResolved = false;
    this.cachedNativeModule = null;
    this.productionOverrideForTesting = null;
  }

  public isLifecycleAttached(): boolean {
    return this.lifecycleAttached;
  }

  public getActiveListenerCount(): number {
    return this.lifecycleSubscriptions.length;
  }

  private isValidNativePushToken(rawToken: unknown, tokenType?: unknown): string | null {
    if (typeof rawToken !== 'string') {
      return null;
    }
    const trimmed = rawToken.trim();
    if (trimmed.length < 10) {
      return null;
    }
    if (
      tokenType === 'expo' ||
      trimmed.startsWith('ExponentPushToken[') ||
      trimmed.startsWith('ExpoPushToken[')
    ) {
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
    } catch (err) {
      storageReadable = false;
      console.warn(
        '[NotificationService] Failed to read seen notification events from secureStorage; using volatile session deduplication without overwriting stored keys:',
        err instanceof Error ? err.message : String(err),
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
            } catch (err) {
              console.warn(
                '[NotificationService] Failed to persist seen notification event key; keeping in-session dedup state:',
                err instanceof Error ? err.message : String(err),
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

  private async ensureAndroidChannelConfigured(nativeMod: INativeNotificationsModule): Promise<void> {
    if (getPlatformOS() !== 'android' || typeof nativeMod.setNotificationChannelAsync !== 'function') {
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
   * Request push notification permission using expo-notifications.
   * Fails closed ('denied' / false) if OS denies permission or native module is missing in production.
   */
  public async requestPermission(): Promise<boolean> {
    const nativeMod = this.getNativeModule();

    if (nativeMod) {
      try {
        await this.ensureAndroidChannelConfigured(nativeMod);

        const existing = nativeMod.getPermissionsAsync
          ? await nativeMod.getPermissionsAsync()
          : undefined;
        let granted =
          existing?.granted === true || existing?.status === 'granted';

        if (!granted && nativeMod.requestPermissionsAsync) {
          const requested = await nativeMod.requestPermissionsAsync();
          granted =
            requested?.granted === true || requested?.status === 'granted';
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

    // Isolated non-production simulation fallback for headless tests & Expo Go without native module
    this.permissionStatus = 'granted';
    this.lifecycleHandlers.onPermissionChange?.(this.permissionStatus);
    return true;
  }

  /**
   * Acquires the native device push token (FCM token on Android, APNs device token on iOS)
   * using expo-notifications.
   *
   * Never generates mock tokens in production runtime; returns null on permission denial,
   * unavailable native modules, or native acquisition failure.
   */
  public async getDeviceToken(): Promise<string | null> {
    this.lastTokenError = null;
    const isProd = this.isProductionRuntime();
    const nativeMod = this.getNativeModule();

    if (this.permissionStatus === 'denied') {
      this.lastTokenError = 'PERMISSION_DENIED';
      return null;
    }

    if (nativeMod && typeof nativeMod.getDevicePushTokenAsync === 'function') {
      try {
        if (nativeMod.getPermissionsAsync) {
          const perm = await nativeMod.getPermissionsAsync();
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

        const nativeResult = await nativeMod.getDevicePushTokenAsync();
        const validNativeToken = this.isValidNativePushToken(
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
    const os = getPlatformOS();
    const simulated = `fcm_mobile_mock_${os}_${Date.now()}_${randomSuffix}`;
    await secureStorage.setItemAsync(REGISTERED_DEVICE_TOKEN_KEY, simulated).catch(() => {});
    return simulated;
  }

  /**
   * Registers the current native FCM token with the backend API.
   * Deduplicates concurrent in-flight registrations and aborts safely if no valid token exists.
   */
  public async registerDeviceWithBackend(overrideToken?: string): Promise<string | null> {
    if (this.registerPromise && !overrideToken) {
      return this.registerPromise;
    }

    const executeRegistration = async (): Promise<string | null> => {
      try {
        if (this.permissionStatus === 'denied') {
          return null;
        }

        const token = overrideToken
          ? this.isValidNativePushToken(overrideToken)
          : await this.getDeviceToken();

        if (!token) {
          return null;
        }

        const os = getPlatformOS();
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
    const validated = this.isValidNativePushToken(newToken);
    if (!validated) {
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

  private async handleNativeResponseEvent(
    response: NativeExpoNotificationResponse,
    isColdStart: boolean,
  ): Promise<void> {
    if (!response?.notification) {
      return;
    }

    const payload = this.normalizeNativeNotification(response.notification);
    const dedupKey = this.extractDeduplicationKey(payload);
    const actionIdentifier = response.actionIdentifier || 'DEFAULT';
    const rawIdentifier = response.notification.request?.identifier;
    const responseKey = `${rawIdentifier || dedupKey || `anon_${response.notification.date ?? 0}`}:${actionIdentifier}`;

    if (this.handledResponseSet.has(responseKey)) {
      return;
    }

    // Route through ingestIncomingNotification first so background/cold-start deliveries update inbox & dedup store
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
  }

  /**
   * Attaches real application push listeners (foreground receipt, tap response, token refresh,
   * and cold-start notification response recovery). Safe across component remounts/rerenders:
   * prevents duplicate native subscriptions and updates handlers in place.
   */
  public attachPushLifecycle(handlers: PushLifecycleHandlers): () => void {
    this.lifecycleHandlers = handlers;

    if (this.lifecycleAttached) {
      return () => this.detachPushLifecycle();
    }

    this.lifecycleAttached = true;
    const nativeMod = this.getNativeModule();
    if (!nativeMod) {
      return () => this.detachPushLifecycle();
    }

    if (!this.notificationHandlerConfigured && typeof nativeMod.setNotificationHandler === 'function') {
      nativeMod.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowAlert: true,
          shouldPlaySound: true,
          shouldSetBadge: true,
        }),
      });
      this.notificationHandlerConfigured = true;
    }

    void this.ensureAndroidChannelConfigured(nativeMod);

    if (typeof nativeMod.addNotificationReceivedListener === 'function') {
      const sub = nativeMod.addNotificationReceivedListener((notification) => {
        const payload = this.normalizeNativeNotification(notification);
        void this.handleForegroundEvent(payload);
      });
      if (sub && typeof sub.remove === 'function') {
        this.lifecycleSubscriptions.push(sub);
      }
    }

    if (typeof nativeMod.addNotificationResponseReceivedListener === 'function') {
      const sub = nativeMod.addNotificationResponseReceivedListener((response) => {
        void this.handleNativeResponseEvent(response, false);
      });
      if (sub && typeof sub.remove === 'function') {
        this.lifecycleSubscriptions.push(sub);
      }
    }

    if (typeof nativeMod.addPushTokenListener === 'function') {
      const sub = nativeMod.addPushTokenListener((tokenInfo) => {
        const refreshed = this.isValidNativePushToken(tokenInfo?.data, tokenInfo?.type);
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
        this.lifecycleSubscriptions.push(sub);
      }
    }

    if (!this.coldStartChecked && typeof nativeMod.getLastNotificationResponseAsync === 'function') {
      this.coldStartChecked = true;
      void nativeMod
        .getLastNotificationResponseAsync()
        .then((lastResponse) => {
          if (lastResponse && this.lifecycleAttached) {
            return this.handleNativeResponseEvent(lastResponse, true);
          }
          return undefined;
        })
        .catch((err) => {
          console.warn(
            '[NotificationService] Failed to inspect cold-start notification response:',
            err instanceof Error ? err.message : String(err),
          );
        });
    }

    return () => this.detachPushLifecycle();
  }

  public detachPushLifecycle(): void {
    const subs = this.lifecycleSubscriptions.splice(0, this.lifecycleSubscriptions.length);
    for (const sub of subs) {
      try {
        sub.remove();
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
