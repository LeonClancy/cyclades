ALTER TABLE `chat_sessions` ADD `fast` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `telegram_groups` ADD `default_fast` integer DEFAULT 0 NOT NULL;