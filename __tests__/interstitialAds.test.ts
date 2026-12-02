jest.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
(globalThis as { __DEV__?: boolean }).__DEV__ = true;
const callbacks: Record<string, (...args: unknown[]) => void> = {};
const mockShow = jest.fn(() => Promise.resolve());
const mockLoad = jest.fn();
const mockRemove = jest.fn();
jest.mock('react-native-google-mobile-ads', () => ({
  __esModule: true,
  default: () => ({ setRequestConfiguration: () => Promise.resolve() }),
  MaxAdContentRating: { G: 'G' },
  AdEventType: { LOADED: 'loaded', CLOSED: 'closed', ERROR: 'error' },
  TestIds: { INTERSTITIAL: 'test-interstitial' },
  InterstitialAd: {
    createForAdRequest: jest.fn(() => ({
      show: mockShow,
      load: mockLoad,
      addAdEventListener: (
        event: string,
        callback: (...args: unknown[]) => void,
      ) => {
        callbacks[event] = callback;
        return mockRemove;
      },
    })),
  },
}));
const { showInterstitialAd } =
  require('../src/interstitialAds') as typeof import('../src/interstitialAds');
beforeEach(() => {
  jest.clearAllMocks();
});
test('closing a displayed interstitial completes the unlock', async () => {
  const result = showInterstitialAd();
  callbacks.loaded();
  callbacks.closed();
  expect(await result).toBe(true);
  expect(mockShow).toHaveBeenCalledTimes(1);
  expect(mockRemove).toHaveBeenCalledTimes(3);
});
test('ad errors reset the active request so retry works', async () => {
  const result = showInterstitialAd();
  callbacks.error();
  await expect(result).rejects.toThrow('ads_unavailable');
  const retry = showInterstitialAd();
  callbacks.loaded();
  callbacks.closed();
  expect(await retry).toBe(true);
});
test('concurrent requests cannot show overlapping ads', async () => {
  const result = showInterstitialAd();
  await expect(showInterstitialAd()).rejects.toThrow('ads_unavailable');
  callbacks.closed();
  await result;
});

test('close event without displaying an ad does not unlock', async () => {
  const result = showInterstitialAd();
  callbacks.closed();
  expect(await result).toBe(false);
});
