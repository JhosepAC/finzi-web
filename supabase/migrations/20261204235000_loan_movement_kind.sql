-- A-08: every loan is linked to a real movement that affects the account.
-- New loans create a signed 'loan' movement; existing expenses can be converted
-- without changing their account effect. Loans never count as income or expense.
grant app_executor to postgres;

alter table finance.transactions drop constraint transactions_kind_check;
alter table finance.transactions add constraint transactions_kind_check check (kind in ('income', 'expense', 'transfer', 'loan'));

alter table finance.transactions drop constraint transactions_category_kind;
alter table finance.transactions add constraint transactions_category_kind check (
  (kind in ('transfer', 'loan') and category_id is null)
  or (kind not in ('transfer', 'loan') and category_id is not null)
);

alter table finance.transaction_events drop constraint transaction_events_action_check;
alter table finance.transaction_events add constraint transaction_events_action_check check (action in ('posted', 'voided', 'replaced', 'converted'));

create unique index if not exists loans_disbursement_tx_uniq
  on finance.loans(user_id, disbursement_transaction_id)
  where disbursement_transaction_id is not null and deleted_at is null;

-- The identity guard only admits the explicit expense -> loan conversion.
-- The conversion flag is transaction-local and is set by api.loan_command.
create or replace function finance.guard_transaction() returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'posted' or new.version <> 1 or new.occurred_at > clock_timestamp() then
      raise check_violation;
    end if;
  else
    if current_setting('finzi.converting_to_loan', true) = 'on'
       and (to_jsonb(new) - array['kind', 'category_id', 'version']) is not distinct from (to_jsonb(old) - array['kind', 'category_id', 'version'])
       and old.status = 'posted'
       and new.status = 'posted'
       and old.kind = 'expense'
       and new.kind = 'loan'
       and new.category_id is null
       and new.version = old.version + 1 then
      return new;
    end if;

    if (to_jsonb(new) - array['status', 'version', 'voided_at', 'void_reason']) is distinct from (to_jsonb(old) - array['status', 'version', 'voided_at', 'void_reason'])
       or old.status <> 'posted'
       or new.status <> 'void'
       or new.version <> old.version + 1 then
      raise check_violation;
    end if;
  end if;
  return new;
end $$;

create or replace function finance.check_transaction_entries() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  t finance.transactions%rowtype;
  target uuid;
  entry_count integer;
  valid_count integer;
begin
  if tg_table_name = 'transactions' then
    target := new.id;
  else
    target := new.transaction_id;
  end if;
  select * into t from finance.transactions where user_id = new.user_id and id = target;
  if not found then
    raise check_violation;
  end if;

  select
    count(*),
    count(*) filter (
      where a.currency_code = t.currency_code
        and t.occurred_at >= a.opening_at
        and case
          when t.kind = 'transfer' then abs(e.signed_amount) = t.amount
          when t.kind = 'loan' then e.signed_amount = -t.amount
          else e.signed_amount = case when t.kind = 'income' then t.amount else -t.amount end
        end
    )
  into entry_count, valid_count
  from finance.transaction_entries e
  join finance.accounts a on a.user_id = e.user_id and a.id = e.account_id
  where e.user_id = t.user_id and e.transaction_id = t.id;

  if t.kind = 'transfer' then
    if entry_count <> 2 or valid_count <> 2 or (select sum(signed_amount) from finance.transaction_entries where user_id = t.user_id and transaction_id = t.id) <> 0 then
      raise check_violation;
    end if;
  elsif t.kind = 'loan' then
    if entry_count <> 1 or valid_count <> 1 or t.category_id is not null then
      raise check_violation;
    end if;
  elsif entry_count <> 1 or valid_count <> 1 or not exists (
    select 1 from finance.categories where user_id = t.user_id and id = t.category_id and kind = t.kind
  ) then
    raise check_violation;
  end if;

  if t.replaces_transaction_id is not null and not exists (
    select 1 from finance.transactions predecessor
    where predecessor.user_id = t.user_id
      and predecessor.id = t.replaces_transaction_id
      and predecessor.status = 'void'
      and predecessor.version = t.replaces_version + 1
      and predecessor.void_reason = t.replacement_reason
      and predecessor.recorded_at <= t.recorded_at
  ) then
    raise check_violation;
  end if;

  return null;
