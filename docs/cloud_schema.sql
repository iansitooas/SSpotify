-- Flux — Esquema de base de datos para Supabase (Auth + Sync en la nube)
-- Ejecutá este script completo en: Supabase Dashboard -> SQL Editor -> New Query -> Run

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null default 'Usuario',
  avatar_url text not null default '',
  updated_at timestamptz not null default now()
);

create table if not exists public.user_libraries (
  user_id uuid primary key references auth.users(id) on delete cascade,
  library_json jsonb not null default '{"tracks":[],"playlists":[]}'::jsonb,
  theme text not null default 'pistachio',
  recent_json jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
alter table public.user_libraries enable row level security;

drop policy if exists "Users manage own profile" on public.profiles;
create policy "Users manage own profile"
  on public.profiles
  for all
  using (auth.uid() = id)
  with check (auth.uid() = id);

drop policy if exists "Users manage own library" on public.user_libraries;
create policy "Users manage own library"
  on public.user_libraries
  for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
