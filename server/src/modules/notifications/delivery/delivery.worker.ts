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

export interface WorkerShutdownResult {
  drained: boolean;
  timedOut: boolean;
  abortSignaled: boolean;
  remainingDbOperations: number;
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
  private abortedByShutdown = false;
  private timer: NodeJS.Timeout | null = null;
  private activeBatchPromise: Promise<DeliveryBatchResult> | null = null;
  private activeBatchAbortController: AbortController | null = null;
  private activeDbOpsCount = 0;
  private dbOpsIdleResolvers: Array<() => void> = [];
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

  public getActiveDbOperationsCount(): number {
    return this.activeDbOpsCount;
  }

  public hasActiveOperations(): boolean {
    return this.activeDbOpsCount > 0 || (this.isProcessing && !this.abortedByShutdown);
  }

  private getProvider(): INotificationProvider {
    return this.provider || NotificationProviderFactory.getProvider();
  }

  private async trackDbOperation<T>(op: () => Promise<T>): Promise<T> {
    this.activeDbOpsCount++;
    try {
      return await op();
    } finally {
      this.activeDbOpsCount--;
      if (this.activeDbOpsCount === 0) {
        const waiters = this.dbOpsIdleResolvers.splice(0, this.dbOpsIdleResolvers.length);
        for (const resolve of waiters) {
          resolve();
        }
      }
    }
  }

