import {
  getAPNSToken,
  getInitialNotification,
  getMessaging,
  getToken,
  isDeviceRegisteredForRemoteMessages,
  onNotificationOpenedApp,
  onTokenRefresh,
  registerDeviceForRemoteMessages,
  subscribeToTopic,
  unsubscribeFromTopic,
} from '@react-native-firebase/messaging';
import { AppState, Platform } from 'react-native';
import { trackEvent } from './telemetry';
import {
  RESULTS,
  checkNotifications,
  requestNotifications,
} from 'react-native-permissions';

export const PUSH_TOPIC = 'all';
export type NativePushState = {
  token: string | null;
  enabled: boolean;
  platform: 'ios' | 'android';
};

/** Only same-origin paths; backslashes and control characters can change URL parsing. */
export const isAppPath = (p: unknown): p is string =>
  typeof p === 'string' &&
  /^\/(?!\/)/.test(p) &&
  !p.includes('\\') &&
  !Array.from(p).some(
    character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  );

/** Every tap gets a fresh URL, even if two notifications target the same sheet. */
export function pushNavigationPath(path: string, nonce: string) {
  const hashIndex = path.indexOf('#');
  const base = hashIndex < 0 ? path : path.slice(0, hashIndex);
  const hash = hashIndex < 0 ? '' : path.slice(hashIndex);
  return `${base}${base.includes('?') ? '&' : '?'}_push=${encodeURIComponent(
    nonce,
  )}${hash}`;
}

/** Native owns permission/token lifecycle; the authenticated web app persists it. */
export function setupPush(
  onOpenPath: (path: string) => void,
  onState: (state: NativePushState) => void = () => {},
) {
  let m: ReturnType<typeof getMessaging>;
  try {
    m = getMessaging();
  } catch {
    return undefined;
  }
  let stopped = false;
  let refreshing = false;
  let refreshAgain = false;
  const platform = Platform.OS === 'ios' ? 'ios' : 'android';
  const open = (msg: { data?: Record<string, unknown> } | null) => {
    if (!stopped && msg)
      trackEvent('push_open', {
        type: typeof msg.data?.type === 'string' ? msg.data.type : 'unknown',
      });
    if (!stopped && isAppPath(msg?.data?.path)) {
      onOpenPath(
        pushNavigationPath(
          msg.data.path,
          `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        ),
      );
    }
  };
  const refresh = async (ask: boolean) => {
    if (stopped) return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      const { status } = ask
        ? await requestNotifications(['alert', 'sound', 'badge'])
        : await checkNotifications();
      if (stopped) return;
      if (status !== RESULTS.GRANTED && status !== RESULTS.LIMITED) {
        onState({ token: null, enabled: false, platform });
        await unsubscribeFromTopic(m, PUSH_TOPIC).catch(() => {});
        return;
      }
      if (platform === 'ios') {
        if (!isDeviceRegisteredForRemoteMessages(m))
          await registerDeviceForRemoteMessages(m);
        for (let i = 0; i < 20 && !stopped && !(await getAPNSToken(m)); i++) {
          await new Promise<void>(resolve => setTimeout(resolve, 500));
        }
        if (stopped || !(await getAPNSToken(m))) return;
      }
      const token = await getToken(m);
      if (stopped) return;
      onState({ token, enabled: true, platform });
      await subscribeToTopic(m, PUSH_TOPIC);
    } catch {
      // Retry on foreground/next launch; never log registration tokens.
      if (__DEV__ && !stopped)
        console.warn('[push] setup unavailable; will retry');
    } finally {
      refreshing = false;
      if (refreshAgain && !stopped) {
        refreshAgain = false;
        refresh(false);
      }
    }
  };
  const stopRefresh = onTokenRefresh(m, () => {
    refresh(false);
  });
  const stopOpen = onNotificationOpenedApp(m, open);
  const appState = AppState.addEventListener('change', state => {
    if (state === 'active') refresh(false);
  });
  refresh(true);
  getInitialNotification(m)
    .then(open)
    .catch(() => {});
  return () => {
    stopped = true;
    stopRefresh();
    stopOpen();
    appState.remove();
  };
}