end $$;

-- Business conflicts keep their PT409 code so PostgREST does not retry them.
create or replace function finance.write_movement(
  p_request_id uuid,
  p_kind text,
  p_account_id uuid,
  p_destination_id uuid,
  p_category_id uuid,
  p_amount text,
  p_description text,
  p_note text,
  p_occurred_at timestamptz,
  p_replaces_id uuid,
  p_expected_version integer,
  p_reason text
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  owned uuid;
  existing finance.transactions%rowtype;
  previous finance.transactions%rowtype;
  account finance.accounts%rowtype;
  destination finance.accounts%rowtype;
  category finance.categories%rowtype;
  amount numeric;
  target uuid;
  moment timestamptz;
  affected record;
  balance numeric;
  effect numeric;
begin
  owned := finance.request_user_id();
  if owned is null then raise insufficient_privilege; end if;
  perform 1 from finance.profiles where user_id = owned and onboarding_completed_at is not null for update;
  if not found then raise insufficient_privilege; end if;

  if p_request_id is null
     or p_kind is null
     or p_kind not in ('income', 'expense', 'transfer', 'loan')
     or p_account_id is null
     or (p_kind = 'transfer' and (p_destination_id is null or p_destination_id = p_account_id or p_category_id is not null))
     or (p_kind = 'loan' and (p_destination_id is not null or p_category_id is not null or p_replaces_id is not null))
     or (p_kind in ('income', 'expense') and (p_category_id is null or p_destination_id is not null))
     or p_amount is null
     or p_amount !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$'
     or p_description is null
     or length(btrim(p_description)) not between 1 and 200
     or p_note is null
     or length(btrim(p_note)) > 2000
     or (p_replaces_id is not null and (p_expected_version is null or p_expected_version < 1 or p_reason is null or length(btrim(p_reason)) not between 1 and 300))
     or (p_replaces_id is null and (p_expected_version is not null or p_reason is not null)) then
    raise check_violation;
  end if;

  -- Only api.loan_command may create a loan-kind movement.
  if p_kind = 'loan' and current_setting('finzi.loan_disbursement', true) is distinct from 'on' then
    raise check_violation;
  end if;

  amount := p_amount::numeric;
  if amount <= 0 then raise check_violation; end if;

  select * into existing from finance.transactions where user_id = owned and create_request_id = p_request_id;
  if found then
    if existing.kind = p_kind
       and existing.category_id is not distinct from p_category_id
       and existing.amount = amount
       and existing.description = btrim(p_description)
       and existing.note = btrim(p_note)
       and existing.requested_occurred_at is not distinct from p_occurred_at
       and existing.replaces_transaction_id is not distinct from p_replaces_id
       and existing.replaces_version is not distinct from p_expected_version
       and existing.replacement_reason is not distinct from btrim(p_reason)
       and exists(
         select 1 from finance.transaction_entries
         where user_id = owned and transaction_id = existing.id and account_id = p_account_id
           and signed_amount = case when p_kind = 'income' then amount else -amount end
       )
       and (p_kind <> 'transfer' or exists(
         select 1 from finance.transaction_entries
         where user_id = owned and transaction_id = existing.id and account_id = p_destination_id and signed_amount = amount
       )) then
      return jsonb_build_object('id', existing.id, 'status', existing.status);
    end if;
    raise sqlstate 'PT409' using message = 'idempotency_conflict';
  end if;

  if (select count(*) from finance.transactions where user_id = owned) >= 10000 then
    raise program_limit_exceeded;
  end if;

  if p_replaces_id is not null then
    select * into previous from finance.transactions where user_id = owned and id = p_replaces_id for update;
    if not found then raise no_data_found; end if;
    if previous.status <> 'posted' or previous.version <> p_expected_version then
      raise sqlstate 'PT409' using message = 'movement_version_conflict';
    end if;
    if previous.kind = 'loan' then
      raise check_violation;
    end if;
  end if;

  perform 1 from finance.accounts a
  where a.user_id = owned
    and (a.id in (p_account_id, p_destination_id)
         or a.id in (select e.account_id from finance.transaction_entries e where e.user_id = owned and e.transaction_id = p_replaces_id))
  order by a.id for update;

  select * into account from finance.accounts where user_id = owned and id = p_account_id;
  if not found then raise no_data_found; end if;
  if account.status <> 'active' then raise check_violation; end if;

  if p_kind = 'transfer' then
    select * into destination from finance.accounts where user_id = owned and id = p_destination_id;
    if not found then raise no_data_found; end if;
    if destination.status <> 'active' or destination.currency_code <> account.currency_code then
      raise check_violation;
    end if;
  elsif p_kind in ('income', 'expense') then
    select * into category from finance.categories where user_id = owned and id = p_category_id for update;
    if not found then raise no_data_found; end if;
    if category.status <> 'active' or category.kind <> p_kind then
      raise check_violation;
    end if;
    if category.parent_id is not null then
      perform 1 from finance.categories where user_id = owned and id = category.parent_id and status = 'active' for update;
      if not found then raise check_violation; end if;
    end if;
  end if;

  moment := coalesce(p_occurred_at, clock_timestamp());
  if not isfinite(moment) or moment < account.opening_at or (p_kind = 'transfer' and moment < destination.opening_at) or moment > clock_timestamp() then
    raise datetime_field_overflow;
  end if;

  for affected in
    select a.id, a.opening_balance from finance.accounts a
    where a.user_id = owned
      and (a.id in (p_account_id, p_destination_id)
           or a.id in (select e.account_id from finance.transaction_entries e where e.user_id = owned and e.transaction_id = p_replaces_id))
  loop
    select affected.opening_balance + coalesce(sum(e.signed_amount), 0)
    into balance
    from finance.transaction_entries e
    join finance.transactions t on t.user_id = e.user_id and t.id = e.transaction_id
    where e.user_id = owned and e.account_id = affected.id and t.status = 'posted' and (p_replaces_id is null or t.id <> p_replaces_id);

    effect := case
      when affected.id = p_account_id then case when p_kind = 'income' then amount else -amount end
      when affected.id = p_destination_id then amount
      else 0
    end;
    if abs(balance + effect) > 9999999999999999.99 then
      raise numeric_value_out_of_range;
    end if;
  end loop;

  if p_replaces_id is not null then
    update finance.transactions
    set status = 'void', version = version + 1, voided_at = clock_timestamp(), void_reason = btrim(p_reason)
    where user_id = owned and id = p_replaces_id;
    insert into finance.transaction_events(user_id, transaction_id, action, version)
    values (owned, p_replaces_id, 'replaced', previous.version + 1);
  end if;

  insert into finance.transactions(
    user_id, create_request_id, kind, description, note, amount, currency_code,
    category_id, requested_occurred_at, occurred_at, replaces_transaction_id, replaces_version, replacement_reason
  ) values (
    owned, p_request_id, p_kind, btrim(p_description), btrim(p_note), amount, account.currency_code,
    p_category_id, p_occurred_at, moment, p_replaces_id, p_expected_version, btrim(p_reason)
  ) returning id into target;

  insert into finance.transaction_entries(user_id, transaction_id, account_id, signed_amount)
  values (owned, target, account.id, case when p_kind = 'income' then amount else -amount end);

  if p_kind = 'transfer' then
    insert into finance.transaction_entries(user_id, transaction_id, account_id, signed_amount)
    values (owned, target, destination.id, amount);
  end if;

  insert into finance.transaction_events(user_id, transaction_id, action, version)
  values (owned, target, 'posted', 1);

  return jsonb_build_object('id', target, 'status', 'posted');
end $$;

-- Exposed replacement never creates a loan-kind movement; conversion is only
-- available through api.loan_command.
create or replace function api.replace_movement(p_request_id uuid, p_id uuid, p_expected_version integer, p_reason text, p_kind text, p_account_id uuid, p_destination_id uuid, p_category_id uuid, p_amount text, p_description text, p_note text, p_occurred_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_id is null or p_kind is null or p_kind not in ('income', 'expense', 'transfer') then raise check_violation; end if;
  return finance.write_movement(p_request_id, p_kind, p_account_id, p_destination_id, p_category_id, p_amount, p_description, p_note, p_occurred_at, p_id, p_expected_version, p_reason);
end $$;

create or replace function api.void_movement(p_id uuid, p_expected_version integer, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owned uuid; existing finance.transactions%rowtype; affected record; balance numeric;
begin
  owned := finance.request_user_id(); if owned is null then raise insufficient_privilege; end if;
  perform 1 from finance.profiles where user_id = owned and onboarding_completed_at is not null for update;
  if not found then raise insufficient_privilege; end if;
  if p_id is null or p_expected_version is null or p_expected_version < 1 or p_reason is null or length(btrim(p_reason)) not between 1 and 300 then raise check_violation; end if;
  select * into existing from finance.transactions where user_id = owned and id = p_id for update;
  if not found then raise no_data_found; end if;
  if existing.kind = 'loan' then raise check_violation; end if;
  if existing.status = 'void' then return jsonb_build_object('id', existing.id, 'status', 'void'); end if;
  if existing.version <> p_expected_version then raise serialization_failure; end if;
  for affected in select a.id, a.opening_balance from finance.accounts a where a.user_id = owned and a.id in
    (select e.account_id from finance.transaction_entries e where e.user_id = owned and e.transaction_id = p_id) order by a.id for update loop
    select affected.opening_balance + coalesce(sum(e.signed_amount), 0) into balance from finance.transaction_entries e
      join finance.transactions t on t.user_id = e.user_id and t.id = e.transaction_id
      where e.user_id = owned and e.account_id = affected.id and t.status = 'posted' and t.id <> p_id;
    if abs(balance) > 9999999999999999.99 then raise numeric_value_out_of_range; end if;
  end loop;
  update finance.transactions set status = 'void', version = version + 1, voided_at = clock_timestamp(), void_reason = btrim(p_reason) where user_id = owned and id = p_id;
  insert into finance.transaction_events(user_id, transaction_id, action, version) values (owned, p_id, 'voided', existing.version + 1);
  return jsonb_build_object('id', p_id, 'status', 'void');
end $$;

create or replace function api.delete_movement(p_id uuid, p_expected_version integer, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owned uuid; existing finance.transactions%rowtype; removed finance.movement_deletions%rowtype;
begin
  owned := finance.request_user_id(); if owned is null then raise insufficient_privilege; end if;
  perform 1 from finance.profiles where user_id = owned and onboarding_completed_at is not null for update;
  if not found then raise insufficient_privilege; end if;
  if p_id is null or p_expected_version is null or p_expected_version < 1 or p_reason is null
    or length(btrim(p_reason)) not between 1 and 300 then raise check_violation; end if;
  select * into existing from finance.transactions where user_id = owned and id = p_id for update;
  if not found then raise no_data_found; end if;
  if existing.kind = 'loan' then raise check_violation; end if;
  select * into removed from finance.movement_deletions where user_id = owned and transaction_id = p_id;
  if found then return jsonb_build_object('id', p_id, 'status', 'void', 'deleted_at', removed.deleted_at); end if;
  if existing.version <> p_expected_version then raise serialization_failure; end if;
  if existing.status = 'posted' then perform api.void_movement(p_id, p_expected_version, p_reason); end if;
  insert into finance.movement_deletions(user_id, transaction_id, transaction_version, reason)
    select owned, p_id, version, btrim(p_reason) from finance.transactions where user_id = owned and id = p_id
    returning * into removed;
  return jsonb_build_object('id', p_id, 'status', 'void', 'deleted_at', removed.deleted_at);
end $$;

create or replace function api.read_movements(
  p_currency text default 'PEN',
  p_kind text default null,
  p_account_id uuid default null,
  p_category_id uuid default null,
  p_from date default null,
  p_to date default null,
  p_query text default '',
  p_cursor_at timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 25,
  p_status text default 'all'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owned uuid;
  zone text;
begin
  owned := finance.request_user_id();
  if owned is null then raise insufficient_privilege; end if;
  select timezone into zone from finance.profiles where user_id = owned and onboarding_completed_at is not null;
  if not found then raise insufficient_privilege; end if;

  if p_currency is null
     or p_currency not in ('PEN', 'USD')
     or (p_kind is not null and p_kind not in ('income', 'expense', 'transfer', 'loan'))
     or p_query is null
     or length(p_query) > 200
     or p_limit is null
     or p_limit not between 1 and 50
     or (p_cursor_at is null) <> (p_cursor_id is null)
     or (p_cursor_at is not null and not isfinite(p_cursor_at))
     or (p_from is not null and not isfinite(p_from))
     or (p_to is not null and not isfinite(p_to))
     or (p_from is not null and p_to is not null and p_from > p_to)
     or p_status is null
     or p_status not in ('all', 'posted', 'void', 'replaced') then
    raise check_violation;
  end if;

  return (
    with filtered as materialized (
      select m.*
      from finance.movement_details m
      where m.user_id = owned
        and m.deleted_at is null
        and m.currency_code = p_currency
        and (p_kind is null or m.kind = p_kind)
        and (p_status = 'all' or (p_status = 'replaced' and m.replaced_by_id is not null) or (p_status <> 'replaced' and m.status = p_status))
        and (p_account_id is null or m.account_id = p_account_id or m.destination_id = p_account_id)
        and (p_category_id is null or m.category_id = p_category_id or exists(select 1 from finance.categories c where c.user_id = owned and c.id = m.category_id and c.parent_id = p_category_id))
        and (p_from is null or m.occurred_at >= (p_from::timestamp at time zone zone))
        and (p_to is null or m.occurred_at < ((p_to + 1)::timestamp at time zone zone))
        and (p_query = '' or strpos(lower(m.description || ' ' || m.note), lower(p_query)) > 0)
    ),
    page as (
      select * from filtered
      where p_cursor_at is null or (occurred_at, id) < (p_cursor_at, p_cursor_id)
      order by occurred_at desc, id desc
      limit p_limit + 1
    ),
    shown as (
      select * from page order by occurred_at desc, id desc limit p_limit
    )
    select jsonb_build_object(
      'currency_code', p_currency,
      'total_count', (select count(*) from filtered),
      'income_minor', (select coalesce(sum(amount_minor::numeric) filter(where kind = 'income' and status = 'posted'), 0)::numeric(30,0)::text from filtered),
      'expense_minor', (select coalesce(sum(amount_minor::numeric) filter(where kind = 'expense' and status = 'posted'), 0)::numeric(30,0)::text from filtered),
      'has_more', (select count(*) > p_limit from page),
      'next_cursor', case
        when (select count(*) > p_limit from page) then
          (select jsonb_build_object('at', occurred_at, 'id', id) from shown order by occurred_at, id limit 1)
        else null
      end,
      'movements', (select coalesce(jsonb_agg(to_jsonb(s) - 'user_id' order by occurred_at desc, id desc), '[]'::jsonb) from shown s)
    )
  );
end $$;

create or replace function api.read_loans() returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  owned uuid := finance.request_user_id();
  zone text;
begin
  select timezone into zone from finance.profiles where user_id = owned and onboarding_completed_at is not null;
  if not found then
    raise insufficient_privilege;
  end if;
  return jsonb_build_object(
    'today', (statement_timestamp() at time zone zone)::date,
    'occupied_movements', (
      select coalesce(jsonb_agg(distinct x.tx_id), '[]'::jsonb)
      from (
        select disbursement_transaction_id as tx_id from finance.loans where user_id = owned and disbursement_transaction_id is not null and deleted_at is null
        union all
        select effective_id as tx_id from finance.loan_repayment_details where user_id = owned and unlinked_at is null
        union all
        select effective_id as tx_id from finance.debt_payment_details where user_id = owned and unlinked_at is null
        union all
        select effective_id as tx_id from finance.fixed_payment_details where user_id = owned
      ) x
    ),
    'loans', (
      select coalesce(jsonb_agg(to_jsonb(x) order by x.loan_date desc, x.created_at desc), '[]')
      from (
        select
          l.id,
          l.borrower_name,
          l.description,
          l.notes,
          l.currency_code,
          (l.amount * 100)::numeric(20,0)::text as amount_minor,
          l.loan_date,
          l.due_date,
          l.disbursement_transaction_id,
          l.version,
          l.deleted_at,
          l.created_at,
          (coalesce((select sum(principal_recovered) from finance.loan_repayment_details p where p.user_id = l.user_id and p.loan_id = l.id), 0) * 100)::numeric(20,0)::text as recovered_principal_minor,
          (coalesce((select sum(interest_recovered) from finance.loan_repayment_details p where p.user_id = l.user_id and p.loan_id = l.id), 0) * 100)::numeric(20,0)::text as recovered_interest_minor,
          (
            select coalesce(jsonb_agg(
              jsonb_build_object(
                'id', p.id,
                'origin_id', p.origin_id,
                'effective_id', p.effective_id,
                'account_id', p.account_id,
                'principal_minor', (p.principal_amount * 100)::numeric(20,0)::text,
                'interest_minor', (p.interest_amount * 100)::numeric(20,0)::text,
                'amount_minor', (p.recorded_amount * 100)::numeric(20,0)::text,
                'active', p.unlinked_at is null and p.status = 'posted',
                'created_income', p.created_income,
                'note', p.note,
                'occurred_at', p.occurred_at,
                'description', p.description
              ) order by p.occurred_at desc, p.recorded_at desc
            ), '[]')
            from finance.loan_repayment_details p
            where p.user_id = l.user_id and p.loan_id = l.id
          ) as repayments
        from finance.loans l
        where l.user_id = owned
      ) x
    )
  );
end $$;

create or replace function api.loan_command(p_command jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owned uuid := finance.request_user_id();
  c jsonb := p_command;
  op text := c->>'action';
  l finance.loans%rowtype;
  orig_tx finance.transactions%rowtype;
  target uuid;
  tx uuid;
  next_amount numeric;
  next_principal numeric;
  next_interest numeric;
  total_repay numeric;
  hashed bytea := sha256(convert_to(c::text, 'UTF8'));
  p finance.loan_repayments%rowtype;
begin
  perform 1 from finance.profiles where user_id = owned and onboarding_completed_at is not null for update;
  if not found then
    raise insufficient_privilege;
  end if;

  if op not in ('create', 'update', 'delete', 'repay', 'unlink', 'voidrepay')
     or op is null
     or exists(
       select 1 from jsonb_object_keys(c) k
       where k not in (
         'action', 'id', 'requestId', 'expectedVersion', 'borrowerName', 'description',
         'notes', 'currency', 'amount', 'loanDate', 'dueDate', 'accountId', 'categoryId',
         'occurredAt', 'principalAmount', 'interestAmount', 'note', 'repaymentId',
         'mode', 'movementId'
       )
     ) then
    raise check_violation;
  end if;

  if op in ('create', 'repay') then
    if op = 'create' then
      select id, request_hash into target, hashed from finance.loans where user_id = owned and request_id = (c->>'requestId')::uuid;
    else
      select id, request_hash into target, hashed from finance.loan_repayments where user_id = owned and request_id = (c->>'requestId')::uuid;
    end if;
    if found then
      if hashed <> sha256(convert_to(c::text, 'UTF8')) then
        raise serialization_failure;
      end if;
      return jsonb_build_object('id', target);
    end if;
    hashed := sha256(convert_to(c::text, 'UTF8'));
  end if;

  if op <> 'create' then
    select * into l from finance.loans where user_id = owned and id = (c->>'id')::uuid for update;
    if not found then
      raise no_data_found;
    end if;
    if l.deleted_at is not null then
      if op = 'delete' then
        return jsonb_build_object('id', l.id);
      end if;
      raise check_violation;
    end if;
    if op in ('update', 'delete') and l.version is distinct from (c->>'expectedVersion')::integer then
      raise serialization_failure;
    end if;
  end if;

  if op in ('create', 'update') then
    if c->>'amount' is null
       or c->>'amount' !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$'
       or c->>'borrowerName' is null
       or c->>'description' is null
       or c->>'notes' is null
       or c->>'loanDate' is null
       or c->>'currency' is null
       or c->>'currency' not in ('PEN', 'USD') then
      raise check_violation;
    end if;
    next_amount := (c->>'amount')::numeric;
    if next_amount <= 0 then raise check_violation; end if;

    if op = 'create' then
      if (select count(*) from finance.loans where user_id = owned) >= 200 then
        raise program_limit_exceeded;
      end if;

      if c->>'mode' = 'new' then
        if c->>'accountId' is null or c->>'movementId' is not null then
          raise check_violation;
        end if;
        perform set_config('finzi.loan_disbursement', 'on', true);
        select (finance.write_movement(
          (c->>'requestId')::uuid,
          'loan',
          (c->>'accountId')::uuid,
          null,
          null,
          c->>'amount',
          'Préstamo: ' || btrim(c->>'borrowerName'),
          coalesce(btrim(c->>'description'), ''),
          (c->>'occurredAt')::timestamptz,
          null,
          null,
          null
        )->>'id')::uuid into tx;
        perform set_config('finzi.loan_disbursement', 'off', true);

      elsif c->>'mode' = 'existing' then
        if c->>'movementId' is null or c->>'accountId' is not null or c->>'occurredAt' is not null then
          raise check_violation;
        end if;
        tx := (c->>'movementId')::uuid;
        select * into orig_tx from finance.transactions
        where user_id = owned and id = tx for update;
        if not found then
          raise no_data_found;
        end if;
        if orig_tx.status <> 'posted'
           or orig_tx.kind <> 'expense'
           or orig_tx.currency_code <> c->>'currency'
           or orig_tx.amount <> next_amount
           or orig_tx.replaces_transaction_id is not null then
          raise check_violation;
        end if;
        if exists(select 1 from finance.transactions where user_id = owned and replaces_transaction_id = tx)
           or exists(select 1 from finance.movement_deletions where user_id = owned and transaction_id = tx)
           or exists(select 1 from finance.debt_payment_details where user_id = owned and effective_id = tx and unlinked_at is null)
           or exists(select 1 from finance.fixed_payment_details where user_id = owned and effective_id = tx)
           or exists(select 1 from finance.loans where user_id = owned and disbursement_transaction_id = tx)
           or exists(select 1 from finance.loan_repayment_details where user_id = owned and effective_id = tx and unlinked_at is null) then
          raise check_violation;
        end if;

        perform set_config('finzi.converting_to_loan', 'on', true);
        update finance.transactions
        set kind = 'loan', category_id = null, version = version + 1
        where user_id = owned and id = tx;
        perform set_config('finzi.converting_to_loan', 'off', true);

        insert into finance.transaction_events(user_id, transaction_id, action, version)
        values (owned, tx, 'converted', orig_tx.version + 1);
      else
        raise check_violation;
      end if;

      insert into finance.loans(
        user_id, request_id, request_hash, borrower_name, description, notes,
        currency_code, amount, loan_date, due_date, disbursement_transaction_id
      ) values (
        owned, (c->>'requestId')::uuid, hashed, btrim(c->>'borrowerName'),
        btrim(c->>'description'), btrim(c->>'notes'), c->>'currency',
        next_amount, (c->>'loanDate')::date, (c->>'dueDate')::date, tx
      ) returning id into target;
    else
      if c->>'currency' is distinct from l.currency_code then
        raise check_violation;
      end if;
      if l.disbursement_transaction_id is not null and next_amount is distinct from l.amount then
        raise check_violation;
      end if;
      update finance.loans
      set borrower_name = btrim(c->>'borrowerName'),
          description = btrim(c->>'description'),
          notes = btrim(c->>'notes'),
          amount = next_amount,
          loan_date = (c->>'loanDate')::date,
          due_date = (c->>'dueDate')::date,
          version = version + 1,
          updated_at = now()
      where user_id = owned and id = l.id;
      target := l.id;
    end if;

  elsif op = 'delete' then
    update finance.loans set deleted_at = now(), version = version + 1, updated_at = now() where user_id = owned and id = l.id;
    target := l.id;

  elsif op = 'repay' then
    if (select count(*) from finance.loan_repayments where user_id = owned) >= 2000 then
      raise program_limit_exceeded;
    end if;
    if c->>'principalAmount' is null or c->>'principalAmount' !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$'
       or c->>'interestAmount' is null or c->>'interestAmount' !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$' then
      raise check_violation;
    end if;
    next_principal := (c->>'principalAmount')::numeric;
    next_interest := (c->>'interestAmount')::numeric;
    total_repay := next_principal + next_interest;
    if total_repay <= 0 then
      raise check_violation;
    end if;

    if c->>'mode' = 'new' then
      select (api.post_movement(
        (c->>'requestId')::uuid,
        'income',
        (c->>'accountId')::uuid,
        (c->>'categoryId')::uuid,
        to_char(total_repay, 'FM9999999999999990.00'),
        'Devolución préstamo: ' || l.borrower_name,
        coalesce(c->>'note', ''),
        (c->>'occurredAt')::timestamptz
      )->>'id')::uuid into tx;
    elsif c->>'mode' = 'existing' then
      tx := (c->>'movementId')::uuid;
    else
      raise check_violation;
    end if;

    perform 1 from finance.transactions
    where user_id = owned and id = tx and status = 'posted' and kind = 'income' and currency_code = l.currency_code;
    if not found then
      raise check_violation;
    end if;
    if exists(select 1 from finance.transactions where user_id = owned and replaces_transaction_id = tx) then
      raise check_violation;
    end if;

    insert into finance.loan_repayments(
      user_id, loan_id, origin_id, request_id, request_hash,
      principal_amount, interest_amount, created_income, note
    ) values (
      owned, l.id, tx, (c->>'requestId')::uuid, hashed,
      next_principal, next_interest, c->>'mode' = 'new', coalesce(c->>'note', '')
    ) returning id into target;

  elsif op in ('unlink', 'voidrepay') then
    select * into p from finance.loan_repayments where user_id = owned and loan_id = l.id and id = (c->>'repaymentId')::uuid for update;
    if not found then
      raise no_data_found;
    end if;
    if op = 'unlink' then
      update finance.loan_repayments set unlinked_at = coalesce(unlinked_at, now()) where user_id = owned and id = p.id;
    else
      if not p.created_income then
        raise check_violation;
      end if;
      select effective_id into tx from finance.loan_repayment_details where user_id = owned and id = p.id;
      perform api.void_movement(tx, (select version from finance.transactions where user_id = owned and id = tx), 'Anulación de devolución de préstamo');
    end if;
    target := p.id;
  end if;

  insert into finance.loan_events(user_id, loan_id, action)
  values (owned, case when op = 'create' then target else l.id end, op);

  return jsonb_build_object('id', target);
end $$;

revoke app_executor from postgres;
