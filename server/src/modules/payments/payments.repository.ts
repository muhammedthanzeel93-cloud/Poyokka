import mongoose, { ClientSession, Types, FilterQuery } from 'mongoose';
import {
  PAYMENT_STATUSES,
  BOOKING_STATUSES,
  INVENTORY_HOLD_STATUSES,
} from '@kerala-tourism/constants';
import { env } from '../../config/env';
import { InternalServerError, ConflictError } from '../../shared/errors/AppError';
import { PaymentModel, IPaymentDocument } from './payments.model';
import { PaymentWebhookEventModel } from './webhook-event.model';
import { BookingModel } from '../bookings/bookings.model';
import { InventoryHoldModel } from '../bookings/inventory-hold.model';
import { IBookingLean, IInventoryHoldLean } from '../bookings/bookings.types';
import {
  IPaymentLean,
  IPaymentWebhookEventLean,
  CreatePaymentRecordData,
  PaymentStatus,
  PaymentWebhookStatus,
  PaymentProvider,
} from './payments.types';

const MAX_TX_RETRIES = 3;

const isTransientTransactionError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { errorLabels?: string[]; code?: number; message?: string };
  if (Array.isArray(err.errorLabels) && err.errorLabels.includes('TransientTransactionError')) {
    return true;
  }
  if (err.code === 112 || (typeof err.message === 'string' && err.message.includes('WriteConflict'))) {
    return true;
  }
  return false;
};

const isUnsupportedTransactionError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { message?: string; code?: number };
  if (typeof err.message === 'string') {
    return (
      err.message.includes('Transactions are not supported') ||
      err.message.includes('Transaction numbers are only allowed on a replica set member') ||
      err.message.includes('standalone instance')
    );
  }
  return false;
};

export class PaymentsRepository {
  public inMemoryPayments = new Map<string, IPaymentLean>();
  public inMemoryWebhookEvents = new Map<string, IPaymentWebhookEventLean>();
  public inMemoryBookingsRef?: Map<string, IBookingLean>;
  public inMemoryHoldsRef?: Map<string, IInventoryHoldLean>;
  public refundsRepoRef?: { inMemoryRefunds: Map<string, any> };
  public inMemoryNotificationsRef?: Map<string, any>;
  public inMemoryOutboxRef?: Map<string, any>;
  public inMemoryAuditLogsRef?: any[];
  public simulateUnknownCommitResultCount: number = 0;
  private inMemoryTxLock: Promise<void> = Promise.resolve();

  public setBookingMemoryStores(
    bookings: Map<string, IBookingLean>,
    holds: Map<string, IInventoryHoldLean>,
  ): void {
    this.inMemoryBookingsRef = bookings;
    this.inMemoryHoldsRef = holds;
  }

  public setRefundsRepositoryRef(repo: { inMemoryRefunds: Map<string, any> }): void {
    this.refundsRepoRef = repo;
  }

  public setNotificationMemoryStores(
    notifications: Map<string, any>,
    outbox: Map<string, any>,
  ): void {
    this.inMemoryNotificationsRef = notifications;
    this.inMemoryOutboxRef = outbox;
  }

  public setAuditMemoryStore(logs: any[]): void {
    this.inMemoryAuditLogsRef = logs;
  }

  public async withTransaction<T>(fn: (session?: ClientSession) => Promise<T>): Promise<T> {
    const requireTransactions =
      env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';

    if (mongoose.connection.readyState === 0) {
      if (requireTransactions) {
        throw new InternalServerError(
          'Production payment operations require a connected MongoDB replica-set transaction topology',
          'TRANSACTION_REQUIRED',
        );
      }

      // Serialize in-memory transactions to simulate MongoDB write locks and prevent concurrent rollback races
      const previousLock = this.inMemoryTxLock;
      let releaseLock: () => void;
      this.inMemoryTxLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });

      await previousLock;

