-- AutoLaZi – etapa 2: alerte pe e-mail (APLICAT DEJA de Claude prin conexiunea Supabase, 29.11.2026)
-- Păstrat aici doar ca evidență.
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

create table if not exists public.autolazi_alert_log (
  user_id uuid not null references auth.users(id) on delete cascade,
  alert_key text not null,
  recipient text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, alert_key, recipient)
);
alter table public.autolazi_alert_log enable row level security;

-- token secret în Vault, folosit de apelul zilnic
-- (creat cu vault.create_secret(..., 'autolazi_cron_token', ...))
create or replace function public._autolazi_cron_token()
returns text language sql stable security definer set search_path = public, vault as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'autolazi_cron_token' limit 1;
$$;
revoke all on function public._autolazi_cron_token() from public, anon, authenticated;
grant execute on function public._autolazi_cron_token() to service_role;

grant usage on schema public to service_role;
grant select on public.autolazi_data to service_role;
grant select, insert, update, delete on public.autolazi_alert_log to service_role;
grant select, insert, update, delete on public.app_subscriptions to service_role;
revoke all on function public._autolazi_verifica() from public, anon, authenticated;

-- rulare zilnică la 06:00 UTC (08:00 iarna / 09:00 vara, ora României)
-- select cron.schedule('autolazi-alerte-zilnic', '0 6 * * *', $$ select net.http_post(
--   url := 'https://ukyrcbgwecsgnkuheidz.supabase.co/functions/v1/autolazi-alerte',
--   headers := jsonb_build_object('Content-Type','application/json','x-cron-token', public._autolazi_cron_token()),
--   body := '{}'::jsonb, timeout_milliseconds := 60000) $$);

-- ===== Notificări pe telefon (APLICAT de Claude, 29.11.2026) =====
-- Chei VAPID în Vault: autolazi_vapid_private, autolazi_vapid_public (citite prin _autolazi_vapid(), doar service_role)
-- Tabel autolazi_push_subs(endpoint pk, user_id, p256dh, auth, device, created_at), RLS: fiecare își vede/șterge doar abonamentele lui.

-- ===== Scanare AI + plăți (APLICAT de Claude, 30.11.2026) =====
-- autolazi_scan_log: jurnal scanări (limite 100/lună/cont, 17/an/mașină, verificate pe server)
-- app_payments: o linie pe plată Stripe (comun pentru toate aplicațiile), cu factura Oblio
-- _app_prelungeste(user, app, plan, perioada): prelungește abonamentul în app_subscriptions
-- autolazi_abonamentul_meu(): planul plătit și data expirării, pentru aplicație
-- Vault: stripe_webhook_secret_test (sandbox) / stripe_webhook_secret_live (de adăugat la trecerea pe live)
-- Funcții: autolazi-scan, autolazi-plata, aplicatii-stripe-webhook

-- 30.11.2026: trimiterea facturilor emise de integrarea Oblio–Stripe
alter table public.app_payments add column if not exists stripe_charge_id text, add column if not exists invoice_sent_at timestamptz;
-- select cron.schedule('aplicatii-facturi-oblio', '*/5 * * * *', $$select net.http_get('https://ukyrcbgwecsgnkuheidz.supabase.co/functions/v1/aplicatii-facturi-oblio?t='||public._autolazi_cron_token(), timeout_milliseconds:=30000)$$);

-- 30.11.2026 LANSARE: planul implicit devine 'free' (_autolazi_plan); peste limită se pot edita mașinile existente, dar nu se adaugă altele (_autolazi_verifica).
