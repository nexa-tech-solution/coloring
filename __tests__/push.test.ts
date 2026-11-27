jest.mock('@react-native-firebase/messaging', () => ({}));
jest.mock('react-native-permissions', () => ({ RESULTS: {} }));
import { isAppPath } from '../src/push';

test('push path stays on the web app origin', () => {
  expect(isAppPath('/')).toBe(true);
  expect(isAppPath('/projects/abc')).toBe(true);
  expect(isAppPath('//evil.com')).toBe(false);
  expect(isAppPath('https://evil.com')).toBe(false);
  expect(isAppPath(undefined)).toBe(false);
});
