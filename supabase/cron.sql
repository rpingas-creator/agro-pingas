-- Agro-Pingas: assistente no Telegram — resumo da manhã e avisos de hora a hora.
-- Correr uma vez no Supabase (SQL Editor → New query → Run).
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('agro-bot') where exists (select 1 from cron.job where jobname = 'agro-bot');
select cron.schedule(
  'agro-bot',
  '3 * * * *',
  $$ select net.http_post(
       url := 'https://mocvrclxtuvdlowaihgd.supabase.co/functions/v1/agro-bot?tick=1',
       headers := '{"Content-Type":"application/json"}'::jsonb,
       body := '{}'::jsonb) $$
);
