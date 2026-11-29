ALTER TABLE `tokens` ADD `id` text;--> statement-breakpoint
ALTER TABLE `tokens` ADD `created_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `tokens_id_unique` ON `tokens` (`id`);