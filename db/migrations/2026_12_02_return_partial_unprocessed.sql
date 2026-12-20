-- Partial-quantity returns + "unprocessed" returns (Rahul, 2 Dec 2026).
ALTER TABLE return_reasons ADD COLUMN IF NOT EXISTS is_unprocessed TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE customer_returns ADD COLUMN IF NOT EXISTS returned_qty DECIMAL(8,2) NULL;
ALTER TABLE customer_returns ADD COLUMN IF NOT EXISTS outcome VARCHAR(20) NOT NULL DEFAULT 'Rework';
INSERT INTO return_reasons (reason_name, sort_order, is_unprocessed)
SELECT 'Unprocessed (bina process wapas)', 6, 1 FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM return_reasons WHERE is_unprocessed = 1);