      try {
        for (let attempt = 1; attempt <= MAX_TX_RETRIES; attempt++) {
          // Snapshot in-memory maps to support transactional rollback simulation in tests
          const paymentsSnapshot = new Map(
            Array.from(this.inMemoryPayments.entries()).map(([k, v]) => [k, { ...v }]),
          );
          const refundsSnapshot = this.refundsRepoRef
            ? new Map(
                Array.from(this.refundsRepoRef.inMemoryRefunds.entries()).map(([k, v]) => [k, { ...v }]),
              )
            : null;
          const bookingsSnapshot = this.inMemoryBookingsRef
            ? new Map(
                Array.from(this.inMemoryBookingsRef.entries()).map(([k, v]) => [k, { ...v }]),
              )
            : null;
          const holdsSnapshot = this.inMemoryHoldsRef
            ? new Map(
                Array.from(this.inMemoryHoldsRef.entries()).map(([k, v]) => [k, { ...v }]),
              )
            : null;
          const webhookEventsSnapshot = new Map(
            Array.from(this.inMemoryWebhookEvents.entries()).map(([k, v]) => [k, { ...v }]),
          );
          const notifsSnapshot = this.inMemoryNotificationsRef
            ? new Map(
                Array.from(this.inMemoryNotificationsRef.entries()).map(([k, v]) => [k, { ...v }]),
              )
            : null;
          const outboxSnapshot = this.inMemoryOutboxRef
            ? new Map(
                Array.from(this.inMemoryOutboxRef.entries()).map(([k, v]) => [k, { ...v }]),
              )
            : null;
          const auditLogsSnapshot = this.inMemoryAuditLogsRef
            ? [...this.inMemoryAuditLogsRef]
            : null;

          try {
            const res = await fn(undefined);

            // In-memory simulation of MongoDB driver commit retry loop for UnknownTransactionCommitResult
            // Note: Genuine driver recovery is verified against MongoDB 7 replica sets via session.withTransaction().
            let commitAttempts = 0;
            while (commitAttempts <= MAX_TX_RETRIES) {
              commitAttempts++;
              try {
                if (this.simulateUnknownCommitResultCount > 0) {
                  this.simulateUnknownCommitResultCount--;
                  const unknownErr = new Error('Simulated UnknownTransactionCommitResult on commitTransaction') as Error & {
                    errorLabels?: string[];
                  };
                  unknownErr.errorLabels = ['UnknownTransactionCommitResult'];
                  throw unknownErr;
                }
                break;
              } catch (commitError: unknown) {
                const labels = (commitError as { errorLabels?: string[] })?.errorLabels;
                if (
                  Array.isArray(labels) &&
                  labels.includes('UnknownTransactionCommitResult') &&
                  commitAttempts < MAX_TX_RETRIES + 1
                ) {
                  // Retry commit acknowledgement ONLY — do NOT re-execute fn()
                  continue;
                }
                throw commitError;
              }
            }

            return res;
          } catch (txError: unknown) {
            // Rollback in-memory stores on failure
            this.inMemoryPayments.clear();
            for (const [k, v] of paymentsSnapshot) {
              this.inMemoryPayments.set(k, v);
            }

            if (refundsSnapshot && this.refundsRepoRef) {
              this.refundsRepoRef.inMemoryRefunds.clear();
              for (const [k, v] of refundsSnapshot) {
                this.refundsRepoRef.inMemoryRefunds.set(k, v);
              }
            }

            if (bookingsSnapshot && this.inMemoryBookingsRef) {
              this.inMemoryBookingsRef.clear();
              for (const [k, v] of bookingsSnapshot) {
                this.inMemoryBookingsRef.set(k, v);
              }
            }

            if (holdsSnapshot && this.inMemoryHoldsRef) {
              this.inMemoryHoldsRef.clear();
              for (const [k, v] of holdsSnapshot) {
                this.inMemoryHoldsRef.set(k, v);
              }
            }

            this.inMemoryWebhookEvents.clear();
            for (const [k, v] of webhookEventsSnapshot) {
              this.inMemoryWebhookEvents.set(k, v);
            }

            if (notifsSnapshot && this.inMemoryNotificationsRef) {
              this.inMemoryNotificationsRef.clear();
              for (const [k, v] of notifsSnapshot) {
                this.inMemoryNotificationsRef.set(k, v);
              }
            }

            if (outboxSnapshot && this.inMemoryOutboxRef) {
              this.inMemoryOutboxRef.clear();
              for (const [k, v] of outboxSnapshot) {
                this.inMemoryOutboxRef.set(k, v);
              }
            }

            if (auditLogsSnapshot && this.inMemoryAuditLogsRef) {
              this.inMemoryAuditLogsRef.length = 0;
              this.inMemoryAuditLogsRef.push(...auditLogsSnapshot);
            }

            if (isTransientTransactionError(txError) && attempt < MAX_TX_RETRIES) {
              await new Promise((resolve) => setTimeout(resolve, attempt * 20));
              continue;
            }

            throw txError;
          }
        }

        throw new InternalServerError(
          'Transaction failed after maximum retries due to concurrent write conflicts',
          'TRANSACTION_RETRY_EXHAUSTED',
        );
      } finally {
        releaseLock!();
      }
    }

    // Connected MongoDB replica set mode: use native driver session.withTransaction()
    // Native withTransaction handles TransientTransactionError and UnknownTransactionCommitResult
    // commit recovery automatically without double-applying business operations.
    const session = await mongoose.startSession();
    try {
      let result: T;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result!;
    } catch (txError: unknown) {
      if (isUnsupportedTransactionError(txError)) {
        if (requireTransactions) {
          throw new InternalServerError(
            'Payment operations require a MongoDB replica set transaction topology',
            'TRANSACTION_REQUIRED',
          );
        }
        return await fn(undefined);
      }
      throw txError;
    } finally {
      await session.endSession();
    }
  }

  public async createPayment(
    data: CreatePaymentRecordData,
    session?: ClientSession,
  ): Promise<IPaymentLean> {
    if (mongoose.connection.readyState === 0) {
      const _id = new Types.ObjectId();
      const now = new Date();
      const lean: IPaymentLean = {
        _id,
        paymentReference: data.paymentReference,
        bookingId: data.bookingId,
        holdId: data.holdId,
        touristAccountId: data.touristAccountId,
        businessProfileId: data.businessProfileId,
        provider: data.provider,
        providerOrderId: data.providerOrderId || null,
        providerPaymentId: null,
        amountPaise: data.amountPaise,
        currency: data.currency,
        status: data.status,
        failureCode: null,
        failureDescription: null,
        reconciliationStatus: null,
        paidAt: null,
        createdAt: now,
        updatedAt: now,
      };
      this.inMemoryPayments.set(_id.toString(), lean);
      return lean;
    }

    const docs = await PaymentModel.create([data], { session });
    return docs[0].toObject();
  }

  public async findPaymentById(
    id: string | Types.ObjectId,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    const idStr = id.toString();
    if (mongoose.connection.readyState === 0) {
      return this.inMemoryPayments.get(idStr) || null;
    }
    return PaymentModel.findById(id).session(session || null).lean<IPaymentLean>().exec();
  }

  public async findPaymentByReference(
    paymentReference: string,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    const refUpper = paymentReference.trim().toUpperCase();
    if (mongoose.connection.readyState === 0) {
      for (const p of this.inMemoryPayments.values()) {
        if (p.paymentReference.toUpperCase() === refUpper) {
          return p;
        }
      }
      return null;
    }
    return PaymentModel.findOne({ paymentReference: refUpper })
      .session(session || null)
      .lean<IPaymentLean>()
      .exec();
  }

  public async findPaymentByProviderOrderId(
    orderId: string,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    if (mongoose.connection.readyState === 0) {
      for (const p of this.inMemoryPayments.values()) {
        if (p.providerOrderId === orderId) {
          return p;
        }
      }
      return null;
    }
    return PaymentModel.findOne({ providerOrderId: orderId })
      .session(session || null)
      .lean<IPaymentLean>()
      .exec();
  }

  public async findPaymentByProviderPaymentId(
    paymentId: string,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    if (mongoose.connection.readyState === 0) {
      for (const p of this.inMemoryPayments.values()) {
        if (p.providerPaymentId === paymentId) {
          return p;
        }
      }
      return null;
    }
    return PaymentModel.findOne({ providerPaymentId: paymentId })
      .session(session || null)
      .lean<IPaymentLean>()
      .exec();
  }

  public async findPaymentByBookingId(
    bookingId: string | Types.ObjectId,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    const bIdStr = bookingId.toString();
    if (mongoose.connection.readyState === 0) {
      for (const p of this.inMemoryPayments.values()) {
        if (p.bookingId.toString() === bIdStr) {
          return p;
        }
      }
      return null;
    }
    return PaymentModel.findOne({ bookingId })
      .sort({ createdAt: -1 })
      .session(session || null)
      .lean<IPaymentLean>()
      .exec();
  }

  public async updatePayment(
    id: string | Types.ObjectId,
    update: Partial<IPaymentLean>,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    const idStr = id.toString();
    if (mongoose.connection.readyState === 0) {
      const p = this.inMemoryPayments.get(idStr);
      if (!p) return null;
      const updated: IPaymentLean = {
        ...p,
        ...update,
        updatedAt: new Date(),
      };
      this.inMemoryPayments.set(idStr, updated);
      return updated;
    }

    return PaymentModel.findByIdAndUpdate(
      id,
      { $set: update },
      { new: true, session },
    )
      .lean<IPaymentLean>()
      .exec();
  }

  public async reserveRefundBalance(
    paymentId: string | Types.ObjectId,
    amountPaise: number,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    const idStr = paymentId.toString();

    if (mongoose.connection.readyState === 0) {
      const p = this.inMemoryPayments.get(idStr);
      if (!p) return null;
      const currentCumulative = p.cumulativeRefundedPaise || 0;
      const currentPending = p.pendingRefundPaise || 0;
      if (currentCumulative + currentPending + amountPaise > p.amountPaise) {
        return null;
      }

      const updated: IPaymentLean = {
        ...p,
        pendingRefundPaise: currentPending + amountPaise,
        status: p.status === PAYMENT_STATUSES.CAPTURED ? PAYMENT_STATUSES.REFUND_PENDING : p.status,
        updatedAt: new Date(),
      };
      this.inMemoryPayments.set(idStr, updated);
      return updated;
    }

    const p = await PaymentModel.findById(paymentId).session(session || null);
    if (!p) return null;
    const currentCumulative = p.cumulativeRefundedPaise || 0;
    const currentPending = p.pendingRefundPaise || 0;
    if (currentCumulative + currentPending + amountPaise > p.amountPaise) {
      return null;
    }

    const updated = await PaymentModel.findOneAndUpdate(
      {
        _id: paymentId,
        $expr: {
          $lte: [
            { $add: [{ $ifNull: ['$cumulativeRefundedPaise', 0] }, { $ifNull: ['$pendingRefundPaise', 0] }, amountPaise] },
            '$amountPaise',
          ],
        },
      },
      {
        $inc: { pendingRefundPaise: amountPaise },
        $set: {
          status: p.status === PAYMENT_STATUSES.CAPTURED ? PAYMENT_STATUSES.REFUND_PENDING : p.status,
        },
      },
      { new: true, session },
    )
      .lean<IPaymentLean>()
      .exec();

    return updated;
  }

  public async settleRefundBalance(
    paymentId: string | Types.ObjectId,
    amountPaise: number,
    latestRefundId: string,
    reason?: string | null,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    const idStr = paymentId.toString();

    if (mongoose.connection.readyState === 0) {
      const p = this.inMemoryPayments.get(idStr);
      if (!p) return null;

      const currentPending = p.pendingRefundPaise || 0;
      if (currentPending < amountPaise) {
        throw new ConflictError(
          `Insufficient pending refund reservation: ${currentPending} < ${amountPaise}`,
          'INSUFFICIENT_PENDING_REFUND_BALANCE',
        );
      }
      const currentCumulative = (p.cumulativeRefundedPaise || 0) + amountPaise;
      if (currentCumulative > p.amountPaise) {
        throw new ConflictError(
          `Cumulative refund exceeds captured payment amount: ${currentCumulative} > ${p.amountPaise}`,
          'EXCESS_CUMULATIVE_REFUND',
        );
      }
      const remainingPending = currentPending - amountPaise;
      const isFullyRefunded = currentCumulative >= p.amountPaise;

      const updated: IPaymentLean = {
        ...p,
        cumulativeRefundedPaise: currentCumulative,
        pendingRefundPaise: remainingPending,
        refundAmountPaise: currentCumulative,
        refundId: latestRefundId,
        refundReason: reason !== undefined ? reason : p.refundReason,
        refundedAt: new Date(),
        status: isFullyRefunded ? PAYMENT_STATUSES.REFUNDED : PAYMENT_STATUSES.CAPTURED,
        reconciliationStatus: isFullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        updatedAt: new Date(),
      };
      this.inMemoryPayments.set(idStr, updated);
      return updated;
    }

    const updatePipeline: any[] = [
      {
        $set: {
          cumulativeRefundedPaise: {
            $add: [{ $ifNull: ['$cumulativeRefundedPaise', 0] }, amountPaise],
          },
          pendingRefundPaise: {
            $subtract: ['$pendingRefundPaise', amountPaise],
          },
          refundAmountPaise: {
            $add: [{ $ifNull: ['$cumulativeRefundedPaise', 0] }, amountPaise],
          },
          refundId: latestRefundId,
          refundedAt: '$$NOW',
          updatedAt: '$$NOW',
          status: {
            $cond: [
              {
                $gte: [
                  { $add: [{ $ifNull: ['$cumulativeRefundedPaise', 0] }, amountPaise] },
                  '$amountPaise',
                ],
              },
              PAYMENT_STATUSES.REFUNDED,
              PAYMENT_STATUSES.CAPTURED,
            ],
          },
          reconciliationStatus: {
            $cond: [
              {
                $gte: [
                  { $add: [{ $ifNull: ['$cumulativeRefundedPaise', 0] }, amountPaise] },
                  '$amountPaise',
                ],
              },
              'REFUNDED',
              'PARTIALLY_REFUNDED',
            ],
          },
          ...(reason !== undefined && reason !== null ? { refundReason: reason } : {}),
        },
      },
    ];

    const updated = await PaymentModel.findOneAndUpdate(
      {
        _id: paymentId,
        pendingRefundPaise: { $gte: amountPaise },
        $expr: {
          $lte: [
            { $add: [{ $ifNull: ['$cumulativeRefundedPaise', 0] }, amountPaise] },
            '$amountPaise',
          ],
        },
      },
      updatePipeline,
      { new: true, session },
    )
      .lean<IPaymentLean>()
      .exec();

    if (!updated) {
      const p = await PaymentModel.findById(paymentId).session(session || null).lean<IPaymentLean>().exec();
      if (!p) return null;
      if ((p.pendingRefundPaise || 0) < amountPaise) {
        throw new ConflictError(
          `Insufficient pending refund reservation: ${p.pendingRefundPaise || 0} < ${amountPaise}`,
          'INSUFFICIENT_PENDING_REFUND_BALANCE',
        );
      }
      throw new ConflictError(
        `Cumulative refund would exceed captured amount: ${(p.cumulativeRefundedPaise || 0) + amountPaise} > ${p.amountPaise}`,
        'EXCESS_CUMULATIVE_REFUND',
      );
    }

    return updated;
  }

  public async releaseRefundBalance(
    paymentId: string | Types.ObjectId,
    amountPaise: number,
    session?: ClientSession,
  ): Promise<IPaymentLean | null> {
    const idStr = paymentId.toString();

    if (mongoose.connection.readyState === 0) {
      const p = this.inMemoryPayments.get(idStr);
      if (!p) return null;
      const currentPending = p.pendingRefundPaise || 0;
      if (currentPending < amountPaise) {
        throw new ConflictError(
          `Insufficient pending refund reservation to release: ${currentPending} < ${amountPaise}`,
          'INSUFFICIENT_PENDING_REFUND_BALANCE',
        );
      }
      const remainingPending = currentPending - amountPaise;
      const updated: IPaymentLean = {
        ...p,
        pendingRefundPaise: remainingPending,
        status: (p.cumulativeRefundedPaise || 0) >= p.amountPaise ? PAYMENT_STATUSES.REFUNDED : PAYMENT_STATUSES.CAPTURED,
        updatedAt: new Date(),
      };
      this.inMemoryPayments.set(idStr, updated);
      return updated;
    }

    const updatePipeline: any[] = [
      {
        $set: {
          pendingRefundPaise: {
            $subtract: ['$pendingRefundPaise', amountPaise],
          },
          status: {
            $cond: [
              {
                $gte: [
                  { $ifNull: ['$cumulativeRefundedPaise', 0] },
                  '$amountPaise',
                ],
              },
              PAYMENT_STATUSES.REFUNDED,
              PAYMENT_STATUSES.CAPTURED,
            ],
          },
          updatedAt: '$$NOW',
        },
      },
    ];

    const updated = await PaymentModel.findOneAndUpdate(
      {
        _id: paymentId,
        pendingRefundPaise: { $gte: amountPaise },
      },
      updatePipeline,
      { new: true, session },
    )
      .lean<IPaymentLean>()
      .exec();

    if (!updated) {
      const p = await PaymentModel.findById(paymentId).session(session || null).lean<IPaymentLean>().exec();
      if (!p) return null;
      throw new ConflictError(
        `Insufficient pending refund reservation to release: ${p.pendingRefundPaise || 0} < ${amountPaise}`,
        'INSUFFICIENT_PENDING_REFUND_BALANCE',
      );
    }

    return updated;
  }

  public async listPayments(filter: {
    touristAccountId?: string | Types.ObjectId;
    status?: PaymentStatus;
    reconciliationStatus?: string;
    page?: number;
    limit?: number;
  }): Promise<{ items: IPaymentLean[]; total: number }> {
    const page = filter.page || 1;
    const limit = filter.limit || 20;
    const skip = (page - 1) * limit;

    if (mongoose.connection.readyState === 0) {
      const all = Array.from(this.inMemoryPayments.values()).filter((p) => {
        if (filter.touristAccountId && p.touristAccountId.toString() !== filter.touristAccountId.toString()) return false;
        if (filter.status && p.status !== filter.status) return false;
        if (filter.reconciliationStatus && p.reconciliationStatus !== filter.reconciliationStatus) return false;
        return true;
      });
      all.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return {
        items: all.slice(skip, skip + limit),
        total: all.length,
      };
    }

    const query: FilterQuery<IPaymentDocument> = {};
    if (filter.touristAccountId) {
      query.touristAccountId = filter.touristAccountId;
    }
    if (filter.status) {
      query.status = filter.status;
    }
    if (filter.reconciliationStatus) {
      query.reconciliationStatus = filter.reconciliationStatus;
    }

    const [items, total] = await Promise.all([
      PaymentModel.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean<IPaymentLean[]>()
        .exec(),
      PaymentModel.countDocuments(query).exec(),
    ]);

    return { items, total };
  }

  public async findWebhookEvent(
    provider: PaymentProvider,
    providerEventId: string,
    session?: ClientSession,
  ): Promise<IPaymentWebhookEventLean | null> {
    if (mongoose.connection.readyState === 0) {
      for (const ev of this.inMemoryWebhookEvents.values()) {
        if (ev.provider === provider && ev.providerEventId === providerEventId) {
          return ev;
        }
      }
      return null;
    }
    return PaymentWebhookEventModel.findOne({ provider, providerEventId })
      .session(session || null)
      .lean<IPaymentWebhookEventLean>()
      .exec();
  }

  public async recordWebhookEvent(
    eventData: Omit<IPaymentWebhookEventLean, '_id' | 'createdAt' | 'updatedAt'>,
    session?: ClientSession,
  ): Promise<IPaymentWebhookEventLean> {
    if (mongoose.connection.readyState === 0) {
      const _id = new Types.ObjectId();
      const now = new Date();
      const lean: IPaymentWebhookEventLean = {
        _id,
        ...eventData,
        createdAt: now,
        updatedAt: now,
      };
      this.inMemoryWebhookEvents.set(_id.toString(), lean);
      return lean;
    }

    const docs = await PaymentWebhookEventModel.create([eventData], { session });
    return docs[0].toObject();
  }

  public async updateWebhookEventStatus(
    id: string | Types.ObjectId,
    status: PaymentWebhookStatus,
    failureCode?: string | null,
    session?: ClientSession,
  ): Promise<IPaymentWebhookEventLean | null> {
    const idStr = id.toString();
    if (mongoose.connection.readyState === 0) {
      const ev = this.inMemoryWebhookEvents.get(idStr);
      if (!ev) return null;
      ev.processingStatus = status;
      if (failureCode !== undefined) ev.failureCode = failureCode;
      ev.processedAt = new Date();
      ev.updatedAt = new Date();
      return ev;
    }

    return PaymentWebhookEventModel.findByIdAndUpdate(
      id,
      {
        $set: {
          processingStatus: status,
          processedAt: new Date(),
          failureCode: failureCode || null,
        },
      },
      { new: true, session },
    )
      .lean<IPaymentWebhookEventLean>()
      .exec();
  }

  /**
   * ATOMIC BOOKING CONFIRMATION & HOLD CONSUMPTION
   *
   * Executes conditionally inside a transaction:
   * 1. If Payment is already CAPTURED, return idempotent success.
   * 2. Inspect Hold:
   *    - If Hold is ACTIVE and expiresAt > now:
   *      Transition Payment to CAPTURED.
   *      Transition Hold to CONSUMED.
   *      Transition Booking to CONFIRMED.
   *    - If Hold is EXPIRED or RELEASED or expiresAt <= now (LATE PAYMENT):
   *      DO NOT confirm Booking!
   *      DO NOT consume Hold!
   *      Mark Payment as CAPTURED with reconciliationStatus = 'FLAGGED_FOR_MANUAL_REVIEW'.
   */
  public async confirmBookingAndConsumeHold(
    params: {
      paymentId: string | Types.ObjectId;
      providerPaymentId: string;
      paidAt?: Date;
    },
    session?: ClientSession,
  ): Promise<{
    payment: IPaymentLean;
    booking: IBookingLean;
    hold: IInventoryHoldLean;
    isLatePayment: boolean;
  }> {
    const now = params.paidAt || new Date();
    const paymentIdStr = params.paymentId.toString();

    // -------------------------------------------------------------------------
    // IN-MEMORY MOCK FOR NON-DB TEST RUNS
    // -------------------------------------------------------------------------
    if (mongoose.connection.readyState === 0) {
      const payment = this.inMemoryPayments.get(paymentIdStr);
      if (!payment) {
        throw new InternalServerError('Payment record not found in store', 'PAYMENT_NOT_FOUND');
      }

      const booking = this.inMemoryBookingsRef?.get(payment.bookingId.toString());
      const hold = this.inMemoryHoldsRef?.get(payment.holdId.toString());

      if (!booking || !hold) {
        throw new InternalServerError('Associated booking or hold not found', 'BOOKING_OR_HOLD_NOT_FOUND');
      }

      // Idempotent short-circuit
      if (payment.status === PAYMENT_STATUSES.CAPTURED) {
        return {
          payment,
          booking,
          hold,
          isLatePayment: payment.reconciliationStatus === 'FLAGGED_FOR_MANUAL_REVIEW',
        };
      }

      const isHoldExpired = hold.status !== INVENTORY_HOLD_STATUSES.ACTIVE || hold.expiresAt.getTime() <= now.getTime();

      if (isHoldExpired) {
        // Late payment branch
        payment.status = PAYMENT_STATUSES.CAPTURED;
        payment.providerPaymentId = params.providerPaymentId;
        payment.paidAt = now;
        payment.reconciliationStatus = 'FLAGGED_FOR_MANUAL_REVIEW';
        payment.failureCode = 'LATE_PAYMENT_HOLD_EXPIRED';
        payment.failureDescription = 'Payment captured after inventory hold expired or was released';
        payment.updatedAt = now;

        return { payment, booking, hold, isLatePayment: true };
      }

      // Valid payment branch
      hold.status = INVENTORY_HOLD_STATUSES.CONSUMED;
      hold.updatedAt = now;

      booking.status = BOOKING_STATUSES.CONFIRMED;
      booking.paidAt = now;
      booking.confirmedAt = now;
      booking.paymentId = payment._id;
      booking.paymentReference = payment.paymentReference;
      booking.updatedAt = now;

      payment.status = PAYMENT_STATUSES.CAPTURED;
      payment.providerPaymentId = params.providerPaymentId;
      payment.paidAt = now;
      payment.updatedAt = now;

      return { payment, booking, hold, isLatePayment: false };
    }

    // -------------------------------------------------------------------------
    // PRODUCTION MONGOOSE / MONGODB REPLICA SET TRANSACTION
    // -------------------------------------------------------------------------
    const payment = await PaymentModel.findById(params.paymentId).session(session || null);
    if (!payment) {
      throw new InternalServerError('Payment record not found', 'PAYMENT_NOT_FOUND');
    }

    const booking = await BookingModel.findById(payment.bookingId).session(session || null);
    const hold = await InventoryHoldModel.findById(payment.holdId).session(session || null);

    if (!booking || !hold) {
      throw new InternalServerError('Associated booking or hold not found', 'BOOKING_OR_HOLD_NOT_FOUND');
    }

    // Idempotent short-circuit
    if (payment.status === PAYMENT_STATUSES.CAPTURED) {
      return {
        payment: payment.toObject(),
        booking: booking.toObject(),
        hold: hold.toObject(),
        isLatePayment: payment.reconciliationStatus === 'FLAGGED_FOR_MANUAL_REVIEW',
      };
    }

    const isHoldExpired = hold.status !== INVENTORY_HOLD_STATUSES.ACTIVE || hold.expiresAt.getTime() <= now.getTime();

    if (isHoldExpired) {
      // Late payment: record captured payment but flag for reconciliation without confirming booking
      payment.status = PAYMENT_STATUSES.CAPTURED;
      payment.providerPaymentId = params.providerPaymentId;
      payment.paidAt = now;
      payment.reconciliationStatus = 'FLAGGED_FOR_MANUAL_REVIEW';
      payment.failureCode = 'LATE_PAYMENT_HOLD_EXPIRED';
      payment.failureDescription = 'Payment captured after inventory hold expired or was released';
      await payment.save({ session });

      return {
        payment: payment.toObject(),
        booking: booking.toObject(),
        hold: hold.toObject(),
        isLatePayment: true,
      };
    }

    // Happy Path: Hold is active and unexpired
    hold.status = INVENTORY_HOLD_STATUSES.CONSUMED;
    await hold.save({ session });

    booking.status = BOOKING_STATUSES.CONFIRMED;
    booking.paidAt = now;
    booking.confirmedAt = now;
    booking.paymentId = payment._id;
    booking.paymentReference = payment.paymentReference;
    await booking.save({ session });

    payment.status = PAYMENT_STATUSES.CAPTURED;
    payment.providerPaymentId = params.providerPaymentId;
    payment.paidAt = now;
    await payment.save({ session });

    return {
      payment: payment.toObject(),
      booking: booking.toObject(),
      hold: hold.toObject(),
      isLatePayment: false,
    };
  }
}

export const paymentsRepository = new PaymentsRepository();
