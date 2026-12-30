-- For the admin page: every open table, and when each account was last seen.
create function public.tc_rooms_list() returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(code order by code), '[]') from public.tc_rooms;
$$;
revoke execute on function public.tc_rooms_list() from public, anon, authenticated;
grant execute on function public.tc_rooms_list() to service_role;

create or replace function public.tc_users_list() returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'chips', chips, 'admin', admin, 'room', room,
    'idle', floor(extract(epoch from now() - seen))) order by key), '[]') from public.tc_users;
$$;
