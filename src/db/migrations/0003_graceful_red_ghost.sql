ALTER TABLE `engine_state` ADD `should_run` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `engine_state` ADD `lock_owner` text;--> statement-breakpoint
ALTER TABLE `engine_state` ADD `lock_expires_at` integer;