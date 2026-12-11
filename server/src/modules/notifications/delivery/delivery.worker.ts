import crypto from 'crypto';
import {
  NOTIFICATION_DELIVERY_STATUSES,
  NOTIFICATION_RULES,
} from '@kerala-tourism/constants';
import {
  NotificationRepository,
  notificationRepository,
} from '../notification.repository';
import {
  INotificationProvider,
} from '../providers/notification-provider.interface';
import {
  NotificationProviderFactory,
} from '../providers/notification-provider.factory';
import { INotificationOutboxDocument } from '../models/outbox.model';

export interface DeliveryBatchResult {
  scannedCount: number;
  deliveredCount: number;
  failedCount: number;
  deadLetterCount: number;
  invalidTokensCleanedCount: number;
  recoveredLeasesCount?: number;
}

const normalizeDataMap = (rawData: unknown): Record<string, string> => {
  if (!rawData) {
    return {};
  }
  if (rawData instanceof Map) {
    return Object.fromEntries(rawData.entries()) as Record<string, string>;
  }
  if (typeof rawData === 'object') {
    return { ...(rawData as Record<string, string>) };
  }
  return {};
};

export class NotificationDeliveryWorker {
  private isProcessing = false;
  private isShuttingDown = false;
  private timer: NodeJS.Timeout | null = null;
  private activeBatchPromise: Promise<DeliveryBatchResult> | null = null;
  private workerId: string;

