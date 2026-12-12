/**
 * Mobile Push Notifications, Device Registration & Deep-Link Resolution Suite (Day 26)
 */

import assert from 'node:assert/strict';
import test, { describe, beforeEach, afterEach } from 'node:test';
import { api } from '../services/api';
import { authService } from '../services/auth.service';
import {
  BackgroundPushError,
  IFirebaseMessagingInstance,
  INativeNotificationsModule,
  MobileNotificationService,
  mobileNotificationService,
  NativeExpoNotification,
  NativeExpoNotificationResponse,
  NativeRemoteMessage,
  resolveRuntimePlatformOS,
} from '../services/notification.service';
import {
  initializeMobileAppEntry,
  isMobileAppEntryBootstrapped,
  resetMobileAppEntryForTests,
} from '../bootstrap/pushEntry';
import { secureStorage } from '../services/secure-storage';
import { NOTIFICATION_TYPES } from '@kerala-tourism/constants';

describe('Mobile Push Notifications & Deep-Link Suite', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    secureStorage.resetForTesting();
    resetMobileAppEntryForTests();
    mobileNotificationService.resetLifecycleForTesting();
    mobileNotificationService.setPlatformForTesting('android');
    mobileNotificationService.resetDeduplicationCacheForTesting();
    mobileNotificationService.setMockToken(null);
    mobileNotificationService.setPermissionStatusForTesting('undetermined');
    authService.setSessionForTesting('valid_mobile_jwt', {
      id: 'acc_tourist_100',
      email: 'tourist100@example.com',
      accountType: 'TOURIST',
      status: 'ACTIVE',
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    resetMobileAppEntryForTests();
    mobileNotificationService.resetLifecycleForTesting();
    mobileNotificationService.setPlatformForTesting('android');
    mobileNotificationService.resetDeduplicationCacheForTesting();
    mobileNotificationService.setMockToken(null);
    secureStorage.resetForTesting();
  });

  test('1. Permission Lifecycle & State Changes', async () => {
    assert.equal(mobileNotificationService.getPermissionStatus(), 'undetermined');

    const granted = await mobileNotificationService.requestPermission();
    assert.equal(granted, true);
    assert.equal(mobileNotificationService.getPermissionStatus(), 'granted');

    mobileNotificationService.setPermissionStatusForTesting('denied');
    assert.equal(mobileNotificationService.getPermissionStatus(), 'denied');
  });

  test('2. Token Generation, Caching & Override', async () => {
    const token1 = await mobileNotificationService.getDeviceToken();
    assert.ok(token1);
    assert.ok(token1.startsWith('fcm_mobile_mock_'));

    // Second call should return identical cached token from secureStorage
    const token2 = await mobileNotificationService.getDeviceToken();
    assert.equal(token2, token1);

    // Explicit override via mock
    mobileNotificationService.setMockToken('fcm_custom_mock_token_override');
    const token3 = await mobileNotificationService.getDeviceToken();
    assert.equal(token3, 'fcm_custom_mock_token_override');
  });

  test('3. Device Registration & Unregistration API Integration', async () => {
    let registeredPayload: any = null;
    let unregisteredDeviceId: string | null = null;

    global.fetch = async (url: any, init: any) => {
      const urlStr = String(url);

      if (urlStr.endsWith('/api/v1/tourist/devices') && init?.method === 'POST') {
        registeredPayload = JSON.parse(init.body);
        return {
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            data: {
              device: {
                id: 'dev_rec_123',
                maskedToken: 'fcm_mo...abcd',
                platform: registeredPayload.platform,
                deviceId: registeredPayload.deviceId,
                isActive: true,
                registeredAt: new Date().toISOString(),
                lastSeenAt: new Date().toISOString(),
              },
            },
          }),
        } as any;
      }

      if (urlStr.includes('/api/v1/tourist/devices/dev_rec_123') && init?.method === 'DELETE') {
        unregisteredDeviceId = 'dev_rec_123';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { success: true, message: 'Device unregistered successfully' },
          }),
        } as any;
      }

      throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
    };

    // 1. Register device
    const deviceId = await mobileNotificationService.registerDeviceWithBackend();
    assert.equal(deviceId, 'dev_rec_123');
    assert.ok(registeredPayload);
    assert.ok(registeredPayload.deviceToken.length > 10);
    assert.equal(registeredPayload.platform, 'ANDROID');

    // Verify device ID stored in secure storage
    const storedId = await secureStorage.getItemAsync('kt_mobile_registered_device_id');
    assert.equal(storedId, 'dev_rec_123');

    // 2. Unregister device
    await mobileNotificationService.unregisterDeviceOnLogout();
    assert.equal(unregisteredDeviceId, 'dev_rec_123');

    // Verify device ID deleted from secure storage
    const remainingId = await secureStorage.getItemAsync('kt_mobile_registered_device_id');
    assert.equal(remainingId, null);
  });

  test('4. Notification Tray & Actions Client (list, unread-count, read, delete)', async () => {
    let markReadId: string | null = null;
    let deleteId: string | null = null;
    let readAllCalled = false;

    global.fetch = async (url: any, init: any) => {
      const urlStr = String(url);

      if (urlStr.includes('/api/v1/tourist/notifications?page=1&limit=10') && (!init || init.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              items: [
                {
                  id: 'notif_1',
                  recipientAccountId: 'acc_tourist_100',
                  notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
                  title: 'Booking Confirmed!',
                  body: 'Stay at Wayanad Resort confirmed.',
                  isRead: false,
                  deliveryStatus: 'DELIVERED',
                  createdAt: new Date().toISOString(),
                },
              ],
              pagination: { page: 1, limit: 10, total: 1, totalPages: 1 },
            },
          }),
        } as any;
      }

      if (urlStr.endsWith('/api/v1/tourist/notifications/unread-count')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { unreadCount: 1 },
          }),
        } as any;
      }

      if (urlStr.includes('/api/v1/tourist/notifications/notif_1/read') && init?.method === 'PATCH') {
        markReadId = 'notif_1';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { id: 'notif_1', isRead: true },
          }),
        } as any;
      }

      if (urlStr.endsWith('/api/v1/tourist/notifications/read-all') && init?.method === 'PATCH') {
        readAllCalled = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { modifiedCount: 1 },
          }),
        } as any;
      }

      if (urlStr.includes('/api/v1/tourist/notifications/notif_1') && init?.method === 'DELETE') {
        deleteId = 'notif_1';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { deleted: true },
          }),
        } as any;
      }

      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    const listRes = await api.notifications.list({ page: 1, limit: 10 });
    assert.equal(listRes.data.items.length, 1);
    assert.equal(listRes.data.items[0].title, 'Booking Confirmed!');

    const countRes = await api.notifications.getUnreadCount();
    assert.equal(countRes.data.unreadCount, 1);

    await api.notifications.markAsRead('notif_1');
    assert.equal(markReadId, 'notif_1');

    await api.notifications.markAllAsRead();
    assert.equal(readAllCalled, true);

    await api.notifications.delete('notif_1');
    assert.equal(deleteId, 'notif_1');
  });

  test('5. Notification Preferences Client (get & update)', async () => {
    let updatedPrefs: any = null;

    global.fetch = async (url: any, init: any) => {
      const urlStr = String(url);

      if (urlStr.endsWith('/api/v1/tourist/notifications/preferences')) {
        if (!init || init.method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                preferences: {
                  bookingUpdates: true,
                  paymentUpdates: true,
                  socialUpdates: true,
                },
              },
            }),
          } as any;
        }

        if (init.method === 'PATCH') {
          updatedPrefs = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                preferences: {
                  bookingUpdates: false,
                  paymentUpdates: true,
                  socialUpdates: false,
                },
              },
            }),
          } as any;
        }
      }

      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    const current = await api.notifications.getPreferences();
    assert.equal(current.data.preferences.bookingUpdates, true);

    const updated = await api.notifications.updatePreferences({
      bookingUpdates: false,
      socialUpdates: false,
    });
    assert.equal(updated.data.preferences.bookingUpdates, false);
    assert.equal(updated.data.preferences.socialUpdates, false);
    assert.equal(updatedPrefs.bookingUpdates, false);
    assert.equal(updatedPrefs.socialUpdates, false);
  });

  test('6. Authoritative Deep-Link Resolution (Valid vs Invalid Resources)', async () => {
    global.fetch = async (url: any) => {
      const urlStr = String(url);

      if (urlStr.includes('/api/v1/tourist/bookings/bk_valid_123')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 'bk_valid_123',
              bookingReference: 'BK-12345678',
              status: 'CONFIRMED',
            },
          }),
        } as any;
      }

      if (urlStr.includes('/api/v1/tourist/bookings/bk_invalid_404')) {
        return {
          ok: false,
          status: 404,
          json: async () => ({
            success: false,
            error: { code: 'RESOURCE_NOT_FOUND', message: 'Booking not found' },
          }),
        } as any;
      }

      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    // 1. Valid booking notification deep-links to BookingDetails
    const target1 = await mobileNotificationService.resolveDeepLinkTarget({
      route: 'booking_details',
      bookingId: 'bk_valid_123',
    });
    assert.equal(target1.screen, 'BookingDetails');
    assert.equal(target1.params?.bookingId, 'bk_valid_123');

    // 2. Deleted or missing booking safely falls back to BookingHistory list
    const target2 = await mobileNotificationService.resolveDeepLinkTarget({
      route: 'booking_details',
      bookingId: 'bk_invalid_404',
    });
    assert.equal(target2.screen, 'BookingHistory');

    // 3. Unknown or unmapped route safely falls back to NotificationCenter
    const target3 = await mobileNotificationService.resolveDeepLinkTarget({
      route: 'unknown_feed',
    });
    assert.equal(target3.screen, 'NotificationCenter');

    // 4. Corrupted or unknown notification falls back to NotificationCenter
    const target4 = await mobileNotificationService.resolveDeepLinkTarget(undefined);
    assert.equal(target4.screen, 'NotificationCenter');
  });

  test('7. Client-side eventId deduplication suppresses duplicate deliveries while preserving distinct events', async () => {
    const displayed: string[] = [];

    const first = await mobileNotificationService.ingestIncomingNotification(
      {
        title: 'Refund Processed',
        body: '₹5000.00 refunded',
        data: { eventId: 'evt_rfnd_proc_001', notificationId: 'notif_001' },
      },
      (p) => {
        displayed.push(`${p.title}:${p.data?.eventId}`);
      },
    );
    assert.equal(first.accepted, true);
    assert.equal(first.deduplicated, false);

    // Duplicate retry delivery with identical eventId -> suppressed cleanly
    const dup = await mobileNotificationService.ingestIncomingNotification(
      {
        title: 'Refund Processed',
        body: '₹5000.00 refunded',
        data: { eventId: 'evt_rfnd_proc_001', notificationId: 'notif_001' },
      },
      (p) => {
        displayed.push(`${p.title}:${p.data?.eventId}`);
      },
    );
    assert.equal(dup.accepted, false);
    assert.equal(dup.deduplicated, true);

    // Distinct eventId -> accepted and displayed
    const second = await mobileNotificationService.ingestIncomingNotification(
      {
        title: 'Partial Refund Processed',
        body: '₹2000.00 refunded',
        data: { eventId: 'evt_rfnd_proc_002', notificationId: 'notif_002' },
      },
      (p) => {
        displayed.push(`${p.title}:${p.data?.eventId}`);
      },
    );
    assert.equal(second.accepted, true);
    assert.equal(second.deduplicated, false);

    assert.deepEqual(displayed, [
      'Refund Processed:evt_rfnd_proc_001',
      'Partial Refund Processed:evt_rfnd_proc_002',
    ]);
  });

  test('8. Durable deduplication persists across simulated app restart via secureStorage', async () => {
    const displayedBeforeRestart: string[] = [];
    const displayedAfterRestart: string[] = [];

    const svcBeforeRestart = new MobileNotificationService();
    const res1 = await svcBeforeRestart.ingestIncomingNotification(
      {
        title: 'Refund Processed',
        body: '₹5000.00 refunded',
        data: { eventId: 'evt_restart_persist_99' },
      },
      (p) => {
        displayedBeforeRestart.push(p.data?.eventId || '');
      },
    );
    assert.equal(res1.accepted, true);
    assert.equal(displayedBeforeRestart.length, 1);

    // Simulate cold app restart: instantiate a brand-new MobileNotificationService with empty in-memory cache
    const svcAfterRestart = new MobileNotificationService();
    const resDupAfterRestart = await svcAfterRestart.ingestIncomingNotification(
      {
        title: 'Refund Processed',
        body: '₹5000.00 refunded',
        data: { eventId: 'evt_restart_persist_99' },
      },
      (p) => {
        displayedAfterRestart.push(p.data?.eventId || '');
      },
    );
    assert.equal(resDupAfterRestart.accepted, false);
    assert.equal(resDupAfterRestart.deduplicated, true);
    assert.equal(displayedAfterRestart.length, 0);

    // Distinct event after restart still displays normally
    const resNewAfterRestart = await svcAfterRestart.ingestIncomingNotification(
      {
        title: 'Booking Confirmed',
        body: 'Enjoy your trip',
        data: { eventId: 'evt_restart_new_100' },
      },
      (p) => {
        displayedAfterRestart.push(p.data?.eventId || '');
      },
    );
    assert.equal(resNewAfterRestart.accepted, true);
    assert.deepEqual(displayedAfterRestart, ['evt_restart_new_100']);
  });

  test('9. Unkeyed notifications (missing eventId / notificationId / messageId) are passed through safely without false suppression', async () => {
    let displayCount = 0;

    const r1 = await mobileNotificationService.ingestIncomingNotification(
      { title: 'General Alert 1', body: 'Message 1' },
      () => {
        displayCount++;
      },
    );
    const r2 = await mobileNotificationService.ingestIncomingNotification(
      { title: 'General Alert 2', body: 'Message 2', data: { route: 'explore' } },
      () => {
        displayCount++;
      },
    );

    assert.equal(r1.accepted, true);
    assert.equal(r1.deduplicated, false);
    assert.equal(r1.dedupKey, null);
    assert.equal(r2.accepted, true);
    assert.equal(r2.deduplicated, false);
    assert.equal(r2.dedupKey, null);
    assert.equal(displayCount, 2);
  });

  test('10. Native FCM token acquisition, permission denial, unavailable native fail-closed in production, token refresh, and logout cleanup', async () => {
    let channelConfigured: string | null = null;
    let currentNativeToken = 'fcm_live_native_token_9876543210';
    const tokenRefreshHolder: { cb: ((t: { type: string; data: string }) => void) | null } = {
      cb: null,
    };
    const registeredTokens: string[] = [];
    let unregisteredDeviceId: string | null = null;

    const mockNative: INativeNotificationsModule = {
      getPermissionsAsync: async () => ({ status: 'undetermined', granted: false }),
      requestPermissionsAsync: async () => ({ status: 'granted', granted: true }),
      setNotificationChannelAsync: async (channelId) => {
        channelConfigured = channelId;
      },
      getDevicePushTokenAsync: async () => ({
        type: 'android',
        data: currentNativeToken,
      }),
      addPushTokenListener: (cb) => {
        tokenRefreshHolder.cb = cb as (t: { type: string; data: string }) => void;
        return {
          remove: () => {
            tokenRefreshHolder.cb = null;
          },
        };
      },
    };

    mobileNotificationService.setNativeModuleForTesting(mockNative);
    mobileNotificationService.setProductionModeForTesting(true);

    // Production prohibits mock token overrides
    assert.throws(
      () => mobileNotificationService.setMockToken('fcm_mobile_mock_bad'),
      /prohibited in production/,
    );

    const granted = await mobileNotificationService.requestPermission();
    assert.equal(granted, true);
    assert.equal(channelConfigured, 'kerala_tourism_alerts');

    global.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/tourist/devices') && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        registeredTokens.push(body.deviceToken);
        return {
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            data: { device: { id: 'dev_native_001', platform: body.platform } },
          }),
        } as any;
      }
      if (urlStr.includes('/api/v1/tourist/devices/dev_native_001') && init?.method === 'DELETE') {
        unregisteredDeviceId = 'dev_native_001';
        return { ok: true, status: 200, json: async () => ({ success: true }) } as any;
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    // Registers actual native FCM token
    const devId = await mobileNotificationService.registerDeviceWithBackend();
    assert.equal(devId, 'dev_native_001');
    assert.deepEqual(registeredTokens, ['fcm_live_native_token_9876543210']);

    // Token refresh listener updates stored token and re-registers with backend
    const detach = mobileNotificationService.attachPushLifecycle({});
    assert.ok(tokenRefreshHolder.cb);
    currentNativeToken = 'fcm_live_native_token_rotated_112233';
    tokenRefreshHolder.cb({ type: 'android', data: currentNativeToken });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(registeredTokens, [
      'fcm_live_native_token_9876543210',
      'fcm_live_native_token_rotated_112233',
    ]);
    assert.equal(
      await secureStorage.getItemAsync('kt_mobile_registered_device_token'),
      'fcm_live_native_token_rotated_112233',
    );
    detach();

    // Rejects ExpoPushToken format in native FCM path
    mobileNotificationService.setNativeModuleForTesting({
      ...mockNative,
      getPermissionsAsync: async () => ({ status: 'granted', granted: true }),
      getDevicePushTokenAsync: async () => ({ type: 'expo', data: 'ExponentPushToken[abc123]' }),
    });
    assert.equal(await mobileNotificationService.getDeviceToken(), null);
    assert.equal(mobileNotificationService.getLastTokenError(), 'INVALID_NATIVE_PUSH_TOKEN');

    // Unavailable native module in production fails closed without generating mock tokens
    mobileNotificationService.setNativeModuleForTesting(null);
    assert.equal(await mobileNotificationService.getDeviceToken(), null);
    assert.equal(mobileNotificationService.getLastTokenError(), 'NATIVE_PUSH_UNAVAILABLE');
    assert.equal(await mobileNotificationService.registerDeviceWithBackend(), null);

    // Permission denial blocks token acquisition & registration
    mobileNotificationService.setNativeModuleForTesting({
      getPermissionsAsync: async () => ({ status: 'denied', granted: false }),
      requestPermissionsAsync: async () => ({ status: 'denied', granted: false }),
      getDevicePushTokenAsync: async () => ({ type: 'android', data: 'should_not_be_used' }),
    });
    assert.equal(await mobileNotificationService.requestPermission(), false);
    assert.equal(mobileNotificationService.getPermissionStatus(), 'denied');
    assert.equal(await mobileNotificationService.getDeviceToken(), null);

    // Logout unregisters backend device and wipes both deviceId and deviceToken keys
    await authService.logout();
    assert.equal(unregisteredDeviceId, 'dev_native_001');
    assert.equal(await secureStorage.getItemAsync('kt_mobile_registered_device_id'), null);
    assert.equal(await secureStorage.getItemAsync('kt_mobile_registered_device_token'), null);
  });

  test('11. Real app lifecycle listeners: foreground receipt, tap response, cold-start, duplicate mount guard, and clean removal', async () => {
    let receivedListenerCount = 0;
    let responseListenerCount = 0;
    let removedCount = 0;
    let fgListener: ((n: NativeExpoNotification) => void) | null = null;
    let respListener: ((r: NativeExpoNotificationResponse) => void) | null = null;

    const coldStartResponse: NativeExpoNotificationResponse = {
      actionIdentifier: 'DEFAULT',
      notification: {
        date: 1000,
        request: {
          identifier: 'req_cold_1',
          content: {
            title: 'Refund Initiated',
            body: 'Cold-start tap',
            data: { eventId: 'evt_cold_start_01', route: 'booking_details', bookingId: 'bk_cold_1' },
          },
        },
      },
    };

    mobileNotificationService.setNativeModuleForTesting({
      setNotificationHandler: () => {},
      addNotificationReceivedListener: (cb) => {
        receivedListenerCount++;
        fgListener = cb;
        return {
          remove: () => {
            removedCount++;
            fgListener = null;
          },
        };
      },
      addNotificationResponseReceivedListener: (cb) => {
        responseListenerCount++;
        respListener = cb;
        return {
          remove: () => {
            removedCount++;
            respListener = null;
          },
        };
      },
      addPushTokenListener: () => ({
        remove: () => {
          removedCount++;
        },
      }),
      getLastNotificationResponseAsync: async () => coldStartResponse,
    });

    const fgPayloads: string[] = [];
    const tappedContexts: Array<{ eventId?: string; isColdStart: boolean }> = [];

    const detach1 = mobileNotificationService.attachPushLifecycle({
      onForegroundNotification: (p) => {
        fgPayloads.push(p.data?.eventId || '');
      },
      onNotificationResponse: (p, ctx) => {
        tappedContexts.push({ eventId: p.data?.eventId, isColdStart: ctx.isColdStart });
      },
    });

    // Re-attaching while mounted (e.g., component rerender) must NOT register duplicate OS listeners
    const detach2 = mobileNotificationService.attachPushLifecycle({
      onForegroundNotification: (p) => {
        fgPayloads.push(p.data?.eventId || '');
      },
      onNotificationResponse: (p, ctx) => {
        tappedContexts.push({ eventId: p.data?.eventId, isColdStart: ctx.isColdStart });
      },
    });

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(receivedListenerCount, 1);
    assert.equal(responseListenerCount, 1);
    assert.equal(mobileNotificationService.getActiveListenerCount(), 3);
    assert.deepEqual(tappedContexts, [{ eventId: 'evt_cold_start_01', isColdStart: true }]);
    assert.deepEqual(fgPayloads, ['evt_cold_start_01']);

    // Duplicate foreground receipt for cold-start eventId is deduplicated cleanly
    fgListener!({
      request: {
        identifier: 'req_fg_dup_cold',
        content: { title: 'Dup', body: 'Dup', data: { eventId: 'evt_cold_start_01' } },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fgPayloads, ['evt_cold_start_01']);

    // New foreground receipt followed by user tap: receipt triggers ingest ONCE, tap STILL navigates
    fgListener!({
      request: {
        identifier: 'req_fg_live_2',
        content: {
          title: 'Refund Processed',
          body: 'Live fg',
          data: { eventId: 'evt_fg_live_02', bookingId: 'bk_2' },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fgPayloads, ['evt_cold_start_01', 'evt_fg_live_02']);

    respListener!({
      actionIdentifier: 'DEFAULT',
      notification: {
        request: {
          identifier: 'req_fg_live_2',
          content: {
            title: 'Refund Processed',
            body: 'Live fg',
            data: { eventId: 'evt_fg_live_02', bookingId: 'bk_2' },
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    // Foreground display stayed deduplicated at 1 call per event, while tap navigation still fired once
    assert.deepEqual(fgPayloads, ['evt_cold_start_01', 'evt_fg_live_02']);
    assert.equal(tappedContexts.length, 2);
    assert.deepEqual(tappedContexts[1], { eventId: 'evt_fg_live_02', isColdStart: false });

    // Cleanup removes all listeners cleanly; re-attaching does not replay handled cold-start response
    detach1();
    assert.equal(removedCount, 3);
    assert.equal(mobileNotificationService.isLifecycleAttached(), false);
    assert.equal(mobileNotificationService.getActiveListenerCount(), 0);

    const detach3 = mobileNotificationService.attachPushLifecycle({
      onForegroundNotification: (p) => {
        fgPayloads.push(p.data?.eventId || '');
      },
      onNotificationResponse: (p, ctx) => {
        tappedContexts.push({ eventId: p.data?.eventId || '', isColdStart: ctx.isColdStart });
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(tappedContexts.length, 2);
    detach2();
    detach3();
  });

  test('12. Deduplication failure semantics: display failure allows retry, concurrent duplicates run once, and storage errors fail safely', async () => {
    const svc = new MobileNotificationService();

    // 1. Display failure MUST NOT mark event as seen; subsequent retry succeeds
    let attempts = 0;
    await assert.rejects(
      () =>
        svc.ingestIncomingNotification(
          { title: 'Refund', body: 'Body', data: { eventId: 'evt_fail_retry_1' } },
          async () => {
            attempts++;
            throw new Error('UI_DISPLAY_CRASHED');
          },
        ),
      /UI_DISPLAY_CRASHED/,
    );
    assert.equal(attempts, 1);

    const retried = await svc.ingestIncomingNotification(
      { title: 'Refund', body: 'Body', data: { eventId: 'evt_fail_retry_1' } },
      async () => {
        attempts++;
      },
    );
    assert.equal(retried.accepted, true);
    assert.equal(retried.deduplicated, false);
    assert.equal(attempts, 2);

    // 2. Concurrent duplicate deliveries only invoke onDisplay once
    let concurrentDisplayCount = 0;
    const [c1, c2] = await Promise.all([
      svc.ingestIncomingNotification(
        { title: 'Concurrent', body: 'B', data: { eventId: 'evt_concurrent_12' } },
        async () => {
          await new Promise((r) => setTimeout(r, 20));
          concurrentDisplayCount++;
        },
      ),
      svc.ingestIncomingNotification(
        { title: 'Concurrent', body: 'B', data: { eventId: 'evt_concurrent_12' } },
        async () => {
          concurrentDisplayCount++;
        },
      ),
    ]);
    assert.equal(concurrentDisplayCount, 1);
    assert.equal(Number(c1.accepted) + Number(c2.accepted), 1);

    // 3. Secure-storage READ failure does not overwrite persisted disk keys; recovers cleanly
    await secureStorage.setItemAsync(
      'kt_mobile_seen_notification_events',
      JSON.stringify(['evt:persisted_before_read_err']),
    );
    const svcReadFail = new MobileNotificationService();
    const origGet = secureStorage.getItemAsync.bind(secureStorage);
    const origSet = secureStorage.setItemAsync.bind(secureStorage);

    let failReads = true;
    (secureStorage as any).getItemAsync = async (k: string) => {
      if (failReads) {
        throw new Error('KEYSTORE_READ_LOCKED');
      }
      return origGet(k);
    };

    try {
      let readFailDisplays = 0;
      const rReadFail1 = await svcReadFail.ingestIncomingNotification(
        { title: 'T', body: 'B', data: { eventId: 'evt_during_read_err' } },
        () => {
          readFailDisplays++;
        },
      );
      assert.equal(rReadFail1.accepted, true);
      // Volatile fallback suppresses immediate duplicate in same session
      const rReadFailDup = await svcReadFail.ingestIncomingNotification(
        { title: 'T', body: 'B', data: { eventId: 'evt_during_read_err' } },
        () => {
          readFailDisplays++;
        },
      );
      assert.equal(rReadFailDup.accepted, false);
      assert.equal(rReadFailDup.deduplicated, true);
      assert.equal(readFailDisplays, 1);

      // Restore reads: original persisted key was NEVER overwritten and still suppresses duplicates
      failReads = false;
      const rOldDisk = await svcReadFail.ingestIncomingNotification(
        { title: 'Old', body: 'Old', data: { eventId: 'persisted_before_read_err' } },
        () => {
          readFailDisplays++;
        },
      );
      assert.equal(rOldDisk.accepted, false);
      assert.equal(rOldDisk.deduplicated, true);
      assert.equal(readFailDisplays, 1);
    } finally {
      (secureStorage as any).getItemAsync = origGet;
    }

    // 4. Secure-storage WRITE failure keeps bounded in-memory dedup active for session
    const svcWriteFail = new MobileNotificationService();
    (secureStorage as any).setItemAsync = async () => {
      throw new Error('KEYSTORE_WRITE_FULL');
    };
    try {
      let writeFailDisplays = 0;
      const w1 = await svcWriteFail.ingestIncomingNotification(
        { title: 'W', body: 'B', data: { eventId: 'evt_write_err_1' } },
        () => {
          writeFailDisplays++;
        },
      );
      const w2 = await svcWriteFail.ingestIncomingNotification(
        { title: 'W', body: 'B', data: { eventId: 'evt_write_err_1' } },
        () => {
          writeFailDisplays++;
        },
      );
      assert.equal(w1.accepted, true);
      assert.equal(w2.deduplicated, true);
      assert.equal(writeFailDisplays, 1);
    } finally {
      (secureStorage as any).setItemAsync = origSet;
    }
  });

  test('13. Platform token lifecycle: iOS FCM via RNFB, raw APNs rejection, missing Firebase config, unsupported platform fail-closed, app-restart re-registration, and logout', async () => {
    const registrations: Array<{ deviceToken: string; platform: string }> = [];
    const unregisteredIds: string[] = [];

    global.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/tourist/devices') && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        registrations.push({ deviceToken: body.deviceToken, platform: body.platform });
        return {
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            data: { device: { id: `dev_${body.platform.toLowerCase()}_1`, platform: body.platform } },
          }),
        } as any;
      }
      if (urlStr.includes('/api/v1/tourist/devices/') && init?.method === 'DELETE') {
        unregisteredIds.push(urlStr.split('/').pop() || '');
        return { ok: true, status: 200, json: async () => ({ success: true }) } as any;
      }
      if (urlStr.includes('/api/v1/auth/refresh')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              accessToken: 'refreshed_jwt_after_restart',
              refreshToken: 'rotated_refresh_after_restart',
            },
          }),
        } as any;
      }
      if (urlStr.includes('/api/v1/auth/logout')) {
        return { ok: true, status: 200, json: async () => ({ success: true }) } as any;
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    // 1. iOS with @react-native-firebase/messaging acquires genuine FCM token (not APNs hex)
    let iosRemoteRegistered = false;
    const iosRefreshHolder: { cb: ((tok: string) => void) | null } = { cb: null };
    const iosFcmInstance: IFirebaseMessagingInstance = {
      isDeviceRegisteredForRemoteMessages: false,
      requestPermission: async () => 1, // AUTHORIZED
      hasPermission: async () => 1,
      registerDeviceForRemoteMessages: async () => {
        iosRemoteRegistered = true;
        iosFcmInstance.isDeviceRegisteredForRemoteMessages = true;
      },
      getToken: async () => 'dK9x_ios_fcm_token:APA91b_ios_authentic_fcm_tok_001',
      onTokenRefresh: (cb) => {
        iosRefreshHolder.cb = cb;
        return () => {
          iosRefreshHolder.cb = null;
        };
      },
    };

    mobileNotificationService.setPlatformForTesting('ios');
    mobileNotificationService.setProductionModeForTesting(true);
    mobileNotificationService.setFirebaseMessagingForTesting(() => iosFcmInstance);

    const iosPerm = await mobileNotificationService.requestPermission();
    assert.equal(iosPerm, true);
    assert.equal(iosRemoteRegistered, true);

    const iosToken = await mobileNotificationService.getDeviceToken();
    assert.equal(iosToken, 'dK9x_ios_fcm_token:APA91b_ios_authentic_fcm_tok_001');

    const iosDeviceId = await mobileNotificationService.registerDeviceWithBackend();
    assert.equal(iosDeviceId, 'dev_ios_1');
    assert.deepEqual(registrations[0], {
      deviceToken: 'dK9x_ios_fcm_token:APA91b_ios_authentic_fcm_tok_001',
      platform: 'IOS',
    });

    // iOS token rotation triggers re-registration
    const detachIos = mobileNotificationService.attachPushLifecycle({});
    assert.ok(iosRefreshHolder.cb);
    iosRefreshHolder.cb('dK9x_ios_fcm_token:APA91b_ios_rotated_fcm_tok_002');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(registrations[1], {
      deviceToken: 'dK9x_ios_fcm_token:APA91b_ios_rotated_fcm_tok_002',
      platform: 'IOS',
    });
    detachIos();

    // 2. iOS WITHOUT RNFB but WITH expo-notifications returning raw 64-hex APNs token MUST FAIL CLOSED
    const rawApnsHex = 'a'.repeat(64);
    mobileNotificationService.setFirebaseMessagingForTesting(null);
    mobileNotificationService.setNativeModuleForTesting({
      getPermissionsAsync: async () => ({ status: 'granted', granted: true }),
      getDevicePushTokenAsync: async () => ({ type: 'ios', data: rawApnsHex }),
    });
    assert.equal(await mobileNotificationService.getDeviceToken(), null);
    assert.equal(mobileNotificationService.getLastTokenError(), 'IOS_RAW_APNS_TOKEN_REJECTED');
    assert.equal(await mobileNotificationService.registerDeviceWithBackend(), null);
    assert.equal(registrations.length, 2, 'Raw APNs token must NEVER be sent to backend');

    // Also direct override of raw APNs or Expo token rejected cleanly
    assert.equal(await mobileNotificationService.registerDeviceWithBackend(rawApnsHex), null);
    assert.equal(
      await mobileNotificationService.registerDeviceWithBackend('ExponentPushToken[abc123def456]'),
      null,
    );

    // 3. Missing Firebase native configuration fails closed with FIREBASE_NATIVE_CONFIG_MISSING
    mobileNotificationService.setNativeModuleForTesting(null);
    mobileNotificationService.setFirebaseMessagingForTesting(() => {
      throw new Error("No Firebase App '[DEFAULT]' has been created - call firebase.initializeApp()");
    });
    assert.equal(await mobileNotificationService.getDeviceToken(), null);
    assert.equal(mobileNotificationService.getLastTokenError(), 'FIREBASE_NATIVE_CONFIG_MISSING');

    // 4. Unsupported platform (web) fails closed
    mobileNotificationService.setPlatformForTesting('web');
    assert.equal(await mobileNotificationService.requestPermission(), false);
    assert.equal(await mobileNotificationService.getDeviceToken(), null);
    assert.equal(mobileNotificationService.getLastTokenError(), 'UNSUPPORTED_PUSH_PLATFORM');

    // 5. Cold-start app restart session restoration re-registers Android RNFB FCM token & logout cleans up
    mobileNotificationService.setPlatformForTesting('android');
    mobileNotificationService.setPermissionStatusForTesting('granted');
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      hasPermission: async () => 1,
      getToken: async () => 'fcm_android_restart_token:APA91b_android_fcm_003',
    }));
    await secureStorage.setItemAsync('kt_mobile_refresh_token', 'persisted_refresh_tok');
    await secureStorage.setItemAsync(
      'kt_mobile_account_data',
      JSON.stringify({ id: 'acc_restart', email: 'r@example.com', accountType: 'TOURIST', status: 'ACTIVE' }),
    );

    const initialized = await authService.initialize();
    assert.equal(initialized, true);
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(registrations[2], {
      deviceToken: 'fcm_android_restart_token:APA91b_android_fcm_003',
      platform: 'ANDROID',
    });

    await authService.logout();
    assert.ok(unregisteredIds.includes('dev_android_1'));
    assert.equal(await secureStorage.getItemAsync('kt_mobile_registered_device_token'), null);
    assert.equal(await secureStorage.getItemAsync('kt_mobile_registered_device_id'), null);
  });

  test('14. Dual-SDK notification lifecycle: RNFB foreground, background handler, tap, cold-start getInitialNotification, auth deferral, refund deep-link, and deduplication', async () => {
    const fgEvents: string[] = [];
    const bgEvents: string[] = [];
    const navCalls: Array<{ screen: string; bookingId?: string }> = [];

    const onMessageHolder: { cb: ((m: NativeRemoteMessage) => void) | null } = { cb: null };
    const onOpenedHolder: { cb: ((m: NativeRemoteMessage) => void) | null } = { cb: null };
    const bgHandlerHolder: { cb: ((m: NativeRemoteMessage) => Promise<void>) | null } = { cb: null };
    const expoFgHolder: { cb: ((n: NativeExpoNotification) => void) | null } = { cb: null };
    const expoRespHolder: { cb: ((r: NativeExpoNotificationResponse) => void) | null } = { cb: null };

    let unsubscribeCount = 0;

    mobileNotificationService.setPlatformForTesting('ios');
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      onMessage: (cb) => {
        onMessageHolder.cb = cb;
        return () => {
          unsubscribeCount++;
          onMessageHolder.cb = null;
        };
      },
      onNotificationOpenedApp: (cb) => {
        onOpenedHolder.cb = cb;
        return () => {
          unsubscribeCount++;
          onOpenedHolder.cb = null;
        };
      },
      onTokenRefresh: () => () => {
        unsubscribeCount++;
      },
      getInitialNotification: async () => ({
        messageId: 'fcm_msg_cold_refund_1',
        notification: { title: 'Refund Processed', body: '₹5000.00 refunded' },
        data: {
          eventId: 'evt_refund_cold_14',
          notificationId: 'notif_refund_14',
          notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
          route: 'booking_details',
          bookingId: 'bk_refund_900',
        },
      }),
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb;
      },
    }));

    mobileNotificationService.setNativeModuleForTesting({
      setNotificationHandler: () => {},
      addNotificationReceivedListener: (cb) => {
        expoFgHolder.cb = cb;
        return {
          remove: () => {
            unsubscribeCount++;
            expoFgHolder.cb = null;
          },
        };
      },
      addNotificationResponseReceivedListener: (cb) => {
        expoRespHolder.cb = cb;
        return {
          remove: () => {
            unsubscribeCount++;
            expoRespHolder.cb = null;
          },
        };
      },
      addPushTokenListener: () => ({
        remove: () => {
          unsubscribeCount++;
        },
      }),
      getLastNotificationResponseAsync: async () => null,
    });

    global.fetch = async (url: any) => {
      if (String(url).includes('/api/v1/tourist/bookings/bk_refund_900')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { id: 'bk_refund_900', status: 'CANCELLED' },
          }),
        } as any;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    // Simulate AuthProvider initializing concurrently on cold start before deep-link resolution
    let authReady = false;
    const deferredTaps: Array<Record<string, string | undefined> | undefined> = [];

    // Register background handler outside React component lifecycle via app entry bootstrap
    assert.equal(Boolean(bgHandlerHolder.cb), false);
    const entryBoot = initializeMobileAppEntry({
      registerRootComponent: () => {},
      appComponent: () => null,
    });
    assert.equal(entryBoot.backgroundHandlerRegistered, true);
    assert.ok(bgHandlerHolder.cb);

    const detach = mobileNotificationService.attachPushLifecycle({
      onForegroundNotification: (p) => {
        fgEvents.push(p.data?.eventId || p.messageId || '');
      },
      onBackgroundNotification: (p) => {
        bgEvents.push(p.data?.eventId || p.messageId || '');
      },
      onNotificationResponse: async (p) => {
        if (!authReady) {
          deferredTaps.push(p.data);
          return;
        }
        const target = await mobileNotificationService.resolveDeepLinkTarget(p.data);
        navCalls.push({ screen: target.screen, bookingId: target.params?.bookingId });
      },
    });

    await new Promise((r) => setTimeout(r, 25));
    // Cold-start notification ingested once, navigation deferred until auth finishes
    assert.deepEqual(fgEvents, ['evt_refund_cold_14']);
    assert.equal(deferredTaps.length, 1);
    assert.equal(navCalls.length, 0);

    // Flush deferred cold-start tap after AuthProvider finishes restoring session
    authReady = true;
    const coldTarget = await mobileNotificationService.resolveDeepLinkTarget(deferredTaps[0]);
    navCalls.push({ screen: coldTarget.screen, bookingId: coldTarget.params?.bookingId });
    assert.deepEqual(navCalls[0], { screen: 'BookingDetails', bookingId: 'bk_refund_900' });

    // Dual-SDK foreground receipt (RNFB onMessage + Expo listener with same eventId) runs ONCE
    assert.ok(onMessageHolder.cb);
    assert.ok(expoFgHolder.cb);
    onMessageHolder.cb({
      messageId: 'fcm_msg_fg_dup_1',
      notification: { title: 'Partial Refund', body: '₹1500.00 refunded' },
      data: { eventId: 'evt_dual_fg_14', bookingId: 'bk_refund_900', route: 'booking_details' },
    });
    expoFgHolder.cb({
      request: {
        identifier: 'expo_wrapper_uuid_1',
        content: {
          title: 'Partial Refund',
          body: '₹1500.00 refunded',
          data: { eventId: 'evt_dual_fg_14', bookingId: 'bk_refund_900', route: 'booking_details' },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(fgEvents, ['evt_refund_cold_14', 'evt_dual_fg_14']);

    // Background data receipt via setBackgroundMessageHandler routes through ingestIncomingNotification
    assert.ok(bgHandlerHolder.cb);
    await bgHandlerHolder.cb({
      messageId: 'fcm_msg_bg_14',
      notification: { title: 'Refund Completed', body: 'Tap to inspect' },
      data: { eventId: 'evt_bg_refund_14', route: 'booking_details', bookingId: 'bk_refund_900' },
    });
    assert.deepEqual(bgEvents, ['evt_bg_refund_14']);

    // Dual tap callbacks for background notification (RNFB onNotificationOpenedApp + Expo response listener) navigate ONCE
    assert.ok(onOpenedHolder.cb);
    assert.ok(expoRespHolder.cb);
    onOpenedHolder.cb({
      messageId: 'fcm_msg_bg_14',
      notification: { title: 'Refund Completed', body: 'Tap to inspect' },
      data: { eventId: 'evt_bg_refund_14', route: 'booking_details', bookingId: 'bk_refund_900' },
    });
    expoRespHolder.cb({
      actionIdentifier: 'DEFAULT',
      notification: {
        request: {
          identifier: 'expo_diff_uuid_bg_14',
          content: {
            title: 'Refund Completed',
            body: 'Tap to inspect',
            data: { eventId: 'evt_bg_refund_14', route: 'booking_details', bookingId: 'bk_refund_900' },
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(navCalls.length, 2);
    assert.deepEqual(navCalls[1], { screen: 'BookingDetails', bookingId: 'bk_refund_900' });

    // Clean teardown removes ALL 6 listeners (3 Expo + 3 RNFB)
    detach();
    assert.equal(unsubscribeCount, 6);
    assert.equal(mobileNotificationService.getActiveListenerCount(), 0);
  });

  test('15. Entry-point background handler registration precedes registerRootComponent and deduplicates', async () => {
    const order: string[] = [];
    let bgRegCount = 0;

    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      registerDeviceForRemoteMessages: async () => {},
      getToken: async () => 'fcm_entry_order_token_15',
      setBackgroundMessageHandler: () => {
        bgRegCount++;
        order.push('setBackgroundMessageHandler');
      },
      onMessage: () => () => {},
      onNotificationOpenedApp: () => () => {},
      onTokenRefresh: () => () => {},
      getInitialNotification: async () => null,
    }));

    assert.equal(isMobileAppEntryBootstrapped(), false);
    const first = initializeMobileAppEntry({
      registerRootComponent: () => {
        order.push('registerRootComponent');
      },
      appComponent: () => null,
    });

    assert.deepEqual(first, {
      alreadyBootstrapped: false,
      backgroundHandlerRegistered: true,
      rootComponentRegistered: true,
    });
    assert.deepEqual(order, ['setBackgroundMessageHandler', 'registerRootComponent']);
    assert.equal(bgRegCount, 1);

    // Repeating entry bootstrap or calling registerBackgroundMessageHandler directly must not re-register
    const second = initializeMobileAppEntry({
      registerRootComponent: () => {
        order.push('unexpectedSecondRoot');
      },
      appComponent: () => null,
    });
    assert.equal(second.alreadyBootstrapped, true);
    assert.equal(mobileNotificationService.registerBackgroundMessageHandler(), true);
    assert.equal(bgRegCount, 1);

    // Mounting React UI lifecycle must not register a duplicate background handler
    const detach = mobileNotificationService.attachPushLifecycle({});
    assert.equal(bgRegCount, 1);
    detach();
  });

  test('16. Headless background push handler persists bounded event without React context or navigation', async () => {
    const bgHandlerHolder: { cb: ((msg: NativeRemoteMessage) => Promise<void>) | null } = { cb: null };
    const onOpenedHolder: { cb: ((msg: NativeRemoteMessage) => void) | null } = { cb: null };
    let fgHandlerCalls = 0;
    const navigated: string[] = [];

    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      registerDeviceForRemoteMessages: async () => {},
      getToken: async () => 'fcm_headless_token_16',
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb;
      },
      onNotificationOpenedApp: (cb) => {
        onOpenedHolder.cb = cb;
        return () => {};
      },
    }));

    // Bootstrap ONLY entry point (no NotificationContext / attachPushLifecycle mounted)
    const entry = initializeMobileAppEntry({
      registerRootComponent: () => {},
      appComponent: () => null,
    });
    assert.equal(entry.backgroundHandlerRegistered, true);
    assert.equal(mobileNotificationService.getActiveListenerCount(), 0);
    assert.ok(bgHandlerHolder.cb);

    // Deliver background FCM message with extra non-whitelisted fields
    await bgHandlerHolder.cb({
      messageId: 'fcm_msg_bg_headless_16',
      notification: { title: 'Refund Processed', body: '₹2400.00 settled' },
      data: {
        eventId: 'evt_headless_bg_16',
        notificationId: 'notif_16',
        route: 'booking_details',
        bookingId: 'bk_headless_16',
        type: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
        accessTokenLeak: 'must_not_persist',
      },
    });

    // Duplicate delivery with identical eventId must be deduplicated cleanly
    await bgHandlerHolder.cb({
      messageId: 'fcm_msg_bg_headless_16_dup',
      notification: { title: 'Refund Processed', body: '₹2400.00 settled' },
      data: {
        eventId: 'evt_headless_bg_16',
        bookingId: 'bk_headless_16',
      },
    });

    const pending = await mobileNotificationService.getPendingBackgroundNotifications();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].eventId, 'evt:evt_headless_bg_16');
    assert.equal(pending[0].data?.bookingId, 'bk_headless_16');
    assert.equal((pending[0].data as Record<string, unknown>)?.accessTokenLeak, undefined);
    assert.equal(fgHandlerCalls, 0);
    assert.equal(navigated.length, 0);

    // Later UI mount + tap callback still navigates cleanly without falsely suppressing tap
    global.fetch = async (url: any) => {
      if (String(url).includes('/api/v1/tourist/bookings/bk_headless_16')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { id: 'bk_headless_16', status: 'CANCELLED' } }),
        } as any;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };
    const detach = mobileNotificationService.attachPushLifecycle({
      onForegroundNotification: () => {
        fgHandlerCalls++;
      },
      onNotificationResponse: async (payload) => {
        const target = await mobileNotificationService.resolveDeepLinkTarget(payload.data);
        navigated.push(`${target.screen}:${target.params?.bookingId}`);
      },
    });
    assert.ok(onOpenedHolder.cb);
    onOpenedHolder.cb({
      messageId: 'fcm_msg_bg_headless_16',
      data: {
        eventId: 'evt_headless_bg_16',
        route: 'booking_details',
        bookingId: 'bk_headless_16',
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(navigated, ['BookingDetails:bk_headless_16']);
    detach();
  });

  test('17. Headless background storage write failure preserves retryability without unhandled crash', async () => {
    const bgHandlerHolder: { cb: ((msg: NativeRemoteMessage) => Promise<void>) | null } = { cb: null };
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      registerDeviceForRemoteMessages: async () => {},
      getToken: async () => 'fcm_headless_retry_17',
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb;
      },
    }));

    assert.equal(mobileNotificationService.registerBackgroundMessageHandler(), true);
    assert.ok(bgHandlerHolder.cb);

    const origSet = secureStorage.setItemAsync.bind(secureStorage);
    let failWrites = true;
    (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
      async (k: string, v: string) => {
        if (failWrites && k === 'kt_mobile_pending_background_notifications') {
          throw new Error('Encrypted storage temporarily locked');
        }
        return origSet(k, v);
      };

    try {
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_msg_bg_retry_17',
            notification: { title: 'Refund', body: 'Retrying' },
            data: { eventId: 'evt_bg_retry_17', bookingId: 'bk_17' },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError &&
          err.code === 'BACKGROUND_PERSISTENCE_FAILED' &&
          err.operation === 'persist_record' &&
          !err.message.includes('Encrypted storage temporarily locked'),
      );

      assert.deepEqual(await mobileNotificationService.getPendingBackgroundNotifications(), []);
      assert.equal(mobileNotificationService.getPendingBackgroundRecoveryCount(), 1);

      // Restore storage and recover queued event, then confirm subsequent redelivery deduplicates
      failWrites = false;
      const recovery = await mobileNotificationService.retryFailedBackgroundNotifications();
      assert.deepEqual(recovery, { attempted: 1, recovered: 1, remaining: 0 });
      assert.equal(mobileNotificationService.getLastBackgroundError(), null);

      await bgHandlerHolder.cb({
        messageId: 'fcm_msg_bg_retry_17',
        notification: { title: 'Refund', body: 'Retrying' },
        data: { eventId: 'evt_bg_retry_17', bookingId: 'bk_17' },
      });

      const persisted = await mobileNotificationService.getPendingBackgroundNotifications();
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0].eventId, 'evt:evt_bg_retry_17');
    } finally {
      (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
        origSet;
    }
  });

  test('18. Fail-closed platform detection: unknown, unsupported runtime, web, iOS, and Android', async () => {
    // 1. Direct runtime resolver must NEVER default to android on errors or unrecognized OS values
    assert.equal(resolveRuntimePlatformOS(() => { throw new Error('Cannot find module react-native'); }), 'unknown');
    assert.equal(resolveRuntimePlatformOS(() => ({ Platform: { OS: 'macos' } })), 'unknown');
    assert.equal(resolveRuntimePlatformOS(() => ({ Platform: { OS: undefined } })), 'unknown');
    assert.equal(resolveRuntimePlatformOS(() => ({})), 'unknown');
    assert.equal(resolveRuntimePlatformOS(() => ({ Platform: { OS: 'web' } })), 'web');
    assert.equal(resolveRuntimePlatformOS(() => ({ Platform: { OS: 'ios' } })), 'ios');
    assert.equal(resolveRuntimePlatformOS(() => ({ Platform: { OS: 'android' } })), 'android');

    let fetchCalled = 0;
    global.fetch = async (url: any, init: any) => {
      fetchCalled++;
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/tourist/devices') && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            data: {
              device: {
                id: `dev_${body.platform.toLowerCase()}_18`,
                platform: body.platform,
                deviceId: body.deviceId,
                isActive: true,
              },
            },
          }),
        } as any;
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    };

    // 2. Default Node execution without platform override resolves to 'unknown' and fails closed even in dev/test mode
    mobileNotificationService.setPlatformForTesting(null);
    mobileNotificationService.setProductionModeForTesting(false);
    mobileNotificationService.setMockToken('fcm_mock_token_1234567890');
    assert.equal(mobileNotificationService.getPlatformOS(), 'unknown');

    assert.equal(await mobileNotificationService.requestPermission(), false);
    assert.equal(mobileNotificationService.getPermissionStatus(), 'denied');
    assert.equal(mobileNotificationService.getLastTokenError(), 'UNSUPPORTED_PUSH_PLATFORM');

    assert.equal(await mobileNotificationService.getDeviceToken(), null);
    assert.equal(mobileNotificationService.getLastTokenError(), 'UNSUPPORTED_PUSH_PLATFORM');

    assert.equal(await mobileNotificationService.registerDeviceWithBackend(), null);
    assert.equal(
      await mobileNotificationService.registerDeviceWithBackend('valid_fcm_override_token_18'),
      null,
    );
    assert.equal(mobileNotificationService.getLastTokenError(), 'UNSUPPORTED_PUSH_PLATFORM');

    assert.equal(
      await mobileNotificationService.handlePushTokenRefresh('valid_fcm_refresh_token_18'),
      null,
    );
    assert.equal(mobileNotificationService.getLastTokenError(), 'UNSUPPORTED_PUSH_PLATFORM');
    assert.equal(await secureStorage.getItemAsync('kt_mobile_registered_device_token'), null);
    assert.equal(fetchCalled, 0);

    // 3. Explicit 'web' platform must likewise fail closed without mock token or backend registration
    mobileNotificationService.setPlatformForTesting('web');
    mobileNotificationService.setPermissionStatusForTesting('undetermined');
    assert.equal(await mobileNotificationService.requestPermission(), false);
    assert.equal(mobileNotificationService.getLastTokenError(), 'UNSUPPORTED_PUSH_PLATFORM');
    assert.equal(await mobileNotificationService.getDeviceToken(), null);
    assert.equal(
      await mobileNotificationService.registerDeviceWithBackend('valid_fcm_web_override_18'),
      null,
    );
    assert.equal(
      await mobileNotificationService.handlePushTokenRefresh('valid_fcm_web_refresh_18'),
      null,
    );
    assert.equal(fetchCalled, 0);

    // 4. iOS & Android with native RNFB succeed cleanly and register respective platform types
    mobileNotificationService.setPlatformForTesting('ios');
    mobileNotificationService.setPermissionStatusForTesting('undetermined');
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      registerDeviceForRemoteMessages: async () => {},
      getToken: async () => 'ios_fcm_native_token_18_abcdef123456',
    }));
    assert.equal(await mobileNotificationService.requestPermission(), true);
    assert.equal(await mobileNotificationService.registerDeviceWithBackend(), 'dev_ios_18');

    mobileNotificationService.setPlatformForTesting('android');
    mobileNotificationService.setPermissionStatusForTesting('undetermined');
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      getToken: async () => 'android_fcm_native_token_18_abcdef123456',
    }));
    assert.equal(await mobileNotificationService.requestPermission(), true);
    assert.equal(await mobileNotificationService.registerDeviceWithBackend(), 'dev_android_18');
    assert.equal(fetchCalled, 2);
  });

  test('19. Background push rejects on secureStorage read failures and recovers automatically on UI lifecycle mount', async () => {
    const bgHandlerHolder: { cb: ((msg: unknown) => Promise<void>) | null } = { cb: null };
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      getToken: async () => 'fcm_read_fail_19',
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb as (msg: unknown) => Promise<void>;
      },
    }));

    assert.equal(mobileNotificationService.registerBackgroundMessageHandler(), true);
    assert.ok(bgHandlerHolder.cb);

    const origGet = secureStorage.getItemAsync.bind(secureStorage);
    let failReadKey: string | null = 'kt_mobile_seen_notification_events';
    (secureStorage as unknown as { getItemAsync: (k: string) => Promise<string | null> }).getItemAsync =
      async (k: string) => {
        if (failReadKey && k === failReadKey) {
          throw new Error(`Keystore read denied for ${k}`);
        }
        return origGet(k);
      };

    try {
      // 1. Read failure on dedup key storage must fail closed without acknowledging or persisting
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_read_19a',
            notification: { title: 'Refund', body: 'Read failure A' },
            data: { eventId: 'evt_read_fail_19a', bookingId: 'bk_19a' },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError && err.code === 'BACKGROUND_PERSISTENCE_FAILED',
      );
      assert.equal(mobileNotificationService.getPendingBackgroundRecoveryCount(), 1);
      assert.equal(mobileNotificationService.getLastBackgroundError()?.code, 'BACKGROUND_PERSISTENCE_FAILED');

      // 2. Read failure on pending background queue must fail closed
      failReadKey = 'kt_mobile_pending_background_notifications';
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_read_19b',
            notification: { title: 'Refund', body: 'Read failure B' },
            data: { eventId: 'evt_read_fail_19b', bookingId: 'bk_19b' },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError && err.code === 'BACKGROUND_PERSISTENCE_FAILED',
      );
      assert.equal(mobileNotificationService.getPendingBackgroundRecoveryCount(), 2);

      // Unlock storage; attaching lifecycle triggers in-process recovery without manual navigation
      failReadKey = null;
      assert.deepEqual(await mobileNotificationService.getPendingBackgroundNotifications(), []);
      const detach = mobileNotificationService.attachPushLifecycle({});
      await new Promise((r) => setTimeout(r, 30));

      const recovered = await mobileNotificationService.getPendingBackgroundNotifications();
      assert.equal(recovered.length, 2);
      assert.deepEqual(
        recovered.map((r) => r.eventId),
        ['evt:evt_read_fail_19a', 'evt:evt_read_fail_19b'],
      );
      assert.equal(mobileNotificationService.getPendingBackgroundRecoveryCount(), 0);
      assert.equal(mobileNotificationService.getLastBackgroundError(), null);
      detach();
    } finally {
      (secureStorage as unknown as { getItemAsync: (k: string) => Promise<string | null> }).getItemAsync =
        origGet;
    }
  });

  test('20. Repeated background write failure deduplicates recovery buffer and retains entry while outage persists', async () => {
    const bgHandlerHolder: { cb: ((msg: unknown) => Promise<void>) | null } = { cb: null };
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      getToken: async () => 'fcm_write_fail_20',
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb as (msg: unknown) => Promise<void>;
      },
    }));

    assert.equal(mobileNotificationService.registerBackgroundMessageHandler(), true);
    assert.ok(bgHandlerHolder.cb);

    const origSet = secureStorage.setItemAsync.bind(secureStorage);
    let failWrites = true;
    (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
      async (k: string, v: string) => {
        if (failWrites && k === 'kt_mobile_pending_background_notifications') {
          throw new Error('DISK_IO_UNAVAILABLE');
        }
        return origSet(k, v);
      };

    try {
      for (let i = 0; i < 2; i++) {
        await assert.rejects(
          () =>
            bgHandlerHolder.cb!({
              messageId: `fcm_write_20_${i}`,
              notification: { title: 'Refund', body: 'Write failure' },
              data: { eventId: 'evt_write_fail_20', bookingId: 'bk_20' },
            }),
          (err: unknown) =>
            err instanceof BackgroundPushError && err.code === 'BACKGROUND_PERSISTENCE_FAILED',
        );
      }

      // Repeated failure for identical eventId does not duplicate recovery queue
      assert.equal(mobileNotificationService.getPendingBackgroundRecoveryCount(), 1);
      assert.deepEqual(await mobileNotificationService.getPendingBackgroundNotifications(), []);

      // Recovery attempt while outage still persists leaves item queued safely
      const stillBroken = await mobileNotificationService.retryFailedBackgroundNotifications();
      assert.deepEqual(stillBroken, { attempted: 1, recovered: 0, remaining: 1 });
      assert.equal(mobileNotificationService.getLastBackgroundError()?.code, 'BACKGROUND_PERSISTENCE_FAILED');

      // Storage recovers -> recovery persists once and clears queue
      failWrites = false;
      const recovered = await mobileNotificationService.retryFailedBackgroundNotifications();
      assert.deepEqual(recovered, { attempted: 1, recovered: 1, remaining: 0 });
      assert.equal((await mobileNotificationService.getPendingBackgroundNotifications()).length, 1);
    } finally {
      (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
        origSet;
    }
  });

  test('21. Concurrent background push deliveries preserve distinct events atomically and suppress duplicates', async () => {
    const bgHandlerHolder: { cb: ((msg: unknown) => Promise<void>) | null } = { cb: null };
    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      getToken: async () => 'fcm_concurrent_21',
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb as (msg: unknown) => Promise<void>;
      },
    }));

    assert.equal(mobileNotificationService.registerBackgroundMessageHandler(), true);
    assert.ok(bgHandlerHolder.cb);

    await Promise.all([
      bgHandlerHolder.cb({
        messageId: 'fcm_c1',
        notification: { title: 'Refund 1', body: 'Event 1' },
        data: { eventId: 'evt_conc_1', bookingId: 'bk_c1' },
      }),
      bgHandlerHolder.cb({
        messageId: 'fcm_c2',
        notification: { title: 'Refund 2', body: 'Event 2' },
        data: { eventId: 'evt_conc_2', bookingId: 'bk_c2' },
      }),
      bgHandlerHolder.cb({
        messageId: 'fcm_c1_dup',
        notification: { title: 'Refund 1 dup', body: 'Event 1 dup' },
        data: { eventId: 'evt_conc_1', bookingId: 'bk_c1' },
      }),
      bgHandlerHolder.cb({
        messageId: 'fcm_c3',
        notification: { title: 'Refund 3', body: 'Event 3' },
        data: { eventId: 'evt_conc_3', bookingId: 'bk_c3' },
      }),
      bgHandlerHolder.cb({
        notification: { title: 'Unkeyed Promo', body: 'Still persisted serially' },
      }),
    ]);

    const persisted = await mobileNotificationService.getPendingBackgroundNotifications();
    assert.equal(persisted.length, 4);
    assert.deepEqual(
      new Set(persisted.map((p) => p.eventId)),
      new Set(['evt:evt_conc_1', 'evt:evt_conc_2', 'evt:evt_conc_3', null]),
    );
  });

  test('22. Malformed background payloads fail deliberately without recovery queuing and logs never leak secrets', async () => {
    const bgHandlerHolder: { cb: ((msg: unknown) => Promise<void>) | null } = { cb: null };
    let bgCallbackCalls = 0;

    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      getToken: async () => 'fcm_malformed_22',
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb as (msg: unknown) => Promise<void>;
      },
    }));

    assert.equal(mobileNotificationService.registerBackgroundMessageHandler(), true);
    assert.ok(bgHandlerHolder.cb);

    const detach = mobileNotificationService.attachPushLifecycle({
      onBackgroundNotification: () => {
        bgCallbackCalls++;
      },
    });

    const malformedInputs: unknown[] = [
      null,
      undefined,
      'invalid-string',
      [],
      {},
      { data: 'not-an-object' },
      { data: ['invalid-array'] },
      { notification: 'not-an-object' },
    ];

    for (const badPayload of malformedInputs) {
      await assert.rejects(
        () => bgHandlerHolder.cb!(badPayload),
        (err: unknown) =>
          err instanceof BackgroundPushError && err.code === 'MALFORMED_PUSH_PAYLOAD',
      );
    }

    assert.equal(bgCallbackCalls, 0);
    assert.equal(mobileNotificationService.getPendingBackgroundRecoveryCount(), 0);
    assert.deepEqual(await mobileNotificationService.getPendingBackgroundNotifications(), []);

    // Verify failure warnings omit notification payload contents, tokens, or secrets
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };
    const origSet = secureStorage.setItemAsync.bind(secureStorage);
    (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
      async (k: string, v: string) => {
        if (k === 'kt_mobile_pending_background_notifications') {
          throw new Error('STORAGE_LOCKED');
        }
        return origSet(k, v);
      };

    try {
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_secret_check_22',
            notification: { title: 'SecretTitle', body: 'PRIVATE_BODY_TEXT_9911' },
            data: {
              eventId: 'evt_secret_22',
              accessToken: 'SUPER_SECRET_BEARER_TOKEN_XYZ',
              razorpaySecret: 'rzp_live_SECRET_123',
            },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError && err.code === 'BACKGROUND_PERSISTENCE_FAILED',
      );

      const joinedLogs = warnings.join('\n');
      assert.equal(joinedLogs.includes('SUPER_SECRET_BEARER_TOKEN_XYZ'), false);
      assert.equal(joinedLogs.includes('rzp_live_SECRET_123'), false);
      assert.equal(joinedLogs.includes('PRIVATE_BODY_TEXT_9911'), false);
      assert.equal(joinedLogs.includes('SecretTitle'), false);
    } finally {
      console.warn = origWarn;
      (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
        origSet;
      detach();
    }
  });

  test('23. Background error sanitization: redacts tokens, payment secrets, and notification bodies from logs and getLastBackgroundError() while preserving recovery', async () => {
    const bgHandlerHolder: { cb: ((remoteMessage: unknown) => Promise<void>) | null } = { cb: null };

    mobileNotificationService.setFirebaseMessagingForTesting(() => ({
      requestPermission: async () => 1,
      getToken: async () => 'fcm_token_sanitization_23',
      onTokenRefresh: () => () => undefined,
      onMessage: () => () => undefined,
      onNotificationOpenedApp: () => () => undefined,
      getInitialNotification: async () => null,
      setBackgroundMessageHandler: (cb) => {
        bgHandlerHolder.cb = cb as (remoteMessage: unknown) => Promise<void>;
      },
    }));

    assert.equal(mobileNotificationService.registerBackgroundMessageHandler(), true);
    assert.ok(bgHandlerHolder.cb);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };

    const origGet = secureStorage.getItemAsync.bind(secureStorage);
    const origSet = secureStorage.setItemAsync.bind(secureStorage);
    let failMode: 'read_dedup' | 'persist_record' | 'write_dedup' | 'none' = 'read_dedup';
    let failHandler = false;

    const readSecret = 'Bearer SECRET_READ_BEARER_TOKEN_401 rzp_live_READ_SECRET_999';
    const persistSecret = 'Bearer SECRET_WRITE_BEARER_TOKEN_402 rzp_live_WRITE_SECRET_888';
    const dedupSecret = 'Bearer SECRET_DEDUP_BEARER_TOKEN_403 rzp_live_DEDUP_SECRET_777';
    const handlerSecret = 'Bearer SECRET_HANDLER_TOKEN_404 rzp_live_HANDLER_SECRET_666';
    const bodyText = 'CONFIDENTIAL_REFUND_BODY_RS_15000';

    (secureStorage as unknown as { getItemAsync: (k: string) => Promise<string | null> }).getItemAsync =
      async (k: string) => {
        if (failMode === 'read_dedup' && k === 'kt_mobile_seen_notification_events') {
          throw new Error(`Storage read error: ${readSecret} body=${bodyText}`);
        }
        return origGet(k);
      };

    (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
      async (k: string, v: string) => {
        if (failMode === 'persist_record' && k === 'kt_mobile_pending_background_notifications') {
          throw new Error(`Storage write error: ${persistSecret} body=${bodyText}`);
        }
        if (failMode === 'write_dedup' && k === 'kt_mobile_seen_notification_events') {
          throw new Error(`Dedup write error: ${dedupSecret} body=${bodyText}`);
        }
        return origSet(k, v);
      };

    const detach = mobileNotificationService.attachPushLifecycle({
      onBackgroundNotification: async () => {
        if (failHandler) {
          throw new Error(`Handler failure: ${handlerSecret} body=${bodyText}`);
        }
      },
    });

    try {
      // 1. Storage read failure during dedup check
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_sanitize_read_23',
            notification: { title: 'Refund', body: bodyText },
            data: { eventId: 'evt_sanitize_read_23', bookingId: 'bk_23a' },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError &&
          err.code === 'BACKGROUND_PERSISTENCE_FAILED' &&
          err.operation === 'read_dedup' &&
          !err.message.includes('SECRET_READ_BEARER_TOKEN_401'),
      );
      const readDiag = mobileNotificationService.getLastBackgroundError();
      assert.ok(readDiag);
      assert.equal(readDiag.code, 'BACKGROUND_PERSISTENCE_FAILED');
      assert.equal(readDiag.operation, 'read_dedup');
      assert.ok(!Number.isNaN(Date.parse(readDiag.occurredAt)));
      assert.equal(JSON.stringify(readDiag).includes('SECRET_READ_BEARER_TOKEN_401'), false);
      assert.equal(JSON.stringify(readDiag).includes('rzp_live_READ_SECRET_999'), false);
      assert.equal(JSON.stringify(readDiag).includes(bodyText), false);

      // 2. Storage write failure during background record persistence
      failMode = 'persist_record';
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_sanitize_persist_23',
            notification: { title: 'Refund', body: bodyText },
            data: { eventId: 'evt_sanitize_persist_23', bookingId: 'bk_23b' },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError &&
          err.code === 'BACKGROUND_PERSISTENCE_FAILED' &&
          err.operation === 'persist_record' &&
          !err.message.includes('SECRET_WRITE_BEARER_TOKEN_402'),
      );
      const persistDiag = mobileNotificationService.getLastBackgroundError();
      assert.ok(persistDiag);
      assert.equal(persistDiag.code, 'BACKGROUND_PERSISTENCE_FAILED');
      assert.equal(persistDiag.operation, 'persist_record');
      assert.equal(JSON.stringify(persistDiag).includes('SECRET_WRITE_BEARER_TOKEN_402'), false);
      assert.equal(JSON.stringify(persistDiag).includes('rzp_live_WRITE_SECRET_888'), false);
      assert.equal(JSON.stringify(persistDiag).includes(bodyText), false);

      // 3. Storage write failure during dedup key persistence
      failMode = 'write_dedup';
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_sanitize_dedup_23',
            notification: { title: 'Refund', body: bodyText },
            data: { eventId: 'evt_sanitize_dedup_23', bookingId: 'bk_23c' },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError &&
          err.code === 'BACKGROUND_PERSISTENCE_FAILED' &&
          err.operation === 'write_dedup' &&
          !err.message.includes('SECRET_DEDUP_BEARER_TOKEN_403'),
      );
      const dedupDiag = mobileNotificationService.getLastBackgroundError();
      assert.ok(dedupDiag);
      assert.equal(dedupDiag.code, 'BACKGROUND_PERSISTENCE_FAILED');
      assert.equal(dedupDiag.operation, 'write_dedup');
      assert.equal(JSON.stringify(dedupDiag).includes('SECRET_DEDUP_BEARER_TOKEN_403'), false);
      assert.equal(JSON.stringify(dedupDiag).includes('rzp_live_DEDUP_SECRET_777'), false);
      assert.equal(JSON.stringify(dedupDiag).includes(bodyText), false);

      // 4. Handler callback failure containing secrets
      failMode = 'none';
      failHandler = true;
      await assert.rejects(
        () =>
          bgHandlerHolder.cb!({
            messageId: 'fcm_sanitize_handler_23',
            notification: { title: 'Refund', body: bodyText },
            data: { eventId: 'evt_sanitize_handler_23', bookingId: 'bk_23d' },
          }),
        (err: unknown) =>
          err instanceof BackgroundPushError &&
          err.code === 'BACKGROUND_HANDLER_FAILED' &&
          err.operation === 'handler_callback' &&
          !err.message.includes('SECRET_HANDLER_TOKEN_404'),
      );
      const handlerDiag = mobileNotificationService.getLastBackgroundError();
      assert.ok(handlerDiag);
      assert.equal(handlerDiag.code, 'BACKGROUND_HANDLER_FAILED');
      assert.equal(handlerDiag.operation, 'handler_callback');
      assert.equal(JSON.stringify(handlerDiag).includes('SECRET_HANDLER_TOKEN_404'), false);
      assert.equal(JSON.stringify(handlerDiag).includes('rzp_live_HANDLER_SECRET_666'), false);
      assert.equal(JSON.stringify(handlerDiag).includes(bodyText), false);

      // Verify none of the secrets or body texts leaked into console.warn
      const joinedLogs = warnings.join('\n');
      for (const sensitive of [
        'SECRET_READ_BEARER_TOKEN_401',
        'rzp_live_READ_SECRET_999',
        'SECRET_WRITE_BEARER_TOKEN_402',
        'rzp_live_WRITE_SECRET_888',
        'SECRET_DEDUP_BEARER_TOKEN_403',
        'rzp_live_DEDUP_SECRET_777',
        'SECRET_HANDLER_TOKEN_404',
        'rzp_live_HANDLER_SECRET_666',
        bodyText,
      ]) {
        assert.equal(joinedLogs.includes(sensitive), false, `Expected console.warn not to include ${sensitive}`);
      }

      // 5. Recovery succeeds once storage and handler become available
      failHandler = false;
      const recovery = await mobileNotificationService.retryFailedBackgroundNotifications();
      assert.equal(recovery.attempted, 4);
      assert.equal(recovery.recovered, 4);
      assert.equal(recovery.remaining, 0);
      assert.equal(mobileNotificationService.getLastBackgroundError(), null);
    } finally {
      console.warn = origWarn;
      (secureStorage as unknown as { getItemAsync: (k: string) => Promise<string | null> }).getItemAsync =
        origGet;
      (secureStorage as unknown as { setItemAsync: (k: string, v: string) => Promise<void> }).setItemAsync =
        origSet;
      detach();
    }
  });
});
