import { sql } from 'drizzle-orm';
import { check, index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  COMMENT_STATUSES,
  ENGINE_STATUSES,
  EVENT_LEVELS,
  MATCH_TYPES,
} from '../shared/types.js';

export { COMMENT_STATUSES, ENGINE_STATUSES, EVENT_LEVELS, MATCH_TYPES };

// Drizzle's `enum` only checks TypeScript types. This also makes SQLite reject bad values.
const oneOf = (values: readonly string[]) =>
  sql.raw(values.map((value) => `'${value}'`).join(', '));

export const reels = sqliteTable('reels', {
  id: text('id').primaryKey(),
  caption: text('caption'),
  permalink: text('permalink'),
  commentsCount: integer('comments_count').notNull().default(0),
  tracked: integer('tracked', { mode: 'boolean' }).notNull().default(true),
  publishedAt: integer('published_at', { mode: 'timestamp_ms' }),
  lastSyncedAt: integer('last_synced_at', { mode: 'timestamp_ms' }),
});

export const rules = sqliteTable(
  'rules',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    // NULL means the default rule, used for every reel.
    reelId: text('reel_id').references(() => reels.id, { onDelete: 'cascade' }),
    matchType: text('match_type', { enum: MATCH_TYPES }).notNull(),
    keywords: text('keywords', { mode: 'json' }).$type<string[]>().notNull().default([]),
    // NULL means automatic limit based on keyword length.
    fuzzyLimit: integer('fuzzy_limit'),
    priority: integer('priority').notNull().default(0),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    rrIndex: integer('rr_index').notNull().default(0),
  },
  (table) => [check('rules_match_type', sql`${table.matchType} in (${oneOf(MATCH_TYPES)})`)],
);

export const variations = sqliteTable(
  'variations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ruleId: integer('rule_id')
      .notNull()
      .references(() => rules.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    position: integer('position').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    useCount: integer('use_count').notNull().default(0),
  },
  (table) => [index('variations_rule').on(table.ruleId, table.position)],
);

export const comments = sqliteTable(
  'comments',
  {
    // Instagram's comment id as primary key: the same comment can never be stored twice.
    id: text('id').primaryKey(),
    reelId: text('reel_id')
      .notNull()
      .references(() => reels.id, { onDelete: 'cascade' }),
    username: text('username').notNull(),
    text: text('text').notNull(),
    commentedAt: integer('commented_at', { mode: 'timestamp_ms' }).notNull(),
    status: text('status', { enum: COMMENT_STATUSES }).notNull().default('pending'),
    matchedRuleId: integer('matched_rule_id').references(() => rules.id, { onDelete: 'set null' }),
    matchedKeyword: text('matched_keyword'),
    matchDistance: integer('match_distance'),
    variationId: integer('variation_id').references(() => variations.id, { onDelete: 'set null' }),
    manualReplyText: text('manual_reply_text'),
    replyId: text('reply_id'),
    repliedAt: integer('replied_at', { mode: 'timestamp_ms' }),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
  },
  (table) => [
    // The dispatcher always asks for the oldest comment with a given status.
    index('comments_status_time').on(table.status, table.commentedAt),
    check('comments_status', sql`${table.status} in (${oneOf(COMMENT_STATUSES)})`),
  ],
);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<string | number | boolean | null>(),
});

export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    at: integer('at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
    level: text('level', { enum: EVENT_LEVELS }).notNull(),
    message: text('message').notNull(),
  },
  (table) => [check('events_level', sql`${table.level} in (${oneOf(EVENT_LEVELS)})`)],
);

// Kept in the database so a restart cannot forget a block or a cooldown.
export const engineState = sqliteTable(
  'engine_state',
  {
    id: integer('id').primaryKey().default(1),
    status: text('status', { enum: ENGINE_STATUSES }).notNull().default('stopped'),
    pausedUntil: integer('paused_until', { mode: 'timestamp_ms' }),
    blockUntil: integer('block_until', { mode: 'timestamp_ms' }),
    gapMultiplier: real('gap_multiplier').notNull().default(1),
    rateLimitHits: integer('rate_limit_hits').notNull().default(0),
    successStreak: integer('success_streak').notNull().default(0),
    slowRepliesLeft: integer('slow_replies_left').notNull().default(0),
    lastError: text('last_error'),
    // The user's wish (Start pressed, Stop not pressed), so a server restart can resume.
    shouldRun: integer('should_run', { mode: 'boolean' }).notNull().default(false),
    lockOwner: text('lock_owner'),
    lockExpiresAt: integer('lock_expires_at', { mode: 'timestamp_ms' }),
  },
  (table) => [
    check('engine_state_single_row', sql`${table.id} = 1`),
    check('engine_state_status', sql`${table.status} in (${oneOf(ENGINE_STATUSES)})`),
  ],
);
