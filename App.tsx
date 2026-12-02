import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentRef,
} from 'react';
import {
  Alert,
  Animated,
  AppState,
  Easing,
  Image,
  LayoutChangeEvent,
  Linking,
  NativeModules,
  Platform,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import {
  PERMISSIONS,
  RESULTS,
  check,
  openSettings,
  request,
  type Permission,
} from 'react-native-permissions';
import {
  BannerAd,
  BannerAdSize,
  TestIds,
} from 'react-native-google-mobile-ads';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { recordWebError, trackEvent, trackScreen } from './src/telemetry';
import { setupPush, type NativePushState } from './src/push';
import {
  interstitialAdsAvailable,
  showInterstitialAd,
} from './src/interstitialAds';

const { ImageShare } = NativeModules as {
  ImageShare?: {
    saveImage: (dataUrl: string, filename: string) => Promise<void>;
    shareImage: (dataUrl: string, filename: string) => Promise<void>;
  };
};

const MEDIA_PERMISSIONS = Platform.select({
  ios: [PERMISSIONS.IOS.CAMERA, PERMISSIONS.IOS.PHOTO_LIBRARY],
  android:
    Number(Platform.Version) <= 28
      ? [PERMISSIONS.ANDROID.CAMERA, PERMISSIONS.ANDROID.WRITE_EXTERNAL_STORAGE]
      : [PERMISSIONS.ANDROID.CAMERA],
  default: [],
});

const USABLE: string[] = [RESULTS.GRANTED, RESULTS.LIMITED];

async function statusOf(permission: Permission) {
  try {
    return await check(permission);
  } catch {
    return RESULTS.UNAVAILABLE;
  }
}

/** Can the image picker do anything useful, and if not, is Settings the only way back? */
async function readMediaAccess() {
  if (!MEDIA_PERMISSIONS.length) {
    return { ok: true, blocked: false };
  }
  const statuses = await Promise.all(MEDIA_PERMISSIONS.map(statusOf));
  const ok = statuses.some(status => USABLE.includes(status));
  return { ok, blocked: !ok && statuses.includes(RESULTS.BLOCKED) };
}

async function requestMediaPermissions() {
  // Sequential on purpose: the system shows one dialog at a time.
  for (const permission of MEDIA_PERMISSIONS) {
    try {
      // DENIED means "not asked yet, still requestable", so the prompt only
      // shows on first install. BLOCKED/GRANTED are left untouched.
      if ((await statusOf(permission)) === RESULTS.DENIED) {
        await request(permission);
      }
    } catch {
      // Never block app start on a permission failure.
    }
  }
}

// Separate AdMob apps per platform, so the banner units are separate too. A unit only
// serves under the app it was created in — crossing them over yields no fill at best.
const ANDROID_BANNER_UNIT_ID = 'ca-app-pub-3012411444875177/9216172701';
const IOS_BANNER_UNIT_ID = 'ca-app-pub-3012411444875177/2139628460';

// Never the real unit in development: debug traffic against a live ad unit is invalid
// activity, and Google suspends accounts over it.
const BANNER_AD_UNIT_ID = __DEV__
  ? TestIds.ADAPTIVE_BANNER
  : Platform.select({
      ios: IOS_BANNER_UNIT_ID,
      // `default` rather than `android`, because Platform.select without one is typed
      // string | undefined and BannerAd's unitId needs a string.
      default: ANDROID_BANNER_UNIT_ID,
    });

// The web app is a TanStack Router SPA: `/` is the page picker, `/projects/<id>` is the
// canvas. The banner belongs on the picker only — it must never sit under the drawing
// surface, where a misplaced tap on an ad is both terrible UX and an invalid click.
// Whitelist rather than blacklist, so any route added later starts ad-free by default.
const LIST_PATH = '/';
const WEB_ORIGIN = 'https://color-sprite-canvas.vercel.app';
// Android reports the root page without its trailing slash.
const isAppUrl = (url: string) =>
  url === WEB_ORIGIN || url.startsWith(`${WEB_ORIGIN}/`);

/**
 * Reports the SPA's current path to native.
 *
 * `onNavigationStateChange` is no use here: TanStack Router moves between screens with
 * history.pushState, which fires no WebView navigation event on either platform, so the
 * banner would stay stuck on whatever the first page was. Patching the history methods
 * is the only signal that catches every transition. Runs on each full page load; the
 * flag keeps a re-injection from stacking wrappers on top of the previous ones.
 */
const ROUTE_BRIDGE = `
(function () {
  if (window.__routeBridgeInstalled) { return; }
  window.__routeBridgeInstalled = true;
  var post = function () {
    window.ReactNativeWebView.postMessage(
      JSON.stringify({ type: 'ROUTE', path: window.location.pathname }),
    );
  };
  ['pushState', 'replaceState'].forEach(function (name) {
    var original = history[name];
    history[name] = function () {
      var result = original.apply(this, arguments);
      post();
      return result;
    };
  });
  window.addEventListener('popstate', post);
  post();
  // Uncaught page errors go to Crashlytics as non-fatals; capped so an error loop can't flood it.
  var sent = 0;
  var report = function (message, stack) {
    if (sent++ >= 20) { return; }
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'WEB_ERROR', message: String(message || 'Unknown error'), stack: stack ? String(stack) : '',
    }));
  };
  window.addEventListener('error', function (e) {
    report(e.message, e.error && e.error.stack);
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    report(r && r.message ? r.message : r, r && r.stack);
  });
})();
true;
`;

// Tells the web app what this shell can do. `openEmail`: the web sends OPEN_EMAIL and we
// pick the mail app natively — a WebView can't open other apps on its own.
const NATIVE_CAPABILITIES = Platform.select({
  android: `
if (document.documentElement) document.documentElement.style.setProperty('--native-safe-area-top', '${
    StatusBar.currentHeight ?? 0
  }px');
window.__nativeCapabilities = { saveImage: true, shareImage: true, openEmail: true, interstitialAds: ${interstitialAdsAvailable} };
true;
`,
  default: `
window.__nativeCapabilities = { openEmail: true, interstitialAds: ${interstitialAdsAvailable} };
true;
`,
});

// Anything that isn't a web page (googlegmail:, mailto:, tel:, itms-apps:…) belongs to
// another app. Loading it inside the WebView does nothing, so hand it to the OS.
const isExternalUrl = (url: string) =>
  !/^(https?|about|blob|data|file):/i.test(url);

/** googlegmail://co?to=a&subject=b&body=c → mailto:a?subject=b&body=c */
function gmailToMailto(url: string) {
  const query = url.split('?')[1] ?? '';
  const params = query.split('&').filter(Boolean);
  const to = params.find(param => param.startsWith('to='))?.slice(3) ?? '';
  const rest = params.filter(param => !param.startsWith('to=')).join('&');
  return `mailto:${to}${rest ? `?${rest}` : ''}`;
}

/** Try each URL in order until the OS opens one. Gmail app → Mail app → Gmail web. */
async function openFirst(urls: unknown[]) {
  for (const url of urls) {
    if (typeof url !== 'string' || !url) {
      continue;
    }
    try {
      await Linking.openURL(url);
      return;
    } catch {
      // not installed / not allowed: try the next one
    }
  }
}

const TRACK_COLOR = '#F0DDE5';
const GRADIENT_COLORS = ['#E8A0BF', '#9B89E6'];
const GRADIENT_START = { x: 0, y: 0 };
const GRADIENT_END = { x: 1, y: 0 };

// Cruising speed, expressed as the time a full 0→100% sweep would take. Every move
// runs at this speed, so a retarget changes the destination without changing the pace.
const SWEEP_MS = 900;
const MIN_STEP_MS = 90;
const MAX_STEP_MS = 700;
// Once caught up to the last reported value, drift this far into the remaining
// distance...
const CREEP_FRACTION = 0.35;
// ...at a crawl, and never far enough to imply the page is nearly done.
const CREEP_MS = 2600;
const CREEP_CEILING = 0.97;
const FINISH_MAX_MS = 450;
const FADE_MS = 200;

const stepDuration = (distance: number, max: number = MAX_STEP_MS) =>
  Math.min(max, Math.max(MIN_STEP_MS, distance * SWEEP_MS));

function ProgressBar({
  progress,
  done,
  onHidden,
}: {
  progress: number;
  done: boolean;
  onHidden: () => void;
}) {
  const animValue = useRef(new Animated.Value(0)).current;
  const fade = useRef(new Animated.Value(1)).current;
  const [trackWidth, setTrackWidth] = useState(0);
  const [percent, setPercent] = useState(0);
  const bob = useRef(new Animated.Value(0)).current;
  // What the bar is showing *right now*, kept fresh by the listener below. Reading the
  // live value (rather than the last target) is what lets a retarget mid-flight measure
  // the distance it actually has left to travel.
  const shownRef = useRef(0);

  // The label is derived from the animated value, never from the incoming `progress`
  // prop. Reading the prop is what made the text claim 50% while the fill sat at 20%:
  // the prop is the animation's *destination*, and the fill was still on its way there.
  // setState is gated on the whole-percent changing, so this costs at most 100 renders
  // of a single <Text> across the entire load.
  // Splash mascot: gentle float + tilt, looping until the overlay unmounts.
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(bob, {
          toValue: 1,
          duration: 700,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(bob, {
          toValue: 0,
          duration: 700,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [bob]);

  useEffect(() => {
    const id = animValue.addListener(({ value }) => {
      shownRef.current = value;
      const next = Math.round(value * 100);
      setPercent(prev => (prev === next ? prev : next));
    });
    return () => animValue.removeListener(id);
  }, [animValue]);

  useEffect(() => {
    if (done) {
      return;
    }
    // Never travel backwards: WKWebView's estimatedProgress dips when a sub-resource
    // navigates, and the creep below can legitimately drift past the last real report.
    const target = Math.max(progress, shownRef.current);

    const animation = Animated.sequence([
      Animated.timing(animValue, {
        toValue: target,
        duration: stepDuration(target - shownRef.current),
        // Linear on purpose. Progress events arrive in bursts and each one retargets
        // this animation mid-flight. Any easing curve — or a spring, which also starts
        // from rest — drops the bar back to zero velocity on every single event:
        // decelerate, stall, re-accelerate. That stutter is the jank. Constant speed
        // has no velocity discontinuity to see.
        easing: Easing.linear,
        useNativeDriver: true,
      }),
      Animated.timing(animValue, {
        toValue: Math.min(
          CREEP_CEILING,
          target + (1 - target) * CREEP_FRACTION,
        ),
        duration: CREEP_MS,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
    ]);

    // WKWebView can go seconds between progress events. Without the creep the bar
    // freezes in those gaps and then lurches when the next event lands.
    animation.start();
    return () => animation.stop();
  }, [progress, done, animValue]);

  useEffect(() => {
    if (!done) {
      return;
    }
    Animated.sequence([
      Animated.timing(animValue, {
        toValue: 1,
        duration: stepDuration(1 - shownRef.current, FINISH_MAX_MS),
        // The one move that has a known endpoint, so it can afford to land softly.
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
      Animated.timing(fade, {
        toValue: 0,
        duration: FADE_MS,
        easing: Easing.in(Easing.quad),
        useNativeDriver: true,
      }),
    ]).start(({ finished }) => {
      // Unmounting is deferred until the fill has actually reached the end and faded.
      // Tearing the overlay down the instant loading finished used to cut the bar off
      // wherever it happened to be — the harshest jump in the whole sequence.
      if (finished) {
        onHidden();
      }
    });
  }, [done, animValue, fade, onHidden]);

  // Slide a track-coloured cover off to the right instead of growing the fill's width.
  // width is a layout prop, so it cannot use the native driver and animated on the JS
  // thread — the same thread booting the WebView. translateX runs on the UI thread.
  const coverOffset = animValue.interpolate({
    inputRange: [0, 1],
    outputRange: [0, trackWidth],
    extrapolate: 'clamp',
  });

  const onTrackLayout = (e: LayoutChangeEvent) => {
    setTrackWidth(e.nativeEvent.layout.width);
  };

  return (
    <Animated.View style={[styles.overlay, { opacity: fade }]}>
      <View
        style={styles.loadingBox}
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel="Loading"
        accessibilityValue={{ min: 0, max: 100, now: percent }}
      >
        <Animated.View
          style={{
            transform: [
              {
                translateY: bob.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0, -14],
                }),
              },
              {
                rotate: bob.interpolate({
                  inputRange: [0, 1],
                  outputRange: ['-6deg', '6deg'],
                }),
              },
              {
                scale: bob.interpolate({
                  inputRange: [0, 1],
                  outputRange: [1, 1.05],
                }),
              },
            ],
          }}
        >
          <Image
            source={require('./assets/splash-pencil.png')}
            style={styles.splashImage}
            accessibilityIgnoresInvertColors
          />
        </Animated.View>
        <Text style={styles.percentText}>{percent}%</Text>
        <View style={styles.trackContainer} onLayout={onTrackLayout}>
          <LinearGradient
            colors={GRADIENT_COLORS}
            start={GRADIENT_START}
            end={GRADIENT_END}
            style={styles.gradientFill}
          />
          <Animated.View
            style={[
              styles.trackCover,
              { transform: [{ translateX: coverOffset }] },
            ]}
          />
        </View>
      </View>
    </Animated.View>
  );
}

function App() {
  const [progress, setProgress] = useState(0);
  // Two flags, not one: `done` means the page finished loading, `hidden` means the
  // overlay has finished animating itself out. Collapsing them is what let the bar
  // vanish before it reached 100%.
  const [done, setDone] = useState(false);
  const [hidden, setHidden] = useState(false);
  const onOverlayHidden = useCallback(() => setHidden(true), []);
  // Starts null, not '/': until the page reports a route we do not know which screen is
  // showing, and guessing wrong would flash a banner onto the canvas.
  const [path, setPath] = useState<string | null>(null);
  // One screen_view per web route; query strings dropped so ?_push= nonces don't split screens.
  useEffect(() => {
    if (!path) return;
    trackScreen(path.split(/[?#]/)[0] || '/');
  }, [path]);
  // ComponentRef<typeof WebView>, not WebView: the library declares
  // `class WebView<P = undefined> extends Component<WebViewProps & P>`, so a bare
  // `WebView` ref collapses every prop to `never`.
  const webViewRef = useRef<ComponentRef<typeof WebView>>(null);
  // A tapped push carrying `path` swaps the source, which also covers a cold start
  // where the page has not loaded yet (injectJavaScript would be lost).
  const [uri, setUri] = useState(`${WEB_ORIGIN}/`);

  const pushStateRef = useRef<NativePushState | null>(null);
  const trustedPageRef = useRef(false);
  const syncPushState = useCallback((state?: NativePushState) => {
    if (state) pushStateRef.current = state;
    if (!trustedPageRef.current || !pushStateRef.current) return;
    webViewRef.current?.injectJavaScript(
      `window.__nativePush = ${JSON.stringify(pushStateRef.current)};
       window.dispatchEvent(new Event('nativepushchange')); true;`,
    );
  }, []);

  // Push permission state into the page. The web app reads it synchronously in the
  // import button's click handler — awaiting there would drop the user gesture that
  // WKWebView requires to open a file picker.
  const syncMediaAccess = useCallback(async () => {
    const state = await readMediaAccess();
    webViewRef.current?.injectJavaScript(
      `window.__nativeMedia = ${JSON.stringify(state)};
       window.dispatchEvent(new Event('nativemediachange'));
       true;`,
    );
    return state;
  }, []);

  useEffect(() => {
    let stopPush: (() => void) | undefined;
    let cancelled = false;
    (async () => {
      await requestMediaPermissions();
      await syncMediaAccess();
      // After the media prompts: the system shows one permission dialog at a time.
      if (!cancelled) {
        stopPush = setupPush(
          pushPath => setUri(`${WEB_ORIGIN}${pushPath}`),
          syncPushState,
        );
      }
    })();
    return () => {
      cancelled = true;
      stopPush?.();
    };
  }, [syncMediaAccess, syncPushState]);

  // Returning from Settings is the whole point of the flow below, so re-read on foreground.
  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') {
        syncMediaAccess();
      }
    });
    return () => sub.remove();
  }, [syncMediaAccess]);

  const onMessage = useCallback(
    async (event: WebViewMessageEvent) => {
      let message: {
        type?: unknown;
        path?: unknown;
        requestId?: unknown;
        filename?: unknown;
        dataUrl?: unknown;
        url?: unknown;
        gmailUrl?: unknown;
        mailtoUrl?: unknown;
        webUrl?: unknown;
        name?: unknown;
        params?: unknown;
        message?: unknown;
        stack?: unknown;
      };
      try {
        message = JSON.parse(event.nativeEvent.data);
      } catch {
        return;
      }

      const trusted = isAppUrl(event.nativeEvent.url);
      if (message?.type === 'LOG_EVENT') {
        if (trusted) trackEvent(message.name, message.params);
        return;
      }
      if (message?.type === 'WEB_ERROR') {
        if (trusted)
          recordWebError(message.message, message.stack, event.nativeEvent.url);
        return;
      }

      if (message?.type === 'REQUEST_PUSH_STATE') {
        if (trusted) syncPushState();
        return;
      }

      if (message?.type === 'WATCH_INTERSTITIAL_AD') {
        const { requestId } = message;
        if (typeof requestId !== 'string') return;
        // Only the trusted app page may request a full-screen ad.
        if (!trusted) return;
        let earned = false;
        let error: string | undefined;
        try {
          earned = await showInterstitialAd();
        } catch {
          error = 'ads_unavailable';
        }
        trackEvent('interstitial_ad', { earned, failed: !!error });
        webViewRef.current?.injectJavaScript(
          `window.__nativeInterstitialResult?.(${JSON.stringify({
            requestId,
            earned,
            error,
          })}); true;`,
        );
        return;
      }

      if (message?.type === 'ROUTE') {
        if (typeof message.path === 'string') {
          setPath(message.path);
        }
        return;
      }

      // Feedback email: prefer the Gmail app, then the default mail app, then Gmail web.
      if (message?.type === 'OPEN_EMAIL') {
        await openFirst([message.gmailUrl, message.mailtoUrl, message.webUrl]);
        return;
      }

      if (message?.type === 'OPEN_URL') {
        const url = message.url;
        if (typeof url === 'string' && isExternalUrl(url)) {
          await openFirst(
            url.startsWith('googlegmail:') ? [url, gmailToMailto(url)] : [url],
          );
        }
        return;
      }

      if (message?.type === 'SAVE_IMAGE' || message?.type === 'SHARE_IMAGE') {
        if (
          typeof message.requestId !== 'string' ||
          typeof message.filename !== 'string' ||
          typeof message.dataUrl !== 'string' ||
          !ImageShare
        ) {
          return;
        }

        try {
          if (message.type === 'SAVE_IMAGE') {
            await ImageShare.saveImage(message.dataUrl, message.filename);
          } else {
            await ImageShare.shareImage(message.dataUrl, message.filename);
          }
          trackEvent(
            message.type === 'SAVE_IMAGE' ? 'image_save' : 'image_share',
            {
              ok: true,
            },
          );
          webViewRef.current?.injectJavaScript(
            `window.__nativeSaveImageResult?.(${JSON.stringify({
              requestId: message.requestId,
              ok: true,
            })}); true;`,
          );
        } catch {
          trackEvent(
            message.type === 'SAVE_IMAGE' ? 'image_save' : 'image_share',
            {
              ok: false,
            },
          );
          webViewRef.current?.injectJavaScript(
            `window.__nativeSaveImageResult?.(${JSON.stringify({
              requestId: message.requestId,
              ok: false,
            })}); true;`,
          );
        }
        return;
      }

      if (message?.type !== 'REQUEST_MEDIA_ACCESS') {
        return;
      }

      // Prefer a system prompt when one is still possible; only fall back to Settings
      // once the OS has stopped asking.
      let prompted = false;
      for (const permission of MEDIA_PERMISSIONS) {
        if ((await statusOf(permission)) === RESULTS.DENIED) {
          try {
            await request(permission);
            prompted = true;
          } catch {
            // ignore and fall through to the Settings path
          }
        }
      }

      const state = await syncMediaAccess();
      if (state.ok || prompted) {
        return;
      }

      Alert.alert(
        'Allow access to your photos',
        'Coloring needs camera or photo access to add a picture. Turn it on in Settings.',
        [
          { text: 'Not now', style: 'cancel' },
          {
            text: 'Open Settings',
            onPress: () => openSettings().catch(() => {}),
          },
        ],
      );
    },
    [syncMediaAccess, syncPushState],
  );

  return (
    <SafeAreaProvider>
      <StatusBar
        barStyle="dark-content"
        backgroundColor="transparent"
        translucent
      />
      {/* Both platforms draw the web background under the transparent status bar.
          Android receives native inset CSS variables; iOS supplies env(safe-area-inset-top). */}
      <SafeAreaView edges={['left', 'right']} style={styles.container}>
        <WebView
          ref={webViewRef}
          source={{ uri }}
          //source={{ uri: 'http://localhost:8080' }}
          style={styles.webview}
          javaScriptEnabled
          domStorageEnabled
          allowsInlineMediaPlayback
          contentInsetAdjustmentBehavior="never"
          injectedJavaScript={ROUTE_BRIDGE}
          injectedJavaScriptBeforeContentLoaded={NATIVE_CAPABILITIES}
          onMessage={onMessage}
          onShouldStartLoadWithRequest={navRequest => {
            if (isExternalUrl(navRequest.url)) {
              openFirst([navRequest.url]);
              return false;
            }
            return true;
          }}
          onLoadProgress={e => {
            const next = e.nativeEvent.progress;
            // Ignore backwards jumps (WKWebView's estimatedProgress dips when a
            // sub-resource navigates) and sub-percent noise. Returning `prev`
            // makes React bail out, so the busy JS thread skips a whole re-render.
            setProgress(prev => (next > prev + 0.005 ? next : prev));
          }}
          onLoadStart={() => {
            trustedPageRef.current = false;
          }}
          onLoadEnd={event => {
            trustedPageRef.current = isAppUrl(event.nativeEvent.url);
            syncPushState();
            if (Platform.OS === 'android' && trustedPageRef.current) {
              webViewRef.current?.injectJavaScript(NATIVE_CAPABILITIES);
            }
            setDone(true);
            syncMediaAccess();
          }}
        />
        {/* Unmounted rather than hidden on the canvas: an ad that renders where nobody
            can see it still books an impression, which is exactly what AdMob's invalid
            traffic policy prohibits.

            Flush to the bottom edge, with no inset for the home indicator — the
            enclosing SafeAreaView deliberately omits the bottom edge for the same
            reason. The indicator floats over the banner's lower strip. */}
        {path === LIST_PATH && (
          <View style={styles.bannerArea}>
            <BannerAd
              unitId={BANNER_AD_UNIT_ID}
              size={BannerAdSize.ANCHORED_ADAPTIVE_BANNER}
            />
          </View>
        )}
      </SafeAreaView>
      {!hidden && (
        <ProgressBar
          progress={progress}
          done={done}
          onHidden={onOverlayHidden}
        />
      )}
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#ffffff',
  },
  webview: {
    flex: 1,
  },
  bannerArea: {
    backgroundColor: '#ffffff',
    alignItems: 'center',
  },
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#FFF5F8',
  },
  loadingBox: {
    alignItems: 'center',
    width: '80%',
  },
  splashImage: {
    width: 140,
    height: 140,
    marginBottom: 28,
  },
  percentText: {
    fontSize: 28,
    fontWeight: '700',
    color: '#2D2D2D',
    marginBottom: 16,
  },
  trackContainer: {
    width: '100%',
    height: 14,
    borderRadius: 7,
    backgroundColor: TRACK_COLOR,
    overflow: 'hidden',
  },
  gradientFill: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
  },
  trackCover: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: TRACK_COLOR,
  },
});

export default App;
