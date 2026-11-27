import {
  getAPNSToken,
  getInitialNotification,
  getMessaging,
  getToken,
  isDeviceRegisteredForRemoteMessages,
  onNotificationOpenedApp,
  registerDeviceForRemoteMessages,
  subscribeToTopic,
} from '@react-native-firebase/messaging';
import { Platform } from 'react-native';
import { RESULTS, requestNotifications } from 'react-native-permissions';

/**
 * Remote pushes from the Firebase console (Messaging > New campaign) to the topic `all`.
 * Add custom data `path` (e.g. `/projects/abc`) to open that page of the web app on tap.
 */
export const PUSH_TOPIC = 'all';

/** Only same-origin paths: `/x` yes, `//evil.com` or `https://…` no. */
export const isAppPath = (p: unknown): p is string =>
  typeof p === 'string' && /^\/(?!\/)/.test(p);

/** Ask permission, join the topic, route taps to `onOpenPath`. Returns cleanup. */
export function setupPush(onOpenPath: (path: string) => void) {
  let m: ReturnType<typeof getMessaging>;
  try {
    m = getMessaging();
  } catch {
    return undefined; // no google-services.json / GoogleService-Info.plist in this build yet
  }
  const open = (msg: { data?: Record<string, unknown> } | null) => {
    const path = msg?.data?.path;
    if (isAppPath(path)) {
      onOpenPath(path);
    }
  };

  // shortcut: failures (no Play services, no network, simulator) are ignored and retried next launch
  (async () => {
    const { status } = await requestNotifications(['alert', 'sound', 'badge']);
    if (status !== RESULTS.GRANTED) {
      return;
    }
    if (Platform.OS === 'ios') {
      // FCM needs the APNs token first, which only exists once registered.
      if (!isDeviceRegisteredForRemoteMessages(m)) {
        await registerDeviceForRemoteMessages(m);
      }
      for (let i = 0; i < 20 && !(await getAPNSToken(m)); i++) {
        await new Promise<void>(r => setTimeout(r, 500));
      }
      if (!(await getAPNSToken(m))) {
        return;
      }
    }
    await subscribeToTopic(m, PUSH_TOPIC);
    if (__DEV__) {
      console.log('[push] FCM token:', await getToken(m));
    }
  })().catch(e => __DEV__ && console.warn('[push] setup failed', e));

  getInitialNotification(m).then(open).catch(() => {});
  return onNotificationOpenedApp(m, open);
}
