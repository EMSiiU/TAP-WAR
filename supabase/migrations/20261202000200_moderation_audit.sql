-- Tabla opcional de auditoría de moderación (solo lectura/escritura vía service_role desde el servidor).
begin;

create table if not exists public.moderation_events (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('suspend', 'lift', 'kick', 'room_close', 'storage_cleanup')),
  actor text not null,
  target text not null,
  detail text not null
);

alter table public.moderation_events enable row level security;
revoke all on table public.moderation_events from public, anon, authenticated;

commit;
