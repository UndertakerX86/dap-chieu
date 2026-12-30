-- Accounts and tables for Trải Chiếu. Browsers cannot read any of this: row level security is on with no
-- policies, and every function below can only be called by the "game" Edge Function.
create table public.tc_rooms (
  code text primary key, kind text not null, version int not null default 1,
  state jsonb not null, deadline bigint, updated_at timestamptz not null default now()
);
create table public.tc_users (
  id bigint generated always as identity primary key,
  name text not null, key text not null unique, password text not null,
  chips bigint not null check (chips >= 0), admin boolean not null default false,
  room text references public.tc_rooms(code) on delete set null, -- one table per account
  seen timestamptz not null default now()
);
create index on public.tc_users (room);
create table public.tc_sessions (
  token text primary key, user_id bigint not null references public.tc_users(id) on delete cascade, expires timestamptz not null
);
create index on public.tc_sessions (user_id);
create table public.tc_attempts (slot text primary key, count int not null, until timestamptz not null);

alter table public.tc_rooms enable row level security;
alter table public.tc_users enable row level security;
alter table public.tc_sessions enable row level security;
alter table public.tc_attempts enable row level security;
revoke all on public.tc_rooms, public.tc_users, public.tc_sessions, public.tc_attempts from anon, authenticated;

-- True while a slot has been used at most p_max times in the current window.
create function public.tc_attempt(p_slot text, p_max int, p_seconds int) returns boolean language sql set search_path = '' as $$
  insert into public.tc_attempts as a values (p_slot, 1, now() + make_interval(secs => p_seconds))
  on conflict (slot) do update set
    count = case when a.until < now() then 1 else a.count + 1 end,
    until = case when a.until < now() then excluded.until else a.until end
  returning count <= p_max;
$$;
create function public.tc_clear(p_slot text) returns void language sql set search_path = '' as $$
  delete from public.tc_attempts where slot = p_slot or until < now() - interval '1 day';
$$;

-- The first account ever becomes the admin; the lock keeps two first sign-ups from both getting it.
create function public.tc_register(p_name text, p_key text, p_password text, p_chips bigint) returns bigint language plpgsql set search_path = '' as $$
declare new_id bigint;
begin
  perform pg_advisory_xact_lock(7301);
  insert into public.tc_users (name, key, password, chips, admin)
  values (p_name, p_key, p_password, p_chips, not exists (select 1 from public.tc_users))
  on conflict (key) do nothing returning id into new_id;
  return new_id;
end $$;
create function public.tc_find(p_key text) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id', id, 'password', password) from public.tc_users where key = p_key;
$$;
create function public.tc_open(p_user bigint, p_token text, p_days int) returns void language sql set search_path = '' as $$
  delete from public.tc_sessions where expires < now();
  insert into public.tc_sessions values (p_token, p_user, now() + make_interval(days => p_days));
$$;
create function public.tc_logout(p_token text) returns void language sql set search_path = '' as $$
  delete from public.tc_sessions where token = p_token;
$$;

-- Who is asking, plus the room (their own when p_code is null) and everyone seated in it.
create function public.tc_load(p_token text, p_code text) returns jsonb language plpgsql set search_path = '' as $$
declare u public.tc_users; r public.tc_rooms;
begin
  select x.* into u from public.tc_sessions s join public.tc_users x on x.id = s.user_id where s.token = p_token and s.expires > now();
  if u.id is null then return null; end if;
  if u.seen < now() - interval '5 seconds' then update public.tc_users set seen = now() where id = u.id; end if;
  select * into r from public.tc_rooms where code = coalesce(p_code, u.room);
  return jsonb_build_object(
    'user', jsonb_build_object('id', u.id, 'name', u.name, 'chips', u.chips, 'admin', u.admin, 'room', u.room),
    'room', case when r.code is null then null else to_jsonb(r) end,
    'seated', (select coalesce(jsonb_object_agg(m.id, jsonb_build_object('chips', m.chips, 'seen', floor(extract(epoch from m.seen) * 1000))), '{}')
               from public.tc_users m where m.room = r.code));
end $$;

-- Saves a room only if nobody changed it first, together with the chips won and lost and who sat down or left.
create function public.tc_commit(p_code text, p_kind text, p_version int, p_state jsonb, p_deadline bigint,
  p_deltas jsonb, p_join bigint, p_release bigint[], p_delete boolean) returns text language plpgsql set search_path = '' as $$
begin
  if p_version = 0 then
    delete from public.tc_rooms where updated_at < now() - interval '1 day';
    insert into public.tc_rooms (code, kind, state, deadline) values (p_code, p_kind, p_state, p_deadline) on conflict do nothing;
  else
    update public.tc_rooms set state = p_state, deadline = p_deadline, version = version + 1, updated_at = now()
    where code = p_code and version = p_version;
  end if;
  if not found then return 'conflict'; end if;
  if p_join is not null then
    update public.tc_users set room = p_code where id = p_join and room is null;
    if not found then raise exception 'tc_seated'; end if; -- undoes the write above
  end if;
  update public.tc_users u set chips = greatest(0, u.chips + (d->>'delta')::bigint)
  from jsonb_array_elements(p_deltas) d where u.id = (d->>'id')::bigint;
  update public.tc_users set room = null where id = any(p_release) and room = p_code;
  if p_delete then delete from public.tc_rooms where code = p_code; end if;
  perform realtime.send(jsonb_build_object('v', p_version + 1), 'changed', 'room:' || p_code, false);
  return 'ok';
end $$;

create function public.tc_users_list() returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'chips', chips, 'admin', admin, 'room', room) order by key), '[]') from public.tc_users;
$$;
create function public.tc_set_chips(p_id bigint, p_chips bigint) returns boolean language plpgsql set search_path = '' as $$
declare at text;
begin
  update public.tc_users set chips = p_chips where id = p_id returning room into at;
  if not found then return false; end if;
  if at is not null then perform realtime.send('{}'::jsonb, 'changed', 'room:' || at, false); end if;
  return true;
end $$;

do $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'tc\_%' loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
grant select, insert, update, delete on public.tc_rooms, public.tc_users, public.tc_sessions, public.tc_attempts to service_role;
