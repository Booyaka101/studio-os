-- v17: front-desk retail POS products, sales, and line items.

CREATE TABLE IF NOT EXISTS retail_products (
  id                  INTEGER PRIMARY KEY,
  sku                 TEXT NOT NULL UNIQUE,
  name                TEXT NOT NULL,
  category            TEXT NOT NULL DEFAULT 'Merchandise',
  price_cents         INTEGER NOT NULL CHECK (price_cents >= 0),
  stock_qty           INTEGER NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  low_stock_threshold INTEGER NOT NULL DEFAULT 3 CHECK (low_stock_threshold >= 0),
  active              INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS retail_sales (
  id                      INTEGER PRIMARY KEY,
  client_id               INTEGER REFERENCES clients(id),
  total_cents             INTEGER NOT NULL CHECK (total_cents >= 0),
  currency                TEXT NOT NULL DEFAULT 'HKD',
  method                  TEXT NOT NULL CHECK (method IN ('cash','fps','card','gift_card','other')),
  gift_card_id            INTEGER REFERENCES gift_cards(id),
  gift_card_applied_cents INTEGER NOT NULL DEFAULT 0,
  staff_email             TEXT NOT NULL DEFAULT '',
  notes                   TEXT NOT NULL DEFAULT '',
  status                  TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','refunded')),
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS retail_sale_items (
  id               INTEGER PRIMARY KEY,
  sale_id          INTEGER NOT NULL REFERENCES retail_sales(id),
  product_id       INTEGER NOT NULL REFERENCES retail_products(id),
  product_name     TEXT NOT NULL,
  qty              INTEGER NOT NULL CHECK (qty >= 1),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  line_total_cents INTEGER NOT NULL CHECK (line_total_cents >= 0)
);

CREATE INDEX IF NOT EXISTS idx_retail_products_active ON retail_products(active, category, name);
CREATE INDEX IF NOT EXISTS idx_retail_sales_created ON retail_sales(created_at);
CREATE INDEX IF NOT EXISTS idx_retail_sales_client ON retail_sales(client_id);
CREATE INDEX IF NOT EXISTS idx_retail_sale_items_sale ON retail_sale_items(sale_id);
CREATE INDEX IF NOT EXISTS idx_retail_sale_items_product ON retail_sale_items(product_id);
