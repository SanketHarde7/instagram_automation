import { z } from 'zod';

const optionalTrimmedString = z
  .string()
  .optional()
  .transform((value) => {
    const trimmed = value?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : undefined;
  });

export function parseApiKeyList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    keys.push(trimmed);
  }
  return keys;
}

const optionalApiKeyList = z
  .string()
  .optional()
  .transform((value) => parseApiKeyList(value));

const envSchema = z.object({
  IG_ACCESS_TOKEN: z.string().trim().min(1, 'IG_ACCESS_TOKEN is required'),
  IG_USER_ID: z.string().trim().min(1, 'IG_USER_ID is required'),
  IG_USERNAME: z.string().trim().min(1, 'IG_USERNAME is required'),
  GRAPH_API_VERSION: z
    .string()
    .trim()
    .regex(/^v\d+\.\d+$/, 'GRAPH_API_VERSION must look like v21.0')
    .default('v21.0'),
  // On a server: start sending again after a restart if it was running before.
  AUTO_RESUME: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  // Login password. Optional on your own PC, required when PUBLIC_URL is set.
  APP_PASSWORD: optionalTrimmedString.refine(
    (value) => value === undefined || value.length >= 12,
    'APP_PASSWORD must be at least 12 characters',
  ),
  // Set only on a server: the https address people open.
  PUBLIC_URL: optionalTrimmedString.refine(
    (value) => value === undefined || (URL.canParse(value) && new URL(value).protocol === 'https:'),
    'PUBLIC_URL must be an https:// address',
  ),
  TURSO_DATABASE_URL: optionalTrimmedString,
  TURSO_AUTH_TOKEN: optionalTrimmedString,
  IG_APP_ID: optionalTrimmedString,
  IG_APP_SECRET: optionalTrimmedString,
  GEMINI_API_KEYS: optionalApiKeyList,
  OPENROUTER_API_KEYS: optionalApiKeyList,
  GROQ_API_KEYS: optionalApiKeyList,
  XAI_API_KEYS: optionalApiKeyList,
  DRY_RUN: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
})
  .superRefine((env, context) => {
    // Half a configuration must not silently fall back to a local file on a server.
    if (Boolean(env.TURSO_DATABASE_URL) !== Boolean(env.TURSO_AUTH_TOKEN)) {
      context.addIssue({
        code: 'custom',
        path: ['TURSO_DATABASE_URL'],
        message: 'set both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN, or neither',
      });
    }
    if (env.PUBLIC_URL && !env.APP_PASSWORD) {
      context.addIssue({
        code: 'custom',
        path: ['APP_PASSWORD'],
        message: 'APP_PASSWORD is required when PUBLIC_URL is set',
      });
    }
    // Free hosts erase their disk on restart. Losing the "replied" records would send twice.
    if (env.PUBLIC_URL && !env.DRY_RUN && !env.TURSO_DATABASE_URL) {
      context.addIssue({
        code: 'custom',
        path: ['TURSO_DATABASE_URL'],
        message: 'LIVE mode on a server needs the Turso database',
      });
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    // Only report field names and messages so secret values can never leak in error output.
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}
