CREATE TABLE `runtime_registrations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`slug` text NOT NULL,
	`hostname` text NOT NULL,
	`public_url` text NOT NULL,
	`tunnel_id` text NOT NULL,
	`tunnel_name` text NOT NULL,
	`tunnel_target` text NOT NULL,
	`tunnel_token` text NOT NULL,
	`dns_record_id` text,
	`local_service` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_token_rotated_at` text,
	`last_error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runtime_registrations_slug_active_idx` ON `runtime_registrations` (`slug`) WHERE "runtime_registrations"."status" != 'revoked';