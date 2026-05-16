UPDATE `runtime_registrations`
SET
	`hostname` = 'rt-' || `slug` || '.vynodea.dev',
	`public_url` = 'https://rt-' || `slug` || '.vynodea.dev',
	`updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE
	`status` != 'revoked'
	AND `hostname` LIKE '%.vynodea.dev'
	AND `hostname` NOT LIKE 'rt-%.vynodea.dev';
