CREATE TABLE `github_app_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mode` text NOT NULL,
	`app_id` text NOT NULL,
	`app_slug` text NOT NULL,
	`installation_id` text NOT NULL,
	`account_login` text NOT NULL,
	`account_type` text NOT NULL,
	`account_avatar_url` text,
	`repository_selection` text NOT NULL,
	`permissions_json` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_synced_at` text,
	`last_error` text
);
--> statement-breakpoint
CREATE INDEX `github_app_connections_user_idx` ON `github_app_connections` (`user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `github_app_connections_installation_idx` ON `github_app_connections` (`user_id`,`mode`,`installation_id`);
--> statement-breakpoint
CREATE TABLE `github_app_repositories` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`installation_id` text NOT NULL,
	`owner` text NOT NULL,
	`repo` text NOT NULL,
	`full_name` text NOT NULL,
	`clone_url` text NOT NULL,
	`html_url` text NOT NULL,
	`default_branch` text NOT NULL,
	`private` text NOT NULL,
	`permissions_json` text NOT NULL,
	`selected` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `github_app_repositories_user_idx` ON `github_app_repositories` (`user_id`);
--> statement-breakpoint
CREATE INDEX `github_app_repositories_connection_idx` ON `github_app_repositories` (`connection_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `github_app_repositories_connection_full_name_idx` ON `github_app_repositories` (`connection_id`,`full_name`);
