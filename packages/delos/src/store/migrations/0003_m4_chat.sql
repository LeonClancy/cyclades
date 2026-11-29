CREATE TABLE `chat_messages` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`session_id` text NOT NULL,
	`role` text NOT NULL,
	`speaker` text,
	`actor_account` text,
	`text` text NOT NULL,
	`agent` text NOT NULL,
	`created_at` text NOT NULL,
	`turn_id` text,
	`pending` integer DEFAULT false NOT NULL,
	`notification` text,
	FOREIGN KEY (`session_id`) REFERENCES `chat_sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chat_messages_id_unique` ON `chat_messages` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `chat_messages_turn_id_unique` ON `chat_messages` (`turn_id`);--> statement-breakpoint
CREATE INDEX `chat_messages_session_sequence` ON `chat_messages` (`session_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `chat_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`channel` text NOT NULL,
	`bot` text NOT NULL,
	`chat_id` text NOT NULL,
	`kind` text NOT NULL,
	`agent` text NOT NULL,
	`model` text,
	`effort` text,
	`machine` text,
	`machine_id` text,
	`mode` text NOT NULL,
	`active` integer NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chat_sessions_active_scope` ON `chat_sessions` (`channel`,`bot`,`chat_id`,`kind`) WHERE "chat_sessions"."active" = 1;--> statement-breakpoint
CREATE TABLE `telegram_groups` (
	`channel` text NOT NULL,
	`bot` text NOT NULL,
	`chat_id` text NOT NULL,
	`title` text,
	`trigger` text NOT NULL,
	`default_agent` text NOT NULL,
	`default_model` text,
	`default_effort` text,
	`machine` text,
	PRIMARY KEY(`channel`, `bot`, `chat_id`)
);
