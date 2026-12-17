-- x369 ledger schema for Postgres. Not wired up yet: the sandbox runs on the
-- in-memory ledger in src/ledger/ledger.ts, which this schema mirrors.
--
-- Rules the database enforces, matching the in-memory ledger:
--   * amounts are integers in minor units (pence, cents, satoshis)
--   * entries are append-only; mistakes are fixed with a reversing transfer
--   * each transfer's postings add up to zero per asset (checked by trigger)
--   * user accounts never go below zero
--   * an idempotency key is used for one transfer only
-- Writers apply one transfer per database transaction and lock the touched
-- account rows (SELECT ... FOR UPDATE, in account id order) before inserting.

CREATE TABLE accounts (
  id          uuid PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('user', 'system')),
  owner_id    text,
  asset       text NOT NULL,
  name        text NOT NULL,
  balance     bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'system' OR owner_id IS NOT NULL),
  CHECK (kind = 'system' OR balance >= 0)
);

CREATE TABLE transfers (
  id               uuid PRIMARY KEY,
  idempotency_key  text NOT NULL UNIQUE,
  fingerprint      text NOT NULL,
  description      text NOT NULL,
  reverses         uuid UNIQUE REFERENCES transfers (id),
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE entries (
  transfer_id    uuid NOT NULL REFERENCES transfers (id),
  account_id     uuid NOT NULL REFERENCES accounts (id),
  amount         bigint NOT NULL CHECK (amount <> 0),
  balance_after  bigint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (transfer_id, account_id)
);

CREATE INDEX entries_by_account ON entries (account_id, created_at);

-- Entries can never be changed or removed.
CREATE FUNCTION entries_are_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger entries are append-only';
END;
$$;

CREATE TRIGGER entries_no_update_or_delete
  BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION entries_are_append_only();

-- At commit, every transfer touched in the transaction must balance per asset.
CREATE FUNCTION transfer_must_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM entries e JOIN accounts a ON a.id = e.account_id
    WHERE e.transfer_id = NEW.transfer_id
    GROUP BY a.asset
    HAVING sum(e.amount) <> 0
  ) THEN
    RAISE EXCEPTION 'transfer % does not balance', NEW.transfer_id;
  END IF;
  IF (SELECT count(*) FROM entries WHERE transfer_id = NEW.transfer_id) < 2 THEN
    RAISE EXCEPTION 'transfer % needs at least two entries', NEW.transfer_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER entries_balance_per_transfer
  AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION transfer_must_balance();
