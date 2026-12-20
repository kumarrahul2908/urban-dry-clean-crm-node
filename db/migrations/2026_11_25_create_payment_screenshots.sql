-- Payment screenshots: customer WhatsApp images reviewed by staff (manual payment recording).
CREATE TABLE IF NOT EXISTS payment_screenshots (
  message_id INT UNSIGNED NOT NULL,
  status ENUM('new','recorded','dismissed') NOT NULL DEFAULT 'new',
  amount DECIMAL(12,2) DEFAULT NULL,
  note VARCHAR(255) DEFAULT NULL,
  handled_by INT UNSIGNED DEFAULT NULL,
  handled_at DATETIME DEFAULT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (message_id),
  KEY idx_ps_status (status, handled_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