  private async waitForActiveDbOpsIdle(timeoutMs: number): Promise<boolean> {
    if (this.activeDbOpsCount === 0) {
      return true;
    }

    let timeoutHandle: NodeJS.Timeout | undefined;
    let resolverRef: (() => void) | undefined;

    try {
      return await Promise.race([
        new Promise<boolean>((resolve) => {
          resolverRef = () => resolve(true);
          this.dbOpsIdleResolvers.push(resolverRef);
        }),
        new Promise<boolean>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(false), Math.max(10, timeoutMs));
          if (timeoutHandle.unref) {
            timeoutHandle.unref();
          }
        }),
      ]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (resolverRef) {
        const idx = this.dbOpsIdleResolvers.indexOf(resolverRef);
        if (idx >= 0) {
          this.dbOpsIdleResolvers.splice(idx, 1);
        }
      }
    }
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
    this.abortedByShutdown = false;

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
   * Stops the periodic outbox worker, awaits any in-flight batch up to drainTimeoutMs,
   * signals AbortSignal cancellation on timeout, blocks post-timeout DB writes so
   * unacknowledged records remain recoverable via lease expiry, and waits for active
   * DB operations before returning.
   */
  public async stopPeriodicWorker(
    drainTimeoutMs: number = NOTIFICATION_RULES.SHUTDOWN_DRAIN_TIMEOUT_MS,
  ): Promise<WorkerShutdownResult> {
    this.isShuttingDown = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    let drained = true;
    let timedOut = false;
    let abortSignaled = false;

    if (this.activeBatchPromise) {
      console.info(
        `[NotificationDeliveryWorker] Draining active outbox batch (workerId=${this.workerId}, timeoutMs=${drainTimeoutMs})...`,
      );
      let timeoutHandle: NodeJS.Timeout | undefined;
      try {
        const finished = await Promise.race([
          this.activeBatchPromise.then(() => true).catch(() => true),
          new Promise<boolean>((resolve) => {
            timeoutHandle = setTimeout(() => {
              resolve(false);
            }, drainTimeoutMs);
            if (timeoutHandle.unref) {
              timeoutHandle.unref();
            }
          }),
        ]);

        if (!finished) {
          drained = false;
          timedOut = true;
          this.abortedByShutdown = true;

          if (this.activeBatchAbortController && !this.activeBatchAbortController.signal.aborted) {
            this.activeBatchAbortController.abort();
            abortSignaled = true;
          }

          console.warn(
            `[NotificationDeliveryWorker] Graceful drain timed out after ${drainTimeoutMs}ms (workerId=${this.workerId}, abortSignaled=${abortSignaled}). Further DB acknowledgements blocked; unacknowledged records remain recoverable after lease expiry.`,
          );

          // Allow abortable provider cleanup & any currently executing DB op to finish cleanly
          if (this.activeDbOpsCount > 0) {
            await this.waitForActiveDbOpsIdle(Math.max(250, Math.min(2000, drainTimeoutMs)));
          }
        }
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
      }
    } else if (this.activeDbOpsCount > 0) {
      await this.waitForActiveDbOpsIdle(drainTimeoutMs);
    }

    const remainingDbOperations = this.activeDbOpsCount;
    console.info(
      `[NotificationDeliveryWorker] Periodic outbox worker stopped (workerId=${this.workerId}, drained=${drained}, timedOut=${timedOut}, remainingDbOperations=${remainingDbOperations}).`,
    );

    return {
      drained,
      timedOut,
      abortSignaled,
      remainingDbOperations,
    };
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
    if (this.abortedByShutdown) {
      return false;
    }
    return this.trackDbOperation(async () => {
      if (
        item.lockedBy &&
        typeof this.repo.updateOutboxResultWithLeaseCheck === 'function'
      ) {
        return this.repo.updateOutboxResultWithLeaseCheck(
          item._id,
          item.lockedBy,
          updates,
          item.lockedAt ?? null,
        );
      }
      await this.repo.updateOutboxResult(item._id, updates);
      return true;
    });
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
    this.abortedByShutdown = false;
    const abortController = new AbortController();
    this.activeBatchAbortController = abortController;

    const executionPromise = this.executeBatch(batchSize, referenceNow, abortController.signal);
    this.activeBatchPromise = executionPromise;

    try {
      return await executionPromise;
    } finally {
      this.isProcessing = false;
      this.activeBatchPromise = null;
      if (this.activeBatchAbortController === abortController) {
        this.activeBatchAbortController = null;
      }
    }
  }

  private async executeBatch(
    batchSize: number,
    referenceNow: Date,
    abortSignal: AbortSignal,
  ): Promise<DeliveryBatchResult> {
    const result: DeliveryBatchResult = {
      scannedCount: 0,
      deliveredCount: 0,
      failedCount: 0,
      deadLetterCount: 0,
      invalidTokensCleanedCount: 0,
      recoveredLeasesCount: 0,
    };

    const items = (await this.trackDbOperation(() =>
      typeof this.repo.claimPendingOutboxBatch === 'function'
        ? this.repo.claimPendingOutboxBatch(
            batchSize,
            referenceNow,
            this.workerId,
            NOTIFICATION_RULES.LEASE_DURATION_MS,
          )
        : this.repo.findPendingOutboxBatch(batchSize, referenceNow),
    )) as Array<INotificationOutboxDocument & { recoveredFromWorkerId?: string | null }>;

    result.scannedCount = items.length;
    const provider = this.getProvider();

    for (const item of items) {
      if (this.abortedByShutdown || abortSignal.aborted) {
        console.warn(
          `[NotificationDeliveryWorker] Shutdown abort active; leaving remaining claimed outbox=${item._id} unacknowledged for lease recovery.`,
        );
        break;
      }

      if (item.recoveredFromWorkerId) {
        result.recoveredLeasesCount = (result.recoveredLeasesCount || 0) + 1;
        console.warn(
          `[NotificationDeliveryWorker] Recovered stale lease for outbox=${item._id} (idempotencyKey=${item.idempotencyKey}, previousOwner=${item.recoveredFromWorkerId}, newOwner=${this.workerId}).`,
        );
      }

      let providerDispatched = false;
      try {
        // 1. Fetch active device tokens for the recipient account
        const tokens = await this.trackDbOperation(() =>
          this.repo.findActiveTokensByAccountId(item.recipientAccountId),
        );

        if (this.abortedByShutdown || abortSignal.aborted) {
          break;
        }

        // If no mobile device has registered push tokens yet, consider outbox completed
        if (tokens.length === 0) {
          const acked = await this.persistOutboxAcknowledgement(item, {
            status: NOTIFICATION_DELIVERY_STATUSES.DELIVERED,
            processedAt: new Date(),
          });
          if (!acked) {
            console.warn(
              `[NotificationDeliveryWorker] Lease lost or shutdown active before acknowledgement for outbox=${item._id} (workerId=${this.workerId}).`,
            );
            continue;
          }
          if (!this.abortedByShutdown) {
            await this.trackDbOperation(() =>
              this.repo.updateDeliveryStatus(
                item.notificationId,
                NOTIFICATION_DELIVERY_STATUSES.DELIVERED,
              ),
            );
          }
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
          abortSignal,
        });

        // Critical shutdown guard: if drain timed out while provider was in flight,
        // skip all subsequent DB writes so MongoDB can shut down safely and record
        // remains PENDING until lease expiry.
        if (this.abortedByShutdown || abortSignal.aborted) {
          console.warn(
            `[NotificationDeliveryWorker] Skipping post-dispatch DB writes for outbox=${item._id} due to shutdown drain timeout (providerSuccess=${pushResult.success}).`,
          );
          break;
        }

        providerDispatched = pushResult.success;

        // 3. Clean up any invalid or unregistered tokens returned by provider
        if (pushResult.invalidTokens && pushResult.invalidTokens.length > 0) {
          const cleaned = await this.trackDbOperation(() =>
            this.repo.deactivateTokens(
              pushResult.invalidTokens,
              'FCM_TOKEN_UNREGISTERED',
            ),
          );
          result.invalidTokensCleanedCount += cleaned;
        }

        if (this.abortedByShutdown || abortSignal.aborted) {
          break;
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
          if (!this.abortedByShutdown) {
            await this.trackDbOperation(() =>
              this.repo.updateDeliveryStatus(
                item.notificationId,
                NOTIFICATION_DELIVERY_STATUSES.DELIVERED,
              ),
            );
          }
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
            if (acked && !this.abortedByShutdown) {
              await this.trackDbOperation(() =>
                this.repo.updateDeliveryStatus(
                  item.notificationId,
                  NOTIFICATION_DELIVERY_STATUSES.FAILED,
                ),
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
        if (this.abortedByShutdown || abortSignal.aborted) {
          console.warn(
            `[NotificationDeliveryWorker] Skipping error acknowledgement for outbox=${item._id} due to shutdown drain timeout.`,
          );
          break;
        }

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
            if (acked && !this.abortedByShutdown) {
              await this.trackDbOperation(() =>
                this.repo.updateDeliveryStatus(
                  item.notificationId,
                  NOTIFICATION_DELIVERY_STATUSES.FAILED,
                ),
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
