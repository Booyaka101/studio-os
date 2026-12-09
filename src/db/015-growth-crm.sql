ALTER TABLE clients ADD COLUMN tags TEXT NOT NULL DEFAULT '';
ALTER TABLE clients ADD COLUMN referral_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_referral_code ON clients(referral_code) WHERE referral_code IS NOT NULL;
ALTER TABLE clients ADD COLUMN referred_by_client_id INTEGER REFERENCES clients(id);

CREATE TABLE IF NOT EXISTS referrals (
  id                 INTEGER PRIMARY KEY,
  referrer_client_id INTEGER NOT NULL REFERENCES clients(id),
  referred_client_id INTEGER NOT NULL UNIQUE REFERENCES clients(id),
  reward_credits     INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','rewarded')),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  rewarded_at        TEXT
);

CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_client_id);
