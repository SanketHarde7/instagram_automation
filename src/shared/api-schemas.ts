import { z } from 'zod';
import {
  AI_GENERATE_MODES,
  AI_PROVIDER_IDS,
  COMMENT_GROUP_BYS,
  COMMENT_SORTS,
  COMMENT_STATUSES,
  EVENT_LEVELS,
  MATCH_TYPES,
  REEL_SORTS,
} from './types.js';
import { validateReplyText } from './reply-validator.js';

export const numericIdSchema = z.coerce.number().int().positive();

export const idParamSchema = z.object({
  id: numericIdSchema,
});

export const ruleVariationParamsSchema = z.object({
  id: numericIdSchema,
  variationId: numericIdSchema,
});

export const stringIdParamSchema = z.object({
  id: z.string().trim().min(1),
});

const safeVariationTextSchema = z.string().superRefine((value, ctx) => {
  const result = validateReplyText(value);
  if (!result.valid) {
    for (const issue of result.issues) {
      ctx.addIssue({ code: 'custom', message: issue.message });
    }
  }
});

const keywordsSchema = z
  .array(z.string().trim().min(1, 'Keyword cannot be empty'))
  .transform((items) => items);

export const createRuleSchema = z
  .object({
    name: z.string().trim().min(1, 'Rule name is required').max(120),
    reelId: z.string().trim().min(1).nullable().default(null),
    matchType: z.enum(MATCH_TYPES),
    keywords: keywordsSchema.default([]),
    fuzzyLimit: z.number().int().min(0).max(5).nullable().default(null),
    priority: z.number().int().min(-1000).max(1000).default(0),
    enabled: z.boolean().default(true),
    variations: z
      .array(
        z.object({
          text: safeVariationTextSchema,
          enabled: z.boolean().default(true),
        }),
      )
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.matchType === 'keywords' && data.keywords.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['keywords'],
        message: 'A keywords rule requires at least one keyword.',
      });
    }
    if (data.enabled) {
      const enabledVariations = (data.variations ?? []).filter((v) => v.enabled).length;
      if (enabledVariations === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['variations'],
          message: 'An enabled rule requires at least one enabled variation.',
        });
      }
    }
  });

export const updateRuleSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    reelId: z.string().trim().min(1).nullable().optional(),
    matchType: z.enum(MATCH_TYPES).optional(),
    keywords: keywordsSchema.optional(),
    fuzzyLimit: z.number().int().min(0).max(5).nullable().optional(),
    priority: z.number().int().min(-1000).max(1000).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    error: 'At least one field must be provided.',
  });

export const createVariationSchema = z.object({
  text: safeVariationTextSchema,
  position: z.number().int().min(0).optional(),
  enabled: z.boolean().default(true),
});

export const updateVariationSchema = z
  .object({
    text: safeVariationTextSchema.optional(),
    position: z.number().int().min(0).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    error: 'At least one field must be provided.',
  });

export const commentsQuerySchema = z.object({
  status: z.enum(COMMENT_STATUSES).optional(),
  reelId: z.string().trim().min(1).optional(),
  sort: z.enum(COMMENT_SORTS).default('newest'),
  groupBy: z.enum(COMMENT_GROUP_BYS).default('none'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const reelsQuerySchema = z.object({
  sort: z.enum(REEL_SORTS).default('newest'),
});

export const updateReelSchema = z.object({
  tracked: z.boolean(),
});

export const manualReplySchema = z
  .object({
    text: safeVariationTextSchema,
  })
  .strict();

export const eventsQuerySchema = z.object({
  level: z.enum(EVENT_LEVELS).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const settingsPatchSchema = z
  .object({
    gap_min: z.number().positive().optional(),
    gap_max: z.number().positive().optional(),
    daily_cap: z.number().int().positive().nullable().optional(),
    auto_discover: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    error: 'At least one setting must be provided.',
  });

export const updateAiProvidersSchema = z
  .object({
    providers: z
      .array(
        z
          .object({
            id: z.enum(AI_PROVIDER_IDS),
            enabled: z.boolean(),
            model: z.string().trim().max(200),
          })
          .strict()
          .superRefine((entry, ctx) => {
            if (entry.enabled && entry.model.length === 0) {
              ctx.addIssue({
                code: 'custom',
                path: ['model'],
                message: 'Enter a model ID before enabling this provider.',
              });
            }
          }),
      )
      .min(1),
  })
  .strict();

export const testAiProviderSchema = z
  .object({
    providerId: z.enum(AI_PROVIDER_IDS),
    model: z.string().trim().max(200).optional(),
  })
  .strict();

// Strict schema prevents commenter names or comment text from ever being passed to AI routes.
export const generateAiRepliesSchema = z
  .object({
    mode: z.enum(AI_GENERATE_MODES),
    sourceText: z
      .string()
      .trim()
      .min(1, 'Enter a reply or topic first.')
      .max(2000, 'Input text must be 2000 characters or fewer.'),
    count: z.number().int().min(1).max(10).default(3),
    existingTexts: z.array(z.string().max(2200)).max(50).default([]),
  })
  .strict();

// Strict schema prevents commenter names or comment text from ever being passed to AI routes.
export const improveAiReplySchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(1, 'Write a reply first.')
      .max(2000, 'Reply text must be 2000 characters or fewer.'),
  })
  .strict();

export type CreateRuleInput = z.infer<typeof createRuleSchema>;
export type UpdateRuleInput = z.infer<typeof updateRuleSchema>;
export type CreateVariationInput = z.infer<typeof createVariationSchema>;
export type UpdateVariationInput = z.infer<typeof updateVariationSchema>;
export type SettingsPatchInput = z.infer<typeof settingsPatchSchema>;
export type UpdateAiProvidersInput = z.infer<typeof updateAiProvidersSchema>;
export type TestAiProviderInput = z.infer<typeof testAiProviderSchema>;
export type GenerateAiRepliesInput = z.infer<typeof generateAiRepliesSchema>;
export type ImproveAiReplyInput = z.infer<typeof improveAiReplySchema>;
export type ManualReplyInput = z.infer<typeof manualReplySchema>;
