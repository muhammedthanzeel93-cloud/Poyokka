/**
 * Mobile Application Entry Bootstrap
 *
 * Registers Firebase Cloud Messaging's headless background message handler
 * at module entry BEFORE `registerRootComponent(App)` mounts React.
 */

import type { ComponentType } from 'react';
import { mobileNotificationService } from '../services/notification.service';

export interface MobileAppEntryDependencies {
  registerBackgroundHandler?: () => boolean;
  registerRootComponent?: (component: ComponentType<unknown>) => void;
  appComponent?: ComponentType<unknown>;
}

export interface MobileAppEntryResult {
  alreadyBootstrapped: boolean;
  backgroundHandlerRegistered: boolean;
  rootComponentRegistered: boolean;
}

let entryBootstrapped = false;

function resolveDefaultRegisterRootComponent(): (component: ComponentType<unknown>) => void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const expoMod = require('expo') as {
    registerRootComponent?: (component: ComponentType<unknown>) => void;
    default?: {
      registerRootComponent?: (component: ComponentType<unknown>) => void;
    };
  };
  const fn = expoMod?.registerRootComponent ?? expoMod?.default?.registerRootComponent;
  if (typeof fn !== 'function') {
    throw new Error('expo.registerRootComponent is unavailable');
  }
  return fn;
}

function resolveDefaultAppComponent(): ComponentType<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const appMod = require('../../App') as {
    default?: ComponentType<unknown>;
  };
  if (typeof appMod?.default !== 'function') {
    throw new Error('Root App component export is unavailable');
  }
  return appMod.default;
}

export function initializeMobileAppEntry(
  deps: MobileAppEntryDependencies = {},
): MobileAppEntryResult {
  if (entryBootstrapped) {
    return {
      alreadyBootstrapped: true,
      backgroundHandlerRegistered: mobileNotificationService.isBackgroundMessageHandlerRegistered(),
      rootComponentRegistered: true,
    };
  }

  // Must execute outside and prior to React component tree registration
  const registerBg =
    deps.registerBackgroundHandler ??
    (() => mobileNotificationService.registerBackgroundMessageHandler());
  const backgroundHandlerRegistered = Boolean(registerBg());

  const registerRoot = deps.registerRootComponent ?? resolveDefaultRegisterRootComponent();
  const rootApp = deps.appComponent ?? resolveDefaultAppComponent();
  registerRoot(rootApp);

  entryBootstrapped = true;
  return {
    alreadyBootstrapped: false,
    backgroundHandlerRegistered,
    rootComponentRegistered: true,
  };
}

export function isMobileAppEntryBootstrapped(): boolean {
  return entryBootstrapped;
}

export function resetMobileAppEntryForTests(): void {
  entryBootstrapped = false;
}
