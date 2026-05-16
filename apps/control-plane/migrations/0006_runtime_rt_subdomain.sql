UPDATE `runtime_registrations`
SET
	`hostname` = `slug` || '.rt.vynodea.dev',
	`public_url` = 'https://' || `slug` || '.rt.vynodea.dev',
	`updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE
	`status` != 'revoked'
	AND `hostname` LIKE '%.vynodea.dev'
	AND `hostname` NOT LIKE '%.rt.vynodea.dev';
