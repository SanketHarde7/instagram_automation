CREATE TABLE `comments` (
	`id` text PRIMARY KEY NOT NULL,
	`reel_id` text NOT NULL,
	`username` text NOT NULL,
	`text` text NOT NULL,
	`commented_at` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`matched_rule_id` integer,
	`matched_keyword` text,
	`match_distance` integer,
	`variation_id` integer,
	`reply_id` text,
	`replied_at` integer,
	`error` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`reel_id`) REFERENCES `reels`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`matched_rule_id`) REFERENCES `rules`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`variation_id`) REFERENCES `variations`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "comments_status" CHECK("comments"."status" in ('pending', 'queued', 'needs_review', 'unmatched', 'sending', 'replied', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE INDEX `comments_status_time` ON `comments` (`status`,`commented_at`);--> statement-breakpoint
CREATE TABLE `engine_state` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'stopped' NOT NULL,
	`paused_until` integer,
	`block_until` integer,
	`gap_multiplier` real DEFAULT 1 NOT NULL,
	`rate_limit_hits` integer DEFAULT 0 NOT NULL,
	`success_streak` integer DEFAULT 0 NOT NULL,
	`slow_replies_left` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	CONSTRAINT "engine_state_single_row" CHECK("engine_state"."id" = 1),
	CONSTRAINT "engine_state_status" CHECK("engine_state"."status" in ('stopped', 'running', 'paused', 'cooldown', 'blocked'))
);
--> statement-breakpoint
CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`level` text NOT NULL,
	`message` text NOT NULL,
	CONSTRAINT "events_level" CHECK("events"."level" in ('info', 'warn', 'error'))
);
--> statement-breakpoint
CREATE TABLE `reels` (
	`id` text PRIMARY KEY NOT NULL,
	`caption` text,
	`permalink` text,
	`comments_count` integer DEFAULT 0 NOT NULL,
	`tracked` integer DEFAULT true NOT NULL,
	`last_synced_at` integer
);
--> statement-breakpoint
CREATE TABLE `rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`reel_id` text,
	`match_type` text NOT NULL,
	`keywords` text DEFAULT '[]' NOT NULL,
	`fuzzy_limit` integer,
	`priority` integer DEFAULT 0 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`rr_index` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`reel_id`) REFERENCES `reels`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "rules_match_type" CHECK("rules"."match_type" in ('any', 'keywords'))
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text
);
--> statement-breakpoint
CREATE TABLE `variations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`rule_id` integer NOT NULL,
	`text` text NOT NULL,
	`position` integer NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`use_count` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`rule_id`) REFERENCES `rules`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `variations_rule` ON `variations` (`rule_id`,`position`);