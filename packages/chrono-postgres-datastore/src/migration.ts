import type { PoolClient } from 'pg';

const CREATE_STATUS_TYPE_SQL = `
DO $$
BEGIN
  CREATE TYPE chrono_task_status AS ENUM ('PENDING', 'CLAIMED', 'COMPLETED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN
  NULL;
END
$$;
`;

/**
 * SQL to create the chrono_tasks table and indexes.
 * Can be used directly in a migration or executed via migrateUp().
 */
export const MIGRATION_UP_SQL: string = `${CREATE_STATUS_TYPE_SQL}
CREATE TABLE IF NOT EXISTS chrono_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind varchar(255) NOT NULL,
  status chrono_task_status NOT NULL DEFAULT 'PENDING',
  data jsonb NOT NULL,
  priority integer DEFAULT 0,
  idempotency_key varchar(255),
  original_schedule_date timestamptz NOT NULL,
  scheduled_at timestamptz NOT NULL,
  claimed_at timestamptz,
  completed_at timestamptz,
  last_executed_at timestamptz,
  retry_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chrono_tasks_claim
  ON chrono_tasks (kind, status, priority DESC, scheduled_at ASC, claimed_at);

CREATE INDEX IF NOT EXISTS idx_chrono_tasks_cleanup
  ON chrono_tasks (status, completed_at, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chrono_tasks_idempotency
  ON chrono_tasks (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
`;

/**
 * One-time upgrade for tables created by pre-enum alpha releases.
 * Run in a migration transaction. Invalid legacy statuses cause the upgrade to fail.
 */
export const MIGRATION_STATUS_ENUM_SQL: string = `${CREATE_STATUS_TYPE_SQL}
ALTER TABLE chrono_tasks
  ALTER COLUMN status DROP DEFAULT,
  ALTER COLUMN status TYPE chrono_task_status USING status::text::chrono_task_status,
  ALTER COLUMN status SET DEFAULT 'PENDING';
`;

/**
 * SQL to drop the chrono_tasks table and indexes.
 * Can be used directly in a migration or executed via migrateDown().
 */
export const MIGRATION_DOWN_SQL = `
DROP INDEX IF EXISTS idx_chrono_tasks_idempotency;
DROP INDEX IF EXISTS idx_chrono_tasks_cleanup;
DROP INDEX IF EXISTS idx_chrono_tasks_claim;
DROP TABLE IF EXISTS chrono_tasks;
DROP TYPE IF EXISTS chrono_task_status;
`;

/**
 * Executes the up migration to create the chrono_tasks table.
 * @param client - A pg PoolClient (can be within a transaction)
 */
export async function migrateUp(client: PoolClient): Promise<void> {
  await client.query(MIGRATION_UP_SQL);
}

/**
 * Executes the down migration to drop the chrono_tasks table.
 * @param client - A pg PoolClient (can be within a transaction)
 */
export async function migrateDown(client: PoolClient): Promise<void> {
  await client.query(MIGRATION_DOWN_SQL);
}
