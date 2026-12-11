import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import {
  NOTIFICATION_TYPES,
  NOTIFICATION_DELIVERY_STATUSES,
  NOTIFICATION_RULES,
  DEVICE_PLATFORMS,
} from '@kerala-tourism/constants';
import {
  NotificationRepository,
  CreateNotificationParams,
} from '../modules/notifications/notification.repository';
import { NotificationService } from '../modules/notifications/notification.service';
import { NotificationDeliveryWorker } from '../modules/notifications/delivery/delivery.worker';
import { FirebaseNotificationProvider } from '../modules/notifications/providers/firebase.provider';
import {
  INotificationProvider,
} from '../modules/notifications/providers/notification-provider.interface';
import { PushDeliveryResult } from '@kerala-tourism/shared-types';

class InMemoryDeliveryRepository extends NotificationRepository {
  public notifications: Map<string, any> = new Map();
  public outbox: Map<string, any> = new Map();
  public devices: Map<string, any> = new Map();
  public preferences: Map<string, any> = new Map();

  public override async upsertDeviceToken(
    accountId: Types.ObjectId | string,
    deviceToken: string,
    platform: any,
    deviceId?: string,
  ): Promise<any> {
    const existing = Array.from(this.devices.values()).find(
      (d) => d.deviceToken === deviceToken,
    );
    if (existing) {
      existing.accountId = new Types.ObjectId(accountId.toString());
      existing.platform = platform;
      existing.deviceId = deviceId;
      existing.isActive = true;
      existing.lastSeenAt = new Date();
      return existing;
    }

    const doc = {
      _id: new Types.ObjectId(),
      accountId: new Types.ObjectId(accountId.toString()),
      deviceToken,
      platform,
      deviceId,
      isActive: true,
      registeredAt: new Date(),
      lastSeenAt: new Date(),
    };
    this.devices.set(doc._id.toString(), doc);
    return doc;
  }

  public override async findActiveTokensByAccountId(
    accountId: Types.ObjectId | string,
  ): Promise<string[]> {
    const accIdStr = accountId.toString();
    return Array.from(this.devices.values())
      .filter((d) => d.accountId.toString() === accIdStr && d.isActive)
      .map((d) => d.deviceToken);
  }

  public override async deactivateTokens(
    tokens: string[],
    reason: string = 'FCM_UNREGISTERED',
  ): Promise<number> {
    let count = 0;
    for (const doc of this.devices.values()) {
      if (tokens.includes(doc.deviceToken) && doc.isActive) {
        doc.isActive = false;
        doc.invalidatedAt = new Date();
        doc.invalidReason = reason;
        count++;
      }
    }
    return count;
  }

