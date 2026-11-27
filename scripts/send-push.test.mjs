import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseOptions,
  buildMessage,
  isUnregistered,
  main,
} from './send-push.mjs';
const args = ['--all', '--type', 'new-coloring', '--title', 'New pictures', '--body', 'Come color!'];
const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-server-key',
};
const recipient = {
  token: 'test-device-registration-token',
  device_id: '11111111-1111-4111-8111-111111111111',
  platform: 'ios',
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const dir = await mkdtemp(join(tmpdir(), 'coloring-push-test-'));
const credentials = join(dir, 'account.json');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
await writeFile(
  credentials,
  JSON.stringify({
    project_id: 'test-project',
    client_email: 'test@example.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }),
);
after(() => rm(dir, { recursive: true, force: true }));
test('target and path validation; send is opt-in', () => {
  assert.equal(parseOptions(args).send, false);
  assert.equal(parseOptions(args).path, '/?open=page-picker');
  const general = ['--all', '--type', 'general', '--title', 'Hi', '--body', 'x'];
  assert.equal(parseOptions(general).path, '');
  assert.deepEqual(
    buildMessage('token', parseOptions(general)).message.data,
    { type: 'general' },
  );
  assert.throws(() => parseOptions(args.slice(3)));
  assert.throws(() => parseOptions([...args, '--type', 'promo']));
  assert.throws(() =>
    parseOptions([
      '--all',
      '--device',
      recipient.device_id,
      '--title',
      'x',
      '--body',
      'x',
    ]),
  );
  for (const path of ['//evil.com', '/\\evil.com', 'https://evil.com'])
    assert.throws(() => parseOptions([...args, '--path', path]));
  assert.deepEqual(
    buildMessage('token', {
      type: 'new-coloring',
      title: 'Hello',
      body: 'World',
      path: '/contests',
    }).message.data,
    { type: 'new-coloring', path: '/contests' },
  );
});
test('dry run reads filtered tokens without contacting Firebase or mutating storage', async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    return json([recipient]);
  };
  const logs = [];
  const result = await main(
    [...args, '--platform', 'ios'],
    env,
    fetcher,
    line => logs.push(line),
  );
  assert.equal(result.sent, 0);
  assert.equal(result.recipients, 1);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('enabled'), 'eq.true');
  assert.equal(new URL(calls[0].url).searchParams.get('platform'), 'eq.ios');
  assert.ok(!logs.join('').includes(recipient.token));
});
test('only UNREGISTERED disables the invalid token; other FCM failures preserve it', async () => {
  for (const code of [
    'UNREGISTERED',
    'INVALID_ARGUMENT',
    'SENDER_ID_MISMATCH',
  ]) {
    const methods = [];
    const fetcher = async (url, options = {}) => {
      if (url === 'https://oauth2.googleapis.com/token')
        return json({ access_token: 'test-oauth', expires_in: 3600 });
      if (url.includes('fcm.googleapis.com'))
        return json(
          {
            error: {
              details: [
                {
                  '@type':
                    'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                  errorCode: code,
                },
              ],
            },
          },
          400,
        );
      methods.push(options.method ?? 'GET');
      return options.method === 'PATCH'
        ? new Response(null, { status: 204 })
        : json([recipient]);
    };
    const stats = await main(
      [...args, '--send'],
      { ...env, GOOGLE_APPLICATION_CREDENTIALS: credentials },
      fetcher,
      () => {},
    );
    assert.equal(stats.failed, 1);
    assert.equal(stats.disabled, code === 'UNREGISTERED' ? 1 : 0);
    assert.equal(methods.includes('PATCH'), code === 'UNREGISTERED');
  }
  assert.equal(isUnregistered({ status: 'INVALID_ARGUMENT' }), false);
});
test('successful send carries deep link and never logs registration tokens', async () => {
  let message;
  const logs = [];
  const fetcher = async (url, options = {}) => {
    if (url === 'https://oauth2.googleapis.com/token')
      return json({ access_token: 'test-oauth', expires_in: 3600 });
    if (url.includes('fcm.googleapis.com')) {
      message = JSON.parse(options.body);
      return json({ name: 'test-message' });
    }
    return json([recipient]);
  };
  const stats = await main(
    [...args, '--send', '--path', '/contests'],
    { ...env, GOOGLE_APPLICATION_CREDENTIALS: credentials },
    fetcher,
    line => logs.push(line),
  );
  assert.equal(stats.sent, 1);
  assert.equal(message.message.data.path, '/contests');
  assert.equal(message.message.token, recipient.token);
  assert.ok(!logs.join('').includes(recipient.token));
});
