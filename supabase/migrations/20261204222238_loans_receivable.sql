grant app_executor to postgres;

create table finance.loans(
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references finance.profiles(user_id) on delete cascade,
  request_id uuid not null,
  request_hash bytea not null,
  borrower_name text not null check(length(btrim(borrower_name)) between 1 and 150),
  description text not null check(length(btrim(description)) between 1 and 200),
  notes text not null check(length(notes) <= 2000),
  currency_code text not null check(currency_code in ('PEN', 'USD')),
  amount numeric(20,4) not null check(amount > 0 and amount <= 9999999999999999.99 and amount = trunc(amount, 2) and amount not in ('NaN'::numeric, 'Infinity'::numeric)),
  loan_date date not null check(isfinite(loan_date) and loan_date >= date '1900-01-01'),
  due_date date check(due_date is null or (isfinite(due_date) and due_date >= loan_date)),
  disbursement_transaction_id uuid,
  version integer not null default 1,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key(user_id, disbursement_transaction_id) references finance.transactions(user_id, id),
  unique(user_id, id),
  unique(user_id, request_id)
);

create index loans_user_active_idx on finance.loans(user_id, loan_date desc) where deleted_at is null;

create table finance.loan_repayments(
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references finance.profiles(user_id) on delete cascade,
  loan_id uuid not null,
  origin_id uuid not null,
  request_id uuid not null,
  request_hash bytea not null,
  principal_amount numeric(20,4) not null check(principal_amount >= 0 and principal_amount <= 9999999999999999.99 and principal_amount = trunc(principal_amount, 2) and principal_amount not in ('NaN'::numeric, 'Infinity'::numeric)),
  interest_amount numeric(20,4) not null check(interest_amount >= 0 and interest_amount <= 9999999999999999.99 and interest_amount = trunc(interest_amount, 2) and interest_amount not in ('NaN'::numeric, 'Infinity'::numeric)),
  created_income boolean not null,
  note text not null check(length(note) <= 1000),
  recorded_at timestamptz not null default now(),
  unlinked_at timestamptz,
  check(principal_amount + interest_amount > 0),
  foreign key(user_id, loan_id) references finance.loans(user_id, id),
  foreign key(user_id, origin_id) references finance.transactions(user_id, id),
  unique(user_id, request_id)
);

create unique index loan_repayment_origin on finance.loan_repayments(user_id, origin_id) where unlinked_at is null;
create index loan_repayments_loan_idx on finance.loan_repayments(user_id, loan_id, recorded_at desc);

create table finance.loan_events(
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references finance.profiles(user_id) on delete cascade,
  loan_id uuid not null,
  action text not null,
  recorded_at timestamptz not null default now(),
  foreign key(user_id, loan_id) references finance.loans(user_id, id)
);

alter table finance.loans enable row level security;
alter table finance.loans force row level security;
revoke all on finance.loans from public, anon, authenticated;
grant select, insert, update on finance.loans to app_executor;
create policy loans_read on finance.loans for select to app_executor using(user_id = (select finance.request_user_id()));
create policy loans_insert on finance.loans for insert to app_executor with check(user_id = (select finance.request_user_id()));
create policy loans_update on finance.loans for update to app_executor using(user_id = finance.request_user_id()) with check(user_id = finance.request_user_id());
grant select, delete on finance.loans to finzi_deletion_worker;
create policy loans_cleanup_read on finance.loans for select to finzi_deletion_worker using(exists(select 1 from ops.deletion_subjects s where s.user_id = loans.user_id));
create policy loans_cleanup_delete on finance.loans for delete to finzi_deletion_worker using(exists(select 1 from ops.deletion_subjects s where s.user_id = loans.user_id));

alter table finance.loan_repayments enable row level security;
alter table finance.loan_repayments force row level security;
revoke all on finance.loan_repayments from public, anon, authenticated;
grant select, insert, update on finance.loan_repayments to app_executor;
create policy loan_repayments_read on finance.loan_repayments for select to app_executor using(user_id = (select finance.request_user_id()));
create policy loan_repayments_insert on finance.loan_repayments for insert to app_executor with check(user_id = (select finance.request_user_id()));
create policy loan_repayments_update on finance.loan_repayments for update to app_executor using(user_id = finance.request_user_id()) with check(user_id = finance.request_user_id());
grant select, delete on finance.loan_repayments to finzi_deletion_worker;
create policy loan_repayments_cleanup_read on finance.loan_repayments for select to finzi_deletion_worker using(exists(select 1 from ops.deletion_subjects s where s.user_id = loan_repayments.user_id));
create policy loan_repayments_cleanup_delete on finance.loan_repayments for delete to finzi_deletion_worker using(exists(select 1 from ops.deletion_subjects s where s.user_id = loan_repayments.user_id));

