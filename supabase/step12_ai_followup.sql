-- ステップ12: 面接試験モード(AIの深掘り質問)の、利用回数の上限と、停止スイッチ
-- Supabase の SQL Editor に貼り付けて実行します(何度実行しても安全です)。
-- 先に step10 を実行しておいてください(app_status の表を使います)。

-- 1) 設定(責任者が変えられる): AIを使うか / 1人が1日に使える回数
alter table public.app_status add column if not exists ai_enabled boolean not null default true;
alter table public.app_status add column if not exists ai_daily_limit int not null default 40
  check (ai_daily_limit between 0 and 1000);

create or replace function public.admin_set_ai(p_enabled boolean, p_limit int)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  update public.app_status
     set ai_enabled = coalesce(p_enabled, true),
         ai_daily_limit = greatest(0, least(coalesce(p_limit, 40), 1000)),
         updated_at = now()
   where id = 1;
end $$;
revoke all on function public.admin_set_ai(boolean, int) from public, anon;
grant execute on function public.admin_set_ai(boolean, int) to authenticated;

-- 2) 利用回数(1人・1日ごと)。直接は読み書きできない。下の関数だけが使う
create table if not exists public.ai_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day     date not null,
  used    int not null default 0,
  primary key (user_id, day)
);
alter table public.ai_usage enable row level security;   -- 方針(policy)を付けない = 本人も直接は触れない

-- 3) AIを1回使う前に呼ぶ。使える場合だけ、回数を1つ増やして ok=true を返す
create or replace function public.ai_take_quota() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_on boolean; v_limit int; v_used int;
  v_day date := (now() at time zone 'Asia/Tokyo')::date;
begin
  if v_uid is null then return jsonb_build_object('ok', false, 'reason', 'auth'); end if;
  if to_regprocedure('public.maintenance_on()') is not null then
    if public.maintenance_on() and not public.is_admin() then
      return jsonb_build_object('ok', false, 'reason', 'maintenance');
    end if;
  end if;
  select ai_enabled, ai_daily_limit into v_on, v_limit from public.app_status where id = 1;
  if not coalesce(v_on, true) then return jsonb_build_object('ok', false, 'reason', 'disabled'); end if;
  v_limit := coalesce(v_limit, 40);

  insert into public.ai_usage (user_id, day, used) values (v_uid, v_day, 1)
  on conflict (user_id, day) do update set used = public.ai_usage.used + 1
    where public.ai_usage.used < v_limit
  returning used into v_used;

  if v_used is null then return jsonb_build_object('ok', false, 'reason', 'limit', 'limit', v_limit); end if;
  if random() < 0.02 then delete from public.ai_usage where day < v_day - 31; end if;   -- 古い記録(31日より前)を、ときどき消す
  return jsonb_build_object('ok', true, 'used', v_used, 'limit', v_limit);
end $$;
revoke all on function public.ai_take_quota() from public, anon;
grant execute on function public.ai_take_quota() to authenticated;
