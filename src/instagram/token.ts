import { z } from 'zod';
import type { InstagramClient } from './client.js';
import { redactSecrets } from './errors.js';

const debugTokenResponseSchema = z.object({
  data: z.object({
    is_valid: z.boolean(),
    expires_at: z.number().optional(),
    data_access_expires_at: z.number().optional(),
    scopes: z.array(z.string()).optional(),
    type: z.string().optional(),
    user_id: z.string().optional(),
    error: z
      .object({
        code: z.number().optional(),
        message: z.string().optional(),
      })
      .optional(),
  }),
});

export interface TokenInfo {
  isValid: boolean;
  expiryKnown: boolean;
  expiresAt: Date | null;
  dataAccessExpiresAt: Date | null;
  scopes: string[];
  type: string | null;
  userId: string | null;
  errorCode: number | null;
  errorMessage: string | null;
}

// Meta uses Unix timestamp 0 to mean "does not expire".
function unixSecondsToDate(seconds: number | undefined): Date | null {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  return new Date(seconds * 1000);
}

export async function checkToken(client: InstagramClient): Promise<TokenInfo> {
  const response = await client.debugToken(debugTokenResponseSchema);
  const { data } = response;

  return {
    isValid: data.is_valid,
    expiryKnown: data.expires_at !== undefined,
    expiresAt: unixSecondsToDate(data.expires_at),
    dataAccessExpiresAt: unixSecondsToDate(data.data_access_expires_at),
    scopes: data.scopes ?? [],
    type: data.type ?? null,
    userId: data.user_id ?? null,
    errorCode: data.error?.code ?? null,
    errorMessage: data.error?.message ? redactSecrets(data.error.message) : null,
  };
}
