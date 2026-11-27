CREATE TABLE `identity_bindings` (
	`channel` text NOT NULL,
	`bot` text NOT NULL,
	`account` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `identity_bindings_channel_bot_account` ON `identity_bindings` (`channel`,`bot`,`account`);--> statement-breakpoint
CREATE TABLE `pairing_codes` (
	`hash` text PRIMARY KEY NOT NULL,
	`bot` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE `works` ADD `origin` text;