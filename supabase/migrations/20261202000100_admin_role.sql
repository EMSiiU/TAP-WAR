-- Agrega columna de administrador de solo lectura para usuarios en public.profiles.
begin;

alter table public.profiles
  add column if not exists is_admin boolean not null default false;

-- Mantener mínimo privilegio: el navegador no puede modificar is_admin por RLS.
-- Para promover una cuenta manualmente desde el SQL Editor de Supabase:
--   update public.profiles set is_admin = true where lower(username) = lower('tu_username');

commit;
