create table if not exists runtime_registrations (
  id text primary key,
  user_id text not null,
  slug text not null,
  hostname text not null,
  public_url text not null,
  tunnel_id text not null,
  tunnel_name text not null,
  tunnel_target text not null,
  tunnel_token text not null,
  dns_record_id text,
  local_service text not null,
  status text not null,
  created_at text not null,
  updated_at text not null,
  last_token_rotated_at text,
  last_error text
);

create unique index if not exists runtime_registrations_slug_active_idx
on runtime_registrations(slug)
where status != 'revoked';
