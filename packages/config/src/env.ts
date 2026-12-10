import { FEED_PROVIDERS, TRADED_SYMBOL } from '@vmgs/core';
import { feedSymbolSchema } from '@vmgs/contracts';
import { z } from 'zod';

const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

/** Each process connects with its own least-privilege role (01_HLD section 8). */
function postgresUrl(role: string) {
  return (
    z
      .url({ protocol: /^postgres(ql)?$/ })
      // An unparsable URL is already reported by the format check above, so it passes here.
      .refine(
        (value) => !URL.canParse(value) || new URL(value).username === role,
        `must connect as database role ${role}`,
      )
  );
}

const publicHost = z.hostname();

const telegramBotToken = z
  .string()
  .regex(/^\d{6,12}:[A-Za-z0-9_-]{30,}$/, 'not a Telegram bot token (from @BotFather)');

/** 32 random bytes as base64 (44 characters) or hex (64 characters). */
const encryptionKey = z
  .string()
  .regex(/^([A-Za-z0-9+/]{43}=|[0-9a-fA-F]{64})$/, 'must be 32 random bytes as base64 or hex');

const vapidPublicKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{87}$/, 'VAPID public key (87 base64url characters)');
const vapidPrivateKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'VAPID private key (43 base64url characters)');
const vapidSubject = z
  .string()
  .regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/, 'VAPID subject must be mailto: or https:');

const baseShape = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  // 01_HLD section 8: TLS verification is never disabled, not even in development.
  NODE_TLS_REJECT_UNAUTHORIZED: z
    .string()
    .optional()
    .refine((value) => value !== '0', 'TLS verification must not be disabled'),
  // The most connections that one process opens. The default is what each process was built for (the worker 8, the api
  // 10); a database with a small limit (Aiven's free one allows 20 for everything) needs less, so that the worker and
  // the api together never ask for more than the server gives.
  DATABASE_POOL_MAX: z.coerce.number().pipe(z.int().min(1).max(20)).optional(),
  // The soft limit of the database in GB (decimal, as the System page shows it). The default is 10; a managed database with a
  // small plan (Aiven's free one is 1 GB) needs less, so that the size guard shortens the ticks before the host refuses writes.
  DB_SOFT_LIMIT_GB: z.coerce.number().pipe(z.number().min(0.05).max(1000)).optional(),
  // The CA of a database that is reached over TLS (a managed Postgres), as text, for a host that cannot mount a file
  // for NODE_EXTRA_CA_CERTS. Line breaks may be written as \n so that it fits one line.
  DATABASE_CA_PEM: z
    .string()
    .refine(
      (value) => value.replaceAll('\\n', '\n').includes('-----BEGIN CERTIFICATE-----'),
      'must be the PEM text of a certificate (-----BEGIN CERTIFICATE-----)',
    )
    .optional(),
};

/** An origin as a browser writes it in `Origin`: scheme, host and port, no path and no trailing slash. */
const siteOrigin = z
  .string()
  .refine((value) => URL.canParse(value) && new URL(value).origin === value, {
    error: 'must be an origin like https://example.org (no path, no trailing slash)',
  });

/**
 * Environment of the `api` process. `SITE_ORIGIN` is the only origin that may change anything (04 section 1); it is
 * `https://PUBLIC_HOST` unless set, which a development setup does (`http://localhost:5173`). Behind Caddy
 * `API_TRUSTED_PROXY_HOPS` is 1: the client is then the address Caddy saw, not what the client wrote in
 * `X-Forwarded-For`. With 0 (the default) that header is ignored altogether.
 */
