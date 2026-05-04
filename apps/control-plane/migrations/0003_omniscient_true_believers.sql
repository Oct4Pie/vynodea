ALTER TABLE `runtime_registrations` ADD `connector_token_hash` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `runtime_registrations` ADD `target_url` text;--> statement-breakpoint
ALTER TABLE `runtime_registrations` ADD `target_updated_at` text;--> statement-breakpoint
ALTER TABLE `runtime_registrations` DROP COLUMN `tunnel_id`;--> statement-breakpoint
ALTER TABLE `runtime_registrations` DROP COLUMN `tunnel_name`;--> statement-breakpoint
ALTER TABLE `runtime_registrations` DROP COLUMN `tunnel_target`;--> statement-breakpoint
ALTER TABLE `runtime_registrations` DROP COLUMN `tunnel_token`;--> statement-breakpoint
ALTER TABLE `runtime_registrations` DROP COLUMN `dns_record_id`;--> statement-breakpoint
ALTER TABLE `runtime_registrations` DROP COLUMN `last_token_rotated_at`;
