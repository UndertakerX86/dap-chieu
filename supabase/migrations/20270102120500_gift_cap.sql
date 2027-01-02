-- The two-hourly gift only tops people up to 100,000 chips. Whoever has more keeps it and gets nothing.
create or replace function public.tc_gift() returns void language plpgsql set search_path = '' as $$
begin
  update public.tc_users set chips = least(100000, chips + 10000) where chips < 100000;
  -- Tables between hands show the new stacks at once; a hand being played keeps its own and is settled by difference.
  perform realtime.send('{}'::jsonb, 'changed', 'room:' || code, false) from public.tc_rooms;
end $$;
