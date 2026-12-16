-- Remediation Phases 1–2 (VitaCount_Engineering_Remediation_Implementation_Plan.pdf, Work Items 1–2):
-- posting controls that every one of the 12 SQL posting functions now passes through, because they
-- live on the journal tables themselves rather than in any single caller.
--
--   D-03 / A5  closing-date lock: nothing on or before tenants.closing_date can be posted, edited or deleted
--   D-04 / A6  every journal entry write produces exactly one audit_log row with its actor
--   D-16 / A1  lines must be non-zero, and deleting a line can no longer unbalance an entry
--   D-19       per-tenant entry numbers, line order, posted_at/created_by always filled
--   (immutability) posted entries can't be re-dated, re-numbered or deleted; correct them with a reversal
--
-- Review before applying. It touches only journal_entries, journal_entry_lines and tenants, and adds
-- audit_log. Tested on 2026-12-16 against PGlite (Postgres 17) with the financial-core schema:
-- see scripts/test-posting-controls.mjs.

begin;

-- ---------------------------------------------------------------- settings
alter table public.tenants add column if not exists closing_date date;
comment on column public.tenants.closing_date is
  'Books are closed on and before this date: journal entries dated <= closing_date cannot be posted, edited or deleted. Change it with set_closing_date().';

-- ---------------------------------------------------------- entry identity
alter table public.journal_entries add column if not exists entry_no bigint;
alter table public.journal_entry_lines add column if not exists line_no integer;

-- Backfill without tripping the balance trigger on any legacy entries.
alter table public.journal_entry_lines disable trigger check_balanced;

with numbered as (
  select id, row_number() over (partition by tenant_id order by created_at, id) as n
  from public.journal_entries
)
update public.journal_entries je set entry_no = numbered.n
  from numbered where numbered.id = je.id and je.entry_no is null;

-- Lines have no creation timestamp; debits first, then credits, is the closest stable order for old rows.
with numbered as (
  select id, row_number() over (partition by journal_entry_id order by (debit > 0) desc, id) as n
  from public.journal_entry_lines
)
update public.journal_entry_lines l set line_no = numbered.n
  from numbered where numbered.id = l.id and l.line_no is null;

update public.journal_entries set posted_at = created_at where status = 'posted' and posted_at is null;

alter table public.journal_entry_lines enable trigger check_balanced;

alter table public.journal_entries alter column entry_no set not null;
alter table public.journal_entry_lines alter column line_no set not null;
create unique index if not exists journal_entries_tenant_entry_no_idx on public.journal_entries (tenant_id, entry_no);
create index if not exists journal_entry_lines_entry_line_no_idx on public.journal_entry_lines (journal_entry_id, line_no);

-- D-16: a line must carry an amount. NOT VALID: enforced for new rows without failing on legacy ones.
alter table public.journal_entry_lines
  add constraint journal_entry_lines_nonzero check (debit > 0 or credit > 0) not valid;

-- ---------------------------------------------------------------- audit log
create table if not exists public.audit_log (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  actor_type text not null check (actor_type in ('user', 'service', 'system')),
  actor_id uuid,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_log_tenant_created_idx on public.audit_log (tenant_id, created_at desc);
create index if not exists audit_log_entity_idx on public.audit_log (entity_type, entity_id);

alter table public.audit_log enable row level security;
-- Readable by the workspace; written only by the triggers below (no insert/update/delete policy).
create policy "audit_log_select" on public.audit_log for select using (tenant_id in (select public.current_tenant_ids()));

create or replace function public._audit_actor(out actor_type text, out actor_id uuid)
language plpgsql stable set search_path = public as $$
begin
  actor_id := auth.uid();
  actor_type := case
    when actor_id is not null then 'user'
    when coalesce(auth.role(), '') = 'service_role' then 'service'
    else 'system'
  end;
end;
$$;

-- The entry plus its lines, as one JSON document for before/after snapshots.
create or replace function public._journal_entry_snapshot(p_entry public.journal_entries)
returns jsonb language sql stable set search_path = public as $$
  select to_jsonb(p_entry) || jsonb_build_object(
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object('line_no', l.line_no, 'account_id', l.account_id,
                                          'debit', l.debit, 'credit', l.credit, 'memo', l.memo)
                       order by l.line_no)
      from public.journal_entry_lines l where l.journal_entry_id = p_entry.id), '[]'::jsonb)
  );
