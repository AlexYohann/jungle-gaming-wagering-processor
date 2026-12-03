import { Migration } from '@mikro-orm/migrations';

/**
 * Hardening found in the phase-10 review (the application never violated these; they close paths
 * that only raw SQL could take):
 * - "balance = ledger" was checked at commit only when the wallet row changed. A ledger INSERT
 *   without the matching wallet UPDATE now fails at commit too (deferred constraint trigger on
 *   wallet_ledger_entries, same rule as wallets_balance_matches_ledger).
 * - The chaining trigger reads the previous entry; it now locks the wallet row first
 *   (FOR NO KEY UPDATE), so two writers that skipped the application's FOR UPDATE cannot both
 *   chain onto the same previous entry. A no-op for the application, which already holds the lock.
 */
export class Migration20261203000001LedgerCommitChecks extends Migration {
  override up(): void {
    this.addSql(`
      create function wallet_ledger_entries_check_wallet_matches() returns trigger
      language plpgsql as $$
      declare
        ledger_balance numeric(20, 2);
        current_balance numeric(20, 2);
      begin
        select balance into current_balance from wallets where id = new.wallet_id;
        select balance_after into ledger_balance
          from wallet_ledger_entries
          where wallet_id = new.wallet_id
          order by seq desc
          limit 1;
        if current_balance is distinct from ledger_balance then
          raise exception 'wallet % balance % does not match its ledger balance %',
            new.wallet_id, current_balance, ledger_balance
            using errcode = 'check_violation';
        end if;
        return null;
      end
      $$`);
    this.addSql(`
      create constraint trigger wallet_ledger_entries_wallet_matches
        after insert on wallet_ledger_entries
        deferrable initially deferred
        for each row execute function wallet_ledger_entries_check_wallet_matches()`);
    this.addSql(chainFunction(true));
  }

  override down(): void {
    this.addSql('drop trigger if exists wallet_ledger_entries_wallet_matches on wallet_ledger_entries');
    this.addSql('drop function if exists wallet_ledger_entries_check_wallet_matches()');
    this.addSql(chainFunction(false));
  }
}

/** The chaining trigger function of the initial schema, optionally locking the wallet row first. */
function chainFunction(lockWallet: boolean): string {
  return `
    create or replace function wallet_ledger_entries_check_chain() returns trigger
    language plpgsql as $$
    declare
      previous_balance numeric(20, 2);
      wallet_currency  char(3);
    begin
      select currency into wallet_currency from wallets where id = new.wallet_id${lockWallet ? ' for no key update' : ''};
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
    $$`;
}
