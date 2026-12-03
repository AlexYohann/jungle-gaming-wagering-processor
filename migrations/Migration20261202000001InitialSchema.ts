import { Migration } from '@mikro-orm/migrations';

/**
 * Initial schema. Every guarantee the challenge asks for lives here, not only in application code:
 * uniqueness (wallet per player+currency, idempotency key, provider transaction id, one reversal per
 * reference, one ledger line per transaction and wallet), non-negativity (balances, amounts),
 * ledger arithmetic and chaining, ledger immutability (triggers) and "every balance change has a
 * ledger entry" (deferred constraint trigger on wallets).
 */
export class Migration20261202000001InitialSchema extends Migration {
  override up(): void {
    // ---------------------------------------------------------------- wallets
    this.addSql(`
      create table wallets (
        id          uuid           primary key,
        player_id   uuid           not null,
        currency    char(3)        not null,
        balance     numeric(20, 2) not null,
        version     integer        not null,
        created_at  timestamptz    not null,
        updated_at  timestamptz    not null,
        constraint wallets_currency_iso_chk   check (currency ~ '^[A-Z]{3}$'),
        constraint wallets_balance_non_negative_chk check (balance >= 0),
        constraint wallets_version_positive_chk check (version >= 1),
        constraint wallets_player_currency_uq unique (player_id, currency)
      )`);

    // ----------------------------------------------------- wager_transactions
    this.addSql(`
      create table wager_transactions (
        id                                 uuid           primary key,
        provider_id                        varchar(255)   not null,
        external_transaction_id            varchar(255)   not null,
        idempotency_key                    varchar(255)   not null,
        payload_hash                       char(64)       not null,
        wallet_id                          uuid           not null references wallets (id),
        player_id                          uuid           not null,
        round_id                           varchar(255)   not null,
        game_id                            varchar(255)   not null,
        kind                               varchar(16)    not null,
        amount                             numeric(20, 2) not null,
        currency                           char(3)        not null,
        reference_external_transaction_id  varchar(255),
        reference_transaction_id           uuid           references wager_transactions (id),
        status                             varchar(20)    not null,
        failure_code                       varchar(64),
        result_balance                     numeric(20, 2),
        result_currency                    char(3),
        correlation_id                     varchar(255),
        created_at                         timestamptz    not null,
        processed_at                       timestamptz,
        next_retry_at                      timestamptz,
        retry_attempts                     integer        not null default 0,
        locked_until                       timestamptz,
        constraint wager_transactions_idempotency_key_uq unique (idempotency_key),
        constraint wager_transactions_provider_external_uq unique (provider_id, external_transaction_id),
        constraint wager_transactions_amount_positive_chk check (amount > 0),
        constraint wager_transactions_currency_iso_chk check (currency ~ '^[A-Z]{3}$'),
        constraint wager_transactions_payload_hash_chk check (payload_hash ~ '^[0-9a-f]{64}$'),
        constraint wager_transactions_kind_chk
          check (kind in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        constraint wager_transactions_status_chk
          check (status in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        constraint wager_transactions_failure_code_chk check (failure_code in (
          'INVALID_PAYLOAD', 'IDEMPOTENCY_CONFLICT', 'WALLET_NOT_FOUND', 'PLAYER_WALLET_MISMATCH',
          'CURRENCY_MISMATCH', 'INSUFFICIENT_FUNDS', 'REVERSAL_INSUFFICIENT_FUNDS', 'REFERENCE_REQUIRED',
          'REFERENCE_NOT_FOUND', 'REFERENCE_MISMATCH', 'REFERENCE_KIND_NOT_REVERSIBLE',
          'REFERENCE_NOT_PROCESSED', 'REFERENCE_ALREADY_REVERSED', 'AMOUNT_MISMATCH',
          'INTERNAL_PERMANENT_ERROR')),
        constraint wager_transactions_reversal_requires_reference_chk
          check (kind not in ('REFUND', 'ROLLBACK') or reference_external_transaction_id is not null),
        constraint wager_transactions_failure_code_iff_terminal_failure_chk
          check ((status in ('REJECTED', 'FAILED')) = (failure_code is not null)),
        constraint wager_transactions_processed_has_outcome_chk
          check (status <> 'PROCESSED' or (processed_at is not null and result_balance is not null)),
        constraint wager_transactions_pending_reference_scheduled_chk
          check (status <> 'PENDING_REFERENCE' or next_retry_at is not null),
        constraint wager_transactions_result_balance_non_negative_chk check (result_balance >= 0),
        -- the observed balance is the wallet's, whose currency may differ (CURRENCY_MISMATCH)
        constraint wager_transactions_result_currency_chk
          check ((result_balance is null) = (result_currency is null) and result_currency ~ '^[A-Z]{3}$'),
        constraint wager_transactions_retry_attempts_chk check (retry_attempts >= 0)
      )`);
    // A referenced transaction can be reversed (REFUND or ROLLBACK) at most once (DECISIONS-LOG D-002).
    this.addSql(`
      create unique index wager_transactions_single_reversal_uq
        on wager_transactions (reference_transaction_id)
        where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK')`);
    // Pending-reference worker: due transactions.
    this.addSql(`
      create index wager_transactions_pending_reference_due_idx
        on wager_transactions (next_retry_at)
        where status = 'PENDING_REFERENCE'`);
    // Resolving dependants of a transaction by (providerId, referenceExternalTransactionId).
    this.addSql(`
      create index wager_transactions_reference_lookup_idx
        on wager_transactions (provider_id, reference_external_transaction_id)
        where reference_external_transaction_id is not null`);
    this.addSql('create index wager_transactions_wallet_idx on wager_transactions (wallet_id, created_at)');

    // ------------------------------------------------- wallet_ledger_entries
    this.addSql(`
      create table wallet_ledger_entries (
        id              uuid           primary key,
        seq             bigserial      not null,
        wallet_id       uuid           not null references wallets (id),
        transaction_id  uuid           not null references wager_transactions (id),
        direction       varchar(6)     not null,
        amount          numeric(20, 2) not null,
        currency        char(3)        not null,
        balance_before  numeric(20, 2) not null,
        balance_after   numeric(20, 2) not null,
        created_at      timestamptz    not null,
        constraint wallet_ledger_entries_seq_uq unique (seq),
        constraint wallet_ledger_entries_transaction_wallet_uq unique (transaction_id, wallet_id),
        constraint wallet_ledger_entries_direction_chk check (direction in ('DEBIT', 'CREDIT')),
        constraint wallet_ledger_entries_currency_iso_chk check (currency ~ '^[A-Z]{3}$'),
        constraint wallet_ledger_entries_amount_positive_chk check (amount > 0),
        constraint wallet_ledger_entries_balance_before_non_negative_chk check (balance_before >= 0),
        constraint wallet_ledger_entries_balance_after_non_negative_chk check (balance_after >= 0),
        constraint wallet_ledger_entries_arithmetic_chk check (
          (direction = 'CREDIT' and balance_after = balance_before + amount)
          or (direction = 'DEBIT' and balance_after = balance_before - amount))
      )`);
    this.addSql('create index wallet_ledger_entries_wallet_seq_idx on wallet_ledger_entries (wallet_id, seq)');

    // Append-only: UPDATE, DELETE and TRUNCATE are refused, whoever runs them.
    this.addSql(`
      create function wallet_ledger_entries_forbid_change() returns trigger
      language plpgsql as $$
      begin
        raise exception 'wallet_ledger_entries is append-only: % is not allowed', tg_op
          using errcode = 'restrict_violation';
      end
      $$`);
    this.addSql(`
      create trigger wallet_ledger_entries_no_update_delete
        before update or delete on wallet_ledger_entries
        for each row execute function wallet_ledger_entries_forbid_change()`);
    this.addSql(`
      create trigger wallet_ledger_entries_no_truncate
        before truncate on wallet_ledger_entries
        for each statement execute function wallet_ledger_entries_forbid_change()`);

    // Chaining: each entry starts where the previous entry of the same wallet ended (0 for the first),
    // and uses the wallet currency. Concurrent appends are serialized by the wallet row lock.
    this.addSql(`
      create function wallet_ledger_entries_check_chain() returns trigger
      language plpgsql as $$
      declare
        previous_balance numeric(20, 2);
        wallet_currency  char(3);
      begin
        select currency into wallet_currency from wallets where id = new.wallet_id;
        if wallet_currency is distinct from new.currency then
          raise exception 'ledger entry currency % differs from wallet currency %', new.currency, wallet_currency
            using errcode = 'check_violation';
        end if;
        select balance_after into previous_balance
          from wallet_ledger_entries
          where wallet_id = new.wallet_id
          order by seq desc
          limit 1;
        if new.balance_before <> coalesce(previous_balance, 0) then
          raise exception 'ledger entry for wallet % starts at % but the previous entry ended at %',
            new.wallet_id, new.balance_before, coalesce(previous_balance, 0)
            using errcode = 'check_violation';
        end if;
        return new;
      end
      $$`);
    this.addSql(`
      create trigger wallet_ledger_entries_chain
        before insert on wallet_ledger_entries
        for each row execute function wallet_ledger_entries_check_chain()`);

    // Every balance change has a ledger entry: at commit, the wallet balance must equal the
    // balance_after of its latest entry (0 when it has none). Deferred, because the wallet row
    // and its entry are written by separate statements of the same transaction.
    this.addSql(`
      create function wallets_check_matches_ledger() returns trigger
      language plpgsql as $$
      declare
        ledger_balance numeric(20, 2);
        current_balance numeric(20, 2);
      begin
        select balance into current_balance from wallets where id = new.id;
        select balance_after into ledger_balance
          from wallet_ledger_entries
          where wallet_id = new.id
          order by seq desc
          limit 1;
        if current_balance <> coalesce(ledger_balance, 0) then
          raise exception 'wallet % balance % does not match its ledger balance %',
            new.id, current_balance, coalesce(ledger_balance, 0)
            using errcode = 'check_violation';
        end if;
        return null;
      end
      $$`);
    this.addSql(`
      create constraint trigger wallets_balance_matches_ledger
        after insert or update on wallets
        deferrable initially deferred
        for each row execute function wallets_check_matches_ledger()`);

    // --------------------------------------------------------- inbox_messages
    this.addSql(`
      create table inbox_messages (
        consumer_name  varchar(255) not null,
        message_id     varchar(255) not null,
        payload_hash   char(64)     not null,
        received_at    timestamptz  not null,
        processed_at   timestamptz,
        constraint inbox_messages_pk primary key (consumer_name, message_id)
      )`);

    // -------------------------------------------------------- outbox_messages
    this.addSql(`
      create table outbox_messages (
        id               uuid         primary key,
        aggregate_id     varchar(255) not null,
        event_type       varchar(128) not null,
        payload          jsonb        not null,
        occurred_at      timestamptz  not null,
        attempts         integer      not null default 0,
        next_attempt_at  timestamptz,
        published_at     timestamptz,
        locked_until     timestamptz,
        last_error       text,
        constraint outbox_messages_attempts_chk check (attempts >= 0)
      )`);
    this.addSql(`
      create index outbox_messages_pending_idx
        on outbox_messages (next_attempt_at)
        where published_at is null`);
  }

  override down(): void {
    this.addSql('drop table if exists outbox_messages');
    this.addSql('drop table if exists inbox_messages');
    this.addSql('drop table if exists wallet_ledger_entries');
    this.addSql('drop table if exists wager_transactions');
    this.addSql('drop table if exists wallets');
    this.addSql('drop function if exists wallets_check_matches_ledger()');
    this.addSql('drop function if exists wallet_ledger_entries_check_chain()');
    this.addSql('drop function if exists wallet_ledger_entries_forbid_change()');
  }
}
