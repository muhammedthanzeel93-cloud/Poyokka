/**
 * Mobile Push Notifications, Device Registration & Deep-Link Resolution Suite (Day 26)
 */

import assert from 'node:assert/strict';
import test, { describe, beforeEach, afterEach } from 'node:test';
import { api } from '../services/api';
import { authService } from '../services/auth.service';
import {
  INativeNotificationsModule,
  MobileNotificationService,
  mobileNotificationService,
  NativeExpoNotification,
  NativeExpoNotificationResponse,
} from '../services/notification.service';
import { secureStorage } from '../services/secure-storage';
import { NOTIFICATION_TYPES } from '@kerala-tourism/constants';

describe('Mobile Push Notifications & Deep-Link Suite', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    secureStorage.resetForTesting();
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
    mobileNotificationService.resetLifecycleForTesting();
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
});