$$;

-- One audit row per entry write. Inserts are logged at COMMIT (deferred) so the snapshot includes the
-- lines the posting function inserted after the header; updates and deletes are logged immediately.
create or replace function public._audit_journal_entry() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_actor record; v_current public.journal_entries;
begin
  select * into v_actor from public._audit_actor();
  if tg_op = 'INSERT' then
    select * into v_current from public.journal_entries where id = new.id;
    if not found then return null; end if; -- inserted and removed in the same transaction
    insert into public.audit_log (tenant_id, actor_type, actor_id, action, entity_type, entity_id, before, after)
    values (new.tenant_id, v_actor.actor_type, v_actor.actor_id, 'journal_entry.posted', 'journal_entry', new.id,
            null, public._journal_entry_snapshot(v_current));
  elsif tg_op = 'UPDATE' then
    insert into public.audit_log (tenant_id, actor_type, actor_id, action, entity_type, entity_id, before, after)
    values (new.tenant_id, v_actor.actor_type, v_actor.actor_id,
            case when new.status = 'void' and old.status <> 'void' then 'journal_entry.voided' else 'journal_entry.updated' end,
            'journal_entry', new.id, to_jsonb(old), to_jsonb(new));
  else
    insert into public.audit_log (tenant_id, actor_type, actor_id, action, entity_type, entity_id, before, after)
    values (old.tenant_id, v_actor.actor_type, v_actor.actor_id, 'journal_entry.deleted', 'journal_entry', old.id,
            public._journal_entry_snapshot(old), null);
  end if;
  return null;
end;
$$;

drop trigger if exists audit_journal_entry_insert on public.journal_entries;
create constraint trigger audit_journal_entry_insert
  after insert on public.journal_entries
  deferrable initially deferred
  for each row execute function public._audit_journal_entry();

drop trigger if exists audit_journal_entry_change on public.journal_entries;
create trigger audit_journal_entry_change
  after update or delete on public.journal_entries
  for each row execute function public._audit_journal_entry();

-- -------------------------------------------- numbering + closed-period lock
create or replace function public._closing_date(p_tenant uuid) returns date
language sql stable security definer set search_path = public as $$
  select closing_date from public.tenants where id = p_tenant;
$$;

create or replace function public._guard_journal_entry() returns trigger
language plpgsql set search_path = public as $$
declare v_closing date;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    v_closing := public._closing_date(old.tenant_id);
    if v_closing is not null and old.entry_date <= v_closing then
      raise exception 'PERIOD_CLOSED: journal entry #% is dated % — the books are closed through %.',
        old.entry_no, old.entry_date, v_closing using errcode = 'P0001';
    end if;
    if old.status = 'posted' then
      if tg_op = 'DELETE' then
        raise exception 'POSTED_IMMUTABLE: posted journal entry #% can''t be deleted — post a reversing entry instead.',
          old.entry_no using errcode = 'P0001';
      end if;
      if new.entry_date <> old.entry_date or new.tenant_id <> old.tenant_id or new.entry_no <> old.entry_no
         or new.source_type <> old.source_type or new.source_id is distinct from old.source_id then
        raise exception 'POSTED_IMMUTABLE: posted journal entry #% can only be voided or reversed, not edited.',
          old.entry_no using errcode = 'P0001';
      end if;
    end if;
  end if;

  if tg_op in ('INSERT', 'UPDATE') then
    v_closing := public._closing_date(new.tenant_id);
    if v_closing is not null and new.entry_date <= v_closing then
      raise exception 'PERIOD_CLOSED: can''t post an entry dated % — the books are closed through %.',
        new.entry_date, v_closing using errcode = 'P0001';
    end if;
  end if;

  if tg_op = 'INSERT' then
    -- Per-tenant sequence; the advisory lock serializes concurrent posts within one tenant only.
    perform pg_advisory_xact_lock(hashtextextended('journal_entry_no:' || new.tenant_id::text, 0));
    select coalesce(max(entry_no), 0) + 1 into new.entry_no from public.journal_entries where tenant_id = new.tenant_id;
    new.created_by := coalesce(new.created_by, auth.uid());
    if new.status = 'posted' then new.posted_at := coalesce(new.posted_at, now()); end if;
    return new;
  elsif tg_op = 'UPDATE' then
    if new.status = 'posted' and old.status <> 'posted' then new.posted_at := coalesce(new.posted_at, now()); end if;
    return new;
  end if;
  return old;
