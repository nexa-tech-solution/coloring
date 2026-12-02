import { Platform } from 'react-native';
import mobileAds, {
  AdEventType,
  InterstitialAd,
  MaxAdContentRating,
  TestIds,
} from 'react-native-google-mobile-ads';
import units from './interstitialAdUnits.json';

// Play Families policy: kids' app, so every ad request (banner + interstitial) must be
// G-rated and child-directed. Runs at import, before App.tsx renders any ad.
mobileAds()
  .setRequestConfiguration({
    maxAdContentRating: MaxAdContentRating.G,
    tagForChildDirectedTreatment: true,
    tagForUnderAgeOfConsent: true,
  })
  .catch(() => {});

const unitId = __DEV__
  ? TestIds.INTERSTITIAL
  : Platform.OS === 'ios'
  ? units.ios
  : units.android;
export const interstitialAdsAvailable = Boolean(unitId);
let active = false;

export function showInterstitialAd(): Promise<boolean> {
  if (!unitId || active) return Promise.reject(new Error('ads_unavailable'));
  active = true;
  return new Promise((resolve, reject) => {
    let settled = false;
    let displayed = false;
    const listeners: (() => void)[] = [];
    const cleanup = () => {
      if (settled) return false;
      settled = true;
      active = false;
      clearTimeout(timer);
      listeners.forEach(remove => remove());
      return true;
    };
    const fail = () => {
      if (cleanup()) reject(new Error('ads_unavailable'));
    };
    const timer = setTimeout(fail, 240_000);
    try {
      const ad = InterstitialAd.createForAdRequest(unitId, {
        requestNonPersonalizedAdsOnly: true,
      });
      listeners.push(
        ad.addAdEventListener(AdEventType.LOADED, () => {
          displayed = true;
          ad.show().catch(fail);
        }),
      );
      listeners.push(
        ad.addAdEventListener(AdEventType.CLOSED, () => {
          if (cleanup()) resolve(displayed);
        }),
      );
      listeners.push(ad.addAdEventListener(AdEventType.ERROR, fail));
      ad.load();
    } catch {
      fail();
    }
  });
}
