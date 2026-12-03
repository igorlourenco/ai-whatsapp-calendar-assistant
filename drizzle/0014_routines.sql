CREATE TABLE `routine_log` (
	`routine_id` text NOT NULL,
	`local_date` text NOT NULL,
	`done_at` integer NOT NULL,
	PRIMARY KEY(`routine_id`, `local_date`)
);
--> statement-breakpoint
CREATE TABLE `routines` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`days` text NOT NULL,
	`time` text,
	`period` text,
	`created_at` integer NOT NULL
);