export const apiEnvSchema = z
  .object({
    ...baseShape,
    PUBLIC_HOST: publicHost,
    API_PORT: z.coerce.number().pipe(z.int().min(1).max(65535)).default(3000),
    API_TRUSTED_PROXY_HOPS: z.coerce.number().pipe(z.int().min(0).max(3)).default(0),
    SITE_ORIGIN: siteOrigin.optional(),
    DATABASE_URL_API: postgresUrl('vmgs_api'),
    APP_ENCRYPTION_KEY: encryptionKey,
    VAPID_PUBLIC_KEY: vapidPublicKey.optional(),
    // What the container runs (`deploy/scripts/entry.sh`). With `both` the api watches the worker next to it and ends the
    // container when the worker is silent, so that the host starts it again.
    VMGS_ROLE: z.enum(['worker', 'site', 'both']).optional(),
  })
  .check((ctx) => {
    const { NODE_ENV, SITE_ORIGIN } = ctx.value;
    if (
      NODE_ENV === 'production' &&
      SITE_ORIGIN !== undefined &&
      !SITE_ORIGIN.startsWith('https://')
    ) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message: 'the site origin must be https in production',
        path: ['SITE_ORIGIN'],
      });
    }
  });
export type ApiEnv = z.infer<typeof apiEnvSchema>;

/** The origin of the site: where the API accepts changes from. */
export function siteOriginOf(env: Pick<ApiEnv, 'PUBLIC_HOST' | 'SITE_ORIGIN'>): string {
  return env.SITE_ORIGIN ?? `https://${env.PUBLIC_HOST}`;
}

/** Environment of the owner commands (`pnpm api:cli`): they need the database and nothing else. */
export const apiCliEnvSchema = z.object({
  ...baseShape,
  DATABASE_URL_API: postgresUrl('vmgs_api'),
});
export type ApiCliEnv = z.infer<typeof apiCliEnvSchema>;

/** Environment of the `worker` process. Web Push needs all three VAPID values or none. */
export const workerEnvSchema = z
  .object({
    ...baseShape,
    PUBLIC_HOST: publicHost,
    DATABASE_URL_WORKER: postgresUrl('vmgs_worker'),
    // No default on purpose: a wrong provider would silently turn live data into replay or the reverse.
    FEED_PROVIDER: z.enum(FEED_PROVIDERS),
    FEED_SYMBOLS: z
      .string()
      .default(`${TRADED_SYMBOL},DXY,XAGUSD`)
      .transform((text) => text.split(',').map((symbol) => symbol.trim()))
      .pipe(z.array(feedSymbolSchema).min(1))
      .refine((symbols) => new Set(symbols).size === symbols.length, 'duplicate symbol')
      .refine((symbols) => symbols.includes(TRADED_SYMBOL), `must include ${TRADED_SYMBOL}`),
    TELEGRAM_BOT_TOKEN: telegramBotToken.optional(),
    // A second bot for what is not a signal (the alert bot): see `SIGNAL_BOT_KINDS` of the core. Without it one bot tells all.
    TELEGRAM_ALERT_BOT_TOKEN: telegramBotToken.optional(),
    VAPID_PUBLIC_KEY: vapidPublicKey.optional(),
    VAPID_PRIVATE_KEY: vapidPrivateKey.optional(),
    VAPID_SUBJECT: vapidSubject.optional(),
    HEALTHCHECKS_PING_URL: z.url({ protocol: /^https$/ }).optional(),
    // The port of a small health page, for a host that runs a container only if it answers on PORT. Not set on the VM.
    PORT: z.coerce.number().pipe(z.int().min(1).max(65535)).optional(),
  })
  .check((ctx) => {
    const vapid = [
      ctx.value.VAPID_PUBLIC_KEY,
      ctx.value.VAPID_PRIVATE_KEY,
      ctx.value.VAPID_SUBJECT,
    ];
    const present = vapid.filter((value) => value !== undefined).length;
    if (present !== 0 && present !== vapid.length) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        message: 'set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT together, or none',
        path: ['VAPID_PUBLIC_KEY'],
      });
    }
    // The alert bot only takes what the signal bot leaves, and the chat is the one that the signal bot is linked to.
    if (ctx.value.TELEGRAM_ALERT_BOT_TOKEN !== undefined) {
      if (ctx.value.TELEGRAM_BOT_TOKEN === undefined) {
        ctx.issues.push({
          code: 'custom',
          input: ctx.value,
          message: 'TELEGRAM_ALERT_BOT_TOKEN needs TELEGRAM_BOT_TOKEN (the signal bot) as well',
          path: ['TELEGRAM_ALERT_BOT_TOKEN'],
        });
      } else if (ctx.value.TELEGRAM_ALERT_BOT_TOKEN === ctx.value.TELEGRAM_BOT_TOKEN) {
        ctx.issues.push({
          code: 'custom',
          input: ctx.value,
          message:
            'the alert bot must be another bot than the signal bot (make a second one with @BotFather)',
          path: ['TELEGRAM_ALERT_BOT_TOKEN'],
        });
      }
    }
  });
