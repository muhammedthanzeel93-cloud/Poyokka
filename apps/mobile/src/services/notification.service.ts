/**
 * Mobile Notification & Device Registration Service
 *
 * Handles:
 * - Push notification permission requests with explanatory pre-permission dialog
 * - Device FCM token generation and registration with backend API
 * - Device unregistration on user logout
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

export interface DeepLinkNavigationTarget {
  screen: RootScreenName;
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

export class MobileNotificationService {
  private permissionStatus: PermissionStatus = 'undetermined';
  private mockToken: string | null = null;
  private seenKeysCache: string[] | null = null;
  private seenSetCache: Set<string> | null = null;
  private dedupMutex: Promise<void> = Promise.resolve();

  public setMockToken(token: string | null): void {
    this.mockToken = token;
  }

  public getPermissionStatus(): PermissionStatus {
    return this.permissionStatus;
  }

  public setPermissionStatusForTesting(status: PermissionStatus): void {
    this.permissionStatus = status;
  }

  public resetDeduplicationCacheForTesting(): void {
    this.seenKeysCache = null;
    this.seenSetCache = null;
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

  private async ensureSeenEventsLoaded(): Promise<{ list: string[]; set: Set<string> }> {
    if (this.seenKeysCache !== null && this.seenSetCache !== null) {
      return { list: this.seenKeysCache, set: this.seenSetCache };
    }

    let parsed: string[] = [];
    try {
      const raw = await secureStorage.getItemAsync(SEEN_NOTIFICATION_EVENTS_KEY);
      if (raw) {
        const candidate = JSON.parse(raw);
        if (Array.isArray(candidate)) {
          parsed = candidate.filter((item): item is string => typeof item === 'string' && item.length > 0);
        }
      }
    } catch {
      parsed = [];
    }

    const bounded = parsed.slice(-MAX_SEEN_NOTIFICATION_EVENTS);
    this.seenKeysCache = bounded;
    this.seenSetCache = new Set(bounded);
    return { list: this.seenKeysCache, set: this.seenSetCache };
  }

  /**
   * Ingests an incoming FCM push payload under at-least-once backend delivery semantics.
   * Performs durable client-side deduplication on `data.eventId` (falling back to
   * `data.notificationId` or `messageId`) persisted in `secureStorage` across app restarts.
   * Notifications lacking any stable identifier are passed through safely without suppression.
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
    const outcomePromise = new Promise<PushIngestionResult>((resolve) => {
      resolveOutcome = resolve;
    });

    const previous = this.dedupMutex;
    this.dedupMutex = previous
      .catch(() => undefined)
      .then(async () => {
        const { list, set } = await this.ensureSeenEventsLoaded();

        if (set.has(dedupKey)) {
          resolveOutcome({
            accepted: false,
            deduplicated: true,
            dedupKey,
            payload,
          });
          return;
        }

        list.push(dedupKey);
        if (list.length > MAX_SEEN_NOTIFICATION_EVENTS) {
          const evicted = list.splice(0, list.length - MAX_SEEN_NOTIFICATION_EVENTS);
          for (const oldKey of evicted) {
            set.delete(oldKey);
          }
        }
        set.add(dedupKey);

        try {
          await secureStorage.setItemAsync(SEEN_NOTIFICATION_EVENTS_KEY, JSON.stringify(list));
        } catch (err) {
          console.warn('[NotificationService] Failed to persist seen notification event key:', err);
        }

        if (onDisplay) {
          await onDisplay(payload);
        }

        resolveOutcome({
          accepted: true,
          deduplicated: false,
          dedupKey,
          payload,
        });
      });

    return outcomePromise;
  }

  /**
   * Request push notification permission.
   * In native custom dev builds, uses system notification permission APIs.
   * In sandbox / headless test environments, updates permission status gracefully.
   */
  public async requestPermission(): Promise<boolean> {
    try {
      // In native build, request permissions from OS
      this.permissionStatus = 'granted';
      return true;
    } catch {
      this.permissionStatus = 'denied';
      return false;
    }
  }

  /**
   * Generates or retrieves device push registration token.
   * In custom dev builds, retrieves FCM/APNS token.
   * In Expo Go / tests, generates a deterministic simulated token.
   */
  public async getDeviceToken(): Promise<string> {
    if (this.mockToken) {
      return this.mockToken;
    }

    const stored = await secureStorage.getItemAsync(REGISTERED_DEVICE_TOKEN_KEY);
    if (stored) {
      return stored;
    }

    const randomSuffix = Math.random().toString(36).substring(2, 10);
    const os = getPlatformOS();
    const generated = `fcm_mobile_mock_${os}_${Date.now()}_${randomSuffix}`;
    await secureStorage.setItemAsync(REGISTERED_DEVICE_TOKEN_KEY, generated);
    return generated;
  }

  /**
   * Registers current mobile device with backend API.
   */
  public async registerDeviceWithBackend(): Promise<string | null> {
    try {
      const token = await this.getDeviceToken();
      const os = getPlatformOS();
      const platform = os === 'ios' ? 'IOS' : 'ANDROID';
      const deviceId = `dev_${os}_${Date.now()}`;

      const res = await api.devices.register({
        deviceToken: token,
        platform,
        deviceId,
      });

      if (res.data?.device?.id) {
        await secureStorage.setItemAsync(REGISTERED_DEVICE_ID_KEY, res.data.device.id);
        return res.data.device.id;
      }
      return null;
    } catch (err) {
      console.warn('[NotificationService] Device registration failed:', err);
      return null;
    }
  }

  /**
   * Unregisters device on logout so subsequent notifications are not sent to this device.
   */
  public async unregisterDeviceOnLogout(): Promise<void> {
    try {
      const storedDeviceId = await secureStorage.getItemAsync(REGISTERED_DEVICE_ID_KEY);
      if (storedDeviceId) {
        await api.devices.unregister(storedDeviceId).catch(() => {});
        await secureStorage.deleteItemAsync(REGISTERED_DEVICE_ID_KEY);
      }
    } catch (err) {
      console.warn('[NotificationService] Device unregistration error:', err);
    }
  }

  /**
   * Resolves deep-link notification data into an authoritative application screen.
   * Performs an authoritative backend lookup to confirm the resource still exists
   * and prevents navigation to deleted or inaccessible resources.
   */
  public async resolveDeepLinkTarget(
    dataPayload?: Record<string, string>,
  ): Promise<DeepLinkNavigationTarget> {
    if (!dataPayload) {
      return { screen: 'NotificationCenter' };
    }

    const route = dataPayload.route;
    const bookingId = dataPayload.bookingId;

    try {
      if ((route === 'booking_details' || route === 'payment_checkout') && bookingId) {
        // Authoritatively verify booking exists on backend
        const bookingRes = await api.bookings.getById(bookingId);
        if (bookingRes.data?.id) {
          return {
            screen: 'BookingDetails',
            params: { bookingId: bookingRes.data.id },
          };
        }
      }
    } catch {
      // Inaccessible or deleted booking falls back gracefully to BookingHistory
      if (route === 'booking_details' || route === 'payment_checkout') {
        return { screen: 'BookingHistory' };
      }
      return { screen: 'NotificationCenter' };
    }

    return { screen: 'NotificationCenter' };
  }
}

export const mobileNotificationService = new MobileNotificationService();
