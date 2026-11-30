CREATE TABLE `deployments` (
	`id` text PRIMARY KEY NOT NULL,
	`machine_id` text NOT NULL,
	`repo` text NOT NULL,
	`state` text NOT NULL,
	`preview` text,
	`step` text,
	`origin` text NOT NULL,
	`updated_at` integer NOT NULL,
	`notified_at` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deployments_active_machine` ON `deployments` (`machine_id`) WHERE "deployments"."state" in ('preparing', 'ready', 'deploying');