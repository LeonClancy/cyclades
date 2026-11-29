CREATE TABLE `accounts` (
	`account` text PRIMARY KEY NOT NULL,
	`after_seq` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `polling` (
	`id` integer PRIMARY KEY NOT NULL,
	`offset` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `questions` (
	`account` text NOT NULL,
	`message_id` integer NOT NULL,
	`work_id` text NOT NULL,
	`kind` text NOT NULL,
	`question_id` text NOT NULL,
	`options` text NOT NULL,
	PRIMARY KEY(`account`, `message_id`),
	FOREIGN KEY (`account`) REFERENCES `accounts`(`account`) ON UPDATE no action ON DELETE cascade
);
