-- Studio OS schema v20: tamper-evident hash-chained cash & bank-transfer invoice ledger.

CREATE TABLE IF NOT EXISTS invoice_ledger (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_no         TEXT NOT NULL UNIQUE,
  payment_id         INTEGER REFERENCES payments(id),
  client_id          INTEGER REFERENCES clients(id),
  method             TEXT NOT NULL CHECK (method IN ('cash','bank_transfer','fps')),
  amount_cents       INTEGER NOT NULL CHECK (amount_cents > 0),
  currency           TEXT NOT NULL DEFAULT 'HKD',
  reference          TEXT NOT NULL DEFAULT '',
  description        TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'issued'
                     CHECK (status IN ('issued','settled','void')),
  issued_by          TEXT NOT NULL DEFAULT '',
  issued_at          TEXT NOT NULL,
  prev_chain_sha256  TEXT NOT NULL,
  entry_sha256       TEXT NOT NULL,
  chain_sha256       TEXT NOT NULL,
  attestation_scheme TEXT NOT NULL
                     CHECK (attestation_scheme IN ('hash-chain-only','hmac-sha256-v1','ed25519-dsse-v1')),
  key_id             TEXT NOT NULL DEFAULT '',
  signature          TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_invoice_ledger_method ON invoice_ledger(method);
CREATE INDEX IF NOT EXISTS idx_invoice_ledger_ref ON invoice_ledger(reference);
CREATE INDEX IF NOT EXISTS idx_invoice_ledger_payment ON invoice_ledger(payment_id);
