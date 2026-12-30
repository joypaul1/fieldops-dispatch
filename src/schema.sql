CREATE TABLE IF NOT EXISTS users (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  role          ENUM('buyer','technician') NOT NULL,
  name          VARCHAR(100) NOT NULL,
  email         VARCHAR(190) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  lat           DECIMAL(9,6) NULL,
  lng           DECIMAL(9,6) NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS technician_skills (
  user_id BIGINT UNSIGNED NOT NULL,
  skill   VARCHAR(40) NOT NULL,
  PRIMARY KEY (user_id, skill),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS work_orders (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  buyer_id      BIGINT UNSIGNED NOT NULL,
  technician_id BIGINT UNSIGNED NULL,
  title         VARCHAR(150) NOT NULL,
  skill         VARCHAR(40) NOT NULL,
  pay_cents     INT UNSIGNED NOT NULL,
  lat           DECIMAL(9,6) NOT NULL,
  lng           DECIMAL(9,6) NOT NULL,
  starts_at     DATETIME(3) NOT NULL,
  ends_at       DATETIME(3) NOT NULL,
  status        ENUM('draft','published','assigned','in_progress','completed','approved','cancelled') NOT NULL DEFAULT 'draft',
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (buyer_id) REFERENCES users(id),
  FOREIGN KEY (technician_id) REFERENCES users(id),
  KEY ix_search (status, skill, lat),
  KEY ix_schedule (technician_id, status, starts_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS work_order_events (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  work_order_id BIGINT UNSIGNED NOT NULL,
  actor_id      BIGINT UNSIGNED NOT NULL,
  from_status   VARCHAR(20) NULL,
  to_status     VARCHAR(20) NOT NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (work_order_id) REFERENCES work_orders(id),
  FOREIGN KEY (actor_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id       BIGINT UNSIGNED NOT NULL,
  idem_key      VARCHAR(100) NOT NULL,
  request_hash  CHAR(64) NOT NULL,
  work_order_id BIGINT UNSIGNED NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, idem_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS outbox (
  id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  event_type      VARCHAR(60) NOT NULL,
  payload         JSON NOT NULL,
  status          ENUM('pending','delivered','failed') NOT NULL DEFAULT 'pending',
  attempts        INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_error      VARCHAR(255) NULL,
  KEY ix_due (status, next_attempt_at)
) ENGINE=InnoDB;
