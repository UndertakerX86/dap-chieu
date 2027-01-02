-- Every two hours, on the even hours of UTC, every account gets 10,000 chips, whether its owner is around or not.
-- The page works out the time of the next one by itself, so change GIFT in index.html together with this.
create extension if not exists pg_cron;

create function public.tc_gift() returns void language plpgsql set search_path = '' as $$
begin
  update public.tc_users set chips = chips + 10000;
  -- Tables between hands show the new stacks at once; a hand being played keeps its own and is settled by difference.
  perform realtime.send('{}'::jsonb, 'changed', 'room:' || code, false) from public.tc_rooms;
end $$;
revoke execute on function public.tc_gift() from public, anon, authenticated;

select cron.schedule('tc_gift', '0 */2 * * *', 'select public.tc_gift()');
