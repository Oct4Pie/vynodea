CREATE TABLE `setup_codes` (
	`code_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`runtime_id` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL
);
