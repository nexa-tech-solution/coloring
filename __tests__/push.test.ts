jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    addEventListener: jest.fn(() => ({ remove: mockRemoveAppState })),
  },
}));
const mockRemoveAppState = jest.fn();
const mockStopRefresh = jest.fn();
const mockStopOpen = jest.fn();
const mockGetToken = jest.fn();
const mockPermission = jest.fn();
const mockGetAPNS = jest.fn();
const mockRegisterRemote = jest.fn();
let mockTokenChanged: () => void;
jest.mock('@react-native-firebase/messaging', () => ({
  getMessaging: jest.fn(() => ({})),
  getToken: (...args: unknown[]) => mockGetToken(...args),
  getAPNSToken: (...args: unknown[]) => mockGetAPNS(...args),
  isDeviceRegisteredForRemoteMessages: jest.fn(() => false),
  registerDeviceForRemoteMessages: (...args: unknown[]) =>
    mockRegisterRemote(...args),
  getInitialNotification: jest.fn(() => Promise.resolve(null)),
  onNotificationOpenedApp: jest.fn(() => mockStopOpen),
  onTokenRefresh: jest.fn((_m, callback) => {
    mockTokenChanged = callback;
    return mockStopRefresh;
  }),
  subscribeToTopic: jest.fn(() => Promise.resolve()),
  unsubscribeFromTopic: jest.fn(() => Promise.resolve()),
}));
jest.mock('../src/telemetry', () => ({ trackEvent: jest.fn() }));
jest.mock('react-native-permissions', () => ({
  RESULTS: { GRANTED: 'granted', LIMITED: 'limited' },
  requestNotifications: (...args: unknown[]) => mockPermission(...args),
  checkNotifications: (...args: unknown[]) => mockPermission(...args),
}));
(globalThis as { __DEV__?: boolean }).__DEV__ = true;
const { isAppPath, setupPush, pushNavigationPath } =
  require('../src/push') as typeof import('../src/push');
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
beforeEach(() => {
  jest.clearAllMocks();
  require('react-native').Platform.OS = 'android';
  mockGetAPNS.mockResolvedValue('apns-token');
  mockRegisterRemote.mockResolvedValue(undefined);
  mockPermission.mockResolvedValue({ status: 'granted' });
  mockGetToken.mockResolvedValue('initial-fcm-token');
});
test('push paths cannot escape the app origin', () => {
  expect(isAppPath('/')).toBe(true);
  expect(isAppPath('/contests')).toBe(true);
  for (const path of [
    '//evil.com',
    '/\\evil.com',
    '/a\nb',
    'https://evil.com',
    undefined,
  ])
    expect(isAppPath(path)).toBe(false);
});
test('initial token and rotated token are published; cleanup stops subscriptions', async () => {
  const state = jest.fn();
  const stop = setupPush(jest.fn(), state);
  await flush();
  expect(state).toHaveBeenLastCalledWith({
    token: 'initial-fcm-token',
    enabled: true,
    platform: 'android',
  });
  mockGetToken.mockResolvedValue('rotated-fcm-token');
  mockTokenChanged();
  await flush();
  expect(state).toHaveBeenLastCalledWith({
    token: 'rotated-fcm-token',
    enabled: true,
    platform: 'android',
  });
  stop?.();
  expect(mockStopRefresh).toHaveBeenCalled();
  expect(mockStopOpen).toHaveBeenCalled();
  expect(mockRemoveAppState).toHaveBeenCalled();
});
test('denied notification permission publishes disabled state without fetching a token', async () => {
  mockPermission.mockResolvedValue({ status: 'blocked' });
  const state = jest.fn();
  const stop = setupPush(jest.fn(), state);
  await flush();
  expect(state).toHaveBeenCalledWith({
    token: null,
    enabled: false,
    platform: 'android',
  });
  expect(mockGetToken).not.toHaveBeenCalled();
  stop?.();
});
test('unmount during permission prompt prevents token sync', async () => {
  let permission!: (result: { status: string }) => void;
  mockPermission.mockImplementation(
    () =>
      new Promise(resolve => {
        permission = resolve;
      }),
  );
  const state = jest.fn();
  const stop = setupPush(jest.fn(), state);
  stop?.();
  permission({ status: 'granted' });
  await flush();
  expect(state).not.toHaveBeenCalled();
  expect(mockGetToken).not.toHaveBeenCalled();
});

test('iOS registers for APNs before publishing its FCM token', async () => {
  require('react-native').Platform.OS = 'ios';
  const state = jest.fn();
  const stop = setupPush(jest.fn(), state);
  await flush();
  expect(mockRegisterRemote).toHaveBeenCalledTimes(1);
  expect(mockGetAPNS).toHaveBeenCalled();
  expect(state).toHaveBeenCalledWith({
    token: 'initial-fcm-token',
    enabled: true,
    platform: 'ios',
  });
  stop?.();
});

test('notification targets page picker and keeps repeat taps navigable', () => {
  const first = pushNavigationPath('/?open=page-picker', 'first');
  const second = pushNavigationPath('/?open=page-picker', 'second');
  expect(first).toBe('/?open=page-picker&_push=first');
  expect(second).not.toBe(first);
  expect(pushNavigationPath('/?open=page-picker#top', 'third')).toBe(
    '/?open=page-picker&_push=third#top',
  );
});
