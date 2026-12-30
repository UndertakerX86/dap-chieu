-- Everything the control room shows, in one trip. Null when signed out, no tables or accounts unless an admin asks.
create function public.tc_floor(p_token text) returns jsonb language plpgsql set search_path = '' as $$
declare u public.tc_users;
begin
  select x.* into u from public.tc_sessions s join public.tc_users x on x.id = s.user_id where s.token = p_token and s.expires > now();
  if u.id is null then return null; end if;
  if not u.admin then return jsonb_build_object('admin', false); end if;
  if u.seen < now() - interval '5 seconds' then update public.tc_users set seen = now() where id = u.id; end if;
  return jsonb_build_object('admin', true,
    'rooms', (select coalesce(jsonb_agg(jsonb_build_object('room', to_jsonb(r), 'seated',
      (select coalesce(jsonb_object_agg(m.id, jsonb_build_object('chips', m.chips, 'seen', floor(extract(epoch from m.seen) * 1000))), '{}')
       from public.tc_users m where m.room = r.code)) order by r.code), '[]') from public.tc_rooms r),
    'users', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'chips', chips, 'admin', admin, 'room', room,
      'idle', greatest(0, floor(extract(epoch from now() - seen)))) order by key), '[]') from public.tc_users));
end $$;
revoke execute on function public.tc_floor(text) from public, anon, authenticated;
grant execute on function public.tc_floor(text) to service_role;
drop function public.tc_rooms_list();
drop function public.tc_users_list();
