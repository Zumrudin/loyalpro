// ============================================================
// Database Migrations
// ============================================================

async function runMigrations(client) {
  await client.query(VISIT_ARCHIVE_DDL);
  await client.query(LOCAL_CLIENT_PROFILE_DDL);
  await client.query(`CREATE TABLE IF NOT EXISTS patient_card_comments (
    id BIGSERIAL PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id),
    client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL, author TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    body TEXT NOT NULL, UNIQUE(salon_id, client_id, source_key)
  );
  CREATE INDEX IF NOT EXISTS patient_card_comments_history
    ON patient_card_comments(salon_id, client_id, created_at, id)`);
  await client.query(PAPER_FOLDERS_DDL);
  await client.query(MAX_LOYALTY_DDL);
  await client.query(LOCAL_CARD_DDL);
  // Journal writes fail closed until this additive table is available.
  await client.query(JOURNAL_DDL);
  // Expand only once; no data rewrite, existing actions remain valid.
  await client.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='journal_operations'::regclass AND conname='journal_operations_action_v2_check')
      AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='journal_operations'::regclass AND conname='journal_operations_action_v3_check')
      AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='journal_operations'::regclass AND conname='journal_operations_action_v4_check') THEN
      ALTER TABLE journal_operations DROP CONSTRAINT journal_operations_action_check,
        ADD CONSTRAINT journal_operations_action_v2_check CHECK (action IN ('create','move','cancel','confirm','edit'));
    END IF;
  END $$`);
  // Journal record deletion (12.11.2026): the outbox «delete» step goes through
  // mutate(), which audits it in journal_operations. Expand only once.
  await client.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='journal_operations'::regclass AND conname='journal_operations_action_v3_check')
      AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='journal_operations'::regclass AND conname='journal_operations_action_v4_check') THEN
      ALTER TABLE journal_operations DROP CONSTRAINT IF EXISTS journal_operations_action_v2_check,
        DROP CONSTRAINT IF EXISTS journal_operations_action_check,
        ADD CONSTRAINT journal_operations_action_v3_check CHECK (action IN ('create','move','cancel','confirm','edit','delete'));
    END IF;
  END $$`);
  // Employee schedule changes (14.11.2026): additive action, no data rewrite.
  await client.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='journal_operations'::regclass AND conname='journal_operations_action_v4_check') THEN
      ALTER TABLE journal_operations DROP CONSTRAINT IF EXISTS journal_operations_action_v3_check,
        DROP CONSTRAINT IF EXISTS journal_operations_action_v2_check,
        DROP CONSTRAINT IF EXISTS journal_operations_action_check,
        ADD CONSTRAINT journal_operations_action_v4_check CHECK (action IN ('create','move','cancel','confirm','edit','delete','schedule'));
    END IF;
  END $$`);
  await client.query(SERVICE_CATALOG_DDL);
  await client.query(SERVICE_TAXONOMY_DDL);
  await client.query(JOURNAL_FINANCE_DDL);
  await client.query(JOURNAL_LOCAL_DDL);
  await client.query(JOURNAL_WAITLIST_DDL);
  await client.query(JOURNAL_PREFS_DDL);
  await client.query(JOURNAL_HISTORY_INDEX_DDL);
  // New deliveries only. No replay or backfill of historical webhook_logs.
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS webhook_logs_salon_log_uq ON webhook_logs (salon_id, id);
    CREATE TABLE IF NOT EXISTS webhook_work (
      company_id TEXT NOT NULL,
      salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      log_id BIGINT NOT NULL,
      FOREIGN KEY (salon_id, log_id) REFERENCES webhook_logs(salon_id, id) ON DELETE CASCADE,
      remaining TEXT[] NOT NULL,
      review TEXT[] NOT NULL DEFAULT '{}',
      recovery_attempted BOOLEAN NOT NULL DEFAULT FALSE,
      state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running','review','done','failed')),
      lease_owner UUID NOT NULL,
      lease_until TIMESTAMPTZ NOT NULL DEFAULT now() + interval '5 minutes',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (salon_id, log_id)
    );
    CREATE INDEX IF NOT EXISTS webhook_work_open_idx
      ON webhook_work (salon_id, state, lease_until, log_id) WHERE state <> 'done';
  `);

  // Unified money/bonus ledger (12.11.2026): additive, written only by services/finance-ops.js.
  await client.query(FINANCE_OPS_DDL);

  // Additive, no backfill: selection starts from AGENT_PROVIDER until first use.
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_model_routing (
      salon_id INTEGER PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
      active TEXT NOT NULL,
      revision BIGINT NOT NULL DEFAULT 0,
      model TEXT,
      health TEXT NOT NULL DEFAULT 'unverified',
      last_success_at TIMESTAMPTZ,
      last_auto JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_model_notice_reads (
      salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revision BIGINT NOT NULL,
      PRIMARY KEY (salon_id, user_id)
    )
  `);
  // ── Loyalty Settings ───────────────────────────────────────────
  await client.query(`
    ALTER TABLE loyalty_settings
      ADD COLUMN IF NOT EXISTS bonuses_enabled BOOLEAN NOT NULL DEFAULT TRUE
  `).catch(() => {});

  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS finances_log_record_id_unique
    ON finances_log (yclients_record_id)
  `).catch(() => {});

  await client.query(`
    ALTER TABLE finances_log
      ADD COLUMN IF NOT EXISTS cashback_amount NUMERIC DEFAULT 0
  `).catch(() => {});

  // Independent of the legacy global claim. No backfill or writer switch.
  await client.query(CASHBACK_OPERATIONS_DDL);

  // ── Staff analytics tables ─────────────────────────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS staff_members (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      yclients_staff_id INTEGER NOT NULL,
      name VARCHAR(255),
      specialization VARCHAR(255),
      avatar_url TEXT,
      is_active BOOLEAN DEFAULT TRUE,
      synced_at TIMESTAMP,
      UNIQUE(salon_id, yclients_staff_id)
    )
  `).catch(() => {});

  await client.query(SERVICE_STAFF_ASSIGNMENTS_DDL);
  // Local manual finance documents; staff_members must exist before its tenant FK.
  await client.query(FINANCE_MANUAL_DDL);
  await client.query(FINANCE_EXTERNAL_DDL);
  await client.query(FINANCE_CASHBOX_DDL);
  await client.query(FINANCE_SETTINGS_DDL);
  await client.query(FINANCE_EXCHANGE_DDL);
  await client.query(PAYROLL_ABONEMENT_DDL);
  await client.query(ABONEMENTS_DDL);
  await client.query(SERVICE_CATEGORY_PHOTOS_DDL);

  await client.query(`
    CREATE TABLE IF NOT EXISTS staff_schedule (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      yclients_staff_id INTEGER NOT NULL,
      date DATE NOT NULL,
      from_time VARCHAR(10),
      to_time VARCHAR(10),
      work_minutes INTEGER DEFAULT 0,
      UNIQUE(salon_id, yclients_staff_id, date)
    )
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS services_config (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      yclients_service_id INTEGER NOT NULL,
      service_title VARCHAR(255),
      tag VARCHAR(50),
      UNIQUE(salon_id, yclients_service_id)
    )
  `).catch(() => {});

  // ── Staff profile fields ───────────────────────────────────────
  await client.query(`
    ALTER TABLE staff_members
      ADD COLUMN IF NOT EXISTS bio TEXT,
      ADD COLUMN IF NOT EXISTS custom_photo_url TEXT,
      ADD COLUMN IF NOT EXISTS display_order INTEGER DEFAULT 0
  `).catch(() => {});

  // ── Home Care tables ───────────────────────────────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS home_care_prescriptions (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      specialist_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      face_procedures TEXT,
      body_procedures TEXT,
      hair_procedures TEXT,
      vitamins TEXT,
      notes TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS home_care_items (
      id SERIAL PRIMARY KEY,
      prescription_id INTEGER REFERENCES home_care_prescriptions(id) ON DELETE CASCADE,
      time_of_day VARCHAR(20) NOT NULL,
      category VARCHAR(100) NOT NULL,
      product_name TEXT NOT NULL,
      instructions TEXT,
      sort_order INTEGER DEFAULT 0
    )
  `).catch(() => {});

  // ── Goods category column ──────────────────────────────────────
  await client.query(`
    ALTER TABLE goods_sale_items ADD COLUMN IF NOT EXISTS yclients_category VARCHAR(200)
  `).catch(() => {});

  // ── Client blacklist flag ──────────────────────────────────────
  await client.query(`
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS is_blacklisted BOOLEAN NOT NULL DEFAULT FALSE
  `).catch(() => {});

  // ── Client segments table ──────────────────────────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS client_segments (
      salon_id         INTEGER NOT NULL,
      client_id        INTEGER NOT NULL,
      segment_key      VARCHAR(40) NOT NULL,
      rank             SMALLINT,
      zone             VARCHAR(20),
      days_since_visit INTEGER,
      return_window    INTEGER,
      updated_at       TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (salon_id, client_id)
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_client_segments_salon_key
      ON client_segments (salon_id, segment_key)
  `).catch(() => {});

  // ── Role-based access: user management columns ──────────────────
  await client.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE
  `).catch(() => {});

  // The staff permission trigger references both users.role and users.is_active.
  await client.query(STAFF_PERMISSIONS_DDL);

  await client.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE
  `).catch(() => {});

  await client.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id)
  `).catch(() => {});

  await client.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS position VARCHAR(100)
  `).catch(() => {});

  await client.query(`
    ALTER TABLE salons ADD COLUMN IF NOT EXISTS plan VARCHAR(20) NOT NULL DEFAULT 'basic'
  `).catch(() => {});

  await client.query(`
    ALTER TABLE salons ADD COLUMN IF NOT EXISTS max_users INTEGER NOT NULL DEFAULT 5
  `).catch(() => {});

  // Логотип филиала — используется как favicon веб-интерфейса
  await client.query(`
    ALTER TABLE salons ADD COLUMN IF NOT EXISTS logo_url VARCHAR(500)
  `).catch(() => {});

  // ── Template settings columns ──────────────────────────────────
  const tmplCols = [
    'template_logo_url TEXT',
    'template_wm_url TEXT',
    'template_accent_color VARCHAR(20)',
    'template_bg_color VARCHAR(20)',
    'template_text_color VARCHAR(20)',
    'template_logo_line1 VARCHAR(100)',
    'template_logo_line2 VARCHAR(100)',
    'template_subtitle VARCHAR(200)',
    'template_contact_phone VARCHAR(100)',
    'template_contact_web VARCHAR(200)',
    'template_contact_social VARCHAR(200)',
  ];
  for (const col of tmplCols) {
    await client.query(`ALTER TABLE salons ADD COLUMN IF NOT EXISTS ${col}`).catch(() => {});
  }

  // ── Prescriptions: link to records ─────────────────────────
  await client.query(`
    ALTER TABLE home_care_prescriptions
      ADD COLUMN IF NOT EXISTS record_id INTEGER REFERENCES records(id) ON DELETE SET NULL
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_hcp_record_id ON home_care_prescriptions(record_id)
  `).catch(() => {});

  // ── Daily Care Checklist: schedule fields ──────────────────
  await client.query(`
    ALTER TABLE home_care_prescriptions
      ADD COLUMN IF NOT EXISTS start_date DATE,
      ADD COLUMN IF NOT EXISTS end_date   DATE
  `).catch(() => {});

  // backfill старых prescription без start_date
  await client.query(`
    UPDATE home_care_prescriptions
       SET start_date = DATE(created_at)
     WHERE start_date IS NULL
  `).catch(() => {});

  // start_date NOT NULL после backfill
  await client.query(`
    ALTER TABLE home_care_prescriptions
      ALTER COLUMN start_date SET NOT NULL
  `).catch(() => {});

  await client.query(`
    ALTER TABLE home_care_items
      ADD COLUMN IF NOT EXISTS days_of_week SMALLINT[]
  `).catch(() => {});

  // Стоимость услуги в «Листе назначения» (только строки sheet_*): печатается
  // под услугой в листе. Снимок на момент назначения, правится руками.
  await client.query(`
    ALTER TABLE home_care_items
      ADD COLUMN IF NOT EXISTS price NUMERIC(12,2)
  `).catch(() => {});

  // ── Daily Care Checklist: completions log ──────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS home_care_completions (
      id              SERIAL PRIMARY KEY,
      item_id         INTEGER NOT NULL REFERENCES home_care_items(id) ON DELETE CASCADE,
      client_id       INTEGER NOT NULL REFERENCES clients(id)         ON DELETE CASCADE,
      completion_date DATE      NOT NULL,
      completed_at    TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE (item_id, client_id, completion_date)
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_hcc_client_date
      ON home_care_completions (client_id, completion_date DESC)
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_hcc_item_date
      ON home_care_completions (item_id, completion_date)
  `).catch(() => {});

  // ── Staff: show_in_app flag ────────────────────────────────
  await client.query(`
    ALTER TABLE staff_members ADD COLUMN IF NOT EXISTS show_in_app BOOLEAN NOT NULL DEFAULT TRUE
  `).catch(() => {});

  // ── App Settings ───────────────────────────────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      id           SERIAL PRIMARY KEY,
      clinic_name  TEXT NOT NULL DEFAULT '',
      logo_url     TEXT,
      phone        TEXT,
      whatsapp     TEXT,
      telegram     TEXT,
      instagram    TEXT,
      maps_url     TEXT,
      email        TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW(),
      updated_at   TIMESTAMPTZ DEFAULT NOW()
    )
  `).catch(() => {});

  // ── App Settings: MAX messenger field ──────────────────────────
  await client.query(`
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS max TEXT
  `).catch(() => {});

  // ── Salons: shared URL secret for YClients webhooks ──────────────
  // YClients does not provide body HMAC. NULL/empty means not configured;
  // the endpoint rejects delivery with 503 until a secret and provider URL
  // are configured. Legacy unsigned acceptance is not supported.
  await client.query(`
    ALTER TABLE salons ADD COLUMN IF NOT EXISTS yclients_webhook_secret VARCHAR(128)
  `).catch(() => {});

  // ── App Settings: per-salon scoping (closes cross-tenant write hole) ────
  // Before this, app_settings was a single global row that ANY salon's admin
  // could overwrite. Adding salon_id makes the table multi-tenant.
  await client.query(`
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE
  `).catch(() => {});
  // Backfill: any pre-existing row gets attributed to the lowest salon id.
  await client.query(`
    UPDATE app_settings SET salon_id = (SELECT MIN(id) FROM salons)
    WHERE salon_id IS NULL
  `).catch(() => {});
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS app_settings_salon_id_unique
    ON app_settings (salon_id) WHERE salon_id IS NOT NULL
  `).catch(() => {});

  // ── Mobile OTP Telegram delivery: phone ↔ chat_id link ──────
  await client.query(`
    CREATE TABLE IF NOT EXISTS mobile_telegram_links (
      phone       VARCHAR(20) PRIMARY KEY,
      chat_id     BIGINT NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_mobile_telegram_links_chat_id
      ON mobile_telegram_links(chat_id)
  `).catch(() => {});

  // ── Portfolio (До/После) tables ─────────────────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS portfolio_categories (
      id              SERIAL PRIMARY KEY,
      salon_id        INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      title           VARCHAR(120) NOT NULL,
      cover_photo_url TEXT NOT NULL DEFAULT '',
      display_order   INTEGER NOT NULL DEFAULT 0,
      is_published    BOOLEAN NOT NULL DEFAULT TRUE,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_portfolio_categories_salon_order
      ON portfolio_categories (salon_id, display_order)
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS portfolio_items (
      id                SERIAL PRIMARY KEY,
      salon_id          INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      category_id       INTEGER NOT NULL REFERENCES portfolio_categories(id) ON DELETE CASCADE,
      staff_id          INTEGER REFERENCES staff_members(id) ON DELETE SET NULL,
      title             VARCHAR(80) NOT NULL,
      description       VARCHAR(1000),
      photo_after_url   TEXT NOT NULL,
      photo_before_url  TEXT,
      display_order     INTEGER NOT NULL DEFAULT 0,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_portfolio_items_category_order
      ON portfolio_items (salon_id, category_id, display_order)
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_portfolio_items_staff
      ON portfolio_items (salon_id, staff_id) WHERE staff_id IS NOT NULL
  `).catch(() => {});

  // ── YClients goods catalog (Phase 03 — full product catalog from YClients) ──
  await client.query(`
    CREATE TABLE IF NOT EXISTS yclients_goods_catalog (
      id                BIGSERIAL PRIMARY KEY,
      salon_id          INTEGER     NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      yclients_good_id  BIGINT      NOT NULL,
      category_id       INTEGER,
      category_title    VARCHAR(200),
      title             VARCHAR(500) NOT NULL DEFAULT '',
      article           VARCHAR(200),
      last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      is_archived       BOOLEAN     NOT NULL DEFAULT FALSE,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (salon_id, yclients_good_id)
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_ygc_salon_active_cat
      ON yclients_goods_catalog (salon_id, category_title)
      WHERE NOT is_archived
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_ygc_salon_last_seen
      ON yclients_goods_catalog (salon_id, last_seen_at)
  `).catch(() => {});

  // ── Revenue Operations (multi-source revenue tracking) ──────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS revenue_operations (
      id                    SERIAL PRIMARY KEY,
      salon_id              INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      yclients_operation_id BIGINT NOT NULL,
      category              VARCHAR(32) NOT NULL,
      amount                NUMERIC(12,2) NOT NULL,
      operation_date        DATE NOT NULL,
      operation_at          TIMESTAMPTZ NOT NULL,
      client_id             INT REFERENCES clients(id) ON DELETE SET NULL,
      yclients_client_id    BIGINT,
      yclients_record_id    BIGINT,
      expense_id            INT,
      expense_title         VARCHAR(128),
      sold_item_type        VARCHAR(32),
      account_title         VARCHAR(128),
      is_cash               BOOLEAN,
      raw_payload           JSONB,
      source                VARCHAR(32) NOT NULL,
      created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(salon_id, yclients_operation_id)
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_revenue_ops_salon_date
      ON revenue_operations(salon_id, operation_date)
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_revenue_ops_salon_cat_date
      ON revenue_operations(salon_id, category, operation_date)
  `).catch(() => {});
  // Метрики напоминаний о повторном визите: фактическая выручка считается по
  // финансовым операциям, привязанным к атрибутированной записи YClients.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_revenue_ops_salon_record
      ON revenue_operations(salon_id, yclients_record_id)
      WHERE yclients_record_id IS NOT NULL
  `).catch(() => {});

  // ── Widen source column to VARCHAR(32) if it was created as VARCHAR(16) ──
  await client.query(`
    ALTER TABLE revenue_operations
      ALTER COLUMN source TYPE VARCHAR(32)
  `).catch(() => {});

  // «На кого записана продажа» — master_id товарной транзакции YClients
  // (webhook finances_operation отдаёт master=[] всегда; реальная атрибуция
  // продажи товара/абонемента живёт в goods_transaction.master_id).
  await client.query(`
    ALTER TABLE revenue_operations
      ADD COLUMN IF NOT EXISTS sold_by_yc_staff_id INT
  `).catch(() => {});

  // ── Session tables: back the JWT-revocation check ──────────────
  // Auth (routes/index.js, middleware/mobile-auth.js) now requires every token
  // to map to a live row here, so logout / forced sign-out can revoke a JWT
  // before its expiry. These tables predate migrations.js on existing servers;
  // create them IF NOT EXISTS so a fresh deploy (e.g. prod) doesn't lock out
  // every login the moment the revocation check goes live.
  await client.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER,
      token      VARCHAR(512) NOT NULL UNIQUE,
      ip         VARCHAR(64),
      user_agent TEXT,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_sessions_token   ON sessions(token)`).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS mobile_sessions (
      id         SERIAL PRIMARY KEY,
      client_id  INTEGER NOT NULL,
      token      TEXT NOT NULL UNIQUE,
      phone      VARCHAR(32) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_mobile_sessions_client_id  ON mobile_sessions(client_id)`).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_mobile_sessions_expires_at ON mobile_sessions(expires_at)`).catch(() => {});

  // ── Mobile OTP: per-code failed-attempt counter ────────────────
  // The 6-digit OTP is the sole auth factor for mobile clients. We cap
  // failed guesses per issued code (see routes/mobile-auth.js) so the code
  // space can't be brute-forced — even if an attacker rotates source IPs.
  await client.query(`
    CREATE TABLE IF NOT EXISTS mobile_otp_sessions (
      phone      VARCHAR(32) PRIMARY KEY,
      otp        VARCHAR(16) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_mobile_otp_sessions_expires_at ON mobile_otp_sessions(expires_at)`).catch(() => {});
  await client.query(`
    ALTER TABLE mobile_otp_sessions ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0
  `).catch(() => {});
  // Verified mobile identity and hashed OTP are additive; legacy rows stay unverified.
  await client.query(MOBILE_AUTH_DDL);
  await client.query(API_ACCESS_TICKETS_DDL);
  await client.query(RESOURCE_LIMITS_DDL);
  await client.query(REGISTRATION_INVITES_DDL);

  // ── Patient Photo Cases (внутренний клинический модуль) ─────────
  // Спека:  docs/superpowers/specs/2026-05-30-patient-photo-cases-design.md
  // План:   docs/superpowers/plans/2026-05-30-patient-photo-cases.md  (Task 2)
  // ENUM создаём через DO-блок: CREATE TYPE ... IF NOT EXISTS появилось только в PG14.
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'case_photo_stage') THEN
        CREATE TYPE case_photo_stage AS ENUM ('before','in_progress','after');
      END IF;
    END $$;
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS case_courses (
      id          SERIAL PRIMARY KEY,
      salon_id    INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      client_id   INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      title       VARCHAR(200) NOT NULL,
      description TEXT,
      created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_case_courses_client ON case_courses (salon_id, client_id)`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS case_visits (
      id                 SERIAL PRIMARY KEY,
      salon_id           INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      client_id          INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      record_id          INTEGER REFERENCES records(id) ON DELETE SET NULL,
      course_id          INTEGER REFERENCES case_courses(id) ON DELETE SET NULL,
      specialist_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      visit_date         DATE NOT NULL,
      notes              TEXT,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_case_visits_record ON case_visits (salon_id, record_id) WHERE record_id IS NOT NULL`).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_case_visits_client_date ON case_visits (salon_id, client_id, visit_date DESC)`).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_case_visits_course ON case_visits (course_id) WHERE course_id IS NOT NULL`).catch(() => {});
  // Лента «Фото-кейсы» (/visits/recent): WHERE salon_id ORDER BY created_at DESC, id DESC
  await client.query(`CREATE INDEX IF NOT EXISTS idx_case_visits_salon_created ON case_visits (salon_id, created_at DESC, id DESC)`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS case_photos (
      id              BIGSERIAL PRIMARY KEY,
      salon_id        INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      case_visit_id   INTEGER NOT NULL REFERENCES case_visits(id) ON DELETE CASCADE,
      stage           case_photo_stage NOT NULL,
      s3_key_original TEXT NOT NULL,
      s3_key_medium   TEXT NOT NULL,
      s3_key_thumb    TEXT NOT NULL,
      mime_type       VARCHAR(50) NOT NULL,
      size_bytes      INTEGER NOT NULL,
      width           INTEGER,
      height          INTEGER,
      uploaded_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      uploaded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sort_order      INTEGER NOT NULL DEFAULT 0
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_case_photos_visit_stage ON case_photos (case_visit_id, stage, sort_order)`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS case_comments (
      id             BIGSERIAL PRIMARY KEY,
      salon_id       INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      case_visit_id  INTEGER NOT NULL REFERENCES case_visits(id) ON DELETE CASCADE,
      author_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      text           TEXT NOT NULL,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_case_comments_visit ON case_comments (case_visit_id, created_at)`).catch(() => {});
  // New rows are checked immediately. NOT VALID leaves legacy rows untouched;
  // nullable record/course/specialist links retain their original SET NULL FKs.
  await client.query(CASE_TENANT_INTEGRITY_DDL);
  await client.query(HOME_CARE_TENANT_INTEGRITY_DDL);
  await client.query(HOME_CARE_JOURNAL_DDL);

  await client.query(`
    CREATE TABLE IF NOT EXISTS s3_orphans (
      id         BIGSERIAL PRIMARY KEY,
      bucket     VARCHAR(100) NOT NULL,
      s3_key     TEXT NOT NULL,
      reason     VARCHAR(40),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      attempts   INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_s3_orphans_pending ON s3_orphans (created_at) WHERE attempts < 5`).catch(() => {});

  // ── База знаний (Knowledge Base) ───────────────────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS kb_categories (
      id            SERIAL PRIMARY KEY,
      salon_id      INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      title         TEXT NOT NULL,
      icon          TEXT NOT NULL DEFAULT '',
      display_order INTEGER NOT NULL DEFAULT 0,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS kb_categories_salon_order_idx
    ON kb_categories (salon_id, display_order)
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS kb_articles (
      id            SERIAL PRIMARY KEY,
      salon_id      INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      category_id   INTEGER NOT NULL REFERENCES kb_categories(id) ON DELETE CASCADE,
      title         TEXT NOT NULL,
      body          TEXT NOT NULL DEFAULT '',
      tags          TEXT[] NOT NULL DEFAULT '{}',
      -- tags_text: теги плоской строкой (роут пишет tags.join(' ')). Нужно, т.к.
      -- array_to_string()/массив→текст в GENERATED-колонке не immutable — Postgres
      -- отвергает такое выражение. Обычная текстовая колонка immutable и стеммится.
      tags_text     TEXT NOT NULL DEFAULT '',
      is_published  BOOLEAN NOT NULL DEFAULT TRUE,
      display_order INTEGER NOT NULL DEFAULT 0,
      search_vector TSVECTOR GENERATED ALWAYS AS (
        setweight(to_tsvector('russian'::regconfig, coalesce(title, '')),     'A') ||
        setweight(to_tsvector('russian'::regconfig, coalesce(body,  '')),     'B') ||
        setweight(to_tsvector('russian'::regconfig, coalesce(tags_text, '')), 'A')
      ) STORED,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});

  // Признак аудитории статьи (2026-08-10): internal_only = статья для сотрудников
  // (регламенты «Заботы», инструкции администраторам) — админка и ассистент КБ её
  // видят, а поиск Милы (agent-rag.retrieveChunks) отсеивает: внутренний регламент
  // не должен цитироваться пациенту.
  await client.query(`
    ALTER TABLE kb_articles
      ADD COLUMN IF NOT EXISTS internal_only BOOLEAN NOT NULL DEFAULT FALSE
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS kb_articles_search_idx
    ON kb_articles USING GIN (search_vector)
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS kb_articles_salon_cat_order_idx
    ON kb_articles (salon_id, category_id, display_order)
  `).catch(() => {});

  // ── RAG-слой базы знаний (спека 2026-07-18-kb-rag-retrieval-design) ──
  // pgvector на Beget недоступен → эмбеддинг храним как real[], косинус в JS.
  await client.query(`
    CREATE TABLE IF NOT EXISTS kb_chunks (
      id            SERIAL PRIMARY KEY,
      salon_id      INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      article_id    INTEGER NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
      chunk_index   INTEGER NOT NULL,
      content       TEXT NOT NULL,
      content_hash  TEXT NOT NULL DEFAULT '',
      embedding     REAL[],
      embed_norm    REAL NOT NULL DEFAULT 0,
      search_vector TSVECTOR GENERATED ALWAYS AS (
        to_tsvector('russian'::regconfig, coalesce(content, ''))
      ) STORED,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (article_id, chunk_index)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS kb_chunks_search_idx
    ON kb_chunks USING GIN (search_vector)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS kb_chunks_salon_idx
    ON kb_chunks (salon_id)
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS kb_article_links (
      id            SERIAL PRIMARY KEY,
      salon_id      INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      article_id    INTEGER NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
      entity_type   TEXT NOT NULL CHECK (entity_type IN ('service','staff')),
      entity_yc_id  BIGINT NOT NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (article_id, entity_type, entity_yc_id)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS kb_article_links_lookup_idx
    ON kb_article_links (salon_id, entity_type, entity_yc_id)
  `).catch(() => {});

  // ── База знаний: логи ИИ-ассистента ────────────────────────────
  // Спека: docs/superpowers/specs/2026-07-16-kb-ai-assistant-design.md
  await client.query(`
    CREATE TABLE IF NOT EXISTS kb_chat_logs (
      id          SERIAL PRIMARY KEY,
      salon_id    INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      question    TEXT NOT NULL,
      answer      TEXT NOT NULL DEFAULT '',
      source_ids  INTEGER[] NOT NULL DEFAULT '{}',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS kb_chat_logs_salon_idx
    ON kb_chat_logs (salon_id, created_at DESC)
  `).catch(() => {});

  // ── Personal Staff Dashboard ───────────────────────────────────
  // Спека: docs/superpowers/specs/2026-06-01-staff-dashboard-design.md
  // План:  docs/superpowers/plans/2026-06-01-staff-dashboard.md (Task 1)
  await client.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS staff_member_id INTEGER
      REFERENCES staff_members(id) ON DELETE SET NULL
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_users_staff_member
      ON users (staff_member_id) WHERE staff_member_id IS NOT NULL
  `).catch(() => {});

  // ── Staff monthly goals («Цель месяца») ────────────────────────
  // month — всегда 1-е число месяца. Планы в ₽: услуги и товары раздельно.
  await client.query(`
    CREATE TABLE IF NOT EXISTS staff_goals (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      staff_member_id INTEGER NOT NULL REFERENCES staff_members(id) ON DELETE CASCADE,
      month DATE NOT NULL,
      services_target NUMERIC(12,2) NOT NULL DEFAULT 0,
      goods_target NUMERIC(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (salon_id, staff_member_id, month)
    )
  `).catch(() => {});

  // Коррелированные подзапросы по клиенту (перезапись, возвращаемость в
  // staff-dashboard) без этого индекса делают seq scan на каждый визит —
  // эндпоинт деградировал до 10-15 секунд.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_records_salon_yc_client
      ON records (salon_id, yclients_client_id)
  `).catch(() => {});

  // ── Owner dashboard: period/status filters ─────────────────────
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_records_dashboard_date_status
      ON records (salon_id, visit_date, status)
      WHERE status IN ('completed','confirmed','arrived')
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_records_dashboard_client_first
      ON records (salon_id, client_id, visit_date)
      WHERE client_id IS NOT NULL AND status IN ('completed','arrived')
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_clients_dashboard_last_visit
      ON clients (salon_id, last_visit_at)
      WHERE last_visit_at IS NOT NULL
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_lct_dashboard_salon_client_date
      ON loyalty_card_transactions (salon_id, client_id, txn_date)
      WHERE txn_date IS NOT NULL
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_lct_dashboard_salon_record_amount
      ON loyalty_card_transactions (salon_id, record_id, amount)
      WHERE record_id IS NOT NULL
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_bonus_tx_dashboard_salon_created
      ON bonus_transactions (salon_id, created_at)
  `).catch(() => {});

  // ── Telegram broadcasts ────────────────────────────────────────
  // Рассылка сообщений подписчикам Telegram-бота. Очередь живёт в основной
  // БД (broadcasts + broadcast_recipients), а сам список подписчиков
  // подтягивается из botDb (n8n_db.clients_peri.tg_id) в момент создания.
  await client.query(`
    CREATE TABLE IF NOT EXISTS broadcasts (
      id                SERIAL PRIMARY KEY,
      salon_id          INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      author_user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      message_template  TEXT NOT NULL,
      filters           JSONB NOT NULL DEFAULT '{}'::jsonb,
      status            VARCHAR(20) NOT NULL DEFAULT 'pending',
      total             INTEGER NOT NULL DEFAULT 0,
      sent              INTEGER NOT NULL DEFAULT 0,
      failed            INTEGER NOT NULL DEFAULT 0,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at        TIMESTAMPTZ,
      finished_at       TIMESTAMPTZ,
      cancel_requested  BOOLEAN NOT NULL DEFAULT FALSE,
      last_error        TEXT
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_broadcasts_salon_created
      ON broadcasts (salon_id, created_at DESC)
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_broadcasts_status
      ON broadcasts (status) WHERE status IN ('pending','in_progress')
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS broadcast_recipients (
      id                BIGSERIAL PRIMARY KEY,
      broadcast_id      INTEGER NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
      client_id         INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      telegram_chat_id  BIGINT NOT NULL,
      client_name       VARCHAR(255),
      personalized_text TEXT NOT NULL,
      status            VARCHAR(20) NOT NULL DEFAULT 'pending',
      error             TEXT,
      sent_at           TIMESTAMPTZ
    )
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_pending
      ON broadcast_recipients (broadcast_id, status)
  `).catch(() => {});

  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_broadcast_recipient
      ON broadcast_recipients (broadcast_id, telegram_chat_id)
  `).catch(() => {});

  // ── Рассылки через мессенджеры клиники (спека 2026-11-01) ──────
  // transport: telegram_bot — прежний бот-путь (services/broadcast.js), messengers —
  // services/broadcast-messengers/. Получатели мессенджеров адресуются телефоном,
  // telegram_chat_id у них NULL (старый уникальный индекс NULL не сравнивает).
  await client.query(`
    ALTER TABLE broadcasts
      ADD COLUMN IF NOT EXISTS transport        VARCHAR(20) NOT NULL DEFAULT 'telegram_bot',
      ADD COLUMN IF NOT EXISTS audience_source  VARCHAR(10) NOT NULL DEFAULT 'filters',
      ADD COLUMN IF NOT EXISTS image_url        TEXT,
      ADD COLUMN IF NOT EXISTS cascade_enabled  BOOLEAN NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS channel_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS on_limit         VARCHAR(12) NOT NULL DEFAULT 'next_channel',
      ADD COLUMN IF NOT EXISTS paused           BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS pause_reason     TEXT,
      ADD COLUMN IF NOT EXISTS skipped          INTEGER NOT NULL DEFAULT 0
  `).catch(() => {});

  await client.query(`ALTER TABLE broadcast_recipients ALTER COLUMN telegram_chat_id DROP NOT NULL`).catch(() => {});

  await client.query(`
    ALTER TABLE broadcast_recipients
      ADD COLUMN IF NOT EXISTS phone           VARCHAR(20),
      ADD COLUMN IF NOT EXISTS cascade         TEXT[],
      ADD COLUMN IF NOT EXISTS step            SMALLINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS channel         VARCHAR(16),
      ADD COLUMN IF NOT EXISTS reason          TEXT,
      ADD COLUMN IF NOT EXISTS delivery_id     TEXT,
      ADD COLUMN IF NOT EXISTS account_id      INTEGER,
      ADD COLUMN IF NOT EXISTS delivery_status VARCHAR(20),
      ADD COLUMN IF NOT EXISTS checked_at      TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS cascade_log     JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS sort_order      INTEGER NOT NULL DEFAULT 0
  `).catch(() => {});

  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_broadcast_recipient_phone
      ON broadcast_recipients (broadcast_id, phone) WHERE phone IS NOT NULL
  `).catch(() => {});

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_queue
      ON broadcast_recipients (broadcast_id, status, channel, sort_order)
  `).catch(() => {});

  // ── Автоуведомления по событиям (v1: создание записи) ──────────
  // Правило: conditions = { logic:'and'|'or', items:[{type:'staff'|'category'|'service', ids:[…]}] },
  // channels = порядок каскада dispatch_routing Chatpush (['telegram','whatsapp',…]).
  await client.query(`
    CREATE TABLE IF NOT EXISTS notification_rules (
      id                  SERIAL PRIMARY KEY,
      salon_id            INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      title               VARCHAR(255) NOT NULL,
      is_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
      trigger_type        VARCHAR(40) NOT NULL DEFAULT 'record_created',
      conditions          JSONB NOT NULL DEFAULT '{"logic":"and","items":[]}'::jsonb,
      message_template    TEXT NOT NULL,
      channels            JSONB NOT NULL DEFAULT '["telegram","whatsapp"]'::jsonb,
      prefer_last_channel BOOLEAN NOT NULL DEFAULT TRUE,
      created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_rules_salon
      ON notification_rules (salon_id, is_enabled)
  `).catch(() => {});

  // Очередь и одновременно журнал отправок. UNIQUE (rule_id, yclients_record_id)
  // дедупит повторные доставки вебхука YClients.
  await client.query(`
    CREATE TABLE IF NOT EXISTS notification_sends (
      id                  BIGSERIAL PRIMARY KEY,
      salon_id            INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      rule_id             INTEGER NOT NULL REFERENCES notification_rules(id) ON DELETE CASCADE,
      yclients_record_id  BIGINT NOT NULL,
      client_id           INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      phone               VARCHAR(32),
      status              VARCHAR(20) NOT NULL DEFAULT 'pending',
      attempts            INTEGER NOT NULL DEFAULT 0,
      error               TEXT,
      rendered_text       TEXT NOT NULL,
      routing             JSONB,
      channel_used        VARCHAR(30),
      delivery_id         VARCHAR(120),
      last_attempt_at     TIMESTAMPTZ,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at             TIMESTAMPTZ,
      UNIQUE (rule_id, yclients_record_id)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_sends_pending
      ON notification_sends (status, created_at) WHERE status = 'pending'
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_sends_rule
      ON notification_sends (rule_id, created_at DESC)
  `).catch(() => {});
  // Под send-pacing.js: MAX(sent_at) по салону — запрос идёт до 5 раз в
  // минуту (тик воркера напоминаний), без индекса читал бы всю историю.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_sends_sent
      ON notification_sends (salon_id, sent_at DESC) WHERE status = 'sent'
  `).catch(() => {});

  // ── Уведомления YClients своими силами (замена Chatpush, 2026-10-13) ──
  // Спека docs/superpowers/specs/2026-10-13-yclients-notifications-own-module-design.md.
  // notification_rules получает новые trigger_type и поля; очередь — notification_jobs
  // (notification_sends остаётся историей v1, воркер её больше не читает).
  for (const col of [
    'hours_before INTEGER',
    'delay_minutes INTEGER',
    'attachment_url TEXT',
    'attachment_name VARCHAR(255)',
    'on_no_show BOOLEAN NOT NULL DEFAULT TRUE',
    'ask_confirmation BOOLEAN NOT NULL DEFAULT TRUE',
  ]) {
    await client.query(`ALTER TABLE notification_rules ADD COLUMN IF NOT EXISTS ${col}`).catch(() => {});
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS notification_settings (
      salon_id             INTEGER PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
      mode                 VARCHAR(10) NOT NULL DEFAULT 'off',
      default_channels     JSONB NOT NULL DEFAULT '["tdlib","whatsapp","max"]'::jsonb,   -- порядок каскада
      prefer_last_channel  BOOLEAN NOT NULL DEFAULT TRUE,   -- мессенджер последней переписки первым
      quiet_from           VARCHAR(5) DEFAULT '21:00',
      quiet_to             VARCHAR(5) DEFAULT '09:00',
      confirm_reply_text   TEXT NOT NULL DEFAULT '✅ Ваша запись подтверждена.\nБудем ждать вас!',
      rating_high_text     TEXT NOT NULL DEFAULT 'Спасибо за отличную оценку нашей работы! 🙏🏻',
      rating_mid_text      TEXT NOT NULL DEFAULT 'Спасибо за оценку! Подскажите, пожалуйста, что нам стоит улучшить? Мы обязательно учтём.',
      rating_low_text      TEXT NOT NULL DEFAULT 'Благодарим Вас за оценку.\nНе могли бы Вы рассказать, что именно Вас не устроило? Мы постараемся принять меры и, по возможности, исправить данную ситуацию.',
      rating_escalate_low  BOOLEAN NOT NULL DEFAULT TRUE,
      pilot_phones         JSONB NOT NULL DEFAULT '[]'::jsonb,   -- shadow: слать только этим номерам
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  // Пилотные номера (16.10.2026): в shadow письма уходят ТОЛЬКО им, остальные — журнал тени.
  await client.query(`ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS pilot_phones JSONB NOT NULL DEFAULT '[]'::jsonb`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS notification_jobs (
      id                  BIGSERIAL PRIMARY KEY,
      salon_id            INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      rule_id             INTEGER REFERENCES notification_rules(id) ON DELETE SET NULL,
      rule_title          VARCHAR(255),
      trigger_type        VARCHAR(40) NOT NULL,
      yclients_record_id  BIGINT NOT NULL DEFAULT 0,
      visit_datetime      TIMESTAMPTZ,
      client_id           INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      phone               VARCHAR(32),
      scheduled_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status              VARCHAR(20) NOT NULL DEFAULT 'pending',
      attempts            INTEGER NOT NULL DEFAULT 0,
      error               TEXT,
      rendered_text       TEXT NOT NULL,
      attachment_url      TEXT,
      routing             JSONB,                     -- рассчитанный каскад этой отправки
      cascade_pos         INTEGER NOT NULL DEFAULT 0,  -- с какого шага (продолжение после «Невозможно доставить»)
      cascade_log         JSONB NOT NULL DEFAULT '[]'::jsonb,  -- шаги [{ch,res,err?,at}]
      channel_used        VARCHAR(30),
      delivery_id         VARCHAR(120),
      account_id          VARCHAR(40),               -- аккаунт, которым ушло (для сверки доставки)
      check_at            TIMESTAMPTZ,               -- когда сверить статус доставки
      meta                JSONB NOT NULL DEFAULT '{}'::jsonb,
      confirmed_at        TIMESTAMPTZ,
      decision_reason     TEXT,
      last_attempt_at     TIMESTAMPTZ,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at             TIMESTAMPTZ
    )
  `).catch(() => {});
  // Один job на (правило, запись, момент визита): перенос даёт новый ключ,
  // повтор вебхука — DO NOTHING. visit_datetime NULL у тестовых отправок —
  // уникальность по NULL не работает, поэтому COALESCE на эпоху.
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_jobs_rule_record_visit
      ON notification_jobs (rule_id, yclients_record_id, COALESCE(visit_datetime, 'epoch'::timestamptz))
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_jobs_due
      ON notification_jobs (scheduled_at, id) WHERE status = 'pending'
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_jobs_check
      ON notification_jobs (check_at) WHERE status = 'sent' AND check_at IS NOT NULL
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_jobs_record
      ON notification_jobs (salon_id, yclients_record_id)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_jobs_phone_sent
      ON notification_jobs (salon_id, phone, sent_at DESC) WHERE status = 'sent'
  `).catch(() => {});
  // Под send-pacing.js: MAX(sent_at) по салону — как idx_notification_sends_sent выше.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_jobs_sent
      ON notification_jobs (salon_id, sent_at DESC) WHERE status = 'sent'
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_notification_jobs_journal
      ON notification_jobs (salon_id, created_at DESC)
  `).catch(() => {});

  // Последнее известное состояние записи — чтобы отличать перенос (datetime
  // изменился) от прочих update: records к моменту хука уже перезаписан
  // processRecordEvent, прежнего значения там нет.
  await client.query(`
    CREATE TABLE IF NOT EXISTS notification_record_state (
      salon_id            INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      yclients_record_id  BIGINT NOT NULL,
      visit_datetime      TIMESTAMPTZ,
      seance_length       INTEGER,
      attendance          INTEGER NOT NULL DEFAULT 0,
      deleted             BOOLEAN NOT NULL DEFAULT FALSE,
      services            JSONB NOT NULL DEFAULT '[]'::jsonb,
      staff_id            BIGINT,
      client_yc_id        BIGINT,
      phone               VARCHAR(32),
      created_user_id     BIGINT,
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (salon_id, yclients_record_id)
    )
  `).catch(() => {});

  await client.query(NOTIFICATION_SOURCE_DDL);
  await client.query(`
    CREATE TABLE IF NOT EXISTS visit_ratings (
      id                  BIGSERIAL PRIMARY KEY,
      salon_id            INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      yclients_record_id  BIGINT NOT NULL,
      client_id           INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      phone               VARCHAR(32),
      rating              SMALLINT NOT NULL,
      comment             TEXT,
      source_job_id       BIGINT,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (salon_id, yclients_record_id)
    )
  `).catch(() => {});

  // ── Отдел заботы: программы касаний после состоявшегося визита ──
  // Программа = условия отбора визита (как в notification_rules) + цепочка
  // касаний care_touches. На каждый подходящий визит заводится care_enrollments,
  // а на каждое касание — строка-задание care_touch_sends (очередь + журнал).
  // Статусы (enum'ов в БД нет, валидируются в коде):
  //   enrollment: active | completed | declined | escalated | superseded | stopped
  //   send:       scheduled | sent | skipped | cancelled | failed
  await client.query(`
    CREATE TABLE IF NOT EXISTS care_programs (
      id          SERIAL PRIMARY KEY,
      salon_id    INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      title       VARCHAR(255) NOT NULL,
      is_enabled  BOOLEAN NOT NULL DEFAULT TRUE,
      conditions  JSONB NOT NULL DEFAULT '{"logic":"and","items":[]}',
      created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_care_programs_salon
      ON care_programs (salon_id, is_enabled)
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS care_touches (
      id          SERIAL PRIMARY KEY,
      salon_id    INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      program_id  INTEGER NOT NULL REFERENCES care_programs(id) ON DELETE CASCADE,
      title       VARCHAR(255) NOT NULL DEFAULT '',
      delay_days  INTEGER NOT NULL,
      send_time   VARCHAR(5) NOT NULL DEFAULT '10:30',
      intent_text TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_care_touches_program
      ON care_touches (program_id, sort_order)
  `).catch(() => {});
  // text_mode: 'free' — intent_text это ЗАГОТОВКА СМЫСЛА, текст пишет Мила;
  // 'strict' — intent_text это ГОТОВЫЙ ТЕКСТ, Миле разрешено менять только
  // обращение по имени. Дефолт 'free' — поведение существующих касаний.
  await client.query(`
    ALTER TABLE care_touches ADD COLUMN IF NOT EXISTS text_mode VARCHAR(10) NOT NULL DEFAULT 'free'
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS care_enrollments (
      id                 BIGSERIAL PRIMARY KEY,
      salon_id           INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      program_id         INTEGER NOT NULL REFERENCES care_programs(id) ON DELETE CASCADE,
      client_id          INTEGER,
      phone              VARCHAR(20),
      yclients_record_id BIGINT NOT NULL,
      visit_at           TIMESTAMPTZ,
      staff_yc_id        BIGINT,
      staff_name         VARCHAR(255),
      services           JSONB DEFAULT '[]',
      status             VARCHAR(20) NOT NULL DEFAULT 'active',
      status_reason      TEXT,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (program_id, yclients_record_id)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_care_enrollments_salon
      ON care_enrollments (salon_id, status, created_at DESC)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_care_enrollments_phone
      ON care_enrollments (salon_id, phone) WHERE status = 'active'
  `).catch(() => {});

  // touch_id — ON DELETE SET NULL (НЕ CASCADE): правка цепочки в админке не
  // должна стирать журнал уже отправленных касаний.
  await client.query(`
    CREATE TABLE IF NOT EXISTS care_touch_sends (
      id              BIGSERIAL PRIMARY KEY,
      salon_id        INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      enrollment_id   BIGINT NOT NULL REFERENCES care_enrollments(id) ON DELETE CASCADE,
      touch_id        INTEGER REFERENCES care_touches(id) ON DELETE SET NULL,
      scheduled_at    TIMESTAMPTZ NOT NULL,
      status          VARCHAR(20) NOT NULL DEFAULT 'scheduled',
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TIMESTAMPTZ,
      error           TEXT,
      decision_reason TEXT,
      rendered_text   TEXT,
      routing         JSONB,
      channel_used    VARCHAR(30),
      delivery_id     TEXT,
      sent_at         TIMESTAMPTZ,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (enrollment_id, touch_id)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_care_touch_sends_due
      ON care_touch_sends (scheduled_at) WHERE status = 'scheduled'
  `).catch(() => {});
  // Под send-pacing.js: MAX(sent_at) по салону, тот же повод, что у
  // idx_notification_sends_sent выше.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_care_touch_sends_sent
      ON care_touch_sends (salon_id, sent_at DESC) WHERE status = 'sent'
  `).catch(() => {});

  // ── Напоминания о повторном визите ─────────────────────────────
  // Правило = условия отбора визита (тот же формат, что care_programs) +
  // задержка + текст + ступени бонусов. На каждый подходящий состоявшийся
  // визит заводится строка reminder_queue (очередь и журнал в одной таблице).
  // Статусы очереди: scheduled | sent | skipped | cancelled | failed.
  await client.query(`
    CREATE TABLE IF NOT EXISTS reminder_rules (
      id                   SERIAL PRIMARY KEY,
      salon_id             INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      title                VARCHAR(255) NOT NULL,
      is_enabled           BOOLEAN NOT NULL DEFAULT TRUE,
      conditions           JSONB NOT NULL DEFAULT '{"logic":"and","items":[]}',
      delay_days           INTEGER NOT NULL,
      send_time            VARCHAR(5) NOT NULL DEFAULT '11:00',
      text_mode            VARCHAR(10) NOT NULL DEFAULT 'strict',
      text                 TEXT NOT NULL DEFAULT '',
      attribution_days     INTEGER NOT NULL DEFAULT 30,
      bonus_enabled        BOOLEAN NOT NULL DEFAULT FALSE,
      bonus_tiers          JSONB NOT NULL DEFAULT '[]',
      backfill_max_per_day INTEGER NOT NULL DEFAULT 30,
      send_interval_min    INTEGER NOT NULL DEFAULT 3,
      created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_reminder_rules_salon
      ON reminder_rules (salon_id, is_enabled)
  `).catch(() => {});

  // Пауза между плановыми сообщениями салона. Дефолт 3 минуты: пачка из 5
  // сообщений подряд (воркер арендует до 5 строк за тик) — риск блокировки
  // инстанса WhatsApp.
  await client.query(`
    ALTER TABLE reminder_rules
      ADD COLUMN IF NOT EXISTS send_interval_min INTEGER NOT NULL DEFAULT 3
  `).catch(() => {});

  // rule_id — ON DELETE SET NULL (в отличие от «Заботы», где журнал уходит
  // каскадом): история «кому что по какому правилу» обязана пережить удаление
  // правила. Отсюда же денормализованный rule_title.
  await client.query(`
    CREATE TABLE IF NOT EXISTS reminder_queue (
      id                   BIGSERIAL PRIMARY KEY,
      salon_id             INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      rule_id              INTEGER REFERENCES reminder_rules(id) ON DELETE SET NULL,
      rule_title           VARCHAR(255),
      client_id            INTEGER,
      phone                VARCHAR(20),
      yclients_client_id   BIGINT,
      anchor_record_id     BIGINT,
      anchor_visit_at      TIMESTAMPTZ,
      anchor_staff_name    VARCHAR(255),
      anchor_services      JSONB DEFAULT '[]',
      scheduled_at         TIMESTAMPTZ NOT NULL,
      status               VARCHAR(20) NOT NULL DEFAULT 'scheduled',
      attempts             INTEGER NOT NULL DEFAULT 0,
      defers               INTEGER NOT NULL DEFAULT 0,
      last_attempt_at      TIMESTAMPTZ,
      error                TEXT,
      decision_reason      TEXT,
      rendered_text        TEXT,
      routing              JSONB,
      channel_used         VARCHAR(30),
      delivery_id          TEXT,
      sent_at              TIMESTAMPTZ,
      balance_before       INTEGER,
      bonus_tier           VARCHAR(20),
      bonus_accrued        INTEGER,
      bonus_txn_ok         BOOLEAN,
      conversion_record_id BIGINT,
      converted_at         TIMESTAMPTZ,
      visited_at           TIMESTAMPTZ,
      source               VARCHAR(20) NOT NULL DEFAULT 'webhook',
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (rule_id, anchor_record_id)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_reminder_queue_due
      ON reminder_queue (scheduled_at) WHERE status = 'scheduled'
  `).catch(() => {});
  // Аренда воркера сортирует (scheduled_at, id): догон ставит СОТНИ строк на
  // ОДИН scheduled_at, и по индексу только на scheduled_at планировщик каждый
  // тик досортировывал всю группу. Старый idx_reminder_queue_due оставлен
  // намеренно (правило проекта — никогда деструктивно), просто перестаёт быть
  // выбором планировщика для этого запроса.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_reminder_queue_due2
      ON reminder_queue (scheduled_at, id) WHERE status = 'scheduled'
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_reminder_queue_phone
      ON reminder_queue (salon_id, phone, sent_at DESC)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_reminder_queue_history
      ON reminder_queue (salon_id, rule_id, created_at DESC)
  `).catch(() => {});
  // Под send-pacing.js: MAX(sent_at) по салону — после первого же догона
  // (до 5000 строк) без индекса запрос читал бы всю историю салона.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_reminder_queue_sent
      ON reminder_queue (salon_id, sent_at DESC) WHERE status = 'sent'
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS reminder_suppressions (
      id         BIGSERIAL PRIMARY KEY,
      salon_id   INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      rule_id    INTEGER NOT NULL REFERENCES reminder_rules(id) ON DELETE CASCADE,
      phone      VARCHAR(20) NOT NULL,
      muted      BOOLEAN NOT NULL DEFAULT TRUE,
      reason     TEXT,
      source     VARCHAR(10) NOT NULL DEFAULT 'auto',
      muted_at   TIMESTAMPTZ,
      reset_at   TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (rule_id, phone)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_reminder_suppressions_salon
      ON reminder_suppressions (salon_id, phone) WHERE muted = TRUE
  `).catch(() => {});

  // ── Medical certificate (КНД 1151156) ──────────────────────────
  await client.query(`
    CREATE TABLE IF NOT EXISTS medical_cert_templates (
      id          SERIAL PRIMARY KEY,
      salon_id    INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      s3_key      TEXT NOT NULL,
      file_name   VARCHAR(255),
      version     INTEGER NOT NULL DEFAULT 1,
      is_active   BOOLEAN NOT NULL DEFAULT TRUE,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS medical_cert_coords (
      template_id INTEGER PRIMARY KEY REFERENCES medical_cert_templates(id) ON DELETE CASCADE,
      coords      JSONB NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});

  // ── Заявки на справку (самозаявка с сайта) ─────────────────────
  await client.query(`
    ALTER TABLE salons ADD COLUMN IF NOT EXISTS cert_request_slug VARCHAR(40)
  `).catch(() => {});
  // бэкфилл slug для салонов без значения: 'clinic-<id>'
  await client.query(`
    UPDATE salons SET cert_request_slug = 'clinic-' || id WHERE cert_request_slug IS NULL
  `).catch(() => {});
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS salons_cert_request_slug_uq
      ON salons(cert_request_slug)
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS cert_requests (
      id                        SERIAL PRIMARY KEY,
      salon_id                  INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      status                    VARCHAR(20) NOT NULL DEFAULT 'new',
      report_year               INTEGER NOT NULL,
      payer_is_patient          BOOLEAN NOT NULL,
      payer_last                VARCHAR(120),
      payer_first               VARCHAR(120),
      payer_middle              VARCHAR(120),
      payer_birthdate           DATE,
      payer_inn                 VARCHAR(12),
      payer_doc_type_code       VARCHAR(2),
      payer_doc_serie_number    VARCHAR(20),
      payer_doc_issue_date      DATE,
      payer_phone               VARCHAR(20),
      payer_email               VARCHAR(190),
      patient_last              VARCHAR(120),
      patient_first             VARCHAR(120),
      patient_middle            VARCHAR(120),
      patient_birthdate         DATE,
      patient_inn               VARCHAR(12),
      patient_doc_type_code     VARCHAR(2),
      patient_doc_serie_number  VARCHAR(20),
      patient_doc_issue_date    DATE,
      patient_phone             VARCHAR(20),
      relationship              VARCHAR(20),
      matched_client_id         INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      computed_amount           NUMERIC(12,2),
      consent_at                TIMESTAMPTZ NOT NULL,
      ip                        VARCHAR(64),
      user_agent                TEXT,
      created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS cert_requests_salon_status_idx
      ON cert_requests(salon_id, status, created_at DESC)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS cert_requests_salon_match_idx
      ON cert_requests(salon_id, matched_client_id)
      WHERE matched_client_id IS NOT NULL
  `).catch(() => {});

  // Existing requests deliberately remain NULL: their accepted revision is unknown.
  // Do not swallow this migration failure; new requests must not lose consent evidence.
  await client.query(`ALTER TABLE cert_requests ADD COLUMN IF NOT EXISTS consent_document JSONB`);

  // ── Разовый патч координат активных бланков (стр. 2 + перенос наименования) ──
  // Применяется один раз на шаблон (маркер _p2patch_v1), чтобы не затирать
  // ручную калибровку. Только добавляет недостающие поля / выравнивает секции.
  const tpls = (await client.query(
    `SELECT c.template_id, c.coords
       FROM medical_cert_coords c
       JOIN medical_cert_templates t ON t.id = c.template_id AND t.is_active`
  ).catch(() => ({ rows: [] }))).rows;
  for (const r of tpls) {
    const coords = r.coords;
    const f = coords && coords.fields;
    if (!f || coords._p2patch_v1) continue;
    // Наименование организации — перенос на вторую строку клеток (шаг строки ~23pt).
    if (f.org_name && f.org_name.wrapY == null) f.org_name.wrapY = f.org_name.y - 23;
    // ИНН/КПП организации в верхнем блоке стр. 2 (дублируются на каждом листе).
    if (f.org_inn && !f.org_inn_p2) f.org_inn_p2 = { ...f.org_inn, page: 1 };
    if (f.org_kpp && !f.org_kpp_p2) {
      // Сдвиг на клетку влево: 9-я цифра КПП не должна наезжать на «Стр.».
      f.org_kpp_p2 = { ...f.org_kpp, page: 1, x: f.org_kpp.x - (f.org_kpp.step || 14.3) };
    }
    // Серия/номер паспорта пациента — те же колонки, что на стр. 1 (раздельные секции).
    const align = (dst, src) => { if (f[dst] && f[src]) f[dst].x = f[src].x; };
    align('patient_serie1', 'doc_serie1');
    align('patient_serie2', 'doc_serie2');
    align('patient_number1', 'doc_number1');
    align('patient_number2', 'doc_number2');
    coords._p2patch_v1 = true;
    await client.query(
      `UPDATE medical_cert_coords SET coords = $1, updated_at = now() WHERE template_id = $2`,
      [coords, r.template_id]
    ).catch(() => {});
  }

  // ── Выравнивание: номер справки по правому краю, суммы — слева ──────────
  // Самонацеливается на известное «битое» состояние (точные значения текущего
  // бланка), поэтому идемпотентно и не трогает иначе откалиброванные шаблоны.
  for (const r of tpls) {
    const coords = r.coords;
    const f = coords && coords.fields;
    if (!f) continue;
    let changed = false;
    // Номер справки печатался по середине (anchorRight=185) → к правому краю поля.
    if (f.cert_number && f.cert_number.anchorRight === 185) {
      Object.assign(f.cert_number, { x: 88, step: 14.2, max: 12, align: 'right', anchorRight: 244 });
      changed = true;
    }
    // Суммы печатались по середине (align:right, anchorRight=470) → слева.
    for (const k of ['amount1_rub', 'amount2_rub']) {
      if (f[k] && f[k].align === 'right' && f[k].anchorRight === 470) {
        f[k] = { x: 329, y: f[k].y, step: 14.2, max: 13, type: 'cells', page: 0, fontSize: 11 };
        changed = true;
      }
    }
    if (changed) {
      await client.query(
        `UPDATE medical_cert_coords SET coords = $1, updated_at = now() WHERE template_id = $2`,
        [coords, r.template_id]
      ).catch(() => {});
    }
  }

  // ── Chatpush: приём входящих сообщений (мессенджер-агент) ───────────
  // chatpush_events — СЫРОЙ лог всех вебхуков (аудит + возможность переиграть).
  await client.query(`
    CREATE TABLE IF NOT EXISTS chatpush_events (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      customer_id INTEGER,
      type VARCHAR(50),
      direction VARCHAR(20),
      external_message_id VARCHAR(500),
      phone VARCHAR(32),
      payload JSONB NOT NULL,
      processed BOOLEAN DEFAULT FALSE,
      error TEXT,
      received_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_chatpush_events_received
      ON chatpush_events (salon_id, received_at DESC)
  `).catch(() => {});
  // provider ('chatpush' | 'gateway') — из точки монтирования вебхука, не из тела.
  // ALTER для chatpush_messages стоит НИЖЕ её CREATE (на чистой БД иначе колонки не будет).
  await client.query(`ALTER TABLE chatpush_events ADD COLUMN IF NOT EXISTS provider VARCHAR(16)`).catch(() => {});

  // chatpush_messages — нормализованные сообщения (входящие + исходящие-эхо).
  // client_id nullable: клиент может быть ещё не сматчен по номеру.
  await client.query(`
    CREATE TABLE IF NOT EXISTS chatpush_messages (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      customer_id INTEGER,
      channel VARCHAR(30),
      direction VARCHAR(20),
      external_message_id VARCHAR(500),
      reply_to_message_id VARCHAR(500),
      msg_type VARCHAR(30),
      text TEXT,
      file_url TEXT,
      mime_type VARCHAR(120),
      sender_name VARCHAR(255),
      phone VARCHAR(32),
      chat_id VARCHAR(120),
      msg_ts BIGINT,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (salon_id, external_message_id)
    )
  `).catch(() => {});
  await client.query(`ALTER TABLE chatpush_messages ADD COLUMN IF NOT EXISTS provider VARCHAR(16)`).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_chatpush_messages_dialog
      ON chatpush_messages (salon_id, phone, msg_ts DESC)
  `).catch(() => {});
  // Индекс по выражению ключа диалога COALESCE(NULLIF(phone,''), chat_id) —
  // обслуживает группировку/сортировку в routes/chat.js (список диалогов),
  // включая каналы без phone (Telegram/MAX, ключ = chat_id).
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_chatpush_messages_dialogkey
      ON chatpush_messages (salon_id, (COALESCE(NULLIF(phone,''), chat_id)), msg_ts DESC)
  `).catch(() => {});
  // Индекс по ключу диалога v2 (группы отдельным тредом: 'g:'||chat_id) —
  // выражение обязано СИМВОЛ-В-СИМВОЛ совпадать с DIALOG_KEY_SQL из
  // services/chat.js, иначе планировщик его не возьмёт. Старый индекс
  // dialogkey оставлен: migrations.js только добавляет, не дропает.
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_chatpush_messages_dialogkey2
      ON chatpush_messages (salon_id,
        (CASE WHEN chat_id LIKE '-%' THEN 'g:' || chat_id
              ELSE COALESCE(NULLIF(phone,''), chat_id) END),
        msg_ts DESC)
  `).catch(() => {});

  // Шаблоны автоуведомлений салона для классификации эха СВОЕГО шлюза
  // (services/outgoing-authorship.isKnownNotificationTemplate, 12.10.2026):
  // запрос фильтрует исходящие 'system' салона за 180 дней и сравнивает
  // нормализованный текст — без индекса это seq scan всей таблицы на каждом
  // исходящем без delivery_id (ответ администратора из приложения).
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_chatpush_messages_sys_out
      ON chatpush_messages (salon_id, created_at DESC)
      WHERE direction = 'outgoing' AND authored_by = 'system'
  `).catch(() => {});

  // Кто автор исходящего сообщения: 'agent' (Мила), 'system' (автоуведомление,
  // касание «Заботы»), 'operator' (живой администратор), NULL — сообщения до
  // введения журнала. Эхо Chatpush одинаково для всех, поэтому автора мы
  // проставляем сами по журналу outgoing_authored (services/outgoing-authorship).
  await client.query(`
    ALTER TABLE chatpush_messages ADD COLUMN IF NOT EXISTS authored_by VARCHAR(16)
  `).catch(() => {});

  // Журнал СВОИХ отправок: текст хэшем (без PII), чтобы опознать собственное эхо.
  await client.query(`
    CREATE TABLE IF NOT EXISTS outgoing_authored (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      dialog_key VARCHAR(120),
      text_hash CHAR(64) NOT NULL,
      author VARCHAR(16) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_outgoing_authored_lookup
      ON outgoing_authored (salon_id, text_hash, id DESC)
  `).catch(() => {});

  // Сырой журнал tool-цикла Милы: каждый вызов инструмента с input/result.
  // Транскрипт диалога собирается из ТЕКСТОВ chatpush_messages, поэтому весь
  // tool-цикл раньше жил один прогон и выбрасывался — модель на следующем ходе
  // не помнила ни показанных слотов, ни названных цен. Журнал: (1) форензика
  // инцидентов, (2) источник «памяти» в промпте (services/agent/tool-memory).
  // delivered: TRUE — реплики хода отправлены пациенту; FALSE — черновик выброшен
  // (перегенерация/rerun) или реплики погашены диспетчером (falseSuccess и пр.);
  // NULL — вердикта не было (краш между флашем и отправкой). Чистка кроном
  // 40 4 * * * (server.js), хранение 30 дней (tool-events.KEEP_DAYS).
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_tool_events (
      id BIGSERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      dialog_key VARCHAR(120) NOT NULL,
      turn_id VARCHAR(40) NOT NULL,
      tool VARCHAR(60) NOT NULL,
      input JSONB,
      result JSONB,
      is_error BOOLEAN NOT NULL DEFAULT FALSE,
      delivered BOOLEAN,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_tool_events_dialog_idx
      ON agent_tool_events (salon_id, dialog_key, id DESC)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_tool_events_turn_idx
      ON agent_tool_events (turn_id)
  `).catch(() => {});

  // Журнал ОТПРАВОК реплик Милы: что именно ушло, с каким delivery_id и чем
  // кончилось. ЗАЧЕМ отдельная таблица, а не колонка в chatpush_messages:
  // (1) реплика в НЕ-WhatsApp каналы в chatpush_messages при отправке не
  // ложится вовсе (её кладёт эхо), (2) повтор порождает ВТОРУЮ доставку того же
  // текста — историю попыток некуда писать в строке сообщения.
  // Инцидент 2026-08-09 (79773115566): sendMessage вернул meta.status=success,
  // а в WhatsApp не ушло ничего — ни статуса, ни эха; delivery_id нигде не
  // логировался, поэтому проверить судьбу сообщения постфактум было нечем.
  // status: pending — ждём подтверждения; confirmed — статус/эхо пришли;
  // retried — не подтвердилось, отправили повтор (см. retry_of у новой строки);
  // failed — и повтор не подтвердился, диалог переведён на администратора;
  // gone — сторож потерял строку из виду (см. delivery-watchdog.MAX_AGE_MIN).
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_reply_deliveries (
      id BIGSERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      dialog_key VARCHAR(120) NOT NULL,
      channel VARCHAR(20),
      phone VARCHAR(32),
      chat_id VARCHAR(120),
      reply_to_message_id VARCHAR(160),
      delivery_id VARCHAR(40) NOT NULL,
      text TEXT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      retry_of BIGINT REFERENCES agent_reply_deliveries(id) ON DELETE SET NULL,
      resolved_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  // Ключ ровно под выборку сторожа (`status='pending' ORDER BY id`): по (created_at)
  // планировщик добавлял к сканированию Sort — строки журнала берутся в порядке
  // вставки, и городить второй ключ незачем.
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_reply_deliveries_pending_idx
      ON agent_reply_deliveries (id) WHERE status = 'pending'
  `).catch(() => {});
  // ── messenger_accounts — аккаунты мессенджеров по салонам (2026-10) ─────
  // Одна строка = один КАНАЛ одного салона у одного провайдера. До этого токен
  // Chatpush и связка «инстанс → салон» жили в env и второй салон подключить
  // было нельзя. provider: 'chatpush' (external_id = customer_id инстанса,
  // token = Bearer инстанса) | 'gateway' (наш шлюз: external_id = id этой же
  // строки, token генерируется бэкендом). На (salon_id, channel) активная
  // строка одна — переключение Telegram с Chatpush на шлюз = disable старой +
  // новая строка, откат — обратно.
  await client.query(`
    CREATE TABLE IF NOT EXISTS messenger_accounts (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      provider VARCHAR(16) NOT NULL,
      channel VARCHAR(16) NOT NULL,
      external_id VARCHAR(64),
      api_base VARCHAR(200),
      token VARCHAR(200) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'active',
      display_name VARCHAR(120),
      phone VARCHAR(32),
      auth_state VARCHAR(32),
      auth_error TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  // Additive monitoring tables; the base account table must exist first.
  await client.query(MESSENGER_HEALTH_DDL);
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS messenger_accounts_active_channel_idx
      ON messenger_accounts (salon_id, channel) WHERE status = 'active'
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS messenger_accounts_external_idx
      ON messenger_accounts (provider, external_id)
  `).catch(() => {});
  // Сид из env: у салона, настроенного в CHATPUSH_SALON_ID, ещё нет ни одной
  // строки → заводим три канала Chatpush с токеном из env ОДНИМ запросом.
  // Повторный запуск ничего не делает (NOT EXISTS). После сида env остаётся
  // только запасным путём.
  {
    // Строки НЕ удалять, только status='disabled': удаление всех строк салона вернёт сид из env на рестарте.
    const cp = require('./config').CHATPUSH;
    if (cp.salonId && cp.instanceToken) {
      await client.query(`
        INSERT INTO messenger_accounts (salon_id, provider, channel, external_id, api_base, token, status, display_name)
        SELECT $1, 'chatpush', ch, $2, $3, $4, 'active', 'Chatpush (из env)'
          FROM unnest(ARRAY['whatsapp','tdlib','telegram','max','max_bot','notify']) AS ch
         WHERE NOT EXISTS (SELECT 1 FROM messenger_accounts WHERE salon_id = $1)
      `, [cp.salonId, cp.customerId != null ? String(cp.customerId) : null, cp.apiBase, cp.instanceToken])
        .catch(e => console.warn('[migrations] messenger_accounts seed failed:', e.message));
    }
  }

  // Догон КАНАЛОВ у уже засеянного Chatpush-салона: первый сид (09.10.2026)
  // заводил только whatsapp/tdlib/max, а инстанс Chatpush роутит ещё
  // telegram (бот), max_bot и notify — дефолтный routing автоуведомлений и
  // «Заботы» это ['telegram','whatsapp']. Без строки канал выпадает из
  // transport молча. Добавляем ТОЛЬКО каналы, у которых нет строки ЛЮБОГО
  // статуса (выключенный админкой канал не воскрешаем), креды копируем из
  // существующей Chatpush-строки салона. Идемпотентно.
  await client.query(`
    INSERT INTO messenger_accounts (salon_id, provider, channel, external_id, api_base, token, status, display_name)
    SELECT src.salon_id, 'chatpush', ch, src.external_id, src.api_base, src.token, 'active', src.display_name
      FROM (SELECT DISTINCT ON (salon_id) salon_id, external_id, api_base, token, display_name
              FROM messenger_accounts WHERE provider = 'chatpush' AND status = 'active' ORDER BY salon_id, id) src
     CROSS JOIN unnest(ARRAY['whatsapp','tdlib','telegram','max','max_bot','notify']) AS ch
     WHERE NOT EXISTS (SELECT 1 FROM messenger_accounts m WHERE m.salon_id = src.salon_id AND m.channel = ch)
  `).catch(e => console.warn('[migrations] messenger_accounts channel backfill failed:', e.message));

  // ── gateway_deliveries / gateway_contacts — таблицы ШЛЮЗА (gateway/) ────
  // Живут в той же БД: один источник правды, бэкенд их только создаёт.
  await client.query(`
    CREATE TABLE IF NOT EXISTS gateway_deliveries (
      id BIGSERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES messenger_accounts(id) ON DELETE CASCADE,
      chat_id BIGINT,
      phone VARCHAR(32),
      kind VARCHAR(16) NOT NULL DEFAULT 'text',
      text TEXT,
      status_id SMALLINT NOT NULL DEFAULT 1,
      description VARCHAR(64) NOT NULL DEFAULT 'Принято',
      tdlib_message_id BIGINT,
      error TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE TABLE IF NOT EXISTS gateway_contacts (
      account_id INTEGER NOT NULL REFERENCES messenger_accounts(id) ON DELETE CASCADE,
      phone VARCHAR(32) NOT NULL,
      user_id BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (account_id, phone)
    )
  `).catch(() => {});
  // WhatsApp-шлюз (2026-10-12): id сообщения у Baileys строковый (key.id) —
  // связка «наша отправка → доставка» после рестарта, как tdlib_temp_id у TDLib.
  await client.query(`ALTER TABLE gateway_deliveries ADD COLUMN IF NOT EXISTS provider_message_id VARCHAR(64)`).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS gateway_deliveries_provider_msg_idx
      ON gateway_deliveries (account_id, provider_message_id) WHERE provider_message_id IS NOT NULL
  `).catch(() => {});
  // Обратный поиск LID → телефон (WhatsApp): user_id хранит числовую часть LID.
  await client.query(`
    CREATE INDEX IF NOT EXISTS gateway_contacts_user_idx ON gateway_contacts (account_id, user_id)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS gateway_deliveries_account_idx
      ON gateway_deliveries (account_id, id)
  `).catch(() => {});
  // Незакрытые доставки (status_id=1 «Принято»): рестарт шлюза теряет in-memory
  // связку «временный id сообщения → доставка», и такие строки надо уметь найти.
  await client.query(`
    CREATE INDEX IF NOT EXISTS gateway_deliveries_pending_idx
      ON gateway_deliveries (id) WHERE status_id = 1
  `).catch(() => {});
  // Временный id сообщения TDLib (ответ sendMessage): после рестарта шлюза
  // in-memory связка «временный id → доставка» теряется, а
  // updateMessageSendSucceeded по дослан­ному после рестарта сообщению приходит
  // с этим id — доставка закрывается по колонке.
  await client.query(`ALTER TABLE gateway_deliveries ADD COLUMN IF NOT EXISTS tdlib_temp_id BIGINT`).catch(() => {});
  // Подтверждение ищется по delivery_id в СЫРЫХ событиях: и статус доставки
  // (message_status), и эхо кладут его в payload.payload.delivery_id. Фильтровать
  // такой поиск по salon_id НЕЛЬЗЯ — у message_status salon_id всегда NULL
  // (проверено на проде: 580 строк из 580); delivery_id глобально уникален.
  await client.query(`
    CREATE INDEX IF NOT EXISTS chatpush_events_delivery_idx
      ON chatpush_events ((payload->'payload'->>'delivery_id'))
  `).catch(() => {});

  // agent_settings — настройки ИИ-агента по салону (вкл/выкл + режим допуска).
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_settings (
      salon_id INTEGER PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      mode VARCHAR(20) NOT NULL DEFAULT 'all',
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});

  // agent_number_rules — белый/чёрный списки номеров для допуска агента.
  // phone хранится каноничным (только цифры, РФ 8→7) — см. services/agent-gate.
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_number_rules (
      id SERIAL PRIMARY KEY,
      salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      phone VARCHAR(32) NOT NULL,
      rule_type VARCHAR(10) NOT NULL,
      note TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (salon_id, phone, rule_type)
    )
  `).catch(() => {});

  // service_mode — режим фильтра услуг агента (независим от mode для номеров).
  await client.query(`
    ALTER TABLE agent_settings
      ADD COLUMN IF NOT EXISTS service_mode VARCHAR(20) NOT NULL DEFAULT 'all'
  `).catch(() => {});

  // Расписание работы агента: окно «отвечаем всем» в мск. Вне окна режим
  // принудительно сужается до whitelist — см. services/agent-gate.decideGate.
  // Время строкой 'HH:MM': не зависит от того, как pg отдаёт TIME в JS,
  // и читается глазами в БД.
  await client.query(`
    ALTER TABLE agent_settings
      ADD COLUMN IF NOT EXISTS schedule_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS schedule_start VARCHAR(5) NOT NULL DEFAULT '22:00',
      ADD COLUMN IF NOT EXISTS schedule_end VARCHAR(5) NOT NULL DEFAULT '09:30'
  `).catch(() => {});

  // agent_service_rules — правила видимости услуг/пар услуга×мастер для агента.
  // yc_staff_id NULL = правило на услугу целиком; заполнен = пара услуга×мастер.
  // rule_type: 'deny' | 'allow'. Пары поддерживают только 'deny' (см. спеку).
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_service_rules (
      id            SERIAL PRIMARY KEY,
      salon_id      INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      yc_service_id BIGINT NOT NULL,
      yc_staff_id   BIGINT NULL,
      rule_type     VARCHAR(10) NOT NULL,
      note          TEXT,
      created_at    TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS agent_service_rules_uniq
      ON agent_service_rules (salon_id, yc_service_id, COALESCE(yc_staff_id, 0), rule_type)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_service_rules_salon_idx
      ON agent_service_rules (salon_id)
  `).catch(() => {});

  // agent_service_subcategories — локальный оверлей-дерево подкатегорий поверх
  // плоских YClients-категорий. yc_category_id — ЯКОРЬ топ-категории всего
  // поддерева (денормализован на всех уровнях, наследуется от родителя), поэтому
  // путь категорий строится без обхода до корня. parent_id NULL = прямо под
  // YClients-категорией. Каскад по детям — ON DELETE CASCADE на parent_id.
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_service_subcategories (
      id             SERIAL PRIMARY KEY,
      salon_id       INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      yc_category_id BIGINT NOT NULL,
      parent_id      INTEGER NULL REFERENCES agent_service_subcategories(id) ON DELETE CASCADE,
      title          TEXT NOT NULL,
      display_order  INTEGER NOT NULL DEFAULT 0,
      created_at     TIMESTAMP DEFAULT NOW(),
      updated_at     TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_service_subcategories_cat_idx
      ON agent_service_subcategories (salon_id, yc_category_id)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_service_subcategories_parent_idx
      ON agent_service_subcategories (salon_id, parent_id)
  `).catch(() => {});

  // agent_service_placements — назначение услуги в подкатегорию (перемещение).
  // Нет строки → услуга в родной YClients-категории. UNIQUE (salon_id, yc_service_id):
  // услуга помещена максимум в ОДНУ подкатегорию. Удаление подкатегории каскадит
  // placements → услуги возвращаются в родную категорию.
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_service_placements (
      id             SERIAL PRIMARY KEY,
      salon_id       INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      yc_service_id  BIGINT NOT NULL,
      subcategory_id INTEGER NOT NULL REFERENCES agent_service_subcategories(id) ON DELETE CASCADE,
      display_order  INTEGER NOT NULL DEFAULT 0,
      created_at     TIMESTAMP DEFAULT NOW(),
      updated_at     TIMESTAMP DEFAULT NOW(),
      UNIQUE (salon_id, yc_service_id)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_service_placements_sub_idx
      ON agent_service_placements (salon_id, subcategory_id)
  `).catch(() => {});

  // agent_price_photos — фото прайс-листа, привязанное к узлу дерева услуг
  // агента: либо к YClients-категории (yc_category_id), либо к локальной
  // подкатегории (subcategory_id). Ровно одно из двух — узел адресуется
  // однозначно, «фото ничьё» невозможно. Каскад от подкатегории намеренный:
  // удалили подкатегорию — её прайс хранить незачем (форензики тут нет).
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_price_photos (
      id             SERIAL PRIMARY KEY,
      salon_id       INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      yc_category_id BIGINT NULL,
      subcategory_id INTEGER NULL REFERENCES agent_service_subcategories(id) ON DELETE CASCADE,
      file_url       VARCHAR(500) NOT NULL,
      file_name      VARCHAR(255) NOT NULL,
      mime_type      VARCHAR(100) NOT NULL,
      byte_size      INTEGER NOT NULL DEFAULT 0,
      display_order  INTEGER NOT NULL DEFAULT 0,
      created_at     TIMESTAMP DEFAULT NOW(),
      updated_at     TIMESTAMP DEFAULT NOW(),
      CHECK ((yc_category_id IS NULL) <> (subcategory_id IS NULL))
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_price_photos_cat_idx
      ON agent_price_photos (salon_id, yc_category_id)
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_price_photos_sub_idx
      ON agent_price_photos (salon_id, subcategory_id)
  `).catch(() => {});

  // Ссылка на полный прайс на сайте клиники: детерминированный запасной путь,
  // когда фото нет или канал не умеет файлы. Не статья базы знаний — статью
  // модель может не запросить, и запасной путь молча не сработает.
  await client.query(`
    ALTER TABLE agent_settings
      ADD COLUMN IF NOT EXISTS price_list_url VARCHAR(500)
  `).catch(() => {});

  // Напоминания Милы о себе. delay1=0 — ВЫКЛЮЧЕНО, и это дефолт: выкат не
  // должен сам начать писать живым пациентам, салон включает фичу явно.
  // latest_time пустой = верхней границы нет (действует только окно расписания).
  await client.query(`
    ALTER TABLE agent_settings
      ADD COLUMN IF NOT EXISTS followup_delay1_min INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS followup_delay2_min INTEGER NOT NULL DEFAULT 60,
      ADD COLUMN IF NOT EXISTS followup_final_text TEXT,
      ADD COLUMN IF NOT EXISTS followup_latest_time VARCHAR(5)
  `).catch(() => {});

  // Бонусный довод в напоминании Милы о себе (спека
  // docs/superpowers/specs/2026-09-20-agent-followup-bonus-argument-design.md).
  // Пустой шаблон = ветка выключена; дефолт NULL — выкат сам не начинает
  // говорить пациентам про бонусы. Порог — ниже него баланс не упоминаем.
  await client.query(`
    ALTER TABLE agent_settings
      ADD COLUMN IF NOT EXISTS followup_bonus_text TEXT,
      ADD COLUMN IF NOT EXISTS followup_welcome_text TEXT,
      ADD COLUMN IF NOT EXISTS followup_bonus_min_balance INTEGER NOT NULL DEFAULT 100
  `).catch(() => {});

  // agent_stop_topics — темы, которыми клиника не занимается ВООБЩЕ (даже не
  // консультирует). Отличается от agent_service_rules: там прячутся конкретные
  // yc_service_id, а здесь тема, которой в каталоге может не быть вовсе
  // (например «новообразования: родинки, папилломы»). В промпте имеет приоритет
  // над каталогом — иначе агент предложит смежную услугу в обход отказа.
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_stop_topics (
      id         SERIAL PRIMARY KEY,
      salon_id   INTEGER REFERENCES salons(id) ON DELETE CASCADE,
      topic      TEXT NOT NULL,
      note       TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS agent_stop_topics_uniq
      ON agent_stop_topics (salon_id, lower(topic))
  `).catch(() => {});

  // ── Состояние диалога агента + аудит вызовов инструментов (спека booking-agent) ──
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_dialogs (
      id                SERIAL PRIMARY KEY,
      salon_id          INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      dialog_key        TEXT NOT NULL,
      status            TEXT NOT NULL DEFAULT 'bot' CHECK (status IN ('bot','escalated','closed')),
      collected         JSONB NOT NULL DEFAULT '{}'::jsonb,
      watermark_ts      BIGINT NOT NULL DEFAULT 0,
      dirty             BOOLEAN NOT NULL DEFAULT FALSE,
      escalated_reason  TEXT,
      assigned_operator INTEGER,
      last_activity     TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (salon_id, dialog_key)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_dialogs_lookup_idx
    ON agent_dialogs (salon_id, dialog_key)
  `).catch(() => {});

  // ── Ожидание ответа клиента: очередь напоминаний Милы о себе ──
  // Одна ЖИВАЯ строка на диалог (частичный уникальный индекс ниже), завершённые
  // остаются историей: по ним разбирается, кому и почему написали. Спека —
  // docs/superpowers/specs/2026-08-11-agent-followup-waiting-status-design.md.
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_followups (
      id              SERIAL PRIMARY KEY,
      salon_id        INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      dialog_key      TEXT NOT NULL,
      phone           TEXT,
      channel         VARCHAR(32),
      chat_id         TEXT,
      anchor_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      stage           SMALLINT NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'scheduled',
      close_reason    TEXT,
      next_at         TIMESTAMPTZ NOT NULL,
      nudge1_at       TIMESTAMPTZ,
      final_at        TIMESTAMPTZ,
      rendered_text   TEXT,
      error           TEXT,
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TIMESTAMPTZ,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});
  // Одна живая строка на диалог. Частичный индекс, а не UNIQUE(salon_id,
  // dialog_key): завершённые строки обязаны накапливаться историей.
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS agent_followups_live_uniq
      ON agent_followups (salon_id, dialog_key) WHERE status = 'scheduled'
  `).catch(() => {});
  // Ключ аренды. Тай-брейк по id обязателен: строки одной минуты иначе идут
  // в неспецифицированном порядке.
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_followups_due_idx
      ON agent_followups (next_at, id) WHERE status = 'scheduled'
  `).catch(() => {});
  // Чип в списке диалогов берёт ПОСЛЕДНЮЮ строку по диалогу.
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_followups_dialog_idx
      ON agent_followups (salon_id, dialog_key, created_at DESC)
  `).catch(() => {});
  // Текст исключения при сбое отправки. Отдельно от close_reason: там машинный
  // код причины, и смешивать его с произвольным текстом ошибки значит потерять
  // разбор инцидентов — ровно то, ради чего очередь и заведена отдельной
  // таблицей. Так же устроены reminder_queue и care_touch_sends.
  await client.query(`
    ALTER TABLE agent_followups ADD COLUMN IF NOT EXISTS error TEXT
  `).catch(() => {});
  // anchor_turn_id — turn_id хода-якоря: по нему классификатор ситуации читает
  // журнал agent_tool_events. bonus_kind/bonus_balance — журнал УШЕДШЕЙ
  // бонусной фразы (пишутся в момент захвата строки); по ним же правило
  // «не чаще раза в 7 дней на номер».
  await client.query(`
    ALTER TABLE agent_followups
      ADD COLUMN IF NOT EXISTS anchor_turn_id TEXT,
      ADD COLUMN IF NOT EXISTS bonus_kind TEXT,
      ADD COLUMN IF NOT EXISTS bonus_balance INTEGER
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS agent_events (
      id            SERIAL PRIMARY KEY,
      salon_id      INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      dialog_key    TEXT,
      kind          TEXT NOT NULL,
      tool_name     TEXT,
      payload       JSONB,
      idempotency_key TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS agent_events_dialog_idx
    ON agent_events (salon_id, dialog_key, created_at DESC)
  `).catch(() => {});
  // Идемпотентность создания записи: один и тот же (dialog+service+datetime) — одна бронь.
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS agent_events_idem_idx
    ON agent_events (salon_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `).catch(() => {});

  // ── Вердикты ИИ по перепискам (спека docs/superpowers/specs/2026-10-04-dialog-verdicts-design.md) ──
  // Session lock, а не pg_advisory_xact_lock: client.query ниже работает в
  // autocommit, и xact-lock отпустился бы после первого же DDL. Один и тот же
  // client удерживает lock до конца всего feature-блока и сериализует первые
  // параллельные старты процесса.
  const verdictMigrationLockKey = [1280266064, 20261004];
  await client.query('SELECT pg_advisory_lock($1, $2)', verdictMigrationLockKey);
  let verdictMigrationError;
  try {
  // Журнал создаётся первым: dialog_verdicts ссылается на него составным FK,
  // чтобы run_id никогда не мог сослаться на прогон другого салона.
  await client.query(`
    CREATE TABLE IF NOT EXISTS dialog_verdict_runs (
      id BIGSERIAL PRIMARY KEY,
      salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      trigger TEXT NOT NULL,
      period_from DATE NOT NULL,
      period_to DATE NOT NULL,
      recompute BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL DEFAULT 'running',
      requested INTEGER NOT NULL DEFAULT 0,
      analyzed INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      batches INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      error TEXT,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ,
      CONSTRAINT dialog_verdict_runs_salon_id_id_key UNIQUE (salon_id, id)
    )
  `);
  // CREATE TABLE IF NOT EXISTS не дополняет уже существующую таблицу. Этот блок
  // чинит частично применённую раннюю версию миграции перед добавлением FK.
  await client.query(`
    DO $$
    DECLARE constraint_def TEXT;
    BEGIN
      SELECT pg_get_constraintdef(oid) INTO constraint_def
        FROM pg_constraint
        WHERE conrelid = 'dialog_verdict_runs'::regclass
          AND conname = 'dialog_verdict_runs_salon_id_id_key';
      IF constraint_def IS NULL THEN
        BEGIN
          ALTER TABLE dialog_verdict_runs
            ADD CONSTRAINT dialog_verdict_runs_salon_id_id_key UNIQUE (salon_id, id);
        EXCEPTION WHEN duplicate_object THEN
          NULL; -- параллельный migrator мог успеть добавить тот же constraint
        END;
        SELECT pg_get_constraintdef(oid) INTO constraint_def
          FROM pg_constraint
          WHERE conrelid = 'dialog_verdict_runs'::regclass
            AND conname = 'dialog_verdict_runs_salon_id_id_key';
      END IF;
      IF replace(constraint_def, ' ', '') IS DISTINCT FROM 'UNIQUE(salon_id,id)' THEN
        RAISE EXCEPTION 'dialog_verdict_runs_salon_id_id_key has unexpected definition: %', constraint_def;
      END IF;
    END $$
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS dialog_verdict_runs_salon_idx
      ON dialog_verdict_runs (salon_id, id DESC)
  `);

  // Единица — диалог-день (dialog_key + московская дата). Вечерний прогон делает
  // UPSERT поверх утреннего по UNIQUE (salon_id, dialog_key, day). source_max_ts —
  // max(msg_ts) сообщений дня на момент прогона: по нему плановый прогон решает,
  // менялся ли диалог-день. phone — номер диалога (NULL у tdlib/MAX без номера),
  // по нему список контактов берёт имя из clients. booked_crm — тот же критерий,
  // что «записались» в статистике переписок; notified — авто «Вы записаны на прием».
  await client.query(`
    CREATE TABLE IF NOT EXISTS dialog_verdicts (
      id BIGSERIAL PRIMARY KEY,
      salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      dialog_key TEXT NOT NULL,
      channel TEXT,
      phone TEXT,
      day DATE NOT NULL,
      status TEXT NOT NULL,
      label TEXT,
      note TEXT,
      notified BOOLEAN NOT NULL DEFAULT FALSE,
      booked_crm BOOLEAN NOT NULL DEFAULT FALSE,
      taxonomy_version INTEGER NOT NULL,
      model TEXT,
      run_id BIGINT,
      source_max_ts BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (salon_id, dialog_key, day),
      CONSTRAINT dialog_verdicts_run_fk FOREIGN KEY (salon_id, run_id)
        REFERENCES dialog_verdict_runs (salon_id, id) ON DELETE NO ACTION
    )
  `);
  // Идемпотентное дополнение для случая, когда таблица успела создаться версией
  // без FK. NO ACTION осознанно сохраняет salon_id NOT NULL: составной SET NULL
  // попытался бы обнулить и tenant key. Удаление салона каскадно удаляет обе таблицы.
  await client.query(`
    DO $$
    DECLARE constraint_def TEXT;
    BEGIN
      SELECT pg_get_constraintdef(oid) INTO constraint_def
        FROM pg_constraint
        WHERE conrelid = 'dialog_verdicts'::regclass
          AND conname = 'dialog_verdicts_run_fk';
      IF constraint_def IS NULL THEN
        BEGIN
          ALTER TABLE dialog_verdicts
            ADD CONSTRAINT dialog_verdicts_run_fk
            FOREIGN KEY (salon_id, run_id)
            REFERENCES dialog_verdict_runs (salon_id, id) ON DELETE NO ACTION;
        EXCEPTION WHEN duplicate_object THEN
          NULL; -- параллельный migrator мог успеть добавить тот же constraint
        END;
        SELECT pg_get_constraintdef(oid) INTO constraint_def
          FROM pg_constraint
          WHERE conrelid = 'dialog_verdicts'::regclass
            AND conname = 'dialog_verdicts_run_fk';
      END IF;
      IF replace(constraint_def, ' ', '') IS DISTINCT FROM
          'FOREIGNKEY(salon_id,run_id)REFERENCESdialog_verdict_runs(salon_id,id)' THEN
        RAISE EXCEPTION 'dialog_verdicts_run_fk has unexpected definition: %', constraint_def;
      END IF;
    END $$
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS dialog_verdicts_day_idx
      ON dialog_verdicts (salon_id, day, channel, status)
  `);
  } catch (error) {
    verdictMigrationError = error;
    throw error;
  } finally {
    try {
      const unlock = await client.query(
        'SELECT pg_advisory_unlock($1, $2) AS unlocked',
        verdictMigrationLockKey
      );
      if (!unlock.rows[0]?.unlocked) throw new Error('dialog verdict migration advisory lock was not held');
    } catch (unlockError) {
      // Не маскируем исходную ошибку DDL ошибкой освобождения lock. Если DDL
      // прошёл, сбой unlock сам обязан остановить startup.
      if (!verdictMigrationError) throw unlockError;
    }
  }

  // ── Экономика процедур (спека docs/superpowers/specs/2026-10-18-procedure-economics-design.md, §5) ──
  // Товарные транзакции YClients: списания расходников (type_id 2), приходы (3),
  // продажи, списания-потери. delete ставит deleted_at, строка остаётся (форензика).
  // client.* из payload НЕ пишется (PII).
  await client.query(`
    CREATE TABLE IF NOT EXISTS goods_transactions (
      id                  BIGSERIAL PRIMARY KEY,
      salon_id            INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      yclients_txn_id     BIGINT NOT NULL,
      document_id         BIGINT,
      type_id             SMALLINT,
      type_title          VARCHAR(100),
      good_id             BIGINT,
      good_title          VARCHAR(500),
      storage_id          BIGINT,
      unit_title          VARCHAR(50),
      operation_unit_type SMALLINT,
      amount              NUMERIC(14,4) NOT NULL DEFAULT 0,
      cost_per_unit       NUMERIC(14,4),
      cost                NUMERIC(14,2),
      discount            NUMERIC(8,2),
      record_id           BIGINT,
      service_id          BIGINT,
      service_title       VARCHAR(500),
      master_id           BIGINT,
      supplier_title      VARCHAR(255),
      create_date         TIMESTAMPTZ,
      last_change_date    TIMESTAMPTZ,
      deleted_at          TIMESTAMPTZ,
      source              VARCHAR(16) NOT NULL DEFAULT 'webhook',
      raw                 JSONB,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (salon_id, yclients_txn_id)
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_goods_txn_record
      ON goods_transactions (salon_id, record_id) WHERE deleted_at IS NULL AND record_id IS NOT NULL
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_goods_txn_good_type_date
      ON goods_transactions (salon_id, good_id, type_id, create_date DESC) WHERE deleted_at IS NULL
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_goods_txn_salon_date
      ON goods_transactions (salon_id, create_date) WHERE deleted_at IS NULL
  `).catch(() => {});
  // Списания бонусов по записи читаются отчётом по (salon_id, record_id).
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_lct_salon_record
      ON loyalty_card_transactions (salon_id, record_id) WHERE record_id IS NOT NULL
  `).catch(() => {});

  // Каталог товаров: единицы, себестоимость YClients, остатки, последняя закупка.
  for (const col of [
    'unit VARCHAR(50)', 'service_unit VARCHAR(50)', 'unit_equals NUMERIC(14,4)',
    'actual_cost NUMERIC(14,4)', 'unit_actual_cost NUMERIC(14,4)', 'stock JSONB',
    'last_receipt_price NUMERIC(14,4)', 'last_receipt_at TIMESTAMPTZ',
  ]) {
    await client.query(`ALTER TABLE yclients_goods_catalog ADD COLUMN IF NOT EXISTS ${col}`).catch(() => {});
  }

  // ── STOCK (склад, 2026-11-13) ──
  for (const col of STOCK_CATALOG_COLUMNS) {
    await client.query(`ALTER TABLE yclients_goods_catalog ADD COLUMN IF NOT EXISTS ${col}`).catch(() => {});
  }
  // Локальные товары не имеют id YClients: ослабление ограничения, не разрушение.
  await client.query(`ALTER TABLE yclients_goods_catalog ALTER COLUMN yclients_good_id DROP NOT NULL`).catch(() => {});
  for (const ddl of STOCK_DDL) await client.query(ddl).catch(() => {});
  await client.query(STOCK_GOOD_FIELDS_DDL);
  await client.query(STOCK_LOCAL_CATEGORIES_DDL);
  await client.query(STOCK_CONSUMABLE_STATE_DDL);
  await client.query(STOCK_CONSUMABLE_MIRROR_DDL);
  await client.query(STOCK_RECEIPT_DDL);
  await client.query(STOCK_TENANT_INTEGRITY_DDL);
  await client.query(STOCK_SALE_ABONEMENTS_DDL);
  await client.query(ABONEMENT_VISIT_DDL);
  await client.query(CERTIFICATES_DDL);
  await client.query(CERTIFICATE_VISIT_DDL);
  await client.query(FINANCE_REFUND_DDL);
  // Inline journal goods: additive tables only. Codes are globally unique by
  // normalized_code, while every read/write remains tenant scoped by salon_id.
  for (const ddl of APPOINTMENT_GOODS_DDL) await client.query(ddl);
  // Один simple-query PostgreSQL выполняет весь блок в общей неявной
  // транзакции: таблица, функции и оба триггера появляются вместе. Ошибки не
  // скрываем, иначе UI показывал бы неполную историю как достоверную.
  await client.query(STOCK_HISTORY_DDL.join(';\n'));
  await client.query(`ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS stock_document_id BIGINT`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS goods_price_overrides (
      salon_id   INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      good_id    BIGINT NOT NULL,
      unit_price NUMERIC(14,4) NOT NULL,
      note       VARCHAR(500),
      updated_by INT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (salon_id, good_id)
    )
  `).catch(() => {});

  // Техкарты: импорт YClients (yc_card_id) и нормы LoyalPro (source='manual', yc_card_id NULL).
  await client.query(`
    CREATE TABLE IF NOT EXISTS tech_cards (
      id         SERIAL PRIMARY KEY,
      salon_id   INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      yc_card_id BIGINT,
      title      VARCHAR(500) NOT NULL DEFAULT '',
      items      JSONB NOT NULL DEFAULT '[]',
      source     VARCHAR(16) NOT NULL DEFAULT 'yclients',
      synced_at  TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_tech_cards_yc
      ON tech_cards (salon_id, yc_card_id) WHERE yc_card_id IS NOT NULL
  `).catch(() => {});

  // Привязка техкарты к услуге (и, опционально, сотруднику). UNIQUE через COALESCE —
  // NULL в staff_yc_id иначе не участвует в UNIQUE и дубли «для всех» проходили бы.
  await client.query(`
    CREATE TABLE IF NOT EXISTS service_tech_cards (
      id            SERIAL PRIMARY KEY,
      salon_id      INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      service_yc_id BIGINT NOT NULL,
      staff_yc_id   BIGINT,
      tech_card_id  INT NOT NULL REFERENCES tech_cards(id) ON DELETE CASCADE,
      source        VARCHAR(16) NOT NULL DEFAULT 'learned',
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_service_tech_cards
      ON service_tech_cards (salon_id, service_yc_id, COALESCE(staff_yc_id, 0))
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS staff_pay_rules (
      id              SERIAL PRIMARY KEY,
      salon_id        INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      staff_yc_id     BIGINT,
      service_yc_id   BIGINT,
      category_yc_id  BIGINT,
      percent         NUMERIC(6,2) NOT NULL DEFAULT 0,
      base            VARCHAR(20) NOT NULL DEFAULT 'gross',
      fixed_per_visit NUMERIC(12,2) NOT NULL DEFAULT 0,
      valid_from      DATE,
      valid_to        DATE,
      note            VARCHAR(500),
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_pay_rules_salon ON staff_pay_rules (salon_id)
  `).catch(() => {});

  // Схемы оплаты труда (спека 2026-10-19-economics-pay-schemes-design.md): линии в JSONB
  // [{percent, base, payroll_multiplier|null, fixed_per_visit, categories:[], services:[]}].
  // staff_pay_rules остаётся (никогда деструктивно), кодом больше не читается.
  await client.query(`
    CREATE TABLE IF NOT EXISTS pay_schemes (
      id         SERIAL PRIMARY KEY,
      salon_id   INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      title      VARCHAR(120) NOT NULL,
      note       VARCHAR(500),
      lines      JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_schemes_salon ON pay_schemes (salon_id)`).catch(() => {});
  // Назначение схемы специалисту на период; ON DELETE RESTRICT — удаление назначенной
  // схемы роутер отвергает (409), а не обнуляет оплату врача молча.
  await client.query(`
    CREATE TABLE IF NOT EXISTS pay_scheme_assignments (
      id          SERIAL PRIMARY KEY,
      salon_id    INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      staff_yc_id BIGINT NOT NULL,
      scheme_id   INT NOT NULL REFERENCES pay_schemes(id) ON DELETE RESTRICT,
      valid_from  DATE,
      valid_to    DATE,
      note        VARCHAR(500),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_pay_scheme_assignments_staff ON pay_scheme_assignments (salon_id, staff_yc_id)`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS economics_settings (
      salon_id                  INT PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
      payroll_multiplier        NUMERIC(6,3) NOT NULL DEFAULT 1.30,
      pay_base_includes_bonuses BOOLEAN NOT NULL DEFAULT FALSE,
      allocation_driver         VARCHAR(16) NOT NULL DEFAULT 'minutes',
      usn_rate                  NUMERIC(5,2) NOT NULL DEFAULT 15,
      acquiring                 JSONB NOT NULL DEFAULT '{}',
      updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS fixed_costs (
      id           SERIAL PRIMARY KEY,
      salon_id     INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      category     VARCHAR(64) NOT NULL,
      title        VARCHAR(255) NOT NULL DEFAULT '',
      amount_month NUMERIC(14,2) NOT NULL DEFAULT 0,
      month_from   DATE NOT NULL,
      month_to     DATE,
      note         VARCHAR(500),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_fixed_costs_salon_month ON fixed_costs (salon_id, month_from)
  `).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS equipment (
      id                  SERIAL PRIMARY KEY,
      salon_id            INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      name                VARCHAR(255) NOT NULL,
      purchase_price      NUMERIC(14,2) NOT NULL DEFAULT 0,
      purchase_date       DATE,
      useful_life_months  INT NOT NULL DEFAULT 60,
      residual_pct        NUMERIC(5,2) NOT NULL DEFAULT 0,
      maintenance_monthly NUMERIC(12,2) NOT NULL DEFAULT 0,
      service_ids         JSONB NOT NULL DEFAULT '[]',
      is_active           BOOLEAN NOT NULL DEFAULT TRUE,
      note                VARCHAR(500),
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});

  // ── «Документы»: электронное подписание с пациентами через F.Doc (спека
  // docs/superpowers/specs/2026-10-24-fdoc-esign-design.md). Секреты (ключ API, пароли,
  // паспорт) хранятся шифротекстом utils/secret-box (TEXT 'v1:…'), открытым — никогда.
  await client.query(`
    CREATE TABLE IF NOT EXISTS edoc_settings (
      salon_id          INTEGER PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
      enabled           BOOLEAN NOT NULL DEFAULT FALSE,
      base_url          VARCHAR(200) NOT NULL DEFAULT 'https://demo.fdoc.ru',
      api_key_enc       TEXT,
      app_login         VARCHAR(200),
      app_password_enc  TEXT,
      app_code          VARCHAR(100),
      corp_id           VARCHAR(100),
      qes_cert_alias    VARCHAR(200),
      employee_position VARCHAR(200),
      requisites        JSONB NOT NULL DEFAULT '{}'::jsonb,
      unsign_days       INTEGER NOT NULL DEFAULT 14,
      webhook_secret    VARCHAR(64),
      last_webhook_at   TIMESTAMPTZ,
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_edoc_settings_webhook ON edoc_settings (webhook_secret) WHERE webhook_secret IS NOT NULL`).catch(() => {});

  // Учётная запись F.Doc у каждого пользователя своя (решение владельца 24.10.2026):
  // в журнале F.Doc виден отправитель. Токены — только в памяти процесса.
  await client.query(`
    CREATE TABLE IF NOT EXISTS edoc_user_credentials (
      user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      salon_id      INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      login         VARCHAR(200) NOT NULL,
      password_enc  TEXT NOT NULL,
      fail_count    INTEGER NOT NULL DEFAULT 0,
      last_ok_at    TIMESTAMPTZ,
      last_error    VARCHAR(300),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});

  // Данные пациента для документов. Паспортная часть — одним шифротекстом secure_enc,
  // secure_fields — какие поля в нём заполнены (проверка полноты без расшифровки).
  await client.query(`
    CREATE TABLE IF NOT EXISTS client_identity (
      client_id     INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
      salon_id      INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      last_name     VARCHAR(100),
      first_name    VARCHAR(100),
      middle_name   VARCHAR(100),
      birth_date    DATE,
      gender        VARCHAR(1),
      phone         VARCHAR(20),
      email         VARCHAR(200),
      contract_no   VARCHAR(50),
      contract_date DATE,
      secure_enc    TEXT,
      secure_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
      source        VARCHAR(20) NOT NULL DEFAULT 'manual',
      updated_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_client_identity_salon ON client_identity (salon_id)`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS edoc_templates (
      id           SERIAL PRIMARY KEY,
      salon_id     INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      kind         VARCHAR(20) NOT NULL,
      title        VARCHAR(200) NOT NULL,
      file_key     VARCHAR(300) NOT NULL,
      file_size    INTEGER NOT NULL DEFAULT 0,
      placeholders JSONB NOT NULL DEFAULT '[]'::jsonb,
      is_active    BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order   INTEGER NOT NULL DEFAULT 0,
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_edoc_templates_salon ON edoc_templates (salon_id, is_active, sort_order)`).catch(() => {});

  // Комплект: id — наш UUID, он же package.id в F.Doc. client_id — RESTRICT: строка
  // комплекта — след юридически значимого документа, молча исчезать с клиентом не должна.
  await client.query(`
    CREATE TABLE IF NOT EXISTS edoc_packages (
      id                   UUID PRIMARY KEY,
      salon_id             INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      client_id            INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
      record_id            INTEGER REFERENCES records(id) ON DELETE SET NULL,
      kind                 VARCHAR(20) NOT NULL,
      title                VARCHAR(200) NOT NULL,
      status               VARCHAR(20) NOT NULL DEFAULT 'draft',
      fdoc_status          VARCHAR(40),
      fdoc_package_guid    VARCHAR(100),
      payload              JSONB NOT NULL DEFAULT '{}'::jsonb,
      employee_url         TEXT,
      employee_url_at      TIMESTAMPTZ,
      sent_by              INTEGER REFERENCES users(id) ON DELETE SET NULL,
      sent_at              TIMESTAMPTZ,
      signed_at            TIMESTAMPTZ,
      last_error           VARCHAR(500),
      last_status_check_at TIMESTAMPTZ,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_edoc_packages_salon_status ON edoc_packages (salon_id, status)`).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_edoc_packages_salon_client ON edoc_packages (salon_id, client_id, created_at DESC)`).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_edoc_packages_record ON edoc_packages (salon_id, record_id) WHERE record_id IS NOT NULL`).catch(() => {});

  await client.query(`
    CREATE TABLE IF NOT EXISTS edoc_documents (
      id                 UUID PRIMARY KEY,
      package_id         UUID NOT NULL REFERENCES edoc_packages(id) ON DELETE CASCADE,
      salon_id           INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      template_id        INTEGER REFERENCES edoc_templates(id) ON DELETE SET NULL,
      title              VARCHAR(200) NOT NULL,
      file_name          VARCHAR(250) NOT NULL,
      sort_order         INTEGER NOT NULL DEFAULT 0,
      fdoc_document_guid VARCHAR(100),
      fdoc_status        VARCHAR(40),
      client_signed_at   TIMESTAMPTZ,
      corp_signed_at     TIMESTAMPTZ,
      pdf_key            VARCHAR(300),
      pdf_fetched_at     TIMESTAMPTZ,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_edoc_documents_package ON edoc_documents (package_id)`).catch(() => {});

  // Журнал: отправки, статусы, вебхуки (тело целиком, кроме секрета), просмотры и
  // правки паспортных данных (кто и когда — без значений).
  await client.query(`
    CREATE TABLE IF NOT EXISTS edoc_events (
      id         BIGSERIAL PRIMARY KEY,
      salon_id   INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
      package_id UUID,
      client_id  INTEGER,
      kind       VARCHAR(30) NOT NULL,
      user_id    INTEGER,
      payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_edoc_events_package ON edoc_events (salon_id, package_id, created_at DESC)`).catch(() => {});
  await client.query(`CREATE INDEX IF NOT EXISTS idx_edoc_events_client ON edoc_events (salon_id, client_id, created_at DESC) WHERE client_id IS NOT NULL`).catch(() => {});

  // ── «Документы»: дашборд, анкета пациента, автоматика — операторы в EDOCS_BOARD_DDL (ниже, вне функции:
  // scripts/edocs-board-smoke.js гоняет их в откатываемой транзакции).
  for (const sql of EDOCS_BOARD_DDL) await client.query(sql).catch(() => {});
}

// ── «Документы»: дашборд, анкета пациента, автоматика (спека
// docs/superpowers/specs/2026-10-25-edocs-board-design.md §10). Только IF NOT EXISTS.
//  • Вид документа хранится в самой строке: у шаблона, удалённого позже, вид не теряется, а состояние
//    «договор подписан» считается по виду документа, а не комплекта (в одном комплекте бывают договор и акт).
//  • Автоматика по умолчанию выключена (решение владельца 25.10.2026). acts_required_from — с какой даты
//    визитам нужен акт: у существующей строки станет датой миграции, то есть датой выката, иначе каждый
//    прошлый визит без акта стал бы красным.
//  • edoc_counters: next_value — номер, который получит следующий договор.
//  • edoc_auto_jobs: строка «застолбляет» действие ДО его выполнения (UNIQUE) — at-most-once, как в
//    «Заботе» и уведомлениях: повтора не бывает, неудача остаётся с причиной.
//  • edoc_patient_forms: анкета по публичной ссылке; в БД — sha256 токена (поиск) и его шифротекст
//    (показать QR и переотправить ту же ссылку); сам токен в логи и журнал не пишется.
const EDOCS_BOARD_DDL = [
  'ALTER TABLE edoc_documents ADD COLUMN IF NOT EXISTS kind VARCHAR(20)',
  'UPDATE edoc_documents d SET kind = t.kind FROM edoc_templates t WHERE d.template_id = t.id AND d.kind IS NULL',
  "ALTER TABLE edoc_packages ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'manual'",
  ...[
    'auto_sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL',
    'auto_previsit BOOLEAN NOT NULL DEFAULT FALSE',
    'auto_previsit_hours INTEGER NOT NULL DEFAULT 24',
    "auto_previsit_scope VARCHAR(10) NOT NULL DEFAULT 'first'",
    'auto_previsit_form BOOLEAN NOT NULL DEFAULT TRUE',
    'auto_act BOOLEAN NOT NULL DEFAULT FALSE',
    'auto_act_delay_min INTEGER NOT NULL DEFAULT 15',
    'auto_remind BOOLEAN NOT NULL DEFAULT FALSE',
    'auto_remind_hours INTEGER NOT NULL DEFAULT 2',
    'form_message TEXT',
    'form_ttl_days INTEGER NOT NULL DEFAULT 7',
    'contract_autonumber BOOLEAN NOT NULL DEFAULT TRUE',
    'acts_required_from DATE DEFAULT CURRENT_DATE',
  ].map((col) => `ALTER TABLE edoc_settings ADD COLUMN IF NOT EXISTS ${col}`),
  `CREATE TABLE IF NOT EXISTS edoc_counters (
    salon_id   INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    kind       VARCHAR(20) NOT NULL,
    next_value BIGINT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (salon_id, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS edoc_auto_jobs (
    id         BIGSERIAL PRIMARY KEY,
    salon_id   INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    kind       VARCHAR(20) NOT NULL,
    ref        VARCHAR(64) NOT NULL,
    client_id  INTEGER,
    record_id  INTEGER,
    package_id UUID,
    form_id    UUID,
    status     VARCHAR(20) NOT NULL DEFAULT 'claimed',
    reason     VARCHAR(300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (salon_id, kind, ref)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_edoc_auto_jobs_client ON edoc_auto_jobs (salon_id, client_id, created_at DESC)',
  `CREATE TABLE IF NOT EXISTS edoc_patient_forms (
    id              UUID PRIMARY KEY,
    salon_id        INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    client_id       INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    record_id       INTEGER REFERENCES records(id) ON DELETE SET NULL,
    token_hash      VARCHAR(64) NOT NULL,
    token_enc       TEXT NOT NULL,
    status          VARCHAR(20) NOT NULL DEFAULT 'active',
    fields          JSONB NOT NULL DEFAULT '[]'::jsonb,
    kinds           JSONB NOT NULL DEFAULT '[]'::jsonb,
    send_docs       BOOLEAN NOT NULL DEFAULT FALSE,
    sender_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    source          VARCHAR(20) NOT NULL DEFAULT 'manual',
    created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
    expires_at      TIMESTAMPTZ NOT NULL,
    delivered_via   VARCHAR(20),
    delivered_at    TIMESTAMPTZ,
    opened_at       TIMESTAMPTZ,
    submitted_at    TIMESTAMPTZ,
    submit_attempts INTEGER NOT NULL DEFAULT 0,
    recognize_count INTEGER NOT NULL DEFAULT 0,
    consent         JSONB,
    package_id      UUID,
    last_error      VARCHAR(500),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_edoc_forms_token ON edoc_patient_forms (token_hash)',
  'CREATE INDEX IF NOT EXISTS idx_edoc_forms_client ON edoc_patient_forms (salon_id, client_id, created_at DESC)',
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_edoc_forms_active ON edoc_patient_forms (client_id) WHERE status = 'active'",
];

const JOURNAL_DDL = `CREATE TABLE IF NOT EXISTS journal_operations (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('create','move','cancel','confirm')),
  record_id BIGINT,
  request_hash VARCHAR(64) NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','done','rejected','reviewed')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (salon_id, operation_id)
)`;
const SERVICE_CATALOG_DDL = `
CREATE TABLE IF NOT EXISTS service_categories (
 id SERIAL PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id),
 parent_id INTEGER, title VARCHAR(200) NOT NULL,
 yclients_id BIGINT, yclients_company_id BIGINT,
 UNIQUE(salon_id,id), UNIQUE(salon_id,yclients_company_id,yclients_id),
 FOREIGN KEY(salon_id,parent_id) REFERENCES service_categories(salon_id,id)
);
CREATE INDEX IF NOT EXISTS service_categories_parent ON service_categories(salon_id,parent_id);
CREATE TABLE IF NOT EXISTS service_catalog (
 id SERIAL PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id),
 category_id INTEGER, title VARCHAR(200) NOT NULL,
 duration INTEGER NOT NULL DEFAULT 0 CHECK(duration BETWEEN 0 AND 1440),
 price_min NUMERIC(12,2), price_max NUMERIC(12,2),
 active BOOLEAN NOT NULL DEFAULT TRUE,
 yclients_id BIGINT, yclients_company_id BIGINT, economics_yc_id BIGINT,
 staff JSONB NOT NULL DEFAULT '[]',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(salon_id,id), UNIQUE(salon_id,yclients_company_id,yclients_id),
 FOREIGN KEY(salon_id,category_id) REFERENCES service_categories(salon_id,id),
 CHECK(price_min IS NULL OR price_min >= 0),
 CHECK(price_max IS NULL OR (price_min IS NOT NULL AND price_max >= price_min))
);
CREATE INDEX IF NOT EXISTS service_catalog_category ON service_catalog(salon_id,category_id);
`;
const SERVICE_TAXONOMY_DDL = `
ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS display_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_catalog ADD COLUMN IF NOT EXISTS accounting_category_id INTEGER;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='service_catalog_accounting_category_fk') THEN
 ALTER TABLE service_catalog ADD CONSTRAINT service_catalog_accounting_category_fk
 FOREIGN KEY(salon_id,accounting_category_id) REFERENCES service_categories(salon_id,id);
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS service_category_memberships (
 salon_id INTEGER NOT NULL, service_id INTEGER NOT NULL, category_id INTEGER NOT NULL,
 PRIMARY KEY(salon_id,service_id,category_id),
 FOREIGN KEY(salon_id,service_id) REFERENCES service_catalog(salon_id,id),
 FOREIGN KEY(salon_id,category_id) REFERENCES service_categories(salon_id,id)
);
CREATE TABLE IF NOT EXISTS service_taxonomy_runs (
 id UUID PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id),
 source_key TEXT NOT NULL, snapshot JSONB NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(salon_id,source_key)
);
`;
const SERVICE_CATEGORY_PHOTOS_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS service_categories_salon_id_id ON service_categories(salon_id,id);
CREATE TABLE IF NOT EXISTS service_category_price_photos (
 id SERIAL PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id), category_id INTEGER NOT NULL,
 file_url VARCHAR(500) NOT NULL, file_name VARCHAR(255) NOT NULL, mime_type VARCHAR(100) NOT NULL,
 byte_size INTEGER NOT NULL DEFAULT 0 CHECK(byte_size>=0), display_order INTEGER NOT NULL DEFAULT 0,
 legacy_photo_id INTEGER UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 FOREIGN KEY(salon_id,category_id) REFERENCES service_categories(salon_id,id)
);
CREATE INDEX IF NOT EXISTS service_category_photos_node ON service_category_price_photos(salon_id,category_id,display_order,id);
CREATE TABLE IF NOT EXISTS service_category_aliases (
 salon_id INTEGER NOT NULL REFERENCES salons(id), legacy_key TEXT NOT NULL, category_id INTEGER NOT NULL,
 PRIMARY KEY(salon_id,legacy_key), FOREIGN KEY(salon_id,category_id) REFERENCES service_categories(salon_id,id)
);
CREATE TABLE IF NOT EXISTS service_photo_transfer_runs (
 id UUID PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id), snapshot JSONB NOT NULL,
 status TEXT NOT NULL DEFAULT 'preview' CHECK(status IN ('preview','applied')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), applied_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS service_photo_transfer_once ON service_photo_transfer_runs(salon_id) WHERE status='applied';
`;

const SERVICE_STAFF_ASSIGNMENTS_DDL = `
ALTER TABLE service_catalog ADD COLUMN IF NOT EXISTS assignments_initialized BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE service_catalog ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS staff_members_salon_id_id ON staff_members(salon_id,id);
CREATE TABLE IF NOT EXISTS service_staff_assignments (
 salon_id INTEGER NOT NULL REFERENCES salons(id), service_id INTEGER NOT NULL,
 staff_member_id INTEGER NOT NULL, price_min NUMERIC(12,2), price_max NUMERIC(12,2),
 duration INTEGER CHECK(duration BETWEEN 1 AND 1440),
 source TEXT NOT NULL DEFAULT 'local', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(salon_id,service_id,staff_member_id),
 FOREIGN KEY(salon_id,service_id) REFERENCES service_catalog(salon_id,id),
 FOREIGN KEY(salon_id,staff_member_id) REFERENCES staff_members(salon_id,id),
 CHECK(price_min IS NULL OR price_min BETWEEN 0 AND 1000000000),
 CHECK(price_max IS NULL OR (price_min IS NOT NULL AND price_max BETWEEN price_min AND 1000000000))
);
CREATE INDEX IF NOT EXISTS service_staff_assignments_staff ON service_staff_assignments(salon_id,staff_member_id);
CREATE TABLE IF NOT EXISTS service_catalog_sync_runs (
 id UUID PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id), company_id TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'preview' CHECK(status IN ('preview','applied')),
 snapshot JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), applied_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS service_catalog_sync_runs_salon ON service_catalog_sync_runs(salon_id,created_at);
`;
const JOURNAL_FINANCE_DDL = `
CREATE TABLE IF NOT EXISTS journal_financial_transactions (
 salon_id INTEGER NOT NULL REFERENCES salons(id), operation_id UUID NOT NULL,
 user_id INTEGER REFERENCES users(id), reviewed_by INTEGER REFERENCES users(id),
 yclients_company_id BIGINT NOT NULL, yclients_record_id BIGINT NOT NULL,
 document_id BIGINT NOT NULL, record_id INTEGER REFERENCES records(id),
 client_id INTEGER REFERENCES clients(id), bonus_transaction_id INTEGER REFERENCES loyalty_card_transactions(id),
 method TEXT NOT NULL CHECK(method IN ('account','loyalty_card')),
 method_id BIGINT NOT NULL, amount NUMERIC(12,2) NOT NULL CHECK(amount>0),
 state TEXT NOT NULL CHECK(state IN ('pending','confirmed','rejected','reviewed')),
 request_hash VARCHAR(64) NOT NULL, before_ids JSONB NOT NULL DEFAULT '[]',
 external_ids JSONB NOT NULL DEFAULT '[]', quote JSONB,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(salon_id,operation_id)
);
ALTER TABLE journal_financial_transactions ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT 'payment' CHECK(action IN ('payment','remove'));
ALTER TABLE journal_financial_transactions ADD COLUMN IF NOT EXISTS target_transaction_id BIGINT;
CREATE INDEX IF NOT EXISTS journal_finance_record ON journal_financial_transactions(salon_id,yclients_record_id);
CREATE INDEX IF NOT EXISTS journal_finance_pending ON journal_financial_transactions(salon_id,state);
`;
const JOURNAL_LOCAL_DDL = `
CREATE TABLE IF NOT EXISTS journal_staff_schedule (
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 staff_id BIGINT NOT NULL, date DATE NOT NULL, is_working BOOLEAN NOT NULL,
 slots JSONB NOT NULL DEFAULT '[]', fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(salon_id,staff_id,date)
);
CREATE TABLE IF NOT EXISTS journal_reference_cache (
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, payload JSONB NOT NULL, fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(salon_id,kind)
);
CREATE TABLE IF NOT EXISTS journal_mirror_state (
 salon_id INTEGER PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
 last_ok_at TIMESTAMPTZ, last_error TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS journal_outbox (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 session_id UUID NOT NULL, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
 request_hash VARCHAR(64) NOT NULL, yclients_record_id BIGINT,
 status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed','cancelled')),
 steps JSONB NOT NULL, overlay JSONB NOT NULL,
 failed_step INTEGER, error_code TEXT, error_text TEXT,
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(salon_id,session_id)
);
CREATE INDEX IF NOT EXISTS journal_outbox_due ON journal_outbox(next_attempt_at,id) WHERE status='queued';
CREATE INDEX IF NOT EXISTS journal_outbox_record ON journal_outbox(salon_id,yclients_record_id);
CREATE INDEX IF NOT EXISTS journal_outbox_open ON journal_outbox(salon_id,status) WHERE status IN ('queued','running','failed');
-- Manual dispatch (10.11.2026): a package goes to YClients only after the
-- journal's «Отправить в YClients» released it (released_at/release_id).
-- create_outbox_id ties changes of a not-yet-sent new record to its create.
ALTER TABLE journal_outbox ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ;
ALTER TABLE journal_outbox ADD COLUMN IF NOT EXISTS release_id UUID;
ALTER TABLE journal_outbox ADD COLUMN IF NOT EXISTS create_outbox_id BIGINT;
ALTER TABLE journal_outbox ADD COLUMN IF NOT EXISTS schedule_key TEXT;
CREATE INDEX IF NOT EXISTS journal_outbox_schedule ON journal_outbox(salon_id,schedule_key) WHERE schedule_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS journal_outbox_release ON journal_outbox(salon_id,release_id) WHERE release_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS journal_outbox_child ON journal_outbox(create_outbox_id) WHERE create_outbox_id IS NOT NULL;
-- Preserve schedule snapshots still visible at cutover. Older done rows
-- already fall back to the corresponding stored day.
UPDATE journal_outbox o SET overlay=o.overlay || '{"localSchedule":true}'::jsonb
 FROM salons s WHERE s.id=o.salon_id AND o.schedule_key IS NOT NULL AND o.overlay->>'kind'='schedule'
   AND o.schedule_key=(o.overlay->>'staffId') || ':' || (o.overlay->>'date')
   AND o.overlay->>'localSchedule' IS DISTINCT FROM 'true'
   AND o.status='done' AND o.updated_at > NOW()-interval '5 minutes';
`;
// PAPER_FOLDERS_DDL creates the (salon_id,id) client key before journal migrations.
const JOURNAL_WAITLIST_DDL = `
CREATE TABLE IF NOT EXISTS journal_waitlist (
 salon_id INTEGER NOT NULL,
 id SERIAL NOT NULL,
 date DATE NOT NULL,
 staff_id BIGINT NOT NULL CHECK (staff_id > 0),
 client_id INTEGER NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 closed_at TIMESTAMPTZ,
 PRIMARY KEY (salon_id,id),
 FOREIGN KEY (salon_id,client_id) REFERENCES clients(salon_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS journal_waitlist_active
 ON journal_waitlist(salon_id,date,staff_id,client_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS journal_waitlist_client ON journal_waitlist(salon_id,client_id);
`;
// «Не уведомлять клиента» for journal records (12.11.2026). Read by
// notifications/enroll.js; written by the journal outbox worker.
const JOURNAL_PREFS_DDL = `
CREATE TABLE IF NOT EXISTS journal_record_prefs (
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 yclients_record_id BIGINT NOT NULL,
 notify_client BOOLEAN NOT NULL DEFAULT TRUE,
 outbox_id BIGINT,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY (salon_id, yclients_record_id)
);
`;
// Journal record history (12.11.2026) reads record webhooks by salon+record;
// without this index it scanned every webhook of the salon (review 13.11.2026).
const JOURNAL_HISTORY_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_webhook_logs_record ON webhook_logs (salon_id, resource_id, created_at) WHERE event_type='record';
`;
// ── STOCK (склад, 2026-11-13): только аддитивно; выполняется в runMigrations после колонок каталога ──
const STOCK_RECEIPT_DDL = `
ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS is_paid BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
`;

// NOT VALID сохраняет старые связи, но проверяет новые записи. VALIDATE — отдельным аудитом.
// Индексы могут блокировать запись; при применении нужны ограниченные таймауты.
// DELETE /suppliers/:id только снимает is_active: NO ACTION не обнуляет обязательный salon_id.
// У stock_storages и yclients_goods_catalog salon_id NOT NULL (DDL и проверка loyalpro_test).
const STOCK_TENANT_INTEGRITY_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_storages_id_salon ON stock_storages (id, salon_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_suppliers_id_salon ON stock_suppliers (id, salon_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_yclients_goods_catalog_id_salon ON yclients_goods_catalog (id, salon_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_documents_id_salon ON stock_documents (id, salon_id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_documents'::regclass AND conname='fk_stock_documents_storage_salon') THEN
    ALTER TABLE stock_documents ADD CONSTRAINT fk_stock_documents_storage_salon
      FOREIGN KEY (storage_id, salon_id) REFERENCES stock_storages (id, salon_id) ON DELETE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_documents'::regclass AND conname='fk_stock_documents_to_storage_salon') THEN
    ALTER TABLE stock_documents ADD CONSTRAINT fk_stock_documents_to_storage_salon
      FOREIGN KEY (to_storage_id, salon_id) REFERENCES stock_storages (id, salon_id) ON DELETE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_documents'::regclass AND conname='fk_stock_documents_supplier_salon') THEN
    ALTER TABLE stock_documents ADD CONSTRAINT fk_stock_documents_supplier_salon
      FOREIGN KEY (supplier_id, salon_id) REFERENCES stock_suppliers (id, salon_id) ON DELETE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_movements'::regclass AND conname='fk_stock_movements_document_salon') THEN
    ALTER TABLE stock_movements ADD CONSTRAINT fk_stock_movements_document_salon
      FOREIGN KEY (document_id, salon_id) REFERENCES stock_documents (id, salon_id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_movements'::regclass AND conname='fk_stock_movements_storage_salon') THEN
    ALTER TABLE stock_movements ADD CONSTRAINT fk_stock_movements_storage_salon
      FOREIGN KEY (storage_id, salon_id) REFERENCES stock_storages (id, salon_id) ON DELETE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_movements'::regclass AND conname='fk_stock_movements_good_salon') THEN
    ALTER TABLE stock_movements ADD CONSTRAINT fk_stock_movements_good_salon
      FOREIGN KEY (good_row_id, salon_id) REFERENCES yclients_goods_catalog (id, salon_id) ON DELETE NO ACTION NOT VALID;
  END IF;
END $$;
`;

// Applied repetitions are metadata for editing. Quantities remain in stock_movements.
const STOCK_CONSUMABLE_STATE_DDL = `CREATE TABLE IF NOT EXISTS stock_consumable_service_state (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  record_id BIGINT NOT NULL,
  service_yc_id BIGINT NOT NULL,
  applied_count NUMERIC NOT NULL CHECK (applied_count > 0),
  movement_revision TEXT NOT NULL,
  PRIMARY KEY (salon_id, record_id, service_yc_id)
)`;
// A YC allocation stays authoritative after deletion or reassignment. Previously
// posted local corrections remain manual. Only new automatic lines may be retired.
const STOCK_CONSUMABLE_MIRROR_DDL = `
ALTER TABLE stock_ingest_pending ADD COLUMN IF NOT EXISTS ingest_source text;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS consumable_auto boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS consumable_compensation boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS stock_consumable_mirror_keys (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  record_id BIGINT NOT NULL, service_yc_id BIGINT NOT NULL, good_row_id BIGINT NOT NULL,
  PRIMARY KEY(salon_id, record_id, service_yc_id, good_row_id)
);
-- Recompute only matched goods. A manual return can never put more stock back
-- than the service consumed. Preserve its intent when the mirror moves or is restored.
CREATE OR REPLACE FUNCTION stock_reconcile_visit_materials(branch integer, ids bigint[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE line record; doc bigint;
BEGIN
  UPDATE stock_movements a SET deleted_at=now()
    WHERE a.salon_id=branch AND a.record_id=ANY(ids) AND a.consumable_auto AND a.deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM stock_consumable_mirror_keys k WHERE k.salon_id=branch AND k.record_id=ANY(ids)
        AND k.service_yc_id IN (0,a.service_yc_id) AND k.good_row_id=a.good_row_id);
  FOR line IN
    WITH amounts AS (
      SELECT m.service_yc_id,m.good_row_id,m.storage_id,
        SUM(CASE WHEN NOT m.consumable_compensation THEN m.qty_base ELSE 0 END) AS base,
        SUM(CASE WHEN m.consumable_compensation THEN m.qty_base ELSE 0 END) AS adjusted,
        MAX(m.master_staff_yc_id) AS staff
      FROM stock_movements m JOIN stock_documents d ON d.id=m.document_id AND d.salon_id=m.salon_id
      WHERE m.salon_id=branch AND m.record_id=ANY(ids) AND m.deleted_at IS NULL AND d.status='posted'
        AND d.kind='consumable' AND m.service_yc_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM stock_consumable_mirror_keys k WHERE k.salon_id=branch AND k.record_id=ANY(ids)
            AND k.good_row_id=m.good_row_id AND k.service_yc_id IN (0,m.service_yc_id))
      GROUP BY m.service_yc_id,m.good_row_id,m.storage_id
    ), credits AS (
      SELECT *, SUM(GREATEST(base,0)) OVER (PARTITION BY service_yc_id,good_row_id) AS surplus,
        COALESCE(SUM(GREATEST(-base,0)) OVER (PARTITION BY service_yc_id,good_row_id ORDER BY storage_id
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior_capacity
      FROM amounts
    ), target AS (
      SELECT *, CASE WHEN base>0 THEN -base ELSE LEAST(-base,GREATEST(surplus-prior_capacity,0)) END - adjusted AS delta
      FROM credits
    ) SELECT * FROM target WHERE delta<>0 ORDER BY service_yc_id,good_row_id,storage_id
  LOOP
    INSERT INTO stock_documents(salon_id,kind,origin,status,storage_id,record_id,master_staff_yc_id,doc_date,posted_at,comment)
      VALUES(branch,'consumable','loyalpro','posted',line.storage_id,ids[1],line.staff,now(),now(),'Сверка складов по списанию YClients')
      RETURNING id INTO doc;
    INSERT INTO stock_movements(salon_id,document_id,good_row_id,storage_id,qty,unit_type,qty_base,
      record_id,service_yc_id,master_staff_yc_id,source,occurred_at,consumable_compensation)
      VALUES(branch,doc,line.good_row_id,line.storage_id,ABS(line.delta),2,line.delta,
        ids[1],line.service_yc_id,line.staff,'loyalpro',now(),true);
  END LOOP;
END $$;
CREATE OR REPLACE FUNCTION stock_bind_consumable_alias() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.yclients_record_id IS NOT DISTINCT FROM OLD.yclients_record_id THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stock-consumables:'||NEW.salon_id||':'||NEW.yclients_record_id,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('stock-consumables:'||NEW.salon_id||':'||(-NEW.id),0));
  INSERT INTO stock_consumable_mirror_keys(salon_id,record_id,service_yc_id,good_row_id)
    SELECT m.salon_id,m.record_id,COALESCE(m.service_yc_id,0),m.good_row_id
      FROM stock_movements m JOIN stock_documents d ON d.salon_id=m.salon_id AND d.id=m.document_id
      WHERE m.salon_id=NEW.salon_id AND m.record_id=NEW.yclients_record_id AND d.origin='yclients' AND d.kind='consumable'
    ON CONFLICT DO NOTHING;
  PERFORM stock_reconcile_visit_materials(NEW.salon_id,ARRAY[NEW.yclients_record_id,-NEW.id]::bigint[]);
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='journal_outbox'::regclass AND tgname='stock_bind_consumable_alias_trg') THEN
    CREATE TRIGGER stock_bind_consumable_alias_trg AFTER INSERT OR UPDATE OF yclients_record_id ON journal_outbox
      FOR EACH ROW WHEN (NEW.yclients_record_id > 0 AND NEW.overlay->>'kind'='create')
      EXECUTE FUNCTION stock_bind_consumable_alias();
  END IF;
END $$;`;
const STOCK_DDL = [
  `CREATE TABLE IF NOT EXISTS stock_storages (
    id BIGSERIAL PRIMARY KEY, salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    yclients_storage_id BIGINT,
    title VARCHAR(200) NOT NULL, for_service BOOLEAN NOT NULL DEFAULT FALSE, for_sale BOOLEAN NOT NULL DEFAULT FALSE,
    comment TEXT, weight INT, is_active BOOLEAN NOT NULL DEFAULT TRUE, synced_at TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_storages_yc_uq ON stock_storages (salon_id, yclients_storage_id) WHERE yclients_storage_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS stock_units (
    id BIGSERIAL PRIMARY KEY, salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    yclients_unit_id BIGINT, title VARCHAR(100) NOT NULL, short_title VARCHAR(50) NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_units_yc_uq ON stock_units (salon_id, yclients_unit_id) WHERE yclients_unit_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_units_short_uq ON stock_units (salon_id, lower(short_title))`,
  `CREATE TABLE IF NOT EXISTS stock_suppliers (
    id BIGSERIAL PRIMARY KEY, salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL, inn VARCHAR(20), phone VARCHAR(32), email VARCHAR(120), contact VARCHAR(255), comment TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_suppliers_title_uq ON stock_suppliers (salon_id, lower(title))`,
  `CREATE TABLE IF NOT EXISTS stock_documents (
    id BIGSERIAL PRIMARY KEY, salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('receipt','writeoff','sale','move','inventory','consumable','opening')),
    origin TEXT NOT NULL CHECK (origin IN ('loyalpro','yclients')),
    status TEXT NOT NULL CHECK (status IN ('draft','posted','cancelled')),
    storage_id BIGINT REFERENCES stock_storages(id), to_storage_id BIGINT REFERENCES stock_storages(id),
    supplier_id BIGINT REFERENCES stock_suppliers(id) ON DELETE SET NULL,
    client_id INT REFERENCES clients(id) ON DELETE SET NULL, yclients_client_id BIGINT,
    record_id BIGINT,
    master_staff_yc_id BIGINT, doc_date TIMESTAMPTZ NOT NULL, comment TEXT,
    total_cost NUMERIC(14,2), yclients_document_id BIGINT,
    created_by INT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
    posted_at TIMESTAMPTZ, cancelled_at TIMESTAMPTZ, cancel_reason TEXT
  )`,
  `ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS gift_certificate_id INTEGER`,
  `ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS request_id UUID`,
  `ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS request_hash TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_documents_request_uq ON stock_documents (salon_id, request_id) WHERE request_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_documents_yc_uq ON stock_documents (salon_id, yclients_document_id) WHERE yclients_document_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS stock_documents_date ON stock_documents (salon_id, doc_date DESC)`,
  `CREATE INDEX IF NOT EXISTS stock_documents_record ON stock_documents (salon_id, record_id) WHERE record_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS stock_documents_client ON stock_documents (salon_id, client_id) WHERE client_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS stock_movements (
    id BIGSERIAL PRIMARY KEY, salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    document_id BIGINT NOT NULL REFERENCES stock_documents(id) ON DELETE CASCADE,
    good_row_id BIGINT NOT NULL REFERENCES yclients_goods_catalog(id),
    storage_id BIGINT NOT NULL REFERENCES stock_storages(id),
    qty NUMERIC(14,4) NOT NULL, unit_type SMALLINT NOT NULL,
    qty_base NUMERIC(16,4) NOT NULL,
    cost_per_unit NUMERIC(14,4), discount NUMERIC(8,2), cost NUMERIC(14,2),
    record_id BIGINT, service_yc_id BIGINT, master_staff_yc_id BIGINT,
    yclients_txn_id BIGINT,
    source TEXT NOT NULL CHECK (source IN ('webhook','reconcile','backfill','loyalpro','opening','inventory')),
    occurred_at TIMESTAMPTZ NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ, comment TEXT, consumable_auto boolean NOT NULL DEFAULT false
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_txn_uq ON stock_movements (salon_id, yclients_txn_id) WHERE yclients_txn_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS stock_movements_good ON stock_movements (salon_id, good_row_id, storage_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS stock_movements_record ON stock_movements (salon_id, record_id) WHERE record_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS stock_movements_occurred ON stock_movements (salon_id, occurred_at)`,
  `CREATE TABLE IF NOT EXISTS stock_openings (
    id BIGSERIAL PRIMARY KEY, salon_id INT NOT NULL, good_row_id BIGINT NOT NULL, storage_id BIGINT NOT NULL,
    qty_base NUMERIC(16,4) NOT NULL, taken_at TIMESTAMPTZ NOT NULL, source TEXT NOT NULL DEFAULT 'yclients_actual_amounts',
    yc_qty_base NUMERIC(16,4),
    note TEXT, created_by INT, UNIQUE (salon_id, good_row_id, storage_id)
  )`,
  `CREATE TABLE IF NOT EXISTS stock_inventory_lines (
    id BIGSERIAL PRIMARY KEY, salon_id INT NOT NULL, document_id BIGINT REFERENCES stock_documents(id) ON DELETE CASCADE,
    good_row_id BIGINT NOT NULL, storage_id BIGINT NOT NULL, expected_base NUMERIC(16,4), counted NUMERIC(14,4), counted_unit_type SMALLINT,
    counted_base NUMERIC(16,4), diff_base NUMERIC(16,4), UNIQUE (document_id, good_row_id)
  )`,
  `CREATE TABLE IF NOT EXISTS stock_ingest_pending (
    salon_id INT NOT NULL, yclients_txn_id BIGINT NOT NULL, good_id BIGINT, raw JSONB, created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (salon_id, yclients_txn_id)
  )`,
  `CREATE TABLE IF NOT EXISTS stock_settings (
    salon_id INT PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    default_sale_storage_id BIGINT, default_service_storage_id BIGINT,
    categories_synced_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
  )`,
];
const APPOINTMENT_GOODS_DDL = [
  `CREATE TABLE IF NOT EXISTS appointment_goods_sets (
    id BIGSERIAL PRIMARY KEY,
    salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    local_outbox_id BIGINT,
    yclients_record_id BIGINT,
    client_id INT NOT NULL REFERENCES clients(id),
    version INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (local_outbox_id IS NOT NULL OR yclients_record_id IS NOT NULL)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS appointment_goods_sets_local_uq
    ON appointment_goods_sets(salon_id, local_outbox_id) WHERE local_outbox_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS appointment_goods_sets_yc_uq
    ON appointment_goods_sets(salon_id, yclients_record_id) WHERE yclients_record_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS appointment_goods_codes (
    id UUID PRIMARY KEY,
    request_id UUID NOT NULL,
    salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    reserved_by INT REFERENCES users(id) ON DELETE SET NULL,
    good_row_id BIGINT NOT NULL REFERENCES yclients_goods_catalog(id),
    kind TEXT NOT NULL CHECK(kind IN ('certificate','abonement')),
    code TEXT NOT NULL,
    normalized_code TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('reserved','issued','active','cancelled')),
    reserved_until TIMESTAMPTZ NOT NULL,
    document_id BIGINT REFERENCES stock_documents(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT appointment_goods_codes_normalized_check
      CHECK(normalized_code = upper(regexp_replace(code,'[^0-9A-Za-z]','','g'))),
    UNIQUE(normalized_code),
    UNIQUE(salon_id, request_id)
  )`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='appointment_goods_codes_normalized_check') THEN
      ALTER TABLE appointment_goods_codes ADD CONSTRAINT appointment_goods_codes_normalized_check
        CHECK(normalized_code = upper(regexp_replace(code,'[^0-9A-Za-z]','','g')));
    END IF;
  END $$`,
  `CREATE INDEX IF NOT EXISTS appointment_goods_codes_owner
    ON appointment_goods_codes(salon_id, reserved_by, good_row_id, status)`,
  `CREATE TABLE IF NOT EXISTS appointment_goods_lines (
    id BIGSERIAL PRIMARY KEY,
    set_id BIGINT NOT NULL REFERENCES appointment_goods_sets(id) ON DELETE CASCADE,
    salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    line_id UUID NOT NULL,
    document_id BIGINT NOT NULL REFERENCES stock_documents(id),
    good_row_id BIGINT NOT NULL REFERENCES yclients_goods_catalog(id),
    storage_id BIGINT NOT NULL REFERENCES stock_storages(id),
    qty NUMERIC(14,4) NOT NULL,
    unit_type SMALLINT NOT NULL CHECK(unit_type IN (1,2)),
    price NUMERIC(14,4) NOT NULL,
    discount NUMERIC(8,2) NOT NULL DEFAULT 0,
    total NUMERIC(14,2) NOT NULL,
    master_staff_yc_id BIGINT,
    code_id UUID REFERENCES appointment_goods_codes(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(set_id,line_id),
    UNIQUE(code_id)
  )`,
  `CREATE INDEX IF NOT EXISTS appointment_goods_lines_tenant_set
    ON appointment_goods_lines(salon_id,set_id)`,
  `CREATE TABLE IF NOT EXISTS appointment_goods_requests (
    salon_id INT NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    request_hash TEXT NOT NULL,
    set_id BIGINT NOT NULL REFERENCES appointment_goods_sets(id) ON DELETE CASCADE,
    version INT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY(salon_id,request_id)
  )`,
];
// Технический аудит склада: без комментариев, телефонов и иных PII. Триггеры
// выполняются в транзакции исходной записи, поэтому rollback не оставляет
// ложного события. document_id намеренно не FK: удаление салона/документа не
// должно заставлять триггер писать событие в уже удаляемого родителя.
const STOCK_HISTORY_DDL = [
  `CREATE TABLE IF NOT EXISTS stock_document_events (
    id BIGSERIAL PRIMARY KEY,
    salon_id INT NOT NULL,
    document_id BIGINT NOT NULL,
    movement_id BIGINT,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    action TEXT NOT NULL CHECK (action IN (
      'document_created','document_changed','document_posted','document_cancelled',
      'movement_created','movement_changed','movement_deleted','movement_restored'
    )),
    actor_user_id INT,
    source TEXT NOT NULL,
    changes JSONB NOT NULL DEFAULT '{}'::jsonb
  )`,
  `CREATE INDEX IF NOT EXISTS stock_document_events_document
    ON stock_document_events (salon_id, document_id, occurred_at DESC, id DESC)`,
  `CREATE OR REPLACE FUNCTION stock_audit_document_event() RETURNS trigger
  LANGUAGE plpgsql AS $$
  DECLARE changes JSONB := '{}'::jsonb; action_name TEXT;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      changes := jsonb_build_object(
        'kind', jsonb_build_object('from', NULL, 'to', NEW.kind),
        'origin', jsonb_build_object('from', NULL, 'to', NEW.origin),
        'status', jsonb_build_object('from', NULL, 'to', NEW.status),
        'storage_id', jsonb_build_object('from', NULL, 'to', NEW.storage_id),
        'to_storage_id', jsonb_build_object('from', NULL, 'to', NEW.to_storage_id),
        'doc_date', jsonb_build_object('from', NULL, 'to', NEW.doc_date)
      );
      INSERT INTO stock_document_events
        (salon_id, document_id, occurred_at, action, actor_user_id, source, changes)
      VALUES (NEW.salon_id, NEW.id, NOW(),
        'document_created', NEW.created_by, NEW.origin, changes);
      RETURN NEW;
    END IF;
    IF OLD.status IS DISTINCT FROM NEW.status THEN
      changes := changes || jsonb_build_object('status', jsonb_build_object('from', OLD.status, 'to', NEW.status));
    END IF;
    IF OLD.kind IS DISTINCT FROM NEW.kind THEN
      changes := changes || jsonb_build_object('kind', jsonb_build_object('from', OLD.kind, 'to', NEW.kind));
    END IF;
    IF OLD.origin IS DISTINCT FROM NEW.origin THEN
      changes := changes || jsonb_build_object('origin', jsonb_build_object('from', OLD.origin, 'to', NEW.origin));
    END IF;
    IF OLD.storage_id IS DISTINCT FROM NEW.storage_id THEN
      changes := changes || jsonb_build_object('storage_id', jsonb_build_object('from', OLD.storage_id, 'to', NEW.storage_id));
    END IF;
    IF OLD.to_storage_id IS DISTINCT FROM NEW.to_storage_id THEN
      changes := changes || jsonb_build_object('to_storage_id', jsonb_build_object('from', OLD.to_storage_id, 'to', NEW.to_storage_id));
    END IF;
    IF OLD.supplier_id IS DISTINCT FROM NEW.supplier_id THEN
      changes := changes || jsonb_build_object('supplier_id', jsonb_build_object('from', OLD.supplier_id, 'to', NEW.supplier_id));
    END IF;
    IF OLD.client_id IS DISTINCT FROM NEW.client_id THEN
      changes := changes || jsonb_build_object('client_id', jsonb_build_object('from', OLD.client_id, 'to', NEW.client_id));
    END IF;
    IF OLD.yclients_client_id IS DISTINCT FROM NEW.yclients_client_id THEN
      changes := changes || jsonb_build_object('yclients_client_link_changed', TRUE);
    END IF;
    IF OLD.record_id IS DISTINCT FROM NEW.record_id THEN
      changes := changes || jsonb_build_object('record_id', jsonb_build_object('from', OLD.record_id, 'to', NEW.record_id));
    END IF;
    IF OLD.doc_date IS DISTINCT FROM NEW.doc_date THEN
      changes := changes || jsonb_build_object('doc_date', jsonb_build_object('from', OLD.doc_date, 'to', NEW.doc_date));
    END IF;
    IF OLD.total_cost IS DISTINCT FROM NEW.total_cost THEN
      changes := changes || jsonb_build_object('total_cost', jsonb_build_object('from', OLD.total_cost, 'to', NEW.total_cost));
    END IF;
    IF OLD.comment IS DISTINCT FROM NEW.comment THEN
      changes := changes || jsonb_build_object('comment_changed', TRUE);
    END IF;
    IF changes = '{}'::jsonb THEN RETURN NEW; END IF;
    action_name := CASE WHEN OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'cancelled' THEN 'document_cancelled'
      WHEN OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'posted' THEN 'document_posted'
      ELSE 'document_changed' END;
    INSERT INTO stock_document_events
      (salon_id, document_id, action, actor_user_id, source, changes)
    VALUES (NEW.salon_id, NEW.id, action_name, NULL, NEW.origin, changes);
    RETURN NEW;
  END $$`,
  `CREATE OR REPLACE FUNCTION stock_audit_movement_event() RETURNS trigger
  LANGUAGE plpgsql AS $$
  DECLARE changes JSONB := '{}'::jsonb; action_name TEXT;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      changes := jsonb_build_object(
        'good_row_id', jsonb_build_object('from', NULL, 'to', NEW.good_row_id),
        'storage_id', jsonb_build_object('from', NULL, 'to', NEW.storage_id),
        'qty_base', jsonb_build_object('from', NULL, 'to', NEW.qty_base),
        'cost', jsonb_build_object('from', NULL, 'to', NEW.cost),
        'record_id', jsonb_build_object('from', NULL, 'to', NEW.record_id),
        'service_yc_id', jsonb_build_object('from', NULL, 'to', NEW.service_yc_id),
        'occurred_at', jsonb_build_object('from', NULL, 'to', NEW.occurred_at)
      );
      INSERT INTO stock_document_events
        (salon_id, document_id, movement_id, occurred_at, action, source, changes)
      VALUES (NEW.salon_id, NEW.document_id, NEW.id, NOW(),
        'movement_created', NEW.source, changes);
      RETURN NEW;
    END IF;
    IF OLD.good_row_id IS DISTINCT FROM NEW.good_row_id THEN
      changes := changes || jsonb_build_object('good_row_id', jsonb_build_object('from', OLD.good_row_id, 'to', NEW.good_row_id));
    END IF;
    IF OLD.storage_id IS DISTINCT FROM NEW.storage_id THEN
      changes := changes || jsonb_build_object('storage_id', jsonb_build_object('from', OLD.storage_id, 'to', NEW.storage_id));
    END IF;
    IF OLD.qty_base IS DISTINCT FROM NEW.qty_base THEN
      changes := changes || jsonb_build_object('qty_base', jsonb_build_object('from', OLD.qty_base, 'to', NEW.qty_base));
    END IF;
    IF OLD.qty IS DISTINCT FROM NEW.qty THEN
      changes := changes || jsonb_build_object('qty', jsonb_build_object('from', OLD.qty, 'to', NEW.qty));
    END IF;
    IF OLD.unit_type IS DISTINCT FROM NEW.unit_type THEN
      changes := changes || jsonb_build_object('unit_type', jsonb_build_object('from', OLD.unit_type, 'to', NEW.unit_type));
    END IF;
    IF OLD.cost_per_unit IS DISTINCT FROM NEW.cost_per_unit THEN
      changes := changes || jsonb_build_object('cost_per_unit', jsonb_build_object('from', OLD.cost_per_unit, 'to', NEW.cost_per_unit));
    END IF;
    IF OLD.discount IS DISTINCT FROM NEW.discount THEN
      changes := changes || jsonb_build_object('discount', jsonb_build_object('from', OLD.discount, 'to', NEW.discount));
    END IF;
    IF OLD.cost IS DISTINCT FROM NEW.cost THEN
      changes := changes || jsonb_build_object('cost', jsonb_build_object('from', OLD.cost, 'to', NEW.cost));
    END IF;
    IF OLD.record_id IS DISTINCT FROM NEW.record_id THEN
      changes := changes || jsonb_build_object('record_id', jsonb_build_object('from', OLD.record_id, 'to', NEW.record_id));
    END IF;
    IF OLD.service_yc_id IS DISTINCT FROM NEW.service_yc_id THEN
      changes := changes || jsonb_build_object('service_yc_id', jsonb_build_object('from', OLD.service_yc_id, 'to', NEW.service_yc_id));
    END IF;
    IF OLD.occurred_at IS DISTINCT FROM NEW.occurred_at THEN
      changes := changes || jsonb_build_object('occurred_at', jsonb_build_object('from', OLD.occurred_at, 'to', NEW.occurred_at));
    END IF;
    IF OLD.deleted_at IS DISTINCT FROM NEW.deleted_at THEN
      changes := changes || jsonb_build_object('deleted_at', jsonb_build_object('from', OLD.deleted_at, 'to', NEW.deleted_at));
    END IF;
    IF OLD.source IS DISTINCT FROM NEW.source THEN
      changes := changes || jsonb_build_object('source', jsonb_build_object('from', OLD.source, 'to', NEW.source));
    END IF;
    IF OLD.comment IS DISTINCT FROM NEW.comment THEN
      changes := changes || jsonb_build_object('comment_changed', TRUE);
    END IF;
    IF changes = '{}'::jsonb THEN RETURN NEW; END IF;
    action_name := CASE WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN 'movement_deleted'
      WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN 'movement_restored'
      ELSE 'movement_changed' END;
    INSERT INTO stock_document_events
      (salon_id, document_id, movement_id, action, source, changes)
    VALUES (NEW.salon_id, NEW.document_id, NEW.id, action_name, NEW.source, changes);
    RETURN NEW;
  END $$`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'stock_documents_audit_trg'
      AND tgrelid = 'stock_documents'::regclass) THEN
      CREATE TRIGGER stock_documents_audit_trg AFTER INSERT OR UPDATE ON stock_documents
        FOR EACH ROW EXECUTE FUNCTION stock_audit_document_event();
    END IF;
  END $$`,
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'stock_movements_audit_trg'
      AND tgrelid = 'stock_movements'::regclass) THEN
      CREATE TRIGGER stock_movements_audit_trg AFTER INSERT OR UPDATE ON stock_movements
        FOR EACH ROW EXECUTE FUNCTION stock_audit_movement_event();
    END IF;
  END $$`,
];
const STOCK_CATALOG_COLUMNS = [
  `source VARCHAR(16) NOT NULL DEFAULT 'yclients'`, 'category_path JSONB', 'parent_category_id BIGINT',
  'local_category VARCHAR(200)', 'sale_price NUMERIC(14,2)', 'local_sale_price NUMERIC(14,2)', 'barcode VARCHAR(64)',
  'unit_id BIGINT', 'service_unit_id BIGINT', 'critical_amount NUMERIC(14,4)', 'desired_amount NUMERIC(14,4)',
  'comment TEXT', 'local_note TEXT', 'loyalty_abonement_type_id BIGINT', 'loyalty_certificate_type_id BIGINT',
  'yc_last_change_date TIMESTAMPTZ', 'stock_active BOOLEAN NOT NULL DEFAULT TRUE',
];
const CASHBACK_OPERATIONS_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_salon_id_id ON clients(salon_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_lct_cashback_posting
  ON loyalty_card_transactions(salon_id,client_id,id,amount);
CREATE TABLE IF NOT EXISTS cashback_operations (
  salon_id INTEGER NOT NULL REFERENCES salons(id),
  yclients_record_id BIGINT NOT NULL CHECK (yclients_record_id > 0),
  cycle INTEGER NOT NULL CHECK (cycle > 0),
  kind TEXT NOT NULL CHECK (kind IN ('accrual','reversal')),
  client_id INTEGER NOT NULL,
  yclients_card_id BIGINT,
  amount NUMERIC(12,2) NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('pending','sending','external_confirmed','confirmed','rejected','unknown','review')),
  loyalty_txn_id INTEGER,
  source_client_id INTEGER,
  source_loyalty_txn_id INTEGER,
  source_amount NUMERIC(12,2),
  source_kind TEXT GENERATED ALWAYS AS
    (CASE WHEN kind='reversal' THEN 'accrual' ELSE 'reversal' END) STORED,
  source_cycle INTEGER GENERATED ALWAYS AS
    (CASE WHEN kind='reversal' THEN cycle ELSE cycle-1 END) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (salon_id,yclients_record_id,cycle,kind),
  UNIQUE (salon_id,loyalty_txn_id),
  UNIQUE (salon_id,yclients_record_id,cycle,kind,client_id,loyalty_txn_id,amount),
  CHECK (amount <> 'NaN'::numeric AND
    ((kind='accrual' AND amount > 0) OR (kind='reversal' AND amount < 0))),
  CHECK ((state='confirmed') = (loyalty_txn_id IS NOT NULL)),
  FOREIGN KEY (salon_id,client_id) REFERENCES clients(salon_id,id),
  FOREIGN KEY (salon_id,client_id,loyalty_txn_id,amount)
    REFERENCES loyalty_card_transactions(salon_id,client_id,id,amount),
  -- Only the first accrual has no predecessor. A reversal must identify its
  -- original recipient. A new cycle may have a different recipient.
  CHECK (CASE WHEN kind='accrual' AND cycle=1
    THEN source_client_id IS NULL AND source_loyalty_txn_id IS NULL AND source_amount IS NULL
    ELSE source_client_id IS NOT NULL AND source_loyalty_txn_id IS NOT NULL AND source_amount IS NOT NULL END),
  CHECK (kind <> 'reversal' OR (client_id=source_client_id AND -amount <= source_amount)),
  FOREIGN KEY (salon_id,yclients_record_id,source_cycle,source_kind,source_client_id,source_loyalty_txn_id,source_amount)
    REFERENCES cashback_operations(salon_id,yclients_record_id,cycle,kind,client_id,loyalty_txn_id,amount)
);
-- A confirmed provider response must be recoverable without another card write.
ALTER TABLE cashback_operations
  ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'card' CHECK(channel IN ('local','card','observed')),
  ADD COLUMN IF NOT EXISTS provider_company_id TEXT,
  ADD COLUMN IF NOT EXISTS visit_id BIGINT,
  ADD COLUMN IF NOT EXISTS event_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cashback_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS level_key TEXT,
  ADD COLUMN IF NOT EXISTS count_visit BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reversal_requested BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE records ADD COLUMN IF NOT EXISTS cashback_counters_imported BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS cashback_operations_unresolved ON cashback_operations(salon_id,client_id,state)
  WHERE state NOT IN ('confirmed','rejected') OR reversal_requested;
`;

const FINANCE_OPS_DDL = `
CREATE TABLE IF NOT EXISTS finance_operations (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 occurred_at TIMESTAMPTZ NOT NULL,
 op_date DATE NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('visit_payment','payment_reversal','bonus_redemption','bonus_accrual','bonus_adjustment','bonus_opening','goods_sale','certificate_sale','abonement_sale','deposit','other_income')),
 method TEXT CHECK(method IS NULL OR method IN ('cash','card','bonus','other')),
 amount NUMERIC(12,2) NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('queued','sending','confirmed','cancelled','failed')),
 origin TEXT NOT NULL CHECK(origin IN ('journal','yclients','loyalpro','staff','backfill','opening')),
 account_id BIGINT, account_title TEXT,
 client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
 yclients_client_id BIGINT, yclients_record_id BIGINT,
 outbox_id BIGINT, step_op_id UUID, journal_operation_id UUID,
 revenue_operation_id INTEGER, loyalty_txn_id INTEGER, yclients_operation_id BIGINT,
 user_id INTEGER, title TEXT, comment TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_step_uq ON finance_operations(salon_id,step_op_id) WHERE step_op_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_revenue_uq ON finance_operations(salon_id,revenue_operation_id) WHERE revenue_operation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_loyalty_uq ON finance_operations(salon_id,loyalty_txn_id) WHERE loyalty_txn_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_journal_uq ON finance_operations(salon_id,journal_operation_id) WHERE journal_operation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS finance_ops_date ON finance_operations(salon_id,op_date);
CREATE INDEX IF NOT EXISTS finance_ops_client ON finance_operations(salon_id,client_id);
CREATE INDEX IF NOT EXISTS finance_ops_record ON finance_operations(salon_id,yclients_record_id);
CREATE INDEX IF NOT EXISTS finance_ops_outbox ON finance_operations(salon_id,outbox_id) WHERE outbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS finance_ops_yc_op ON finance_operations(salon_id,yclients_operation_id) WHERE yclients_operation_id IS NOT NULL;
-- этап 3: входящий остаток бонусов — ровно одна строка на клиента
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_opening_uq ON finance_operations(salon_id,client_id) WHERE kind='bonus_opening';
CREATE INDEX IF NOT EXISTS finance_ops_bonus_client ON finance_operations(client_id,status) WHERE method='bonus';
`;
const API_ACCESS_TICKETS_DDL = `
CREATE TABLE IF NOT EXISTS api_access_tickets (
 token_hash CHAR(64) PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 scope VARCHAR(64) NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL,
 used_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_api_access_tickets_expiry ON api_access_tickets(expires_at);
`;

const RESOURCE_LIMITS_DDL = `
CREATE TABLE IF NOT EXISTS api_rate_counters (
 scope VARCHAR(80) NOT NULL,
 key_hash CHAR(64) NOT NULL,
 window_started_at TIMESTAMPTZ NOT NULL,
 count INTEGER NOT NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(scope,key_hash,window_started_at)
);
CREATE TABLE IF NOT EXISTS llm_usage_counters (
 salon_id INTEGER NOT NULL,
 period VARCHAR(24) NOT NULL,
 period_started_at DATE NOT NULL,
 calls INTEGER NOT NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(salon_id,period,period_started_at)
);
CREATE TABLE IF NOT EXISTS llm_concurrency_leases (
 id UUID PRIMARY KEY,
 salon_id INTEGER NOT NULL,
 user_id INTEGER NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_llm_leases_salon_expiry ON llm_concurrency_leases(salon_id,expires_at);
`;

// Platform-owned pre-tenant invitations: no salon exists until registration.
// Consumption and salon creation share a transaction; only hashes are stored.
const REGISTRATION_INVITES_DDL = `
CREATE TABLE IF NOT EXISTS registration_invites (
 token_hash CHAR(64) PRIMARY KEY,
 email_hash CHAR(64) NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL,
 used_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

// Additive mobile-auth schema. No historical link/OTP is backfilled or trusted.
// Deploy with the legacy OTP listener/login stopped; rollback keeps this schema
// and disables mobile login rather than restoring plaintext OTP or phone deep-links.
const MOBILE_AUTH_DDL = `
ALTER TABLE mobile_telegram_links ADD COLUMN IF NOT EXISTS salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE;
ALTER TABLE mobile_telegram_links ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE;
ALTER TABLE mobile_telegram_links ADD COLUMN IF NOT EXISTS telegram_user_id BIGINT;
ALTER TABLE mobile_telegram_links ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_mobile_telegram_links_salon_phone ON mobile_telegram_links(salon_id,phone);
CREATE INDEX IF NOT EXISTS idx_mobile_telegram_links_verified_user ON mobile_telegram_links(salon_id,telegram_user_id) WHERE verified_at IS NOT NULL;
ALTER TABLE mobile_otp_sessions ADD COLUMN IF NOT EXISTS salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE;
ALTER TABLE mobile_otp_sessions ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE;
ALTER TABLE mobile_otp_sessions ADD COLUMN IF NOT EXISTS otp_hash VARCHAR(64);
ALTER TABLE mobile_otp_sessions ADD COLUMN IF NOT EXISTS consumed_at TIMESTAMPTZ;
ALTER TABLE mobile_otp_sessions ALTER COLUMN otp DROP NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mobile_otp_sessions_salon_phone ON mobile_otp_sessions(salon_id,phone);
ALTER TABLE mobile_sessions ADD COLUMN IF NOT EXISTS salon_id INTEGER REFERENCES salons(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_mobile_sessions_salon_client ON mobile_sessions(salon_id,client_id);
CREATE TABLE IF NOT EXISTS mobile_otp_request_limits (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  phone VARCHAR(32) NOT NULL,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (salon_id,phone)
);
`;

// Additive only. Disabled bot never reads these tables. Rollback: disable the
// bot, retain the effect journal (dropping it could permit duplicate bonuses).
const MAX_LOYALTY_DDL = `
CREATE TABLE IF NOT EXISTS max_loyalty_sessions (
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 user_id BIGINT NOT NULL,
 state JSONB NOT NULL DEFAULT '{}',
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(salon_id,user_id)
);
CREATE TABLE IF NOT EXISTS max_loyalty_events (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 event_key VARCHAR(64) NOT NULL,
 user_id BIGINT NOT NULL,
 payload JSONB,
 reply JSONB,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','reply','done','failed')),
 attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(salon_id,event_key)
);
CREATE INDEX IF NOT EXISTS max_loyalty_events_pending ON max_loyalty_events(salon_id,id)
 WHERE status IN ('pending','reply');
CREATE INDEX IF NOT EXISTS max_loyalty_events_user ON max_loyalty_events(salon_id,user_id,id);
CREATE TABLE IF NOT EXISTS max_loyalty_registrations (
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 phone VARCHAR(16) NOT NULL,
 state JSONB NOT NULL DEFAULT '{}',
 synced BOOLEAN NOT NULL DEFAULT FALSE,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(salon_id,phone)
);
`;
// The two unique indexes can block writes while being built. Measure them on
// staging before enabling this startup migration on a populated installation.
// No legacy rows are validated, reassigned, or deleted by this change.
const CASE_TENANT_INTEGRITY_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_salon_id_id ON clients (salon_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_case_visits_salon_id_id ON case_visits (salon_id, id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='case_courses'::regclass AND conname='fk_case_courses_salon_client') THEN
    ALTER TABLE case_courses ADD CONSTRAINT fk_case_courses_salon_client
      FOREIGN KEY (salon_id, client_id) REFERENCES clients (salon_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='case_visits'::regclass AND conname='fk_case_visits_salon_client') THEN
    ALTER TABLE case_visits ADD CONSTRAINT fk_case_visits_salon_client
      FOREIGN KEY (salon_id, client_id) REFERENCES clients (salon_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='case_photos'::regclass AND conname='fk_case_photos_salon_visit') THEN
    ALTER TABLE case_photos ADD CONSTRAINT fk_case_photos_salon_visit
      FOREIGN KEY (salon_id, case_visit_id) REFERENCES case_visits (salon_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='case_comments'::regclass AND conname='fk_case_comments_salon_visit') THEN
    ALTER TABLE case_comments ADD CONSTRAINT fk_case_comments_salon_visit
      FOREIGN KEY (salon_id, case_visit_id) REFERENCES case_visits (salon_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION validate_case_visit_tenant() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.course_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM case_courses c
    WHERE c.id=NEW.course_id AND c.salon_id=NEW.salon_id AND c.client_id=NEW.client_id
  ) THEN
    RAISE EXCEPTION 'case visit course tenant/client mismatch' USING ERRCODE='foreign_key_violation';
  END IF;
  IF NEW.record_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM records r
    WHERE r.id=NEW.record_id AND r.salon_id=NEW.salon_id
      AND (r.client_id IS NULL OR r.client_id=NEW.client_id)
  ) THEN
    RAISE EXCEPTION 'case visit record tenant/client mismatch' USING ERRCODE='foreign_key_violation';
  END IF;
  IF NEW.specialist_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM users u WHERE u.id=NEW.specialist_user_id AND u.salon_id=NEW.salon_id
  ) THEN
    RAISE EXCEPTION 'case visit specialist tenant mismatch' USING ERRCODE='foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS case_visit_tenant_check ON case_visits;
CREATE TRIGGER case_visit_tenant_check
  BEFORE INSERT OR UPDATE OF salon_id, client_id, course_id, record_id, specialist_user_id ON case_visits
  FOR EACH ROW EXECUTE FUNCTION validate_case_visit_tenant();

CREATE OR REPLACE FUNCTION validate_case_comment_tenant() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.author_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM users u WHERE u.id=NEW.author_user_id AND u.salon_id=NEW.salon_id
  ) THEN
    RAISE EXCEPTION 'case comment author tenant mismatch' USING ERRCODE='foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS case_comment_tenant_check ON case_comments;
CREATE TRIGGER case_comment_tenant_check
  BEFORE INSERT OR UPDATE OF salon_id, author_user_id ON case_comments
  FOR EACH ROW EXECUTE FUNCTION validate_case_comment_tenant();
`;

// Retain the existing single-column SET NULL FKs. Composite NO ACTION checks
// run after those referential actions, preserving optional links on deletion.
// NOT VALID avoids rewriting legacy associations; new writes are enforced.
// Index builds can block writers: apply with bounded timeouts in the runbook.
const HOME_CARE_TENANT_INTEGRITY_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_salon_id_id ON clients (salon_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_records_salon_id_id ON records (salon_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_salon_id_id ON users (salon_id, id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='home_care_prescriptions'::regclass AND conname='fk_hcp_salon_client') THEN
    ALTER TABLE home_care_prescriptions ADD CONSTRAINT fk_hcp_salon_client
      FOREIGN KEY (salon_id, client_id) REFERENCES clients (salon_id, id)
      DEFERRABLE INITIALLY IMMEDIATE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='home_care_prescriptions'::regclass AND conname='fk_hcp_salon_record') THEN
    ALTER TABLE home_care_prescriptions ADD CONSTRAINT fk_hcp_salon_record
      FOREIGN KEY (salon_id, record_id) REFERENCES records (salon_id, id)
      DEFERRABLE INITIALLY IMMEDIATE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='home_care_prescriptions'::regclass AND conname='fk_hcp_salon_specialist') THEN
    ALTER TABLE home_care_prescriptions ADD CONSTRAINT fk_hcp_salon_specialist
      FOREIGN KEY (salon_id, specialist_id) REFERENCES users (salon_id, id)
      DEFERRABLE INITIALLY IMMEDIATE NOT VALID;
  END IF;
END $$;
`;

module.exports = { STOCK_RECEIPT_DDL, STOCK_TENANT_INTEGRITY_DDL, SERVICE_TAXONOMY_DDL, SERVICE_CATEGORY_PHOTOS_DDL, SERVICE_STAFF_ASSIGNMENTS_DDL, HOME_CARE_TENANT_INTEGRITY_DDL, REGISTRATION_INVITES_DDL, runMigrations, MOBILE_AUTH_DDL, API_ACCESS_TICKETS_DDL, RESOURCE_LIMITS_DDL, CASE_TENANT_INTEGRITY_DDL, MAX_LOYALTY_DDL, FINANCE_OPS_DDL, EDOCS_BOARD_DDL, JOURNAL_DDL, SERVICE_CATALOG_DDL, JOURNAL_FINANCE_DDL, JOURNAL_LOCAL_DDL, JOURNAL_WAITLIST_DDL, JOURNAL_PREFS_DDL, JOURNAL_HISTORY_INDEX_DDL, STOCK_HISTORY_DDL, APPOINTMENT_GOODS_DDL };

// Fixed physical cabinet capacity. No existing document numbers are rewritten.
const PAPER_FOLDERS_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_salon_id_id ON clients (salon_id,id);
CREATE TABLE IF NOT EXISTS paper_folders (
  id BIGSERIAL PRIMARY KEY,
  salon_id INTEGER NOT NULL REFERENCES salons(id),
  client_id INTEGER,
  outbox_id BIGINT,
  number INTEGER CHECK(number BETWEEN 1 AND 3000),
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  prepared BOOLEAN NOT NULL DEFAULT FALSE,
  committed BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ,
  cycle_started_at TIMESTAMPTZ,
  tracked_records BIGINT[] NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(salon_id,client_id),
  UNIQUE(salon_id,outbox_id),
  UNIQUE(salon_id,number),
  FOREIGN KEY(salon_id,client_id) REFERENCES clients(salon_id,id),
  CHECK(client_id IS NOT NULL OR outbox_id IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS paper_folder_events (
  id BIGSERIAL PRIMARY KEY,
  salon_id INTEGER NOT NULL REFERENCES salons(id),
  folder_id BIGINT NOT NULL REFERENCES paper_folders(id),
  client_id INTEGER,
  number INTEGER,
  action TEXT NOT NULL CHECK(action IN ('reserved','registered','archived','activated','released','prepared','unprepared','linked')),
  user_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_paper_folder_events_client ON paper_folder_events(salon_id,client_id,id);
-- Widen the existing cabinet atomically; re-running does not rebuild the check.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='paper_folders'::regclass
    AND conname='paper_folders_number_capacity3000_check') THEN
    ALTER TABLE paper_folders ADD CONSTRAINT paper_folders_number_capacity3000_check
      CHECK(number BETWEEN 1 AND 3000) NOT VALID;
    ALTER TABLE paper_folders DROP CONSTRAINT IF EXISTS paper_folders_number_check;
    ALTER TABLE paper_folders VALIDATE CONSTRAINT paper_folders_number_capacity3000_check;
  END IF;
END $$;
`;
module.exports.PAPER_FOLDERS_DDL = PAPER_FOLDERS_DDL;

// Additive local finance extension. Old writers remain valid; no history/backfill.
const FINANCE_MANUAL_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_salon_id_id ON clients(salon_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS staff_members_salon_id_id ON staff_members(salon_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_salon_id_id ON users(salon_id,id);
CREATE TABLE IF NOT EXISTS finance_branch_openings (
 salon_id INTEGER PRIMARY KEY REFERENCES salons(id),
 starts_at TIMESTAMPTZ NOT NULL,
 amount NUMERIC(16,2) NOT NULL,
 created_by INTEGER NOT NULL,
 FOREIGN KEY(salon_id,created_by) REFERENCES users(salon_id,id)
);
CREATE TABLE IF NOT EXISTS finance_counterparties (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 name VARCHAR(200) NOT NULL CHECK(length(trim(name))>0),
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(salon_id,id), UNIQUE(salon_id,name)
);
ALTER TABLE finance_counterparties ADD COLUMN IF NOT EXISTS profile JSONB NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS finance_payment_articles (
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 code TEXT NOT NULL,
 title VARCHAR(200) NOT NULL CHECK(length(trim(title))>0),
 direction TEXT NOT NULL CHECK(direction IN ('income','expense')),
 comment TEXT NOT NULL DEFAULT '',
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 PRIMARY KEY(salon_id,code)
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_payment_articles_title_uq
 ON finance_payment_articles(salon_id, lower(title), direction);
CREATE TABLE IF NOT EXISTS finance_manual_documents (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 idempotency_key UUID NOT NULL, request_hash CHAR(64) NOT NULL,
 article_code TEXT NOT NULL,
 account_id BIGINT NOT NULL CHECK(account_id>0), account_title TEXT NOT NULL,
 method TEXT NOT NULL CHECK(method IN ('cash','card','other')),
 recipient_type TEXT NOT NULL CHECK(recipient_type IN ('client','staff','counterparty')),
 client_id INTEGER, staff_member_id INTEGER, counterparty_id BIGINT,
 recipient_name TEXT NOT NULL,
 occurred_at TIMESTAMPTZ NOT NULL, amount NUMERIC(12,2) NOT NULL CHECK(amount<>0),
 comment TEXT NOT NULL DEFAULT '' CHECK(length(comment)<=2000),
 user_id INTEGER NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(salon_id,id), UNIQUE(salon_id,idempotency_key),
 FOREIGN KEY(salon_id,client_id) REFERENCES clients(salon_id,id),
 FOREIGN KEY(salon_id,staff_member_id) REFERENCES staff_members(salon_id,id),
 FOREIGN KEY(salon_id,counterparty_id) REFERENCES finance_counterparties(salon_id,id),
 FOREIGN KEY(salon_id,user_id) REFERENCES users(salon_id,id),
 CHECK((recipient_type='client' AND client_id IS NOT NULL AND staff_member_id IS NULL AND counterparty_id IS NULL)
    OR (recipient_type='staff' AND staff_member_id IS NOT NULL AND client_id IS NULL AND counterparty_id IS NULL)
    OR (recipient_type='counterparty' AND counterparty_id IS NOT NULL AND client_id IS NULL AND staff_member_id IS NULL))
);
ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS manual_document_id BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_manual_uq ON finance_operations(salon_id,manual_document_id) WHERE manual_document_id IS NOT NULL;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='finance_operations'::regclass AND conname='finance_ops_manual_tenant_fk') THEN
  ALTER TABLE finance_operations ADD CONSTRAINT finance_ops_manual_tenant_fk
   FOREIGN KEY(salon_id,manual_document_id) REFERENCES finance_manual_documents(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='finance_operations'::regclass AND conname IN ('finance_operations_kind_v2_check','finance_operations_kind_v3_check')) THEN
  ALTER TABLE finance_operations DROP CONSTRAINT IF EXISTS finance_operations_kind_check,
   ADD CONSTRAINT finance_operations_kind_v2_check CHECK(kind IN
    ('visit_payment','payment_reversal','bonus_redemption','bonus_accrual','bonus_adjustment','bonus_opening',
     'goods_sale','certificate_sale','abonement_sale','deposit','other_income','manual_income','manual_expense')) NOT VALID;
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS finance_manual_date ON finance_manual_documents(salon_id,occurred_at);
`;
module.exports.CASHBACK_OPERATIONS_DDL = CASHBACK_OPERATIONS_DDL;
module.exports.FINANCE_MANUAL_DDL = FINANCE_MANUAL_DDL;

// Complete external cash mirror, independent of positive-only revenue reports.
const FINANCE_EXTERNAL_DDL = `
CREATE TABLE IF NOT EXISTS finance_external_operations (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 yclients_operation_id BIGINT NOT NULL,
 source_updated_at TIMESTAMPTZ,
 observed_at TIMESTAMPTZ NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('active','cancelled')),
 source TEXT NOT NULL DEFAULT 'reconcile',
 payload JSONB NOT NULL DEFAULT '{}',
 UNIQUE(salon_id,yclients_operation_id), UNIQUE(salon_id,id)
);
ALTER TABLE finance_external_operations ADD COLUMN IF NOT EXISTS localized_at TIMESTAMPTZ;
ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS external_operation_id BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_external_uq ON finance_operations(salon_id,external_operation_id) WHERE external_operation_id IS NOT NULL;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_operations'::regclass AND conname='finance_ops_external_tenant_fk') THEN
  ALTER TABLE finance_operations ADD CONSTRAINT finance_ops_external_tenant_fk
    FOREIGN KEY(salon_id,external_operation_id) REFERENCES finance_external_operations(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_operations'::regclass AND conname='finance_operations_kind_v3_check') THEN
  ALTER TABLE finance_operations DROP CONSTRAINT IF EXISTS finance_operations_kind_check,
    DROP CONSTRAINT IF EXISTS finance_operations_kind_v2_check,
    ADD CONSTRAINT finance_operations_kind_v3_check CHECK(kind IN
    ('visit_payment','payment_reversal','bonus_redemption','bonus_accrual','bonus_adjustment','bonus_opening',
     'goods_sale','certificate_sale','abonement_sale','deposit','other_income','manual_income','manual_expense','other_expense')) NOT VALID;
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS finance_external_observed ON finance_external_operations(salon_id,observed_at);
`;
module.exports.FINANCE_EXTERNAL_DDL = FINANCE_EXTERNAL_DDL;

// Signed IDs distinguish local cashboxes from established YClients account IDs.
const FINANCE_CASHBOX_DDL = `
CREATE SEQUENCE IF NOT EXISTS finance_local_cashbox_ids AS BIGINT MAXVALUE 999999999999999;
CREATE TABLE IF NOT EXISTS finance_cashboxes (
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 account_id BIGINT NOT NULL CHECK(account_id<>0),
 title VARCHAR(200) NOT NULL,
 method TEXT NOT NULL CHECK(method IN ('cash','card','other')),
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 sort_order INTEGER NOT NULL DEFAULT 0,
 starts_at TIMESTAMPTZ,
 opening_amount NUMERIC(16,2),
 PRIMARY KEY(salon_id,account_id),
 CHECK((starts_at IS NULL)=(opening_amount IS NULL))
);
CREATE TABLE IF NOT EXISTS finance_payment_defaults (
 salon_id INTEGER PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
 settings JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS finance_transfers (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 idempotency_key UUID NOT NULL,
 request_hash CHAR(64) NOT NULL,
 from_account_id BIGINT NOT NULL,
 to_account_id BIGINT NOT NULL,
 user_id INTEGER NOT NULL,
 UNIQUE(salon_id,id), UNIQUE(salon_id,idempotency_key),
 FOREIGN KEY(salon_id,user_id) REFERENCES users(salon_id,id),
 CHECK(from_account_id<>to_account_id)
);
CREATE TABLE IF NOT EXISTS finance_operation_changes (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL,
 operation_id BIGINT NOT NULL,
 user_id INTEGER NOT NULL,
 action TEXT NOT NULL CHECK(action IN ('edit','cancel')),
 previous JSONB NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 FOREIGN KEY(salon_id,user_id) REFERENCES users(salon_id,id)
);
CREATE INDEX IF NOT EXISTS finance_operation_changes_history ON finance_operation_changes(salon_id,operation_id,id);
ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS transfer_id BIGINT;
ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_transfer_pair ON finance_operations(salon_id,transfer_id,account_id) WHERE transfer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS finance_ops_cashbox_time ON finance_operations(salon_id,account_id,occurred_at,id) WHERE account_id IS NOT NULL;
ALTER TABLE finance_cashboxes ADD COLUMN IF NOT EXISTS acquiring_percent NUMERIC(7,4) NOT NULL DEFAULT 0 CHECK(acquiring_percent BETWEEN 0 AND 100);
ALTER TABLE finance_cashboxes ADD COLUMN IF NOT EXISTS acquiring_bank VARCHAR(200) NOT NULL DEFAULT '';
ALTER TABLE finance_cashboxes ADD COLUMN IF NOT EXISTS acquiring_counterparty_id BIGINT;
ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS acquiring_source_id BIGINT;
ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS acquiring_counterparty_id BIGINT;
CREATE INDEX IF NOT EXISTS finance_ops_acquiring_counterparty_idx
 ON finance_operations(salon_id,acquiring_counterparty_id) WHERE acquiring_counterparty_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_salon_id_uq ON finance_operations(salon_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS finance_ops_acquiring_source_uq ON finance_operations(salon_id,acquiring_source_id) WHERE acquiring_source_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS finance_acquiring_snapshots (
 salon_id INTEGER NOT NULL,
 source_id BIGINT NOT NULL,
 account_id BIGINT NOT NULL CHECK(account_id<>0),
 percent NUMERIC(7,4) NOT NULL CHECK(percent BETWEEN 0 AND 100),
 bank VARCHAR(200) NOT NULL DEFAULT '',
 PRIMARY KEY(salon_id,source_id,account_id),
 FOREIGN KEY(salon_id,source_id) REFERENCES finance_operations(salon_id,id) ON DELETE CASCADE
);
ALTER TABLE finance_acquiring_snapshots ADD COLUMN IF NOT EXISTS counterparty_id BIGINT;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_cashboxes'::regclass AND conname='finance_cashbox_bank_tenant_fk') THEN
   ALTER TABLE finance_cashboxes ADD CONSTRAINT finance_cashbox_bank_tenant_fk
     FOREIGN KEY(salon_id,acquiring_counterparty_id) REFERENCES finance_counterparties(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_acquiring_snapshots'::regclass AND conname='finance_acquiring_snapshot_bank_fk') THEN
   ALTER TABLE finance_acquiring_snapshots ADD CONSTRAINT finance_acquiring_snapshot_bank_fk
     FOREIGN KEY(salon_id,counterparty_id) REFERENCES finance_counterparties(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_operations'::regclass AND conname='finance_acquiring_fee_bank_fk') THEN
   ALTER TABLE finance_operations ADD CONSTRAINT finance_acquiring_fee_bank_fk
     FOREIGN KEY(salon_id,acquiring_counterparty_id) REFERENCES finance_counterparties(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_operations'::regclass AND conname='finance_ops_acquiring_tenant_fk') THEN
   ALTER TABLE finance_operations ADD CONSTRAINT finance_ops_acquiring_tenant_fk
     FOREIGN KEY(salon_id,acquiring_source_id) REFERENCES finance_operations(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_operation_changes'::regclass AND conname='finance_operation_changes_tenant_fk') THEN
   ALTER TABLE finance_operation_changes ADD CONSTRAINT finance_operation_changes_tenant_fk
    FOREIGN KEY(salon_id,operation_id) REFERENCES finance_operations(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_operations'::regclass AND conname='finance_ops_transfer_tenant_fk') THEN
   ALTER TABLE finance_operations ADD CONSTRAINT finance_ops_transfer_tenant_fk
    FOREIGN KEY(salon_id,transfer_id) REFERENCES finance_transfers(salon_id,id) NOT VALID;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='finance_manual_documents'::regclass AND conname='finance_manual_cashbox_signed_check') THEN
   ALTER TABLE finance_manual_documents
    DROP CONSTRAINT IF EXISTS finance_manual_documents_account_id_check,
    ADD CONSTRAINT finance_manual_cashbox_signed_check CHECK(account_id<>0) NOT VALID;
 END IF;
END $$;
`;
module.exports.FINANCE_CASHBOX_DDL = FINANCE_CASHBOX_DDL;

const FINANCE_REFUND_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS stock_documents_salon_id_uq ON stock_documents(salon_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_salon_id_uq ON stock_movements(salon_id,id);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='stock_documents'::regclass AND conname='stock_documents_kind_with_return') THEN
   ALTER TABLE stock_documents DROP CONSTRAINT IF EXISTS stock_documents_kind_check,
     ADD CONSTRAINT stock_documents_kind_with_return CHECK(kind IN ('receipt','writeoff','sale','move','inventory','consumable','opening','return')) NOT VALID;
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS finance_refunds (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 source_id BIGINT NOT NULL,
 operation_id BIGINT NOT NULL,
 source_document_id BIGINT,
 return_document_id BIGINT,
 request_key UUID NOT NULL,
 request_hash TEXT NOT NULL,
 amount NUMERIC(14,2) NOT NULL CHECK(amount>0),
 UNIQUE(salon_id,id), UNIQUE(salon_id,request_key), UNIQUE(salon_id,operation_id),
 FOREIGN KEY(salon_id,source_id) REFERENCES finance_operations(salon_id,id),
 FOREIGN KEY(salon_id,operation_id) REFERENCES finance_operations(salon_id,id),
 FOREIGN KEY(salon_id,source_document_id) REFERENCES stock_documents(salon_id,id),
 FOREIGN KEY(salon_id,return_document_id) REFERENCES stock_documents(salon_id,id),
 CHECK((source_document_id IS NULL)=(return_document_id IS NULL)),
 CHECK(source_id<>operation_id)
);
CREATE INDEX IF NOT EXISTS finance_refunds_source_idx ON finance_refunds(salon_id,source_id,id);
CREATE INDEX IF NOT EXISTS finance_refunds_stock_idx ON finance_refunds(salon_id,source_document_id) WHERE source_document_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS finance_refund_lines (
 salon_id INTEGER NOT NULL,
 refund_id BIGINT NOT NULL,
 movement_id BIGINT NOT NULL,
 qty NUMERIC(14,4) NOT NULL CHECK(qty>0),
 PRIMARY KEY(salon_id,refund_id,movement_id),
 FOREIGN KEY(salon_id,refund_id) REFERENCES finance_refunds(salon_id,id) ON DELETE CASCADE,
 FOREIGN KEY(salon_id,movement_id) REFERENCES stock_movements(salon_id,id)
);
CREATE TABLE IF NOT EXISTS finance_external_refund_requests (
 id BIGSERIAL PRIMARY KEY,
 salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
 source_id BIGINT NOT NULL,
 reversal_id BIGINT,
 request_key UUID NOT NULL,
 amount NUMERIC(14,2) NOT NULL CHECK(amount>0),
 reason VARCHAR(500) NOT NULL,
 opened_by INTEGER NOT NULL,
 verified_by INTEGER,
 voucher_before NUMERIC(14,4),
 voucher_remaining NUMERIC(14,4),
 voucher_unit TEXT CHECK(voucher_unit IN ('money','sessions')),
 evidence VARCHAR(500),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 verified_at TIMESTAMPTZ,
 UNIQUE(salon_id,request_key), UNIQUE(salon_id,reversal_id),
 FOREIGN KEY(salon_id,source_id) REFERENCES finance_operations(salon_id,id),
 FOREIGN KEY(salon_id,reversal_id) REFERENCES finance_operations(salon_id,id),
 FOREIGN KEY(salon_id,opened_by) REFERENCES users(salon_id,id),
 FOREIGN KEY(salon_id,verified_by) REFERENCES users(salon_id,id),
 CHECK(source_id IS DISTINCT FROM reversal_id),
 CHECK(voucher_remaining IS NULL OR (voucher_remaining>=0 AND voucher_before>=voucher_remaining))
);
CREATE INDEX IF NOT EXISTS finance_external_refund_source_idx ON finance_external_refund_requests(salon_id,source_id,id);
ALTER TABLE finance_external_refund_requests ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE finance_external_refund_requests ADD COLUMN IF NOT EXISTS closed_by INTEGER;
ALTER TABLE finance_external_refund_requests ADD COLUMN IF NOT EXISTS prior_verifications JSONB NOT NULL DEFAULT '[]';
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='finance_external_refund_requests'::regclass
   AND conname='finance_external_refund_closed_actor_fk') THEN
   ALTER TABLE finance_external_refund_requests ADD CONSTRAINT finance_external_refund_closed_actor_fk
     FOREIGN KEY(salon_id,closed_by) REFERENCES users(salon_id,id) NOT VALID;
 END IF;
END $$;
`;
module.exports.FINANCE_REFUND_DDL = FINANCE_REFUND_DDL;
module.exports.STOCK_DDL = STOCK_DDL;
module.exports.STOCK_CONSUMABLE_STATE_DDL = STOCK_CONSUMABLE_STATE_DDL;
module.exports.STOCK_CONSUMABLE_MIRROR_DDL = STOCK_CONSUMABLE_MIRROR_DDL;

// Historical service compensation only. Never import sale state or client fields.
const PAYROLL_ABONEMENT_DDL = `
CREATE TABLE IF NOT EXISTS payroll_abonement_checks (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  record_id BIGINT NOT NULL,
  document_id BIGINT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('complete', 'failed', 'unsupported')),
  service_ids BIGINT[] NOT NULL DEFAULT '{}',
  attempted_at TIMESTAMPTZ NOT NULL,
  checked_at TIMESTAMPTZ,
  revision BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (salon_id, record_id, document_id)
);
CREATE TABLE IF NOT EXISTS payroll_abonement_usage (
  salon_id INTEGER NOT NULL,
  yclients_txn_id BIGINT NOT NULL,
  record_id BIGINT NOT NULL,
  document_id BIGINT NOT NULL,
  sale_item_id BIGINT NOT NULL,
  service_id BIGINT NOT NULL,
  status_id INTEGER NOT NULL CHECK (status_id = 1),
  amount NUMERIC(16,2) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (salon_id, yclients_txn_id),
  FOREIGN KEY (salon_id, record_id, document_id)
    REFERENCES payroll_abonement_checks (salon_id, record_id, document_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS payroll_abonement_usage_check_idx
  ON payroll_abonement_usage (salon_id, record_id, document_id);
`;
module.exports.PAYROLL_ABONEMENT_DDL = PAYROLL_ABONEMENT_DDL;

// Messenger connection monitoring: no backfill; sending remains opt-in.
const MESSENGER_HEALTH_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS messenger_accounts_salon_id_id_uq ON messenger_accounts(salon_id,id);
CREATE TABLE IF NOT EXISTS messenger_health_settings (
  salon_id integer PRIMARY KEY REFERENCES salons(id),
  enabled boolean NOT NULL DEFAULT false,
  channels text[] NOT NULL DEFAULT ARRAY['tdlib','whatsapp','max'],
  sender_account_id integer,
  group_id text, topic_id integer,
  backup_enabled boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1,
  destination_version bigint NOT NULL DEFAULT 1,
  verified_at timestamptz, test_delivered_at timestamptz, backup_test_delivered_at timestamptz,
  lease_token uuid, lease_until timestamptz, next_check_at timestamptz, heartbeat_at timestamptz,
  manual_check_at timestamptz, manual_test_at timestamptz,
  FOREIGN KEY(salon_id,sender_account_id) REFERENCES messenger_accounts(salon_id,id)
);
CREATE TABLE IF NOT EXISTS messenger_health_states (
  salon_id integer NOT NULL REFERENCES messenger_health_settings(salon_id),
  channel text NOT NULL, account_id integer, provider text,
  status text, reason_code text, source text, auth_state text, connection_state text,
  checked_at timestamptz, last_success_at timestamptz,
  sample_at timestamptz, sample_account_id integer, sample_provider text, first_failure_at timestamptz, failures integer NOT NULL DEFAULT 0, successes integer NOT NULL DEFAULT 0,
  paused_until timestamptz, PRIMARY KEY(salon_id,channel)
);
CREATE TABLE IF NOT EXISTS messenger_health_incidents (
  id bigserial, salon_id integer NOT NULL REFERENCES messenger_health_settings(salon_id),
  channel text NOT NULL, reason_code text NOT NULL, affected_channels text[] NOT NULL DEFAULT '{}',
  opened_at timestamptz NOT NULL, closed_at timestamptz, next_reminder_at timestamptz,
  reminder_number integer NOT NULL DEFAULT 0, PRIMARY KEY(salon_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS messenger_health_open_uq ON messenger_health_incidents(salon_id,channel) WHERE closed_at IS NULL;
CREATE TABLE IF NOT EXISTS messenger_health_outbox (
  id bigserial, salon_id integer NOT NULL REFERENCES messenger_health_settings(salon_id),
  incident_id bigint, kind text NOT NULL, reminder_number integer NOT NULL DEFAULT 0,
  destination_version bigint NOT NULL, sender_account_id integer NOT NULL, group_id text NOT NULL, topic_id integer,
  route text NOT NULL DEFAULT 'mila', status text NOT NULL DEFAULT 'pending', reason_code text,
  attempts integer NOT NULL DEFAULT 0, poll_count integer NOT NULL DEFAULT 0, delivery_id text,
  lease_token uuid, lease_until timestamptz, due_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(salon_id,id), FOREIGN KEY(salon_id,incident_id) REFERENCES messenger_health_incidents(salon_id,id),
  FOREIGN KEY(salon_id,sender_account_id) REFERENCES messenger_accounts(salon_id,id),
  UNIQUE(salon_id,incident_id,kind,reminder_number,destination_version)
);
CREATE INDEX IF NOT EXISTS messenger_health_due_idx ON messenger_health_outbox(salon_id,due_at,id) WHERE status IN ('pending','accepted','sending');
CREATE TABLE IF NOT EXISTS messenger_health_pause_audit (
  id bigserial, salon_id integer NOT NULL REFERENCES messenger_health_settings(salon_id),
  channel text NOT NULL, actor_id integer NOT NULL, paused_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(salon_id,id)
);`;
module.exports.MESSENGER_HEALTH_DDL = MESSENGER_HEALTH_DDL;

const FINANCE_SETTINGS_DDL = `
CREATE TABLE IF NOT EXISTS finance_fiscal_commands (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL, command_id UUID NOT NULL, action TEXT NOT NULL,
  request_hash CHAR(64) NOT NULL, device_hash CHAR(64) NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('submitting','unknown','completed','failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(salon_id,command_id),
  FOREIGN KEY(salon_id,user_id) REFERENCES users(salon_id,id)
);
ALTER TABLE finance_fiscal_commands ADD COLUMN IF NOT EXISTS document_id BIGINT;
ALTER TABLE finance_fiscal_commands ADD COLUMN IF NOT EXISTS reviewed_by INTEGER;
ALTER TABLE finance_fiscal_commands ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE finance_fiscal_commands ADD COLUMN IF NOT EXISTS review_reference VARCHAR(120);
CREATE UNIQUE INDEX IF NOT EXISTS finance_fiscal_document ON finance_fiscal_commands(salon_id,action,document_id) WHERE document_id IS NOT NULL AND state<>'failed';
CREATE UNIQUE INDEX IF NOT EXISTS finance_fiscal_pending ON finance_fiscal_commands(salon_id,device_hash)
 WHERE state IN ('submitting','unknown');
CREATE TABLE IF NOT EXISTS finance_user_permissions (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL, policy JSONB NOT NULL,
  PRIMARY KEY(salon_id,user_id),
  FOREIGN KEY(salon_id,user_id) REFERENCES users(salon_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS finance_receipt_settings (
  salon_id INTEGER PRIMARY KEY REFERENCES salons(id) ON DELETE CASCADE,
  settings JSONB NOT NULL
);`;
module.exports.FINANCE_SETTINGS_DDL = FINANCE_SETTINGS_DDL;

// Effective financial access stays in finance_user_permissions. No backfill is required.
const STAFF_PERMISSIONS_DDL = `
CREATE TABLE IF NOT EXISTS staff_permission_templates (
  id SERIAL,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  policy JSONB NOT NULL,
  PRIMARY KEY(salon_id,id),
  UNIQUE(salon_id,name)
);
CREATE TABLE IF NOT EXISTS staff_permission_assignments (
  salon_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  baseline JSONB,
  source JSONB,
  PRIMARY KEY(salon_id,user_id),
  FOREIGN KEY(salon_id,user_id) REFERENCES users(salon_id,id) ON DELETE CASCADE
);
ALTER TABLE staff_permission_assignments ADD COLUMN IF NOT EXISTS appointment_actions TEXT[];
ALTER TABLE staff_permission_assignments ADD COLUMN IF NOT EXISTS abonement_actions TEXT[];
ALTER TABLE staff_permission_assignments ADD COLUMN IF NOT EXISTS certificate_actions TEXT[];
ALTER TABLE staff_permission_assignments ADD COLUMN IF NOT EXISTS journal_policy JSONB;
CREATE OR REPLACE FUNCTION bump_staff_permission_role_version() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  INSERT INTO staff_permission_assignments(salon_id,user_id,version)
  VALUES(NEW.salon_id,NEW.id,1)
  ON CONFLICT(salon_id,user_id) DO UPDATE SET version=staff_permission_assignments.version+1;
  RETURN NEW;
END; $fn$;
DO $ddl$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='users'::regclass
                AND tgname='staff_permission_role_changed') THEN
    CREATE TRIGGER staff_permission_role_changed AFTER UPDATE OF role,is_active ON users
    FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.is_active IS DISTINCT FROM NEW.is_active)
    EXECUTE FUNCTION bump_staff_permission_role_version();
  END IF;
END; $ddl$;
CREATE TABLE IF NOT EXISTS staff_permission_audit (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  id BIGSERIAL,
  actor_id INTEGER NOT NULL,
  subject_type TEXT NOT NULL CHECK(subject_type IN ('user','template')),
  subject_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  version INTEGER NOT NULL,
  changed_keys TEXT[] NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(salon_id,id)
);`;
module.exports.STAFF_PERMISSIONS_DDL = STAFF_PERMISSIONS_DDL;

const FINANCE_EXCHANGE_DDL = `
CREATE TABLE IF NOT EXISTS finance_exchange_files (
  id BIGSERIAL PRIMARY KEY,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  FOREIGN KEY (salon_id,user_id) REFERENCES users(salon_id,id),
  direction TEXT NOT NULL CHECK (direction IN ('import', 'export')),
  kind TEXT NOT NULL DEFAULT 'operations' CHECK (kind IN ('operations', 'template')),
  filename TEXT NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 200),
  mime_type TEXT NOT NULL CHECK (char_length(mime_type) BETWEEN 1 AND 150),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 CHAR(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL CHECK (status IN ('previewed', 'committed', 'exported', 'failed', 'expired')),
  idempotency_key UUID,
  request_hash CHAR(64) CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$'),
  filters JSONB NOT NULL DEFAULT '{}'::jsonb,
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  ok_count INTEGER NOT NULL DEFAULT 0 CHECK (ok_count >= 0),
  duplicate_count INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  preview_rows JSONB,
  result JSONB,
  content BYTEA,
  error_message TEXT CHECK (error_message IS NULL OR char_length(error_message) <= 2000),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  committed_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  CHECK (direction <> 'import' OR status NOT IN ('previewed', 'committed') OR expires_at IS NOT NULL),
  CHECK (jsonb_typeof(preview_rows) IS NULL OR jsonb_typeof(preview_rows) = 'array'),
  UNIQUE (id, salon_id)
);

ALTER TABLE finance_exchange_files ADD COLUMN IF NOT EXISTS email_state TEXT;
CREATE INDEX IF NOT EXISTS finance_exchange_files_author_idx
  ON finance_exchange_files (salon_id, user_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS finance_exchange_files_preview_expiry_idx
  ON finance_exchange_files (expires_at)
  WHERE status = 'previewed';

CREATE TABLE IF NOT EXISTS finance_exchange_imports (
  id BIGSERIAL PRIMARY KEY,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  FOREIGN KEY (salon_id,user_id) REFERENCES users(salon_id,id),
  file_id BIGINT NOT NULL,
  idempotency_key UUID NOT NULL,
  request_hash CHAR(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  created_count INTEGER NOT NULL CHECK (created_count >= 0),
  skipped_count INTEGER NOT NULL CHECK (skipped_count >= 0),
  result JSONB NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (salon_id, idempotency_key),
  UNIQUE (file_id),
  UNIQUE (id, salon_id),
  FOREIGN KEY (file_id, salon_id)
    REFERENCES finance_exchange_files (id, salon_id)
);

CREATE INDEX IF NOT EXISTS finance_exchange_imports_author_idx
  ON finance_exchange_imports (salon_id, user_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS finance_exchange_rows (
  id BIGSERIAL PRIMARY KEY,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  import_id BIGINT NOT NULL,
  file_id BIGINT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 2),
  external_key TEXT CHECK (external_key IS NULL OR char_length(external_key) BETWEEN 1 AND 200),
  row_hash CHAR(64) NOT NULL CHECK (row_hash ~ '^[0-9a-f]{64}$'),
  manual_document_id BIGINT NOT NULL,
  operation_id BIGINT NOT NULL,
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  occurred_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (import_id, row_number),
  UNIQUE (salon_id, row_hash),
  FOREIGN KEY (import_id, salon_id)
    REFERENCES finance_exchange_imports (id, salon_id),
  FOREIGN KEY (file_id, salon_id)
    REFERENCES finance_exchange_files (id, salon_id)
);

CREATE INDEX IF NOT EXISTS finance_exchange_rows_external_key_idx
  ON finance_exchange_rows (salon_id, external_key)
  WHERE external_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS finance_exchange_rows_operation_idx
  ON finance_exchange_rows (salon_id, operation_id);

CREATE INDEX IF NOT EXISTS finance_exchange_rows_document_idx
  ON finance_exchange_rows (salon_id, manual_document_id);
`;
module.exports.FINANCE_EXCHANGE_DDL = FINANCE_EXCHANGE_DDL;

// Unedited rows keep NULL. Keep each locally edited value and the upstream
// value separately, including when a later import refreshes the source field.
const LOCAL_CLIENT_PROFILE_DDL = `
  ALTER TABLE clients ADD COLUMN IF NOT EXISTS local_profile jsonb;
  CREATE OR REPLACE FUNCTION loyalpro_keep_local_profile() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE field text; incoming text;
  BEGIN
    FOREACH field IN ARRAY ARRAY['name','phone'] LOOP
      IF NEW.local_profile ? field THEN
        incoming := to_jsonb(NEW)->>field;
        IF NEW.local_profile->field IS NOT DISTINCT FROM OLD.local_profile->field
           AND incoming IS DISTINCT FROM (to_jsonb(OLD)->>field) THEN
          NEW.local_profile := jsonb_set(NEW.local_profile,ARRAY[field,'source'],COALESCE(to_jsonb(incoming),'null'::jsonb));
        END IF;
        IF field='name' THEN NEW.name := NEW.local_profile#>>'{name,value}';
        ELSE NEW.phone := NEW.local_profile#>>'{phone,value}';
        END IF;
      END IF;
    END LOOP;
    RETURN NEW;
  END $$;
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='clients'::regclass AND tgname='keep_local_client_profile') THEN
      CREATE TRIGGER keep_local_client_profile BEFORE UPDATE OF name,phone,local_profile ON clients
      FOR EACH ROW WHEN (NEW.local_profile IS NOT NULL) EXECUTE FUNCTION loyalpro_keep_local_profile();
    END IF;
  END $$;`;
module.exports.LOCAL_CLIENT_PROFILE_DDL = LOCAL_CLIENT_PROFILE_DDL;

const ABONEMENTS_DDL = `
CREATE TABLE IF NOT EXISTS abonement_groups (
 salon_id INTEGER NOT NULL REFERENCES salons(id), id SERIAL, title TEXT NOT NULL,
 archived BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY(salon_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS abonement_group_name ON abonement_groups(salon_id,lower(title)) WHERE NOT archived;
CREATE TABLE IF NOT EXISTS abonement_types (
 salon_id INTEGER NOT NULL REFERENCES salons(id), id SERIAL, group_id INTEGER,
 definition JSONB NOT NULL, archived BOOLEAN NOT NULL DEFAULT FALSE,
 PRIMARY KEY(salon_id,id), FOREIGN KEY(salon_id,group_id) REFERENCES abonement_groups(salon_id,id)
);
CREATE TABLE IF NOT EXISTS abonement_passes (
 salon_id INTEGER NOT NULL REFERENCES salons(id), id SERIAL, client_id INTEGER NOT NULL,
 type_id INTEGER, number TEXT NOT NULL, state JSONB NOT NULL,
 external_id TEXT, source_hash TEXT, PRIMARY KEY(salon_id,id),
 UNIQUE(salon_id,number), UNIQUE(salon_id,external_id),
 CHECK ((external_id IS NULL) = (source_hash IS NULL)),
 FOREIGN KEY(salon_id,type_id) REFERENCES abonement_types(salon_id,id),
 FOREIGN KEY(salon_id,client_id) REFERENCES clients(salon_id,id)
);
CREATE INDEX IF NOT EXISTS abonement_client ON abonement_passes(salon_id,client_id,id);
CREATE TABLE IF NOT EXISTS abonement_events (
 salon_id INTEGER NOT NULL, id BIGSERIAL, pass_id INTEGER NOT NULL,
 actor_id INTEGER, occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 request_id UUID, external_id TEXT, payload JSONB NOT NULL,
 PRIMARY KEY(salon_id,id), FOREIGN KEY(salon_id,pass_id) REFERENCES abonement_passes(salon_id,id),
 UNIQUE(salon_id,request_id), UNIQUE(salon_id,pass_id,external_id)
);
CREATE INDEX IF NOT EXISTS abonement_history ON abonement_events(salon_id,pass_id,occurred_at DESC,id DESC);
`;
module.exports.ABONEMENTS_DDL = ABONEMENTS_DDL;

const STOCK_SALE_ABONEMENTS_DDL = `
CREATE TABLE IF NOT EXISTS stock_sale_abonements (
 salon_id INTEGER NOT NULL, document_id BIGINT NOT NULL, line_no INTEGER NOT NULL CHECK(line_no>0),
 type_id INTEGER NOT NULL, type_snapshot JSONB NOT NULL, cost NUMERIC(14,2) NOT NULL CHECK(cost>=0),
 pass_id INTEGER, PRIMARY KEY(salon_id,document_id,line_no), UNIQUE(salon_id,pass_id),
 FOREIGN KEY(document_id,salon_id) REFERENCES stock_documents(id,salon_id),
 FOREIGN KEY(salon_id,type_id) REFERENCES abonement_types(salon_id,id),
 FOREIGN KEY(salon_id,pass_id) REFERENCES abonement_passes(salon_id,id)
);
ALTER TABLE stock_sale_abonements ADD COLUMN IF NOT EXISTS reserved_number TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS stock_sale_reserved_number
  ON stock_sale_abonements(salon_id,reserved_number) WHERE reserved_number IS NOT NULL;
`;
module.exports.STOCK_SALE_ABONEMENTS_DDL = STOCK_SALE_ABONEMENTS_DDL;

const ABONEMENT_VISIT_DDL = `
CREATE TABLE IF NOT EXISTS abonement_visit_uses (
 salon_id INTEGER NOT NULL, record_id BIGINT NOT NULL CHECK(record_id<>0),
 service_id INTEGER NOT NULL, pass_id INTEGER NOT NULL, event_id BIGINT NOT NULL,
 outbox_id BIGINT NOT NULL, visit_at TIMESTAMPTZ NOT NULL, staff_yc_id BIGINT,
 quantity INTEGER NOT NULL CHECK(quantity>0),
 amount NUMERIC(14,2) NOT NULL CHECK(amount>0), op_date DATE NOT NULL,
 PRIMARY KEY(salon_id,record_id,service_id), UNIQUE(salon_id,event_id),
 FOREIGN KEY(salon_id,pass_id) REFERENCES abonement_passes(salon_id,id),
 FOREIGN KEY(salon_id,event_id) REFERENCES abonement_events(salon_id,id)
);
CREATE INDEX IF NOT EXISTS abonement_uses_date ON abonement_visit_uses(salon_id,op_date);
CREATE INDEX IF NOT EXISTS abonement_uses_visit ON abonement_visit_uses(salon_id,visit_at);
`;
module.exports.ABONEMENT_VISIT_DDL = ABONEMENT_VISIT_DDL;

const CERTIFICATES_DDL = `
CREATE TABLE IF NOT EXISTS gift_certificate_types (
  salon_id INTEGER NOT NULL REFERENCES salons(id),
  id SERIAL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  nominal INTEGER NOT NULL CHECK (nominal BETWEEN 1 AND 10000000),
  price INTEGER NOT NULL CHECK (price BETWEEN 1 AND 10000000),
  valid_days INTEGER CHECK (valid_days BETWEEN 1 AND 3650),
  single_use BOOLEAN NOT NULL,
  theme TEXT NOT NULL CHECK (theme IN ('rose', 'forest', 'night')),
  description TEXT NOT NULL CHECK (char_length(description) <= 2000),
  PRIMARY KEY (salon_id, id)
);

CREATE TABLE IF NOT EXISTS gift_certificates (
  salon_id INTEGER NOT NULL,
  id SERIAL,
  type_id INTEGER NOT NULL,
  type_snapshot JSONB NOT NULL,
  code TEXT NOT NULL CHECK (code ~ '^[A-Z0-9]{6,32}$'),
  balance INTEGER NOT NULL CHECK (balance BETWEEN 0 AND 10000000),
  method TEXT NOT NULL CHECK (method IN ('cash', 'card')),
  sold_at TIMESTAMPTZ NOT NULL,
  expires_on DATE,
  PRIMARY KEY (salon_id, id),
  UNIQUE (salon_id, code),
  FOREIGN KEY (salon_id, type_id) REFERENCES gift_certificate_types(salon_id, id)
);

CREATE TABLE IF NOT EXISTS gift_certificate_events (
  salon_id INTEGER NOT NULL,
  id BIGSERIAL,
  certificate_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sale', 'redeem')),
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 10000000),
  forfeited INTEGER NOT NULL DEFAULT 0 CHECK (forfeited BETWEEN 0 AND 10000000),
  request_id UUID NOT NULL,
  request_payload JSONB NOT NULL,
  result_item JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (salon_id, id),
  UNIQUE (salon_id, request_id),
  FOREIGN KEY (salon_id, certificate_id) REFERENCES gift_certificates(salon_id, id)
);

CREATE INDEX IF NOT EXISTS gift_certificate_history
  ON gift_certificate_events (salon_id, certificate_id, id);

CREATE TABLE IF NOT EXISTS gift_certificate_batches (
  salon_id INTEGER NOT NULL,
  request_id UUID NOT NULL,
  type_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  inserted INTEGER NOT NULL CHECK (inserted BETWEEN 1 AND 500),
  available INTEGER NOT NULL CHECK (available >= inserted),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (salon_id,request_id),
  UNIQUE (salon_id,request_id,type_id),
  FOREIGN KEY (salon_id,type_id) REFERENCES gift_certificate_types(salon_id,id)
);
CREATE TABLE IF NOT EXISTS gift_certificate_numbers (
  salon_id INTEGER NOT NULL,
  request_id UUID NOT NULL,
  type_id INTEGER NOT NULL,
  code_hash TEXT NOT NULL,
  certificate_id INTEGER,
  PRIMARY KEY (salon_id,code_hash),
  FOREIGN KEY (salon_id,request_id,type_id) REFERENCES gift_certificate_batches(salon_id,request_id,type_id),
  FOREIGN KEY (salon_id,certificate_id) REFERENCES gift_certificates(salon_id,id)
);
CREATE INDEX IF NOT EXISTS gift_numbers_available ON gift_certificate_numbers(salon_id,type_id) WHERE certificate_id IS NULL;
ALTER TABLE gift_certificate_types
  ADD COLUMN IF NOT EXISTS service_ids BIGINT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS preprinted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS valid_months INTEGER,
  ADD COLUMN IF NOT EXISTS fixed_expiry DATE,
  ADD COLUMN IF NOT EXISTS min_nominal INTEGER,
  ADD COLUMN IF NOT EXISTS max_nominal INTEGER;
ALTER TABLE gift_certificates
  ADD COLUMN IF NOT EXISTS buyer_client_id INTEGER,
  ADD COLUMN IF NOT EXISTS owner_client_id INTEGER,
  ADD COLUMN IF NOT EXISTS staff_yc_id BIGINT,
  ADD COLUMN IF NOT EXISTS storage_id BIGINT;
ALTER TABLE stock_documents ADD COLUMN IF NOT EXISTS gift_certificate_id INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS gift_sale_document ON stock_documents(salon_id,gift_certificate_id)
  WHERE gift_certificate_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gift_certificate_owner ON gift_certificates(salon_id,owner_client_id,id)
  WHERE owner_client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gift_certificate_buyer ON gift_certificates(salon_id,buyer_client_id,id)
  WHERE buyer_client_id IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='gift_certificates'::regclass
    AND conname='gift_certificate_buyer_fk') THEN
    ALTER TABLE gift_certificates
      ADD CONSTRAINT gift_certificate_buyer_fk FOREIGN KEY(salon_id,buyer_client_id) REFERENCES clients(salon_id,id),
      ADD CONSTRAINT gift_certificate_owner_fk FOREIGN KEY(salon_id,owner_client_id) REFERENCES clients(salon_id,id),
      ADD CONSTRAINT gift_certificate_storage_fk FOREIGN KEY(storage_id,salon_id) REFERENCES stock_storages(id,salon_id);
    ALTER TABLE stock_documents ADD CONSTRAINT gift_sale_certificate_fk
      FOREIGN KEY(salon_id,gift_certificate_id) REFERENCES gift_certificates(salon_id,id) NOT VALID;
    ALTER TABLE gift_certificate_types ADD CONSTRAINT gift_terms_check CHECK (
      char_length(category)<=80 AND num_nonnulls(valid_days,valid_months,fixed_expiry)<=1
      AND (valid_months IS NULL OR valid_months BETWEEN 1 AND 120)
      AND ((min_nominal IS NULL AND max_nominal IS NULL) OR
        (min_nominal IS NOT NULL AND max_nominal IS NOT NULL AND min_nominal BETWEEN 1 AND max_nominal AND max_nominal<=10000000))
    );
  END IF;
END $$;

ALTER TABLE gift_certificate_types ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE gift_certificate_types ADD COLUMN IF NOT EXISTS allow_edits BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE gift_certificates ADD COLUMN IF NOT EXISTS refunded BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE gift_certificate_events ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE gift_certificate_events ADD COLUMN IF NOT EXISTS source_event_id BIGINT;
ALTER TABLE gift_certificate_events ADD COLUMN IF NOT EXISTS before_value TEXT;
ALTER TABLE gift_certificate_events ADD COLUMN IF NOT EXISTS after_value TEXT;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'gift_certificate_events'::regclass
       AND conname = 'gift_certificate_event_details_check'
  ) THEN
    ALTER TABLE gift_certificate_events
      DROP CONSTRAINT IF EXISTS gift_certificate_events_kind_check,
      DROP CONSTRAINT IF EXISTS gift_certificate_events_amount_check,
      ADD CONSTRAINT gift_certificate_event_details_check CHECK (
        kind IN ('sale', 'redeem', 'undo', 'refund', 'adjust', 'expiry')
        AND amount BETWEEN (CASE WHEN kind IN ('adjust', 'expiry') THEN 0 ELSE 1 END) AND 10000000
        AND (source_event_id IS NOT NULL) = (kind = 'undo')
        AND CASE WHEN kind IN ('undo', 'refund', 'adjust', 'expiry')
          THEN reason IS NOT NULL AND char_length(reason) BETWEEN 1 AND 300
          ELSE reason IS NULL END
      ),
      ADD CONSTRAINT gift_certificate_event_source_fk
        FOREIGN KEY (salon_id, source_event_id) REFERENCES gift_certificate_events(salon_id, id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS gift_certificate_undo_source
  ON gift_certificate_events (salon_id, source_event_id) WHERE source_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS gift_certificate_code_access (
  salon_id INTEGER NOT NULL,
  id BIGSERIAL,
  certificate_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sale', 'reveal')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (salon_id, id),
  FOREIGN KEY (salon_id, certificate_id) REFERENCES gift_certificates(salon_id, id)
);

ALTER TABLE finance_operations ADD COLUMN IF NOT EXISTS gift_certificate_id BIGINT;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'finance_operations'::regclass
       AND conname = 'finance_operations_gift_certificate_fk'
  ) THEN
    ALTER TABLE finance_operations
      ADD CONSTRAINT finance_operations_gift_certificate_fk
      FOREIGN KEY (salon_id, gift_certificate_id) REFERENCES gift_certificates(salon_id, id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS finance_operations_gift_certificate_unique
  ON finance_operations (salon_id, gift_certificate_id) WHERE gift_certificate_id IS NOT NULL;
`;
module.exports.CERTIFICATES_DDL = CERTIFICATES_DDL;

const CERTIFICATE_VISIT_DDL = require('./services/certificate-visit-ddl') + `
ALTER TABLE gift_certificate_visit_uses ADD COLUMN IF NOT EXISTS client_id INTEGER;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='gift_certificate_visit_uses'::regclass
                 AND conname='gift_certificate_visit_client_fk') THEN
    ALTER TABLE gift_certificate_visit_uses ADD CONSTRAINT gift_certificate_visit_client_fk
      FOREIGN KEY (salon_id, client_id) REFERENCES clients(salon_id, id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS gift_certificate_visit_holder
  ON gift_certificate_visit_uses (salon_id, certificate_id, event_id DESC)
  WHERE undo_event_id IS NULL AND client_id IS NOT NULL;
`;
module.exports.CERTIFICATE_VISIT_DDL = CERTIFICATE_VISIT_DDL;

const NOTIFICATION_SOURCE_DDL = `
ALTER TABLE notification_record_state ADD COLUMN IF NOT EXISTS source_seeded BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE notification_settings
  ADD COLUMN IF NOT EXISTS event_source TEXT NOT NULL DEFAULT 'loyalpro' CHECK(event_source IN ('yclients','loyalpro')),
  ADD COLUMN IF NOT EXISTS source_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE notification_settings ALTER COLUMN event_source SET DEFAULT 'loyalpro';
ALTER TABLE notification_jobs
  ADD COLUMN IF NOT EXISTS event_source TEXT NOT NULL DEFAULT 'yclients',
  ADD COLUMN IF NOT EXISTS source_version INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS notification_local_events (
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  outbox_id BIGINT NOT NULL, record_id BIGINT NOT NULL, source_version INTEGER NOT NULL, snapshot JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), processed_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0, retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(salon_id,outbox_id)
);
CREATE INDEX IF NOT EXISTS notification_local_due ON notification_local_events(salon_id,record_id,outbox_id)
  WHERE processed_at IS NULL;
CREATE TABLE IF NOT EXISTS notification_source_history (
  id BIGSERIAL PRIMARY KEY, salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL, previous_source TEXT NOT NULL, event_source TEXT NOT NULL,
  source_version INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  summary JSONB NOT NULL DEFAULT '{}'::jsonb, UNIQUE(salon_id,source_version)
);`;
module.exports.NOTIFICATION_SOURCE_DDL = NOTIFICATION_SOURCE_DDL;

const VISIT_ARCHIVE_DDL = `CREATE TABLE IF NOT EXISTS visit_archive (
  salon_id INTEGER NOT NULL REFERENCES salons(id), company_id BIGINT NOT NULL,
  yclients_record_id BIGINT NOT NULL, yclients_client_id BIGINT, visit_at TIMESTAMPTZ NOT NULL,
  entry JSONB NOT NULL, published BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(salon_id,company_id,yclients_record_id)
);
CREATE INDEX IF NOT EXISTS visit_archive_client_history
  ON visit_archive(salon_id,company_id,yclients_client_id,visit_at DESC,yclients_record_id DESC) WHERE published`;
module.exports.VISIT_ARCHIVE_DDL = VISIT_ARCHIVE_DDL;

const STOCK_GOOD_FIELDS_DDL = `ALTER TABLE yclients_goods_catalog
  ADD COLUMN IF NOT EXISTS receipt_title VARCHAR(128),
  ADD COLUMN IF NOT EXISTS net_weight NUMERIC(14,3),
  ADD COLUMN IF NOT EXISTS gross_weight NUMERIC(14,3)`;
module.exports.STOCK_GOOD_FIELDS_DDL = STOCK_GOOD_FIELDS_DDL;

const STOCK_LOCAL_CATEGORIES_DDL = `
CREATE TABLE IF NOT EXISTS stock_local_categories (
  id BIGSERIAL PRIMARY KEY,
  salon_id INTEGER NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  path VARCHAR(200) NOT NULL,
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (salon_id, path)
);
CREATE OR REPLACE FUNCTION stock_check_local_category() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE category RECORD;
BEGIN
  IF NEW.source='loyalpro' AND NEW.stock_active AND NEW.local_category IS NOT NULL THEN
    FOR category IN SELECT archived FROM stock_local_categories WHERE salon_id=NEW.salon_id
      AND (path=NEW.local_category OR starts_with(NEW.local_category,path || ' › ')) ORDER BY path FOR SHARE
    LOOP
      IF category.archived THEN
        RAISE EXCEPTION 'category archived' USING ERRCODE='23514', CONSTRAINT='stock_category_active';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='yclients_goods_catalog'::regclass
                 AND tgname='stock_local_category_check') THEN
    CREATE TRIGGER stock_local_category_check BEFORE INSERT OR UPDATE OF stock_active, local_category
      ON yclients_goods_catalog FOR EACH ROW EXECUTE FUNCTION stock_check_local_category();
  END IF;
END $$;`;
module.exports.STOCK_LOCAL_CATEGORIES_DDL = STOCK_LOCAL_CATEGORIES_DDL;

const HOME_CARE_JOURNAL_DDL = `
ALTER TABLE home_care_prescriptions ADD COLUMN IF NOT EXISTS journal_create_id BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS journal_outbox_salon_id_id ON journal_outbox(salon_id,id);
CREATE INDEX IF NOT EXISTS hcp_journal_create ON home_care_prescriptions(salon_id,journal_create_id)
  WHERE journal_create_id IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='home_care_prescriptions'::regclass
                 AND conname='hcp_journal_create_fk') THEN
    ALTER TABLE home_care_prescriptions ADD CONSTRAINT hcp_journal_create_fk
      FOREIGN KEY(salon_id,journal_create_id) REFERENCES journal_outbox(salon_id,id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='home_care_prescriptions'::regclass
                 AND conname='hcp_one_visit') THEN
    ALTER TABLE home_care_prescriptions ADD CONSTRAINT hcp_one_visit
      CHECK (journal_create_id IS NULL OR record_id IS NULL);
  END IF;
END $$;`;
module.exports.HOME_CARE_JOURNAL_DDL = HOME_CARE_JOURNAL_DDL;

const LOCAL_CARD_DDL = 'ALTER TABLE clients ADD COLUMN IF NOT EXISTS local_card_at TIMESTAMPTZ';
module.exports.LOCAL_CARD_DDL = LOCAL_CARD_DDL;
