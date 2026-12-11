import http from 'http';
import { Application } from 'express';
import { NOTIFICATION_RULES } from '@kerala-tourism/constants';
import { env } from '../config/env';
import { db } from '../config/database';
import { bookingHoldExpiryService } from '../modules/bookings/booking-expiry.service';
import { notificationDeliveryWorker } from '../modules/notifications/delivery/delivery.worker';
import { NotificationProviderFactory } from '../modules/notifications/providers/notification-provider.factory';

export const startServer = async (app: Application): Promise<http.Server> => {
  // 1. Initial database connection must succeed BEFORE accepting requests
  console.info('[Server] Connecting to database prior to opening HTTP port...');
  await db.connect();

  // 1b. Validate notification provider configuration prior to starting background worker
  const fcmValidation = NotificationProviderFactory.validateStartupConfiguration();
  console.info(`[Server] Notification provider initialized (mode=${fcmValidation.mode}, valid=${fcmValidation.valid}).`);

  // 2. Start background room inventory hold expiry worker
  // Periodically scans and expires abandoned holds to prevent Denial of Inventory (DoI)
  const holdExpiryTimer = bookingHoldExpiryService.startPeriodicWorker(
    env.NODE_ENV === 'test' ? 5000 : 60000,
  );
  console.info('[Server] Background room inventory hold expiry worker started.');

  // 2b. Start background notification outbox delivery worker
  // Ensures committed outbox events are delivered durably even across crashes and transient failures
  notificationDeliveryWorker.startPeriodicWorker(
    env.NODE_ENV === 'test' ? 5000 : NOTIFICATION_RULES.WORKER_POLL_INTERVAL_MS,
    { runImmediately: true },
  );
  console.info('[Server] Background notification outbox delivery worker started.');

  // 3. Create HTTP server and start listening
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(env.PORT, () => {
      console.info(`[Server] Kerala Tourism API Server listening on http://${env.HOST}:${env.PORT}`);
      console.info(`[Server] Environment: ${env.NODE_ENV}`);
      console.info(`[Server] Health Endpoint: http://${env.HOST}:${env.PORT}/api/v1/health`);
      resolve();
    });
  });

  // 4. Graceful shutdown handler
  const shutdown = async (signal: string) => {
    console.info(`[Server] Received ${signal}. Initiating graceful shutdown...`);

    // Force exit after 10 seconds if connections or workers fail to drain
    setTimeout(() => {
      console.error('[Server] Forcing shutdown after 10s timeout.');
      process.exit(1);
    }, 10000).unref();

    // Stop background hold expiry worker
    if (holdExpiryTimer) {
      bookingHoldExpiryService.stopPeriodicWorker(holdExpiryTimer);
      console.info('[Server] Background hold expiry worker stopped.');
    }

    // Stop and drain background notification outbox delivery worker prior to DB disconnect
    let workerSafeToDisconnectDb = true;
    try {
      const workerShutdown = await notificationDeliveryWorker.stopPeriodicWorker(
        NOTIFICATION_RULES.SHUTDOWN_DRAIN_TIMEOUT_MS,
      );
      workerSafeToDisconnectDb =
        workerShutdown.remainingDbOperations === 0 && !notificationDeliveryWorker.hasActiveOperations();
      console.info(
        `[Server] Background notification outbox delivery worker stopped (drained=${workerShutdown.drained}, timedOut=${workerShutdown.timedOut}, remainingDbOps=${workerShutdown.remainingDbOperations}).`,
      );
    } catch (workerErr) {
      workerSafeToDisconnectDb = !notificationDeliveryWorker.hasActiveOperations();
      console.error('[Server] Error while stopping notification delivery worker:', workerErr);
    }

    server.close(async () => {
      console.info('[Server] HTTP connections closed.');
      if (!workerSafeToDisconnectDb || notificationDeliveryWorker.hasActiveOperations()) {
        console.warn(
          '[Server] Deferring db.disconnect() because background worker DB operations are still in flight.',
        );
        process.exit(1);
        return;
      }
      try {
        await db.disconnect();
      } catch (err) {
        console.error('[Server] Error while disconnecting database:', err);
      }
      console.info('[Server] Graceful shutdown complete.');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // 5. Global Process Exception & Rejection Protection (RISK-04)
  process.on('unhandledRejection', (reason, promise) => {
    console.error('[Process Fatal] Unhandled Promise Rejection at:', promise, 'reason:', reason);
  });

  process.on('uncaughtException', (err) => {
    console.error('[Process Fatal] Uncaught Exception:', err);
    shutdown('UNCAUGHT_EXCEPTION');
  });

  return server;
};