export type WorkerEnv = z.infer<typeof workerEnvSchema>;

/** Environment of the research tools (`tools/research`): they write history with the rights of the worker role. */
export const researchEnvSchema = z.object({
  ...baseShape,
  DATABASE_URL_WORKER: postgresUrl('vmgs_worker'),
});
export type ResearchEnv = z.infer<typeof researchEnvSchema>;

/** A role password made by `openssl rand -hex 24`: it goes into a URL, so it has no character that needs escaping. */
const rolePassword = z
  .string()
  .regex(/^[A-Za-z0-9_-]{24,128}$/, 'at least 24 letters, digits, _ or - (openssl rand -hex 24)');

/**
 * Environment of the deploy step that migrates the schema and gives the application roles their passwords (B31).
 * It connects as the schema owner, so it is the only process that holds that URL. The password of a role that is
 * not set is not touched, so the api role can be set when the api is deployed.
 */
export const adminEnvSchema = z.object({
  DATABASE_URL_ADMIN: z.url({ protocol: /^postgres(ql)?$/ }),
  DB_PASSWORD_WORKER: rolePassword,
  DB_PASSWORD_API: rolePassword.optional(),
  DB_PASSWORD_BACKUP: rolePassword.optional(),
});
export type AdminEnv = z.infer<typeof adminEnvSchema>;

/** Variables read by the backup scripts; validated by the CLI before a backup runs. */
export const backupEnvSchema = z.object({
  DATABASE_URL_BACKUP: postgresUrl('vmgs_backup'),
  BACKUP_AGE_RECIPIENT: z
    .string()
    .regex(/^age1[a-z0-9]{58}$/, 'must be an age public key (age1...)'),
  BACKUP_RCLONE_REMOTE: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+:\S*$/, 'must look like remote:bucket/path'),
  // Healthchecks.io checks of the backup and of the restore drill (a failed run pings /fail, a missed one alerts).
  HEALTHCHECKS_BACKUP_URL: z.url({ protocol: /^https$/ }).optional(),
  HEALTHCHECKS_DRILL_URL: z.url({ protocol: /^https$/ }).optional(),
});
export type BackupEnv = z.infer<typeof backupEnvSchema>;

export class EnvError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid environment:\n${problems.map((problem) => `  ${problem}`).join('\n')}`);
    this.name = 'EnvError';
    this.problems = problems;
  }
}

/**
 * Validates an environment. Empty values count as unset (a `.env` line like `VAR=`).
 * Problems name the variable and the rule, never the value, so secrets cannot leak into logs.
 */
export function parseEnv<S extends z.ZodType>(
  schema: S,
  source: Readonly<Record<string, string | undefined>>,
): z.output<S> {
  const filtered = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));
  const result = schema.safeParse(filtered);
  if (result.success) return result.data;
  throw new EnvError(
    result.error.issues.map(
      (issue) => `${issue.path.map(String).join('.') || '(env)'}: ${issue.message}`,
    ),
  );
}