  constructor(
    private readonly repo: NotificationRepository = notificationRepository,
    private provider?: INotificationProvider,
    workerId?: string,
  ) {
    this.workerId = workerId || `notif-worker-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  }

  public setRepository(repo: NotificationRepository): void {
    (this as unknown as { repo: NotificationRepository }).repo = repo;
  }

  public setProvider(provider: INotificationProvider): void {
    this.provider = provider;
  }

  public setWorkerId(workerId: string): void {
    this.workerId = workerId;
  }

  public getWorkerId(): string {
    return this.workerId;
  }

  public isWorkerRunning(): boolean {
    return this.timer !== null && !this.isShuttingDown;
  }

  private getProvider(): INotificationProvider {
    return this.provider || NotificationProviderFactory.getProvider();
  }

  /**
   * Starts a controlled recurring background outbox polling worker.
   * Idempotent: repeated calls return the existing active timer.
   */
  public startPeriodicWorker(
    intervalMs: number = NOTIFICATION_RULES.WORKER_POLL_INTERVAL_MS,
    options?: { runImmediately?: boolean },
  ): NodeJS.Timeout {
    if (this.timer) {
      return this.timer;
    }

    this.isShuttingDown = false;

    const runTick = async () => {
      if (this.isShuttingDown) {
        return;
      }
      try {
        await this.processPendingOutboxBatch();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[NotificationDeliveryWorker] Periodic batch tick failed (workerId=${this.workerId}): ${msg}`);
      }
    };

    this.timer = setInterval(() => {
      void runTick();
    }, intervalMs);

    if (this.timer.unref) {
      this.timer.unref();
    }

    console.info(
      `[NotificationDeliveryWorker] Periodic outbox worker started (workerId=${this.workerId}, intervalMs=${intervalMs}).`,
    );

    if (options?.runImmediately) {
      void runTick();
    }

    return this.timer;
  }

  /**
   * Stops the periodic outbox worker and awaits any in-flight batch up to drainTimeoutMs.
   */
  public async stopPeriodicWorker(
    drainTimeoutMs: number = NOTIFICATION_RULES.SHUTDOWN_DRAIN_TIMEOUT_MS,
  ): Promise<void> {
    this.isShuttingDown = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (this.activeBatchPromise) {
      console.info(
        `[NotificationDeliveryWorker] Draining active outbox batch (workerId=${this.workerId}, timeoutMs=${drainTimeoutMs})...`,
      );
      let timeoutHandle: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.activeBatchPromise.catch(() => undefined),
          new Promise<void>((resolve) => {
            timeoutHandle = setTimeout(() => {
              console.warn(
                `[NotificationDeliveryWorker] Graceful drain timed out after ${drainTimeoutMs}ms (workerId=${this.workerId}).`,
              );
              resolve();
            }, drainTimeoutMs);
            if (timeoutHandle.unref) {
              timeoutHandle.unref();
            }
          }),
        ]);
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
      }
    }

    console.info(`[NotificationDeliveryWorker] Periodic outbox worker stopped (workerId=${this.workerId}).`);
  }

  private async persistOutboxAcknowledgement(
    item: INotificationOutboxDocument,
    updates: {
      status: any;
      attempts?: number;
      nextRetryAt?: Date;
      lastError?: string;
      processedAt?: Date | null;
      lockedAt?: Date | null;
      lockedBy?: string | null;
    },
  ): Promise<boolean> {
    if (
      item.lockedBy &&
      typeof this.repo.updateOutboxResultWithLeaseCheck === 'function'
    ) {
      return this.repo.updateOutboxResultWithLeaseCheck(item._id, item.lockedBy, updates);
    }
    await this.repo.updateOutboxResult(item._id, updates);
    return true;
  }

  public async processPendingOutboxBatch(
    batchSize: number = NOTIFICATION_RULES.BATCH_SIZE,
    referenceNow: Date = new Date(),
  ): Promise<DeliveryBatchResult> {
    if (this.isProcessing || this.isShuttingDown) {
      return {
        scannedCount: 0,
        deliveredCount: 0,
        failedCount: 0,
        deadLetterCount: 0,
        invalidTokensCleanedCount: 0,
        recoveredLeasesCount: 0,
      };
    }

    this.isProcessing = true;
    const executionPromise = this.executeBatch(batchSize, referenceNow);
    this.activeBatchPromise = executionPromise;

    try {
      return await executionPromise;
    } finally {
      this.isProcessing = false;
      this.activeBatchPromise = null;
    }
  }

  private async executeBatch(
    batchSize: number,
    referenceNow: Date,
  ): Promise<DeliveryBatchResult> {
    const result: DeliveryBatchResult = {
      scannedCount: 0,
      deliveredCount: 0,
      failedCount: 0,
      deadLetterCount: 0,
      invalidTokensCleanedCount: 0,
      recoveredLeasesCount: 0,
    };

    const items = (typeof this.repo.claimPendingOutboxBatch === 'function'
      ? await this.repo.claimPendingOutboxBatch(
          batchSize,
          referenceNow,
          this.workerId,
          NOTIFICATION_RULES.LEASE_DURATION_MS,
        )
      : await this.repo.findPendingOutboxBatch(batchSize, referenceNow)) as Array<
      INotificationOutboxDocument & { recoveredFromWorkerId?: string | null }
    >;

    result.scannedCount = items.length;
    const provider = this.getProvider();

    for (const item of items) {
      if (item.recoveredFromWorkerId) {
        result.recoveredLeasesCount = (result.recoveredLeasesCount || 0) + 1;
        console.warn(
          `[NotificationDeliveryWorker] Recovered stale lease for outbox=${item._id} (idempotencyKey=${item.idempotencyKey}, previousOwner=${item.recoveredFromWorkerId}, newOwner=${this.workerId}).`,
        );
      }

      let providerDispatched = false;
      try {
        // 1. Fetch active device tokens for the recipient account
        const tokens = await this.repo.findActiveTokensByAccountId(
          item.recipientAccountId,
        );

        // If no mobile device has registered push tokens yet, consider outbox completed
        if (tokens.length === 0) {
          const acked = await this.persistOutboxAcknowledgement(item, {
            status: NOTIFICATION_DELIVERY_STATUSES.DELIVERED,
            processedAt: new Date(),
          });
          if (!acked) {
            console.warn(
              `[NotificationDeliveryWorker] Lease lost before acknowledgement for outbox=${item._id} (workerId=${this.workerId}).`,
            );
            continue;
          }
          await this.repo.updateDeliveryStatus(
            item.notificationId,
            NOTIFICATION_DELIVERY_STATUSES.DELIVERED,
          );
          result.deliveredCount++;
          continue;
        }

        // 2. Dispatch push notification via provider with stable deduplication identifiers
        // Guarantee: At-least-once external delivery. Client apps deduplicate on data.eventId.
        const normalizedData = {
          ...normalizeDataMap(item.payload.data),
          eventId: item.idempotencyKey,
          notificationId: item.notificationId.toString(),
        };

        const pushResult = await provider.sendPush({
          deviceTokens: tokens,
          title: item.payload.title,
          body: item.payload.body,
          data: normalizedData,
          idempotencyKey: item.idempotencyKey,
          notificationId: item.notificationId.toString(),
          eventType: item.eventType,
        });
        providerDispatched = pushResult.success;

        // 3. Clean up any invalid or unregistered tokens returned by provider
        if (pushResult.invalidTokens && pushResult.invalidTokens.length > 0) {
          const cleaned = await this.repo.deactivateTokens(
            pushResult.invalidTokens,
            'FCM_TOKEN_UNREGISTERED',
          );
          result.invalidTokensCleanedCount += cleaned;
        }

        if (pushResult.success) {
          const acked = await this.persistOutboxAcknowledgement(item, {
            status: NOTIFICATION_DELIVERY_STATUSES.DELIVERED,
            processedAt: new Date(),
          });
          if (!acked) {
            console.warn(
              `[NotificationDeliveryWorker] Lease lost after provider dispatch before acknowledgement for outbox=${item._id} (idempotencyKey=${item.idempotencyKey}, workerId=${this.workerId}).`,
            );
            continue;
          }
          await this.repo.updateDeliveryStatus(
            item.notificationId,
            NOTIFICATION_DELIVERY_STATUSES.DELIVERED,
          );
          result.deliveredCount++;
        } else {
          const nextAttempt = item.attempts + 1;
          if (nextAttempt >= item.maxAttempts) {
            const acked = await this.persistOutboxAcknowledgement(item, {
              status: NOTIFICATION_DELIVERY_STATUSES.DEAD_LETTER,
              attempts: nextAttempt,
              lastError: pushResult.error || 'Max delivery attempts exceeded',
              processedAt: new Date(),
            });
            if (acked) {
              await this.repo.updateDeliveryStatus(
                item.notificationId,
                NOTIFICATION_DELIVERY_STATUSES.FAILED,
              );
            }
            console.error(
              `[NotificationDeliveryWorker] Dead-lettered outbox=${item._id} (eventType=${item.eventType}, idempotencyKey=${item.idempotencyKey}, attempts=${nextAttempt}, error=${pushResult.error || 'Max delivery attempts exceeded'}).`,
            );
            result.deadLetterCount++;
          } else {
            const delayMs = Math.min(
              NOTIFICATION_RULES.BACKOFF_MAX_MS,
              NOTIFICATION_RULES.BACKOFF_BASE_MS * Math.pow(2, item.attempts),
            );
            const nextRetryAt = new Date(Date.now() + delayMs);

            await this.persistOutboxAcknowledgement(item, {
              status: NOTIFICATION_DELIVERY_STATUSES.PENDING,
              attempts: nextAttempt,
              nextRetryAt,
              lastError: pushResult.error || 'Temporary provider failure',
            });
            console.warn(
              `[NotificationDeliveryWorker] Scheduled retry for outbox=${item._id} (eventType=${item.eventType}, idempotencyKey=${item.idempotencyKey}, nextAttempt=${nextAttempt}, nextRetryAt=${nextRetryAt.toISOString()}, error=${pushResult.error || 'Temporary provider failure'}).`,
            );
            result.failedCount++;
          }
        }
      } catch (itemErr: unknown) {
        const errorMsg =
          itemErr instanceof Error ? itemErr.message : 'Unknown item processing error';
        const nextAttempt = item.attempts + 1;

        console.error(
          `[NotificationDeliveryWorker] Delivery item error for outbox=${item._id} (idempotencyKey=${item.idempotencyKey}, providerDispatched=${providerDispatched}): ${errorMsg}`,
        );

        // Nested try/catch ensures DB acknowledgement failure never aborts remaining batch items
        try {
          if (nextAttempt >= item.maxAttempts) {
            const acked = await this.persistOutboxAcknowledgement(item, {
              status: NOTIFICATION_DELIVERY_STATUSES.DEAD_LETTER,
              attempts: nextAttempt,
              lastError: errorMsg,
              processedAt: new Date(),
            });
            if (acked) {
              await this.repo.updateDeliveryStatus(
                item.notificationId,
                NOTIFICATION_DELIVERY_STATUSES.FAILED,
              );
            }
            result.deadLetterCount++;
          } else {
            const delayMs = Math.min(
              NOTIFICATION_RULES.BACKOFF_MAX_MS,
              NOTIFICATION_RULES.BACKOFF_BASE_MS * Math.pow(2, item.attempts),
            );
            await this.persistOutboxAcknowledgement(item, {
              status: NOTIFICATION_DELIVERY_STATUSES.PENDING,
              attempts: nextAttempt,
              nextRetryAt: new Date(Date.now() + delayMs),
              lastError: errorMsg,
            });
            result.failedCount++;
          }
        } catch (ackErr: unknown) {
          const ackMsg = ackErr instanceof Error ? ackErr.message : String(ackErr);
          console.error(
            `[NotificationDeliveryWorker] ACK_PERSISTENCE_FAILED for outbox=${item._id} (idempotencyKey=${item.idempotencyKey}, providerDispatched=${providerDispatched}). Record remains locked until lease expiry and will retry under at-least-once semantics: ${ackMsg}`,
          );
          result.failedCount++;
        }
      }
    }

    return result;
  }
}

export const notificationDeliveryWorker = new NotificationDeliveryWorker();