end;
$$;

drop trigger if exists guard_journal_entry on public.journal_entries;
create trigger guard_journal_entry
  before insert or update or delete on public.journal_entries
  for each row execute function public._guard_journal_entry();

create or replace function public._guard_journal_line() returns trigger
language plpgsql set search_path = public as $$
declare v_entry record; v_closing date;
begin
  select tenant_id, entry_date, status, entry_no into v_entry
    from public.journal_entries where id = coalesce(new.journal_entry_id, old.journal_entry_id);
  if not found then return coalesce(new, old); end if; -- parent being deleted (cascade)

  v_closing := public._closing_date(v_entry.tenant_id);
  if v_closing is not null and v_entry.entry_date <= v_closing then
    raise exception 'PERIOD_CLOSED: journal entry #% is dated % — the books are closed through %.',
      v_entry.entry_no, v_entry.entry_date, v_closing using errcode = 'P0001';
  end if;
  if tg_op in ('UPDATE', 'DELETE') and v_entry.status = 'posted' then
    raise exception 'POSTED_IMMUTABLE: lines of posted journal entry #% can''t be changed — post a reversing entry instead.',
      v_entry.entry_no using errcode = 'P0001';
  end if;

  if tg_op = 'INSERT' and new.line_no is null then
    select coalesce(max(line_no), 0) + 1 into new.line_no from public.journal_entry_lines where journal_entry_id = new.journal_entry_id;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists guard_journal_line on public.journal_entry_lines;
create trigger guard_journal_line
  before insert or update or delete on public.journal_entry_lines
  for each row execute function public._guard_journal_line();

-- ------------------------------------------- A1: balance also holds on delete
create or replace function public.enforce_balanced_entry_after_delete() returns trigger
language plpgsql set search_path = public as $$
declare total_debit numeric; total_credit numeric;
begin
  if not exists (select 1 from public.journal_entries where id = old.journal_entry_id) then
    return null; -- whole entry removed
  end if;
  select coalesce(sum(debit), 0), coalesce(sum(credit), 0) into total_debit, total_credit
    from public.journal_entry_lines where journal_entry_id = old.journal_entry_id;
  if total_debit <> total_credit then
    raise exception 'Journal entry % is unbalanced after a line was deleted: debit % != credit %',
      old.journal_entry_id, total_debit, total_credit;
  end if;
  return null;
end;
$$;

drop trigger if exists check_balanced_on_delete on public.journal_entry_lines;
create constraint trigger check_balanced_on_delete
  after delete on public.journal_entry_lines
  deferrable initially deferred
  for each row execute function public.enforce_balanced_entry_after_delete();

-- ------------------------------------------------- closing the books (audited)
create or replace function public.set_closing_date(p_tenant_id uuid, p_closing_date date)
returns void language plpgsql security definer set search_path = public as $$
declare v_old date; v_actor record;
begin
  if not exists (
    select 1 from public.memberships
    where tenant_id = p_tenant_id and user_id = auth.uid() and status = 'active' and role in ('owner', 'admin')
  ) then
    raise exception 'Only an owner or admin can change the closing date.' using errcode = '42501';
  end if;
  select closing_date into v_old from public.tenants where id = p_tenant_id for update;
  update public.tenants set closing_date = p_closing_date where id = p_tenant_id;
  select * into v_actor from public._audit_actor();
  -- Re-opening a closed period (moving the date back or clearing it) is the audited override.
  insert into public.audit_log (tenant_id, actor_type, actor_id, action, entity_type, entity_id, before, after)
  values (p_tenant_id, v_actor.actor_type, v_actor.actor_id,
          case when p_closing_date is null or (v_old is not null and p_closing_date < v_old) then 'books.reopened' else 'books.closed' end,
          'tenant', p_tenant_id, jsonb_build_object('closing_date', v_old), jsonb_build_object('closing_date', p_closing_date));
end;
$$;

revoke all on function public.set_closing_date(uuid, date) from public;
grant execute on function public.set_closing_date(uuid, date) to authenticated;
revoke all on function public._journal_entry_snapshot(public.journal_entries) from public, anon, authenticated;
revoke all on function public._audit_actor() from public, anon, authenticated;
-- _closing_date stays callable: the guard triggers run as the signed-in user and call it.

commit;

notify pgrst, 'reload schema';
