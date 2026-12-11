import { env } from '../../../config/env';
import { InternalServerError } from '../../../shared/errors/AppError';
import { INotificationProvider } from './notification-provider.interface';
import { FirebaseNotificationProvider } from './firebase.provider';

export class NotificationProviderFactory {
  private static instance: INotificationProvider | null = null;

  public static getProvider(providerName: string = 'FCM'): INotificationProvider {
    if (!this.instance || this.instance.providerName !== providerName) {
      if (providerName.toUpperCase() === 'FCM') {
        const isProduction = env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';

        if (isProduction && env.FIREBASE_SIMULATED === 'true') {
          throw new InternalServerError(
            'FIREBASE_SIMULATED=true is prohibited when NODE_ENV=production',
            'FIREBASE_CONFIGURATION_INVALID',
          );
        }

        // Simulation is strictly restricted to test environment or explicit non-production development
        const isSimulated =
          !isProduction && (env.NODE_ENV === 'test' || env.FIREBASE_SIMULATED === 'true');

        this.instance = new FirebaseNotificationProvider(
          env.FIREBASE_PROJECT_ID,
          env.FIREBASE_CLIENT_EMAIL,
          env.FIREBASE_PRIVATE_KEY,
          isSimulated,
        );
      } else {
        throw new Error(`Unsupported notification provider: ${providerName}`);
      }
    }
    return this.instance;
  }

  public static validateStartupConfiguration(): {
    valid: boolean;
    mode: 'simulated' | 'live';
    error?: string;
  } {
    const provider = this.getProvider('FCM');
    if (provider instanceof FirebaseNotificationProvider) {
      const check = provider.validateConfiguration();
      if (!check.valid) {
        console.error(
          `[NotificationProviderFactory] Firebase FCM configuration invalid (${check.error}). Live push dispatches will fail closed until valid Firebase service-account credentials are configured.`,
        );
      }
      return check;
    }
    return { valid: true, mode: 'live' };
  }

  public static setProvider(provider: INotificationProvider | null): void {
    this.instance = provider;
  }

  public static reset(): void {
    this.instance = null;
  }
}