alter table finance.loan_events enable row level security;
alter table finance.loan_events force row level security;
revoke all on finance.loan_events from public, anon, authenticated;
grant select, insert on finance.loan_events to app_executor;
create policy loan_events_read on finance.loan_events for select to app_executor using(user_id = (select finance.request_user_id()));
create policy loan_events_insert on finance.loan_events for insert to app_executor with check(user_id = (select finance.request_user_id()));
grant select, delete on finance.loan_events to finzi_deletion_worker;
create policy loan_events_cleanup_read on finance.loan_events for select to finzi_deletion_worker using(exists(select 1 from ops.deletion_subjects s where s.user_id = loan_events.user_id));
create policy loan_events_cleanup_delete on finance.loan_events for delete to finzi_deletion_worker using(exists(select 1 from ops.deletion_subjects s where s.user_id = loan_events.user_id));

create view finance.loan_repayment_details with(security_invoker = true) as
with recursive chain as (
  select p.id as repayment_id, p.user_id, t.id, t.kind, t.currency_code, t.amount, t.status, t.occurred_at, t.description
  from finance.loan_repayments p
  join finance.transactions t on t.user_id = p.user_id and t.id = p.origin_id
  union all
  select c.repayment_id, c.user_id, t.id, t.kind, t.currency_code, t.amount, t.status, t.occurred_at, t.description
  from chain c
  join finance.transactions t on t.user_id = c.user_id and t.replaces_transaction_id = c.id
)
select
  p.*,
  c.id as effective_id,
  c.kind,
  c.currency_code,
  c.status,
  c.occurred_at,
  c.description,
  e.account_id,
  c.amount as recorded_amount,
  case when p.unlinked_at is null and c.status = 'posted' then p.principal_amount else 0 end as principal_recovered,
  case when p.unlinked_at is null and c.status = 'posted' then p.interest_amount else 0 end as interest_recovered
from finance.loan_repayments p
join chain c on c.repayment_id = p.id and c.user_id = p.user_id
left join finance.transaction_entries e on e.user_id = c.user_id and e.transaction_id = c.id and (c.kind <> 'transfer' or e.signed_amount > 0)
where not exists(
  select 1 from finance.transactions n where n.user_id = c.user_id and n.replaces_transaction_id = c.id
);

grant select on finance.loan_repayment_details to app_executor;

create function finance.check_loan_repayments() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not exists(select 1 from finance.loan_repayments where user_id = new.user_id and unlinked_at is null) then
    return null;
  end if;
  if exists(
    select 1
    from finance.loan_repayment_details p
    join finance.loans l on l.user_id = p.user_id and l.id = p.loan_id
    where p.user_id = new.user_id
      and p.unlinked_at is null
      and (p.kind <> 'income' or p.currency_code <> l.currency_code or p.recorded_amount <> (p.principal_amount + p.interest_amount))
  )
  or exists(
    select 1
    from finance.loan_repayment_details p
    join finance.loans l on l.user_id = p.user_id and l.id = p.loan_id
    where p.user_id = new.user_id
    group by l.id, l.amount
    having sum(p.principal_recovered) > l.amount
  )
  or exists(
    select 1
    from finance.loan_repayment_details p
    where p.user_id = new.user_id and p.unlinked_at is null
    group by effective_id
    having count(*) > 1
  ) then
    raise check_violation;
  end if;
  return null;
end $$;

create constraint trigger loan_repayments_valid after insert or update on finance.loan_repayments deferrable initially deferred for each row execute function finance.check_loan_repayments();
create constraint trigger loan_amount_valid after update on finance.loans deferrable initially deferred for each row execute function finance.check_loan_repayments();
create constraint trigger loan_ledger_valid after insert or update on finance.transactions deferrable initially deferred for each row execute function finance.check_loan_repayments();

create function api.read_loans() returns jsonb language plpgsql stable security definer set search_path = '' as $$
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

create function api.loan_command(p_command jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owned uuid := finance.request_user_id();
  c jsonb := p_command;
  op text := c->>'action';
  l finance.loans%rowtype;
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
       or c->>'loanDate' is null then
      raise check_violation;
    end if;
    next_amount := (c->>'amount')::numeric;

    if op = 'create' then
      if (select count(*) from finance.loans where user_id = owned) >= 200 then
        raise program_limit_exceeded;
      end if;
      tx := null;
      if c->>'accountId' is not null and c->>'categoryId' is not null then
        select (api.post_movement(
          (c->>'requestId')::uuid,
          'expense',
          (c->>'accountId')::uuid,
          (c->>'categoryId')::uuid,
          c->>'amount',
          'Préstamo: ' || btrim(c->>'borrowerName'),
          coalesce(btrim(c->>'description'), ''),
          (c->>'occurredAt')::timestamptz
        )->>'id')::uuid into tx;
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

grant create on schema api, finance to app_executor;
alter function api.read_loans() owner to app_executor;
alter function api.loan_command(jsonb) owner to app_executor;
alter function finance.check_loan_repayments() owner to app_executor;
revoke create on schema api, finance from app_executor;
revoke all on function api.read_loans(), api.loan_command(jsonb), finance.check_loan_repayments() from public, anon, authenticated;
grant execute on function api.read_loans(), api.loan_command(jsonb) to authenticated;
revoke app_executor from postgres;
