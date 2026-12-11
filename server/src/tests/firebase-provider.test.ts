import crypto from 'crypto';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import {
  DEVICE_PLATFORMS,
  NOTIFICATION_DELIVERY_STATUSES,
  NOTIFICATION_TYPES,
} from '@kerala-tourism/constants';
import { FirebaseNotificationProvider } from '../modules/notifications/providers/firebase.provider';
import { NotificationProviderFactory } from '../modules/notifications/providers/notification-provider.factory';
import { NotificationRepository } from '../modules/notifications/notification.repository';
import { NotificationService } from '../modules/notifications/notification.service';
import { NotificationDeliveryWorker } from '../modules/notifications/delivery/delivery.worker';
import { env } from '../config/env';

const { privateKey: TEST_RSA_PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const TEST_PROJECT_ID = 'poyokka-live-proj-123';
const TEST_CLIENT_EMAIL = 'fcm-dispatcher@poyokka-live-proj-123.iam.gserviceaccount.com';

describe('FirebaseNotificationProvider & Live FCM HTTP v1 Dispatch Reliability', () => {
  const originalEnvNodeEnv = env.NODE_ENV;
  const originalEnvSimulated = env.FIREBASE_SIMULATED;
  const originalEnvPrivateKey = env.FIREBASE_PRIVATE_KEY;
  const originalEnvProjectId = env.FIREBASE_PROJECT_ID;
  const originalEnvClientEmail = env.FIREBASE_CLIENT_EMAIL;

  beforeEach(() => {
    NotificationProviderFactory.reset();
  });

  afterEach(() => {
    (env as any).NODE_ENV = originalEnvNodeEnv;
    (env as any).FIREBASE_SIMULATED = originalEnvSimulated;
    (env as any).FIREBASE_PRIVATE_KEY = originalEnvPrivateKey;
    (env as any).FIREBASE_PROJECT_ID = originalEnvProjectId;
    (env as any).FIREBASE_CLIENT_EMAIL = originalEnvClientEmail;
    NotificationProviderFactory.reset();
  });

  it('1. Live FCM acceptance: exchanges OAuth2 JWT assertion, dispatches enriched FCM HTTP v1 payload, caches token, and updates outbox to DELIVERED', async () => {
    let oauthCalls = 0;
    const fcmRequests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

    const mockFetch: typeof fetch = (async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr === 'https://oauth2.googleapis.com/token') {
        oauthCalls++;
        assert.strictEqual(init.method, 'POST');
        assert.ok(String(init.body).includes('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer'));
        return new Response(
          JSON.stringify({ access_token: 'ya29.test_access_token_xyz', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (urlStr === `https://fcm.googleapis.com/v1/projects/${TEST_PROJECT_ID}/messages:send`) {
        fcmRequests.push({
          url: urlStr,
          headers: init.headers,
          body: JSON.parse(init.body),
        });
        return new Response(
          JSON.stringify({ name: `projects/${TEST_PROJECT_ID}/messages/msg_001` }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      throw new Error(`Unexpected URL: ${urlStr}`);
    }) as typeof fetch;

    const provider = new FirebaseNotificationProvider(
      TEST_PROJECT_ID,
      TEST_CLIENT_EMAIL,
      TEST_RSA_PRIVATE_KEY,
      false, // live mode
      { fetchFn: mockFetch },
    );

    assert.strictEqual(provider.validateConfiguration().valid, true);

    const repo = new NotificationRepository();
    const service = new NotificationService(repo);
    const worker = new NotificationDeliveryWorker(repo, provider, 'fcm-live-worker-1');

    const recipientId = new Types.ObjectId();
    await repo.upsertDeviceToken(recipientId, 'fcm_live_device_tok_abc', DEVICE_PLATFORMS.ANDROID);
    await service.publishEvent({
      recipientAccountId: recipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: '₹5000.00 refunded to original payment method',
      dataPayload: { route: 'booking_details', paymentId: 'pay_123' },
      idempotencyKey: 'evt_live_fcm_01',
    });

    const batchRes = await worker.processPendingOutboxBatch(10);
    assert.strictEqual(batchRes.deliveredCount, 1);
    assert.strictEqual(oauthCalls, 1);
    assert.strictEqual(fcmRequests.length, 1);

    const sentPayload = fcmRequests[0].body;
    assert.strictEqual(fcmRequests[0].headers.Authorization, 'Bearer ya29.test_access_token_xyz');
    assert.strictEqual(sentPayload.message.token, 'fcm_live_device_tok_abc');
    assert.strictEqual(sentPayload.message.notification.title, 'Refund Processed');
    assert.strictEqual(sentPayload.message.data.eventId, 'evt_live_fcm_01');
    assert.strictEqual(sentPayload.message.data.paymentId, 'pay_123');
    assert.strictEqual(sentPayload.message.android.collapse_key, 'evt_live_fcm_01');
    assert.strictEqual(sentPayload.message.apns.headers['apns-collapse-id'], 'evt_live_fcm_01');

    const [outboxItem] = Array.from(repo.inMemoryOutbox.values());
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);

    // Second push reuses cached OAuth2 token instead of re-signing JWT
    await provider.sendPush({
      deviceTokens: ['fcm_live_device_tok_abc'],
      title: 'Second Event',
      body: 'Cached token check',
      idempotencyKey: 'evt_live_fcm_02',
    });
    assert.strictEqual(oauthCalls, 1);
  });

  it('2. Invalid Firebase configuration: fails closed without contacting FCM and never marks outbox DELIVERED', async () => {
    let fetchAttempted = false;
    const guardFetch: typeof fetch = (async () => {
      fetchAttempted = true;
      throw new Error('Should never contact network when config is invalid');
    }) as typeof fetch;

    const cases = [
      new FirebaseNotificationProvider('kerala-tourism-dev', TEST_CLIENT_EMAIL, TEST_RSA_PRIVATE_KEY, false, { fetchFn: guardFetch }),
      new FirebaseNotificationProvider('placeholder-project', TEST_CLIENT_EMAIL, TEST_RSA_PRIVATE_KEY, false, { fetchFn: guardFetch }),
      new FirebaseNotificationProvider(TEST_PROJECT_ID, '', TEST_RSA_PRIVATE_KEY, false, { fetchFn: guardFetch }),
      new FirebaseNotificationProvider(TEST_PROJECT_ID, TEST_CLIENT_EMAIL, undefined, false, { fetchFn: guardFetch }),
      new FirebaseNotificationProvider(TEST_PROJECT_ID, TEST_CLIENT_EMAIL, 'not-a-valid-pem-key', false, { fetchFn: guardFetch }),
    ];

    for (const badProvider of cases) {
      assert.strictEqual(badProvider.validateConfiguration().valid, false);
      const res = await badProvider.sendPush({
        deviceTokens: ['tok_1'],
        title: 'Test',
        body: 'Test',
        idempotencyKey: 'evt_invalid_cfg',
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.deliveredCount, 0);
      assert.ok(res.error?.startsWith('FIREBASE_CONFIGURATION_INVALID'));
    }
    assert.strictEqual(fetchAttempted, false);

    // Worker keeps outbox PENDING (not DELIVERED) when configuration is invalid
    const repo = new NotificationRepository();
    const service = new NotificationService(repo);
    const recipientId = new Types.ObjectId();
    await repo.upsertDeviceToken(recipientId, 'tok_1', DEVICE_PLATFORMS.ANDROID);
    await service.publishEvent({
      recipientAccountId: recipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund',
      body: 'Body',
      idempotencyKey: 'evt_cfg_worker_fail',
    });

    const worker = new NotificationDeliveryWorker(repo, cases[3], 'cfg-worker');
    const batch = await worker.processPendingOutboxBatch(10);
    assert.strictEqual(batch.deliveredCount, 0);
    assert.strictEqual(batch.failedCount, 1);

    const [outboxItem] = Array.from(repo.inMemoryOutbox.values());
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);

    // Production factory rejects FIREBASE_SIMULATED=true and does NOT auto-simulate when private key is missing
    (env as any).NODE_ENV = 'production';
    (env as any).FIREBASE_SIMULATED = 'true';
    assert.throws(() => NotificationProviderFactory.getProvider('FCM'), /FIREBASE_SIMULATED=true is prohibited/);

    (env as any).FIREBASE_SIMULATED = 'false';
    (env as any).FIREBASE_PRIVATE_KEY = undefined;
    NotificationProviderFactory.reset();
    const prodProvider = NotificationProviderFactory.getProvider('FCM') as FirebaseNotificationProvider;
    assert.strictEqual(prodProvider.isSimulatedMode(), false);
    assert.strictEqual(NotificationProviderFactory.validateStartupConfiguration().valid, false);
  });

  it('3. Authentication failure (OAuth2 401 and FCM 401/403): clears token cache, never exposes secrets, and leaves outbox PENDING', async () => {
    const loggedMessages: string[] = [];
    const origError = console.error;
    console.error = (...args: any[]) => {
      loggedMessages.push(args.map(String).join(' '));
    };

    try {
      // 3a. OAuth2 token endpoint rejects credentials (401 invalid_grant) -> FCM messages:send never contacted
      let fcmContacted = false;
      const oauthFailProvider = new FirebaseNotificationProvider(
        TEST_PROJECT_ID,
        TEST_CLIENT_EMAIL,
        TEST_RSA_PRIVATE_KEY,
        false,
        {
          fetchFn: (async (url: any) => {
            if (String(url).includes('oauth2.googleapis.com')) {
              return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 });
            }
            fcmContacted = true;
            return new Response('{}', { status: 200 });
          }) as typeof fetch,
        },
      );

      const authErrRes = await oauthFailProvider.sendPush({
        deviceTokens: ['tok_auth_1'],
        title: 'Refund',
        body: 'Body',
        idempotencyKey: 'evt_oauth_fail_3',
      });
      assert.strictEqual(authErrRes.success, false);
      assert.strictEqual(fcmContacted, false);
      assert.ok(authErrRes.error?.includes('FCM_AUTH_ERROR'));
      assert.strictEqual(authErrRes.error?.includes('PRIVATE KEY'), false);

      // 3b. FCM returns 401 UNAUTHENTICATED -> clears cached token and retries token exchange next call
      let tokenCount = 0;
      let fcmStatus = 401;
      const fcmAuthFailProvider = new FirebaseNotificationProvider(
        TEST_PROJECT_ID,
        TEST_CLIENT_EMAIL,
        TEST_RSA_PRIVATE_KEY,
        false,
        {
          fetchFn: (async (url: any) => {
            if (String(url).includes('oauth2.googleapis.com')) {
              tokenCount++;
              return new Response(JSON.stringify({ access_token: `tok_${tokenCount}`, expires_in: 3600 }), {
                status: 200,
              });
            }
            return new Response(JSON.stringify({ error: { code: fcmStatus, status: 'UNAUTHENTICATED' } }), {
              status: fcmStatus,
            });
          }) as typeof fetch,
        },
      );

      const res1 = await fcmAuthFailProvider.sendPush({
        deviceTokens: ['tok_a'],
        title: 'T',
        body: 'B',
        idempotencyKey: 'evt_fcm_401',
      });
      assert.strictEqual(res1.success, false);
      assert.strictEqual(tokenCount, 1);

      fcmStatus = 403;
      const res2 = await fcmAuthFailProvider.sendPush({
        deviceTokens: ['tok_a'],
        title: 'T',
        body: 'B',
        idempotencyKey: 'evt_fcm_403',
      });
      assert.strictEqual(res2.success, false);
      assert.strictEqual(tokenCount, 2, 'Cached token must be cleared on 401/403');
      for (const line of loggedMessages) {
        assert.strictEqual(line.includes('BEGIN PRIVATE KEY'), false);
        assert.strictEqual(line.includes('ya29.'), false);
      }
    } finally {
      console.error = origError;
    }
  });

  it('4. Provider rejection (400 INVALID_ARGUMENT, 429 QUOTA_EXCEEDED, and malformed 200 without message name): rejects without false DELIVERED', async () => {
    const scenarios = [
      { status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid payload field' } }, expectedPrefix: 'FCM_REJECTED' },
      { status: 429, body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ errorCode: 'QUOTA_EXCEEDED' }] } }, expectedPrefix: 'FCM_RATE_LIMITED' },
      { status: 200, body: { unexpected: true }, expectedPrefix: 'FCM_INVALID_RESPONSE' },
    ];

    for (const sc of scenarios) {
      const provider = new FirebaseNotificationProvider(
        TEST_PROJECT_ID,
        TEST_CLIENT_EMAIL,
        TEST_RSA_PRIVATE_KEY,
        false,
        {
          fetchFn: (async (url: any) => {
            if (String(url).includes('oauth2.googleapis.com')) {
              return new Response(JSON.stringify({ access_token: 'ya29.valid', expires_in: 3600 }), { status: 200 });
            }
            return new Response(JSON.stringify(sc.body), { status: sc.status });
          }) as typeof fetch,
        },
      );

      const res = await provider.sendPush({
        deviceTokens: ['tok_reject_1', 'tok_reject_2'],
        title: 'Refund',
        body: 'Body',
        idempotencyKey: `evt_reject_${sc.status}`,
      });

      assert.strictEqual(res.success, false);
      assert.strictEqual(res.deliveredCount, 0);
      assert.ok(res.error?.startsWith(sc.expectedPrefix), `Expected ${sc.expectedPrefix}, got ${res.error}`);
    }
  });

  it('5. Network timeout and socket error: returns FCM_REQUEST_TIMEOUT / FCM_NETWORK_ERROR and preserves PENDING state', async () => {
    const timeoutErr = new Error('The operation was aborted due to timeout');
    timeoutErr.name = 'TimeoutError';

    const timeoutProvider = new FirebaseNotificationProvider(
      TEST_PROJECT_ID,
      TEST_CLIENT_EMAIL,
      TEST_RSA_PRIVATE_KEY,
      false,
      {
        fetchFn: (async (url: any) => {
          if (String(url).includes('oauth2.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'ya29.valid', expires_in: 3600 }), { status: 200 });
          }
          throw timeoutErr;
        }) as typeof fetch,
      },
    );

    const resTimeout = await timeoutProvider.sendPush({
      deviceTokens: ['tok_t1'],
      title: 'Refund',
      body: 'Timeout test',
      idempotencyKey: 'evt_timeout_5',
    });
    assert.strictEqual(resTimeout.success, false);
    assert.strictEqual(resTimeout.error, 'FCM_REQUEST_TIMEOUT');

    const netProvider = new FirebaseNotificationProvider(
      TEST_PROJECT_ID,
      TEST_CLIENT_EMAIL,
      TEST_RSA_PRIVATE_KEY,
      false,
      {
        fetchFn: (async () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:443');
        }) as typeof fetch,
      },
    );

    const resNet = await netProvider.sendPush({
      deviceTokens: ['tok_n1'],
      title: 'Refund',
      body: 'Network error test',
      idempotencyKey: 'evt_net_5',
    });
    assert.strictEqual(resNet.success, false);
    assert.ok(resNet.error?.startsWith('FCM_NETWORK_ERROR'));
  });

  it('6. Temporary 503 failure & retry: outbox stays PENDING until genuine FCM 200 acceptance, then becomes DELIVERED', async () => {
    let fcmAttempt = 0;
    const provider = new FirebaseNotificationProvider(
      TEST_PROJECT_ID,
      TEST_CLIENT_EMAIL,
      TEST_RSA_PRIVATE_KEY,
      false,
      {
        fetchFn: (async (url: any) => {
          if (String(url).includes('oauth2.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'ya29.valid', expires_in: 3600 }), { status: 200 });
          }
          fcmAttempt++;
          if (fcmAttempt === 1) {
            return new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }), { status: 503 });
          }
          return new Response(
            JSON.stringify({ name: `projects/${TEST_PROJECT_ID}/messages/msg_retry_ok` }),
            { status: 200 },
          );
        }) as typeof fetch,
      },
    );

    const repo = new NotificationRepository();
    const service = new NotificationService(repo);
    const worker = new NotificationDeliveryWorker(repo, provider, 'fcm-retry-worker');

    const recipientId = new Types.ObjectId();
    await repo.upsertDeviceToken(recipientId, 'tok_retry_ok', DEVICE_PLATFORMS.ANDROID);
    await service.publishEvent({
      recipientAccountId: recipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Retry body',
      idempotencyKey: 'evt_live_retry_6',
    });

    // Attempt 1: 503 -> NOT marked DELIVERED
    const res1 = await worker.processPendingOutboxBatch(10);
    assert.strictEqual(res1.deliveredCount, 0);
    assert.strictEqual(res1.failedCount, 1);

    const [outboxItem] = Array.from(repo.inMemoryOutbox.values());
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);
    assert.strictEqual(outboxItem.attempts, 1);

    // Attempt 2: 200 -> now genuinely marked DELIVERED
    const res2 = await worker.processPendingOutboxBatch(10, new Date(Date.now() + 60000));
    assert.strictEqual(res2.deliveredCount, 1);
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);
    assert.strictEqual(fcmAttempt, 2);
  });

  it('7. Invalid / unregistered device tokens (404 UNREGISTERED): identifies and deactivates bad tokens accurately', async () => {
    const provider = new FirebaseNotificationProvider(
      TEST_PROJECT_ID,
      TEST_CLIENT_EMAIL,
      TEST_RSA_PRIVATE_KEY,
      false,
      {
        fetchFn: (async (url: any, init: any) => {
          if (String(url).includes('oauth2.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'ya29.valid', expires_in: 3600 }), { status: 200 });
          }
          const payload = JSON.parse(init.body);
          if (payload.message.token === 'tok_dead_unregistered') {
            return new Response(
              JSON.stringify({
                error: {
                  code: 404,
                  status: 'NOT_FOUND',
                  details: [{ errorCode: 'UNREGISTERED' }],
                },
              }),
              { status: 404 },
            );
          }
          return new Response(
            JSON.stringify({ name: `projects/${TEST_PROJECT_ID}/messages/msg_good` }),
            { status: 200 },
          );
        }) as typeof fetch,
      },
    );

    const repo = new NotificationRepository();
    const service = new NotificationService(repo);
    const worker = new NotificationDeliveryWorker(repo, provider, 'fcm-token-cleanup-worker');

    const recipientId = new Types.ObjectId();
    await repo.upsertDeviceToken(recipientId, 'tok_dead_unregistered', DEVICE_PLATFORMS.ANDROID);
    await repo.upsertDeviceToken(recipientId, 'tok_active_valid', DEVICE_PLATFORMS.IOS);

    await service.publishEvent({
      recipientAccountId: recipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Token cleanup check',
      idempotencyKey: 'evt_unregistered_tok_7',
    });

    const batchRes = await worker.processPendingOutboxBatch(10);
    assert.strictEqual(batchRes.invalidTokensCleanedCount, 1);
    assert.strictEqual(batchRes.deliveredCount, 1);

    const remainingActive = await repo.findActiveTokensByAccountId(recipientId);
    assert.deepStrictEqual(remainingActive, ['tok_active_valid']);
  });

  it('8. Generic HTTP 404 / NOT_FOUND (wrong project or endpoint without UNREGISTERED): fails as provider error and NEVER deactivates valid device tokens', async () => {
    const project404Cases = [
      {
        name: 'JSON NOT_FOUND without UNREGISTERED detail',
        body: JSON.stringify({
          error: {
            code: 404,
            status: 'NOT_FOUND',
            message: 'Requested entity was not found (invalid project ID).',
          },
        }),
      },
      {
        name: 'Non-JSON HTML 404 endpoint error',
        body: '<html>404 Endpoint Not Found</html>',
      },
    ];

    for (const sc of project404Cases) {
      let fcmCalls = 0;
      const provider = new FirebaseNotificationProvider(
        TEST_PROJECT_ID,
        TEST_CLIENT_EMAIL,
        TEST_RSA_PRIVATE_KEY,
        false,
        {
          fetchFn: (async (url: any) => {
            if (String(url).includes('oauth2.googleapis.com')) {
              return new Response(JSON.stringify({ access_token: 'ya29.valid', expires_in: 3600 }), { status: 200 });
            }
            fcmCalls++;
            return new Response(sc.body, { status: 404 });
          }) as typeof fetch,
        },
      );

      const repo = new NotificationRepository();
      const service = new NotificationService(repo);
      const worker = new NotificationDeliveryWorker(repo, provider, 'fcm-404-project-worker');

      const recipientId = new Types.ObjectId();
      await repo.upsertDeviceToken(recipientId, 'tok_valid_keep_1', DEVICE_PLATFORMS.ANDROID);
      await repo.upsertDeviceToken(recipientId, 'tok_valid_keep_2', DEVICE_PLATFORMS.IOS);

      await service.publishEvent({
        recipientAccountId: recipientId,
        notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
        title: 'Refund Processed',
        body: 'Project 404 safety check',
        idempotencyKey: `evt_proj_404_${sc.name.slice(0, 8)}`,
      });

      const batchRes = await worker.processPendingOutboxBatch(10);
      assert.strictEqual(batchRes.deliveredCount, 0);
      assert.strictEqual(batchRes.failedCount, 1);
      assert.strictEqual(batchRes.invalidTokensCleanedCount, 0);
      assert.strictEqual(fcmCalls, 1, 'Provider-level 404 must abort remaining tokens cleanly');

      const [outboxItem] = Array.from(repo.inMemoryOutbox.values());
      assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);
      assert.ok(outboxItem.lastError?.startsWith('FCM_PROJECT_OR_ENDPOINT_NOT_FOUND'));

      const remainingActive = await repo.findActiveTokensByAccountId(recipientId);
      assert.deepStrictEqual(remainingActive.sort(), ['tok_valid_keep_1', 'tok_valid_keep_2']);
    }
  });

  it('9. Mixed tokens & provider auth/config separation: deactivates only explicit token errors, leaves 403 SENDER_ID_MISMATCH as provider failure', async () => {
    const provider = new FirebaseNotificationProvider(
      TEST_PROJECT_ID,
      TEST_CLIENT_EMAIL,
      TEST_RSA_PRIVATE_KEY,
      false,
      {
        fetchFn: (async (url: any, init: any) => {
          if (String(url).includes('oauth2.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'ya29.valid', expires_in: 3600 }), { status: 200 });
          }
          const payload = JSON.parse(init.body);
          if (payload.message.token === 'tok_bad_400_field') {
            return new Response(
              JSON.stringify({
                error: {
                  code: 400,
                  status: 'INVALID_ARGUMENT',
                  details: [
                    {
                      fieldViolations: [{ field: 'message.token', description: 'Invalid registration token' }],
                    },
                  ],
                },
              }),
              { status: 400 },
            );
          }
          if (payload.message.token === 'tok_sender_mismatch') {
            return new Response(
              JSON.stringify({
                error: {
                  code: 403,
                  status: 'PERMISSION_DENIED',
                  details: [{ errorCode: 'SENDER_ID_MISMATCH' }],
                },
              }),
              { status: 403 },
            );
          }
          return new Response(
            JSON.stringify({ name: `projects/${TEST_PROJECT_ID}/messages/msg_ok_mixed` }),
            { status: 200 },
          );
        }) as typeof fetch,
      },
    );

    // Part A: Mixed explicit 400 message.token invalidation + valid token
    const mixedRes = await provider.sendPush({
      deviceTokens: ['tok_bad_400_field', 'tok_good_mixed'],
      title: 'Refund',
      body: 'Mixed test',
      idempotencyKey: 'evt_mixed_9a',
    });
    assert.strictEqual(mixedRes.success, true);
    assert.strictEqual(mixedRes.deliveredCount, 1);
    assert.deepStrictEqual(mixedRes.invalidTokens, ['tok_bad_400_field']);

    // Part B: 403 SENDER_ID_MISMATCH treated as auth/config failure without deactivating tokens
    const mismatchRes = await provider.sendPush({
      deviceTokens: ['tok_sender_mismatch', 'tok_good_mixed'],
      title: 'Refund',
      body: 'Mismatch test',
      idempotencyKey: 'evt_mixed_9b',
    });
    assert.strictEqual(mismatchRes.success, false);
    assert.deepStrictEqual(mismatchRes.invalidTokens, []);
    assert.ok(mismatchRes.error?.startsWith('FCM_AUTH_ERROR:HTTP_403:SENDER_ID_MISMATCH'));
  });

  it('10. Rejects raw 64-hex APNs and Expo push tokens before contacting FCM HTTP v1 and flags them for cleanup while delivering valid tokens', async () => {
    const fcmSentTokens: string[] = [];
    const provider = new FirebaseNotificationProvider(
      TEST_PROJECT_ID,
      TEST_CLIENT_EMAIL,
      TEST_RSA_PRIVATE_KEY,
      false,
      {
        fetchFn: (async (url: any, init: any) => {
          if (String(url).includes('oauth2.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'ya29.valid', expires_in: 3600 }), { status: 200 });
          }
          const payload = JSON.parse(init.body);
          fcmSentTokens.push(payload.message.token);
          return new Response(
            JSON.stringify({ name: `projects/${TEST_PROJECT_ID}/messages/msg_ios_fcm_ok` }),
            { status: 200 },
          );
        }) as typeof fetch,
      },
    );

    const rawApnsHex = 'b'.repeat(64);
    const expoTok = 'ExponentPushToken[not_valid_for_fcm]';
    const validIosFcmTok = 'dK9x_ios_fcm:APA91b_real_fcm_ios_registration_token';

    const repo = new NotificationRepository();
    const service = new NotificationService(repo);
    const worker = new NotificationDeliveryWorker(repo, provider, 'fcm-format-guard-worker');

    const recipientId = new Types.ObjectId();
    await repo.upsertDeviceToken(recipientId, rawApnsHex, DEVICE_PLATFORMS.IOS);
    await repo.upsertDeviceToken(recipientId, expoTok, DEVICE_PLATFORMS.ANDROID);
    await repo.upsertDeviceToken(recipientId, validIosFcmTok, DEVICE_PLATFORMS.IOS);

    await service.publishEvent({
      recipientAccountId: recipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Cross-platform format check',
      idempotencyKey: 'evt_apns_prefilter_10',
    });

    const batchRes = await worker.processPendingOutboxBatch(10);
    assert.strictEqual(batchRes.deliveredCount, 1);
    assert.strictEqual(batchRes.invalidTokensCleanedCount, 2);
    assert.deepStrictEqual(fcmSentTokens, [validIosFcmTok]);

    const active = await repo.findActiveTokensByAccountId(recipientId);
    assert.deepStrictEqual(active, [validIosFcmTok]);
  });
});
