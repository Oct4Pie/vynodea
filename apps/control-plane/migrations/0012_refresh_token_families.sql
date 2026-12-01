ALTER TABLE `mcp_oauth_refresh_tokens` ADD `family_id` text NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE `mcp_oauth_refresh_tokens` SET `family_id` = `token_hash` WHERE `family_id` = '';
--> statement-breakpoint
CREATE INDEX `mcp_oauth_refresh_tokens_family_idx` ON `mcp_oauth_refresh_tokens` (`family_id`);
