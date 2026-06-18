UPDATE `runtime_connector_tokens`
SET `revoked_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE
	`revoked_at` IS NULL
	AND `runtime_id` IN (
		SELECT `id`
		FROM `runtime_registrations`
		WHERE `status` != 'revoked' AND `hostname` LIKE 'rt-%.vynodea.dev'
	);
--> statement-breakpoint
UPDATE `runtime_registrations`
SET
	`connector_token_hash` = '',
	`target_url` = NULL,
	`target_updated_at` = NULL,
	`status` = 'reserved',
	`last_error` = 'Runtime URL changed to rt-<slug>.vynodea.dev. Run vynodea remote connect again.',
	`updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE
	`status` != 'revoked'
	AND `hostname` LIKE 'rt-%.vynodea.dev';
