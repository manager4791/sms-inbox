-- Run once in Supabase SQL Editor.
-- The existing sms_orders table is preserved; only the new state columns/table are added.

alter table public.sms_orders
  add column if not exists current_attempt integer not null default 1;

create table if not exists public.sms_order_codes (
  id uuid primary key default gen_random_uuid(),
  sms_order_id uuid not null references public.sms_orders(id) on delete cascade,
  smscode_order_id bigint not null,
  code text not null check (code ~ '^[0-9]{4,8}$'),
  status text not null default 'new' check (status in ('new', 'claimed', 'used', 'ignored', 'expired')),
  attempt_no integer not null default 1,
  claim_key_hash text,
  claim_expires_at timestamptz,
  first_seen_at timestamptz not null default now(),
  used_at timestamptz,
  ignored_at timestamptz,
  created_at timestamptz not null default now(),
  unique (sms_order_id, code)
);

create index if not exists sms_order_codes_pending_idx
  on public.sms_order_codes (sms_order_id, status, created_at);

create index if not exists sms_order_codes_claim_idx
  on public.sms_order_codes (sms_order_id, claim_key_hash, status);

alter table public.sms_order_codes enable row level security;
-- The Vercel function uses SUPABASE_SECRET_KEY and bypasses normal client RLS.
-- Do not create public policies for this table.
