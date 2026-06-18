UPDATE `runtime_registrations`
SET
	`hostname` = `slug` || '-rt.vynodea.dev',
	`public_url` = 'https://' || `slug` || '-rt.vynodea.dev',
	`last_error` = 'Runtime URL changed to <slug>-rt.vynodea.dev. Run vynodea remote connect again.',
	`updated_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE
	`status` != 'revoked'
	AND `hostname` LIKE '%.vynodea.dev'
	AND `hostname` NOT LIKE '%-rt.vynodea.dev';
