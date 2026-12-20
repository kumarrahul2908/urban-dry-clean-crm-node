-- Leads: phone numbers that called / missed-called / WhatsApped us but are NOT a customer in the CRM.
CREATE TABLE IF NOT EXISTS leads (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  phone10 VARCHAR(10) NOT NULL,
  phone VARCHAR(25) NOT NULL,
  name VARCHAR(120) DEFAULT NULL,
  status ENUM('new','contacted','converted','dismissed') NOT NULL DEFAULT 'new',
  customer_id INT UNSIGNED DEFAULT NULL,
  call_count INT UNSIGNED NOT NULL DEFAULT 0,
  missed_count INT UNSIGNED NOT NULL DEFAULT 0,
  message_count INT UNSIGNED NOT NULL DEFAULT 0,
  last_event VARCHAR(30) DEFAULT NULL,
  notes VARCHAR(255) DEFAULT NULL,
  first_seen_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_leads_phone10 (phone10),
  KEY idx_leads_status_seen (status, last_seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS lead_events (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  lead_id INT UNSIGNED NOT NULL,
  event_type VARCHAR(30) NOT NULL,
  event_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  KEY idx_lead_events_lead (lead_id, event_at),
  CONSTRAINT fk_lead_events_lead FOREIGN KEY (lead_id) REFERENCES leads (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
