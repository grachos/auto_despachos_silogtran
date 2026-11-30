-- M7.3: confirmation of a prepared batch. The preparation status of each row (ia_lote_items.status) stays untouched; the confirmation
-- phase has its own columns so the summary of what was prepared never changes.
alter table public.ia_lote_items add column if not exists conf_status text; -- null | PENDING | CONFIRMING | DONE | FAILED | UNKNOWN | SKIPPED
alter table public.ia_lote_items add column if not exists conf_attempts int not null default 0;
alter table public.ia_lote_items add column if not exists conf_result jsonb; -- documents, ministry state, or the failure text (never the signed token)
alter table public.ia_lote_items add column if not exists conf_ms int;
alter table public.ia_lotes add column if not exists confirmed_at timestamptz;
