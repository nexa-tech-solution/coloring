import {
  getAnalytics,
  logEvent,
  logScreenView,
  setAnalyticsCollectionEnabled,
} from '@react-native-firebase/analytics';
import {
  getCrashlytics,
  log as crashLog,
  recordError,
} from '@react-native-firebase/crashlytics';

type Params = Record<string, string | number | boolean>;

// Firebase rules: names [a-zA-Z][a-zA-Z0-9_]{0,39}, ≤25 params, string values ≤100 chars.
const NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const RESERVED = /^(firebase_|google_|ga_)/;

/** Keeps only Firebase-valid primitives; anything else from the page is dropped. */
export function cleanEvent(
  name: unknown,
  params: unknown,
): { name: string; params: Params } | null {
  if (typeof name !== 'string' || !NAME.test(name) || RESERVED.test(name))
    return null;
  const clean: Params = {};
  if (params && typeof params === 'object') {
    for (const [key, value] of Object.entries(params).slice(0, 25)) {
      if (!NAME.test(key) || RESERVED.test(key)) continue;
      if (typeof value === 'string') clean[key] = value.slice(0, 100);
      else if (typeof value === 'number' && Number.isFinite(value))
        clean[key] = value;
      else if (typeof value === 'boolean') clean[key] = value;
    }
  }
  return { name, params: clean };
}

// Firebase calls throw synchronously when a build has no Firebase config; telemetry must never break the app.
const safe = (run: () => unknown) => {
  try {
    Promise.resolve(run()).catch(() => {});
  } catch {}
};

// Debug builds must not pollute production analytics; the setting persists per install.
safe(() => setAnalyticsCollectionEnabled(getAnalytics(), !__DEV__));

export const trackScreen = (screen: string) =>
  safe(() =>
    logScreenView(getAnalytics(), {
      screen_name: screen,
      screen_class: screen,
    }),
  );

export function trackEvent(name: unknown, params?: unknown) {
  const event = cleanEvent(name, params);
  if (event) safe(() => logEvent(getAnalytics(), event.name, event.params));
}

/** Non-fatal report for an uncaught error inside the WebView page. */
export function recordWebError(message: unknown, stack: unknown, url: string) {
  if (typeof message !== 'string' || !message) return;
  safe(() => {
    const crashlytics = getCrashlytics();
    crashLog(crashlytics, `web: ${url.split(/[?#]/)[0]}`);
    const error = new Error(message.slice(0, 1000));
    if (typeof stack === 'string' && stack) error.stack = stack.slice(0, 8000);
    recordError(crashlytics, error, 'WebError');
  });
}
