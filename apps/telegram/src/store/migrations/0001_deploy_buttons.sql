CREATE TABLE `deployment_buttons` (
	`account` text NOT NULL,
	`deployment_id` text NOT NULL,
	`message_id` integer NOT NULL,
	PRIMARY KEY(`account`, `deployment_id`),
	FOREIGN KEY (`account`) REFERENCES `accounts`(`account`) ON UPDATE no action ON DELETE cascade
);
