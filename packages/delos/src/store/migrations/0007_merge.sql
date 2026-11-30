CREATE TABLE `merges` (
	`id` text PRIMARY KEY NOT NULL,
	`work_id` text NOT NULL,
	`commit` text NOT NULL,
	`state` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`notified_at` integer,
	FOREIGN KEY (`work_id`) REFERENCES `works`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `merges_active_work` ON `merges` (`work_id`) WHERE "merges"."state" in ('requested', 'merged');--> statement-breakpoint
ALTER TABLE `machines` ADD `repo_features` text DEFAULT '{}' NOT NULL;