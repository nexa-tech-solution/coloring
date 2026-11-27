jest.mock('@react-native-firebase/analytics', () => ({}));
jest.mock('@react-native-firebase/crashlytics', () => ({}));
import { cleanEvent } from '../src/telemetry';

test('cleanEvent keeps only Firebase-valid names and primitive params', () => {
  expect(cleanEvent('page_pick', { kind: 'page', n: 2, ok: true })).toEqual({
    name: 'page_pick',
    params: { kind: 'page', n: 2, ok: true },
  });
  for (const bad of ['', '1abc', 'has space', 'firebase_x', 'a'.repeat(41), 7])
    expect(cleanEvent(bad, {})).toBeNull();
  expect(
    cleanEvent('e', {
      obj: {},
      nan: NaN,
      'bad key': 1,
      ga_x: 1,
      long: 'x'.repeat(200),
    }),
  ).toEqual({ name: 'e', params: { long: 'x'.repeat(100) } });
  const many = Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [`k${i}`, i]),
  );
  expect(Object.keys(cleanEvent('e', many)!.params)).toHaveLength(25);
});
