#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createSign } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const PUSH_TYPES = ['new-coloring', 'general'];

export function parseOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      all: { type: 'boolean' },
      device: { type: 'string' },
      platform: { type: 'string' },
      title: { type: 'string' },
      body: { type: 'string' },
      type: { type: 'string' },
      path: { type: 'string' },
      limit: { type: 'string', default: '1000' },
      'max-age-days': { type: 'string', default: '90' },
      send: { type: 'boolean', default: false },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return values;
  if (Boolean(values.all) === Boolean(values.device))
    throw new Error(
      'Choose exactly one: --all or --device <Supabase auth UUID>',
    );
  if (
    values.device &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      values.device,
    )
  )
    throw new Error('Invalid device UUID');
  if (values.platform && !['ios', 'android'].includes(values.platform))
    throw new Error('Platform must be ios or android');
  if (!values.title || !values.body)
    throw new Error('--title and --body are required');
  if (!PUSH_TYPES.includes(values.type))
    throw new Error(`--type must be one of: ${PUSH_TYPES.join(', ')}`);
  // Only new-coloring opens the page picker; general just opens the app.
  values.path ??= values.type === 'new-coloring' ? '/?open=page-picker' : '';
  if (
    values.path &&
    (!/^\/(?!\/)/.test(values.path) ||
      /[\\\u0000-\u001f\u007f]/.test(values.path))
  )
    throw new Error('--path must stay within the app');
  if (Buffer.byteLength(values.title + values.body + values.path) > 3000)
    throw new Error('Notification is too large');
  for (const field of ['limit', 'max-age-days']) {
    const count = Number(values[field]);
    if (!Number.isInteger(count) || count < 1 || count > 100000)
      throw new Error(`Invalid --${field}`);
    values[field] = count;
  }
  return values;
}

export function buildMessage(token, options) {
  return {
    message: {
      token,
      notification: { title: options.title, body: options.body },
      data: options.path
        ? { type: options.type, path: options.path }
        : { type: options.type },
      android: { priority: 'high' },
      apns: { payload: { aps: { sound: 'default' } } },
    },
  };
}

export function isUnregistered(error) {
  return (
    error?.details?.some(
      detail =>
        detail['@type'] ===
          'type.googleapis.com/google.firebase.fcm.v1.FcmError' &&
        detail.errorCode === 'UNREGISTERED',
    ) === true
  );
}

async function createGoogleAuth(credentials, fetcher) {
  const account = JSON.parse(await readFile(credentials, 'utf8'));
  if (!account.project_id || !account.client_email || !account.private_key)
    throw new Error('Invalid Firebase service account file');
  let token = '';
  let expires = 0;
  return {
    project: account.project_id,
    async token() {
      if (Date.now() < expires) return token;
      const now = Math.floor(Date.now() / 1000);
      const encode = value =>
        Buffer.from(JSON.stringify(value)).toString('base64url');
      const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
        iss: account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      })}`;
      const signer = createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const assertion = `${unsigned}.${signer.sign(
        account.private_key,
        'base64url',
      )}`;
      const response = await fetcher('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok)
        throw new Error(
          `Google authentication failed (HTTP ${response.status})`,
        );
      const data = await response.json();
      if (!data.access_token)
        throw new Error('Google returned no access token');
      token = data.access_token;
      expires = Date.now() + Math.max(0, Number(data.expires_in) - 60) * 1000;
      return token;
    },
  };
}

export async function main(
  args = process.argv.slice(2),
  env = process.env,
  fetcher = fetch,
  log = console.log,
) {
  const options = parseOptions(args);
  if (options.help) {
    log(
      'Usage: node scripts/send-push.mjs (--all | --device UUID) --type new-coloring|general --title "Title" --body "Message" [--path /contests] [--platform ios|android] [--limit 1000] [--max-age-days 90] [--send]\nWithout --send this only counts recipients. No notifications or database changes.',
    );
    return;
  }
  const base = env.SUPABASE_URL?.replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key)
    throw new Error(
      'Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the script environment',
    );
  if (
    new URL(base).protocol !== 'https:' &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(base)
  )
    throw new Error('Use an HTTPS Supabase URL');
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const rows = [];
  while (rows.length < options.limit) {
    const count = Math.min(500, options.limit - rows.length);
    const query = new URLSearchParams({
      select: 'token,device_id,platform',
      enabled: 'eq.true',
      updated_at: `gte.${new Date(
        Date.now() - options['max-age-days'] * 86400000,
      ).toISOString()}`,
      order: 'token.asc',
      offset: String(rows.length),
      limit: String(count),
    });
    if (options.device) query.set('device_id', `eq.${options.device}`);
    if (options.platform) query.set('platform', `eq.${options.platform}`);
    const response = await fetcher(`${base}/rest/v1/push_tokens?${query}`, {
      headers,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok)
      throw new Error(
        `Reading push tokens failed (HTTP ${response.status}); apply migration 0011 and check service-role credentials`,
      );
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error('Invalid token query response');
    rows.push(...page);
    if (page.length < count) break;
  }
  log(
    `${options.send ? 'Send' : 'Dry run'}: ${
      rows.length
    } eligible devices (limit ${options.limit}, active within ${
      options['max-age-days']
    } days).`,
  );
  if (!options.send || !rows.length)
    return { recipients: rows.length, sent: 0, failed: 0, disabled: 0 };
  if (!env.GOOGLE_APPLICATION_CREDENTIALS)
    throw new Error(
      'Set GOOGLE_APPLICATION_CREDENTIALS to a Firebase service account JSON file',
    );
  const auth = await createGoogleAuth(
    env.GOOGLE_APPLICATION_CREDENTIALS,
    fetcher,
  );
  await auth.token();
  const stats = { recipients: rows.length, sent: 0, failed: 0, disabled: 0 };
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(5, rows.length) }, async () => {
      while (index < rows.length) {
        const row = rows[index++];
        let countedFailure = false;
        try {
          const response = await fetcher(
            `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
              auth.project,
            )}/messages:send`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${await auth.token()}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(buildMessage(row.token, options)),
              signal: AbortSignal.timeout(30000),
            },
          );
          if (response.ok) {
            stats.sent++;
            continue;
          }
          const data = await response.json();
          stats.failed++;
          countedFailure = true;
          // Only UNREGISTERED means permanently invalid. Do not delete tokens on payload/auth errors.
          if (isUnregistered(data.error)) {
            const query = new URLSearchParams({ token: `eq.${row.token}` });
            const disabled = await fetcher(
              `${base}/rest/v1/push_tokens?${query}`,
              {
                method: 'PATCH',
                headers: { ...headers, 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: false }),
                signal: AbortSignal.timeout(30000),
              },
            );
            if (disabled.ok) stats.disabled++;
          }
        } catch {
          if (!countedFailure) stats.failed++;
        }
      }
    }),
  );
  log(JSON.stringify(stats));
  return stats;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main()
    .then(stats => {
      if (stats?.failed) process.exitCode = 1;
    })
    .catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
