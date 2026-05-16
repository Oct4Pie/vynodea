CREATE TABLE `runtime_connector_tokens` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`runtime_id` text NOT NULL,
	`created_at` text NOT NULL,
	`last_used_at` text,
	`revoked_at` text
);
--> statement-breakpoint
CREATE INDEX `runtime_connector_tokens_runtime_idx` ON `runtime_connector_tokens` (`runtime_id`);