  public override async createNotification(params: CreateNotificationParams): Promise<any> {
    const doc = {
      _id: new Types.ObjectId(),
      recipientAccountId: new Types.ObjectId(params.recipientAccountId.toString()),
      notificationType: params.notificationType,
      title: params.title,
      body: params.body,
      dataPayload: params.dataPayload || {},
      relatedResourceType: params.relatedResourceType,
      relatedResourceId: params.relatedResourceId,
      isRead: false,
      readAt: null,
      deliveryStatus: params.deliveryStatus || NOTIFICATION_DELIVERY_STATUSES.PENDING,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.notifications.set(doc._id.toString(), doc);
    return doc;
  }

  public override async updateDeliveryStatus(
    notificationId: string | Types.ObjectId,
    deliveryStatus: string,
  ): Promise<void> {
    const doc = this.notifications.get(notificationId.toString());
    if (doc) {
      doc.deliveryStatus = deliveryStatus;
    }
  }

  public override async createOutboxRecord(params: any): Promise<any> {
    const existing = Array.from(this.outbox.values()).find(
      (o) => o.idempotencyKey === params.idempotencyKey,
    );
    if (existing) {
      return null;
    }

    const doc = {
      _id: new Types.ObjectId(),
      notificationId: new Types.ObjectId(params.notificationId.toString()),
      recipientAccountId: new Types.ObjectId(params.recipientAccountId.toString()),
      idempotencyKey: params.idempotencyKey,
      eventType: params.eventType,
      payload: params.payload,
      status: NOTIFICATION_DELIVERY_STATUSES.PENDING,
      attempts: 0,
      maxAttempts: params.maxAttempts || NOTIFICATION_RULES.MAX_RETRY_ATTEMPTS,
      nextRetryAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.outbox.set(doc._id.toString(), doc);
    return doc;
  }

  public override async findPendingOutboxBatch(
    limit: number,
    referenceNow: Date = new Date(),
  ): Promise<any[]> {
    return Array.from(this.outbox.values())
      .filter((o) => o.status === NOTIFICATION_DELIVERY_STATUSES.PENDING && o.nextRetryAt <= referenceNow)
      .slice(0, limit);
  }

  public override async updateOutboxResult(
    outboxId: string | Types.ObjectId,
    params: any,
  ): Promise<void> {
    const doc = this.outbox.get(outboxId.toString());
    if (doc) {
      if (params.status) doc.status = params.status;
      if (params.attempts !== undefined) doc.attempts = params.attempts;
      if (params.nextRetryAt !== undefined) doc.nextRetryAt = params.nextRetryAt;
      if (params.lastError !== undefined) doc.lastError = params.lastError;
      if (params.processedAt !== undefined) doc.processedAt = params.processedAt;
    }
  }

  public override async getPreferences(accountId: Types.ObjectId | string): Promise<any> {
    const accIdStr = accountId.toString();
    const existing = this.preferences.get(accIdStr);
    if (existing) return existing;

    const def = {
      _id: new Types.ObjectId(),
      accountId: new Types.ObjectId(accIdStr),
      bookingUpdates: true,
      paymentUpdates: true,
      socialUpdates: true,
    };
    this.preferences.set(accIdStr, def);
    return def;
  }

  public override async updatePreferences(
    accountId: Types.ObjectId | string,
    updates: any,
  ): Promise<any> {
    const current = await this.getPreferences(accountId);
    if (updates.bookingUpdates !== undefined) current.bookingUpdates = updates.bookingUpdates;
    if (updates.paymentUpdates !== undefined) current.paymentUpdates = updates.paymentUpdates;
    if (updates.socialUpdates !== undefined) current.socialUpdates = updates.socialUpdates;
    return current;
  }
}

describe('Notification Delivery Worker & Lifecycle (Day 26)', () => {
  let repo: InMemoryDeliveryRepository;
  let service: NotificationService;
  let worker: NotificationDeliveryWorker;
  let provider: FirebaseNotificationProvider;

  const testRecipientId = new Types.ObjectId();
  const validDeviceToken = 'fcm_valid_mock_token_1234567890';
  const invalidDeviceToken = 'invalid_unregistered_token_9999999';

  beforeEach(() => {
    repo = new InMemoryDeliveryRepository();
    service = new NotificationService(repo);
    provider = new FirebaseNotificationProvider();
    worker = new NotificationDeliveryWorker(repo, provider);
  });

  it('1. Event publication creates in-app notification and pending outbox record', async () => {
    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking Confirmed!',
      body: 'Your reservation at Wayanad Resort is confirmed.',
      idempotencyKey: 'evt_booking_confirmed_101',
      relatedResourceType: 'BOOKING',
      relatedResourceId: 'bk_101',
    });

    assert.equal(repo.notifications.size, 1);
    assert.equal(repo.outbox.size, 1);

    const [outboxItem] = Array.from(repo.outbox.values());
    assert.equal(outboxItem.idempotencyKey, 'evt_booking_confirmed_101');
    assert.equal(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);
    assert.equal(outboxItem.attempts, 0);

    const [notif] = Array.from(repo.notifications.values());
    assert.equal(notif.title, 'Booking Confirmed!');
    assert.equal(notif.deliveryStatus, NOTIFICATION_DELIVERY_STATUSES.PENDING);
  });

  it('2. Processes pending outbox item with active device token and marks delivered', async () => {
    // Register active device
    await repo.upsertDeviceToken(
      testRecipientId,
      validDeviceToken,
      DEVICE_PLATFORMS.ANDROID,
    );

    // Publish event
    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking Confirmed!',
      body: 'Stay confirmed',
      idempotencyKey: 'evt_booking_202',
    });

    // Run worker batch
    const batchResult = await worker.processPendingOutboxBatch(10);

    assert.equal(batchResult.scannedCount, 1);
    assert.equal(batchResult.deliveredCount, 1);
    assert.equal(batchResult.failedCount, 0);
    assert.equal(batchResult.deadLetterCount, 0);

    const [outboxItem] = Array.from(repo.outbox.values());
    assert.equal(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);

    const [notif] = Array.from(repo.notifications.values());
    assert.equal(notif.deliveryStatus, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);
  });

  it('3. Automatically deactivates invalid device tokens returned by provider', async () => {
    // Register device with invalid prefix token recognized by mock provider
    await repo.upsertDeviceToken(
      testRecipientId,
      invalidDeviceToken,
      DEVICE_PLATFORMS.IOS,
    );

    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_CAPTURED,
      title: 'Payment Received',
      body: 'INR 4500 received.',
      idempotencyKey: 'evt_pay_303',
    });

    const batchResult = await worker.processPendingOutboxBatch(10);

    assert.equal(batchResult.scannedCount, 1);
    assert.equal(batchResult.invalidTokensCleanedCount, 1);

    // Verify token deactivated in database
    const activeTokens = await repo.findActiveTokensByAccountId(testRecipientId);
    assert.equal(activeTokens.length, 0);
  });

  it('4. Schedules bounded exponential backoff retry on temporary provider failure', async () => {
    await repo.upsertDeviceToken(
      testRecipientId,
      validDeviceToken,
      DEVICE_PLATFORMS.ANDROID,
    );

    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking Confirmed',
      body: 'Stay confirmed',
      idempotencyKey: 'evt_retry_404',
    });

    // Mock failing provider (transient failure)
    const mockFailingProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: async (): Promise<PushDeliveryResult> => ({
        success: false,
        deliveredCount: 0,
        failedCount: 1,
        invalidTokens: [],
        error: 'messaging/server-unavailable',
      }),
    };

    worker.setProvider(mockFailingProvider);

    const batchResult = await worker.processPendingOutboxBatch(10);

    assert.equal(batchResult.scannedCount, 1);
    assert.equal(batchResult.failedCount, 1);
    assert.equal(batchResult.deadLetterCount, 0);

    const [outboxItem] = Array.from(repo.outbox.values());
    assert.equal(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);
    assert.equal(outboxItem.attempts, 1);
    assert.ok(outboxItem.nextRetryAt.getTime() > Date.now());
  });

  it('5. Moves to DEAD_LETTER status after exceeding maximum retry attempts', async () => {
    await repo.upsertDeviceToken(
      testRecipientId,
      validDeviceToken,
      DEVICE_PLATFORMS.ANDROID,
    );

    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking Confirmed',
      body: 'Stay confirmed',
      idempotencyKey: 'evt_dead_letter_505',
    });

    // Advance attempts to 4 (so next attempt = 5 = maxAttempts)
    const [outboxItem] = Array.from(repo.outbox.values());
    outboxItem.attempts = 4;

    const mockFailingProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: async (): Promise<PushDeliveryResult> => ({
        success: false,
        deliveredCount: 0,
        failedCount: 1,
        invalidTokens: [],
        error: 'DEADLINE_EXCEEDED',
      }),
    };

    worker.setProvider(mockFailingProvider);

    const batchResult = await worker.processPendingOutboxBatch(10);

    assert.equal(batchResult.scannedCount, 1);
    assert.equal(batchResult.deadLetterCount, 1);
    assert.equal(batchResult.failedCount, 0);

    assert.equal(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DEAD_LETTER);
    assert.equal(outboxItem.attempts, 5);

    const [notif] = Array.from(repo.notifications.values());
    assert.equal(notif.deliveryStatus, NOTIFICATION_DELIVERY_STATUSES.FAILED);
  });

  it('6. Deduplicates events with identical idempotency key', async () => {
    // First trigger
    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking Confirmed',
      body: 'Stay confirmed',
      idempotencyKey: 'webhook_pay_captured_rec_777',
    });

    // Second trigger with same idempotency key (e.g. duplicate webhook retry)
    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking Confirmed Duplicate',
      body: 'Stay confirmed',
      idempotencyKey: 'webhook_pay_captured_rec_777',
    });

    // Total outbox records must be exactly 1
    assert.equal(repo.outbox.size, 1);
  });

  it('7. Respects user opt-out preferences and suppresses self-action notifications', async () => {
    // 1. Opt out of booking updates
    await repo.updatePreferences(testRecipientId, { bookingUpdates: false });

    await service.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.BOOKING_CONFIRMED,
      title: 'Booking Confirmed',
      body: 'Stay confirmed',
      idempotencyKey: 'opt_out_event_1',
    });

    // Suppressed by preference
    assert.equal(repo.notifications.size, 0);
    assert.equal(repo.outbox.size, 0);

    // 2. Self-action suppression
    await service.publishEvent({
      callerAccountId: testRecipientId,
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.SOCIAL_LIKE,
      title: 'Liked your post',
      body: 'Someone liked your post',
      idempotencyKey: 'self_action_event_2',
    });

    // Suppressed because caller == recipient
    assert.equal(repo.notifications.size, 0);
    assert.equal(repo.outbox.size, 0);
  });

  it('8. Worker lifecycle: startPeriodicWorker is idempotent, avoids overlapping batches, and stopPeriodicWorker drains in-flight batch', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);
    await baseRepo.upsertDeviceToken(testRecipientId, validDeviceToken, DEVICE_PLATFORMS.ANDROID);

    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Refund settled',
      idempotencyKey: 'evt_lifecycle_drain_8',
    });

    let resolvePush!: (value: PushDeliveryResult) => void;
    let pushStarted = false;
    let pushCallCount = 0;

    const slowProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: () => {
        pushCallCount++;
        pushStarted = true;
        return new Promise<PushDeliveryResult>((resolve) => {
          resolvePush = resolve;
        });
      },
    };

    const lifecycleWorker = new NotificationDeliveryWorker(baseRepo, slowProvider, 'worker-lifecycle-test');

    // Start periodic worker idempotently
    const t1 = lifecycleWorker.startPeriodicWorker(20);
    const t2 = lifecycleWorker.startPeriodicWorker(20);
    assert.strictEqual(t1, t2);
    assert.strictEqual(lifecycleWorker.isWorkerRunning(), true);

    // Wait until interval triggers in-flight sendPush
    while (!pushStarted) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Attempt overlapping batch while in-flight -> skipped immediately
    const overlapRes = await lifecycleWorker.processPendingOutboxBatch(10);
    assert.strictEqual(overlapRes.scannedCount, 0);
    assert.strictEqual(pushCallCount, 1);

    // Trigger graceful shutdown while push is still in-flight
    let shutdownCompleted = false;
    const stopPromise = lifecycleWorker.stopPeriodicWorker(2000).then(() => {
      shutdownCompleted = true;
    });

    await new Promise((r) => setTimeout(r, 25));
    assert.strictEqual(shutdownCompleted, false, 'Shutdown must await in-flight batch drain');
    assert.strictEqual(lifecycleWorker.isWorkerRunning(), false);

    // Finish provider push -> DB acknowledgement completes cleanly before stop resolves
    resolvePush({ success: true, deliveredCount: 1, failedCount: 0, invalidTokens: [] });
    await stopPromise;
    assert.strictEqual(shutdownCompleted, true);

    const [outboxItem] = Array.from(baseRepo.inMemoryOutbox.values());
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);
    assert.strictEqual(outboxItem.lockedAt, null);
    assert.strictEqual(outboxItem.lockedBy, null);

    // New batches after shutdown are rejected cleanly
    const postStopRes = await lifecycleWorker.processPendingOutboxBatch(10);
    assert.strictEqual(postStopRes.scannedCount, 0);
  });

  it('9. Stale lease recovery & lockedBy fencing: crashed worker lease recovered safely and late ack from stale owner rejected', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);
    await baseRepo.upsertDeviceToken(testRecipientId, validDeviceToken, DEVICE_PLATFORMS.ANDROID);

    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Lease recovery test',
      idempotencyKey: 'evt_stale_lease_9',
    });

    const [outboxItem] = Array.from(baseRepo.inMemoryOutbox.values());
    // Simulate crashed worker A that held a lock 60 seconds ago (> 30s leaseMs)
    outboxItem.lockedAt = new Date(Date.now() - 60000);
    outboxItem.lockedBy = 'crashed-worker-A';

    const sentEventIds: string[] = [];
    const trackingProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: async (params): Promise<PushDeliveryResult> => {
        if (params.idempotencyKey) {
          sentEventIds.push(params.idempotencyKey);
        }
        return { success: true, deliveredCount: 1, failedCount: 0, invalidTokens: [] };
      },
    };

    const workerB = new NotificationDeliveryWorker(baseRepo, trackingProvider, 'worker-B');
    const res = await workerB.processPendingOutboxBatch(10);

    assert.strictEqual(res.scannedCount, 1);
    assert.strictEqual(res.deliveredCount, 1);
    assert.strictEqual(res.recoveredLeasesCount, 1);
    assert.deepStrictEqual(sentEventIds, ['evt_stale_lease_9']);
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);

    // Fencing check: stale worker A attempting late acknowledgement is rejected
    outboxItem.status = NOTIFICATION_DELIVERY_STATUSES.PENDING;
    outboxItem.lockedBy = 'worker-B';
    const staleAckAllowed = await baseRepo.updateOutboxResultWithLeaseCheck(
      outboxItem._id,
      'crashed-worker-A',
      { status: NOTIFICATION_DELIVERY_STATUSES.DEAD_LETTER },
    );
    assert.strictEqual(staleAckAllowed, false);
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);
    assert.strictEqual(outboxItem.lockedBy, 'worker-B');
  });

  it('10. Concurrent worker claims: two distinct workers claim disjoint outbox records without double send', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);
    await baseRepo.upsertDeviceToken(testRecipientId, validDeviceToken, DEVICE_PLATFORMS.ANDROID);

    for (let i = 0; i < 4; i++) {
      await baseService.publishEvent({
        recipientAccountId: testRecipientId,
        notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
        title: `Refund #${i}`,
        body: `Body #${i}`,
        idempotencyKey: `evt_concurrent_claim_${i}`,
      });
    }

    const deliveredKeys: string[] = [];
    const createTrackingProvider = (): INotificationProvider => ({
      providerName: 'FCM',
      sendPush: async (params): Promise<PushDeliveryResult> => {
        await new Promise((r) => setTimeout(r, 15));
        if (params.idempotencyKey) {
          deliveredKeys.push(params.idempotencyKey);
        }
        return { success: true, deliveredCount: 1, failedCount: 0, invalidTokens: [] };
      },
    });

    const worker1 = new NotificationDeliveryWorker(baseRepo, createTrackingProvider(), 'worker-conc-1');
    const worker2 = new NotificationDeliveryWorker(baseRepo, createTrackingProvider(), 'worker-conc-2');

    const [res1, res2] = await Promise.all([
      worker1.processPendingOutboxBatch(10),
      worker2.processPendingOutboxBatch(10),
    ]);

    assert.strictEqual(res1.deliveredCount + res2.deliveredCount, 4);
    assert.strictEqual(deliveredKeys.length, 4);
    assert.strictEqual(new Set(deliveredKeys).size, 4);
  });

  it('11. Provider success + acknowledgement failure: survives batch safely and retries under at-least-once semantics with stable eventId', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);
    await baseRepo.upsertDeviceToken(testRecipientId, validDeviceToken, DEVICE_PLATFORMS.ANDROID);

    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Ack failure recovery test',
      idempotencyKey: 'evt_ack_fail_11',
    });

    const sendCalls: Array<{ eventId?: string; idempotencyKey?: string; notificationId?: string }> = [];
    const trackingProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: async (params): Promise<PushDeliveryResult> => {
        sendCalls.push({
          eventId: params.data?.eventId,
          idempotencyKey: params.idempotencyKey,
          notificationId: params.notificationId,
        });
        return { success: true, deliveredCount: 1, failedCount: 0, invalidTokens: [] };
      },
    };

    // Simulate transient DB acknowledgement failure after provider accepted push
    const origAck = baseRepo.updateOutboxResultWithLeaseCheck.bind(baseRepo);
    let failAck = true;
    baseRepo.updateOutboxResultWithLeaseCheck = async (...args) => {
      if (failAck) {
        throw new Error('Simulated DB write timeout during delivery acknowledgement');
      }
      return origAck(...args);
    };

    const ackWorker = new NotificationDeliveryWorker(baseRepo, trackingProvider, 'worker-ack-test');

    // Run 1: provider accepts push, DB ack throws -> batch survives without throwing, record remains PENDING
    const res1 = await ackWorker.processPendingOutboxBatch(10);
    assert.strictEqual(res1.scannedCount, 1);
    assert.strictEqual(res1.deliveredCount, 0);
    assert.strictEqual(res1.failedCount, 1);
    assert.strictEqual(sendCalls.length, 1);
    assert.strictEqual(sendCalls[0].eventId, 'evt_ack_fail_11');
    assert.strictEqual(sendCalls[0].idempotencyKey, 'evt_ack_fail_11');

    const [outboxItem] = Array.from(baseRepo.inMemoryOutbox.values());
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);

    // Run 2: DB recovers and lease expired -> worker retries with IDENTICAL stable eventId and completes delivery
    failAck = false;
    const futureNow = new Date(Date.now() + 60000);
    const res2 = await ackWorker.processPendingOutboxBatch(10, futureNow);
    assert.strictEqual(res2.deliveredCount, 1);
    assert.strictEqual(sendCalls.length, 2);
    assert.strictEqual(sendCalls[1].eventId, 'evt_ack_fail_11');
    assert.strictEqual(sendCalls[1].notificationId, sendCalls[0].notificationId);
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);
  });

  it('12. PAYMENT_REFUNDED respects paymentUpdates preference opt-out and duplicate idempotencyKey avoids orphan notifications', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);

    // 1. Opt out of paymentUpdates
    await baseRepo.updatePreferences(testRecipientId, { paymentUpdates: false });
    const suppressed = await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Should be suppressed',
      idempotencyKey: 'evt_refund_pref_optout_12',
    });
    assert.strictEqual(suppressed.scheduledOutbox, false);
    assert.strictEqual(baseRepo.inMemoryNotifications.size, 0);
    assert.strictEqual(baseRepo.inMemoryOutbox.size, 0);

    // 2. Opt back in and verify duplicate idempotencyKey creates zero orphan Notification documents
    await baseRepo.updatePreferences(testRecipientId, { paymentUpdates: true });
    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'First publish',
      idempotencyKey: 'evt_refund_no_orphan_12',
    });
    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed Duplicate',
      body: 'Second publish',
      idempotencyKey: 'evt_refund_no_orphan_12',
    });

    assert.strictEqual(baseRepo.inMemoryNotifications.size, 1);
    assert.strictEqual(baseRepo.inMemoryOutbox.size, 1);
  });

  it('13. Safe worker shutdown timeout: signals AbortSignal on in-flight provider, blocks late DB writes, and leaves record recoverable via lease expiry', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);
    await baseRepo.upsertDeviceToken(testRecipientId, validDeviceToken, DEVICE_PLATFORMS.ANDROID);

    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Shutdown timeout test',
      idempotencyKey: 'evt_shutdown_timeout_13',
    });

    let observedAbortSignal: AbortSignal | undefined;
    let resolveLateProvider!: (val: PushDeliveryResult) => void;
    let providerStarted = false;

    const hangingProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: (params) => {
        observedAbortSignal = params.abortSignal;
        providerStarted = true;
        // Ignores abortSignal intentionally to prove post-timeout DB-write suppression even for non-abortable providers
        return new Promise<PushDeliveryResult>((resolve) => {
          resolveLateProvider = resolve;
        });
      },
    };

    const shutdownWorker = new NotificationDeliveryWorker(baseRepo, hangingProvider, 'worker-timeout-13');
    shutdownWorker.startPeriodicWorker(20);

    while (!providerStarted) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const shutdownResult = await shutdownWorker.stopPeriodicWorker(40);
    assert.strictEqual(shutdownResult.drained, false);
    assert.strictEqual(shutdownResult.timedOut, true);
    assert.strictEqual(shutdownResult.abortSignaled, true);
    assert.strictEqual(shutdownResult.remainingDbOperations, 0);
    assert.strictEqual(observedAbortSignal?.aborted, true, 'AbortSignal must be signaled to cancel HTTP requests');

    // Late provider completion AFTER drain timeout must NOT mutate DB / mark DELIVERED
    resolveLateProvider({ success: true, deliveredCount: 1, failedCount: 0, invalidTokens: [] });
    await new Promise((r) => setTimeout(r, 30));

    const [outboxItem] = Array.from(baseRepo.inMemoryOutbox.values());
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);
    assert.strictEqual(outboxItem.lockedBy, 'worker-timeout-13');

    // Restart recovery: a fresh worker starting via startPeriodicWorker({ runImmediately: true }) after lease expiry delivers it
    outboxItem.lockedAt = new Date(Date.now() - 60000);
    const recoveredProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: async () => ({ success: true, deliveredCount: 1, failedCount: 0, invalidTokens: [] }),
    };
    const restartedWorker = new NotificationDeliveryWorker(baseRepo, recoveredProvider, 'worker-restarted-13');
    restartedWorker.startPeriodicWorker(1000, { runImmediately: true });

    await new Promise((r) => setTimeout(r, 40));
    const stopRestarted = await restartedWorker.stopPeriodicWorker(1000);
    assert.strictEqual(stopRestarted.drained, true);
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.DELIVERED);
  });

  it('14. Safe shutdown waits for active in-flight DB operations before returning remainingDbOperations === 0', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);
    await baseRepo.upsertDeviceToken(testRecipientId, validDeviceToken, DEVICE_PLATFORMS.ANDROID);

    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'Active DB op drain check',
      idempotencyKey: 'evt_db_drain_14',
    });

    let dbAckStarted = false;
    let dbAckFinished = false;
    const origLeaseAck = baseRepo.updateOutboxResultWithLeaseCheck.bind(baseRepo);
    baseRepo.updateOutboxResultWithLeaseCheck = async (...args) => {
      dbAckStarted = true;
      await new Promise((r) => setTimeout(r, 80));
      const res = await origLeaseAck(...args);
      dbAckFinished = true;
      return res;
    };

    const fastProvider: INotificationProvider = {
      providerName: 'FCM',
      sendPush: async () => ({ success: true, deliveredCount: 1, failedCount: 0, invalidTokens: [] }),
    };

    const workerDb = new NotificationDeliveryWorker(baseRepo, fastProvider, 'worker-db-drain-14');
    const batchPromise = workerDb.processPendingOutboxBatch(10);

    while (!dbAckStarted) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Even if drain timeout (15ms) is shorter than remaining DB ack (80ms), stopPeriodicWorker waits for the active DB op to finish!
    const shutdownRes = await workerDb.stopPeriodicWorker(15);
    assert.strictEqual(dbAckFinished, true, 'Shutdown must not finish while an active DB op is in flight');
    assert.strictEqual(shutdownRes.remainingDbOperations, 0);
    await batchPromise;
  });

  it('15. ABA fencing check: stale worker with same workerId but older lockedAt cannot overwrite reclaimed lease', async () => {
    const baseRepo = new NotificationRepository();
    const baseService = new NotificationService(baseRepo);
    await baseRepo.upsertDeviceToken(testRecipientId, validDeviceToken, DEVICE_PLATFORMS.ANDROID);

    await baseService.publishEvent({
      recipientAccountId: testRecipientId,
      notificationType: NOTIFICATION_TYPES.PAYMENT_REFUNDED,
      title: 'Refund Processed',
      body: 'ABA fence test',
      idempotencyKey: 'evt_aba_fence_15',
    });

    const olderLockedAt = new Date(Date.now() - 60000);
    const newerLockedAt = new Date();
    const [outboxItem] = Array.from(baseRepo.inMemoryOutbox.values());
    outboxItem.lockedBy = 'same-worker-id';
    outboxItem.lockedAt = newerLockedAt;

    const allowed = await baseRepo.updateOutboxResultWithLeaseCheck(
      outboxItem._id,
      'same-worker-id',
      { status: NOTIFICATION_DELIVERY_STATUSES.DELIVERED },
      olderLockedAt,
    );
    assert.strictEqual(allowed, false, 'Stale lockedAt timestamp must fail lease fencing check');
    assert.strictEqual(outboxItem.status, NOTIFICATION_DELIVERY_STATUSES.PENDING);
  });
});
