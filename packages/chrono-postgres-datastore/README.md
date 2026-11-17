# @neofinancial/chrono-postgres-datastore

> **Warning** This project is pre-alpha and not ready for production use.

PostgreSQL datastore for [@neofinancial/chrono](https://www.npmjs.com/package/@neofinancial/chrono).

## Requirements

- Node.js 20.18.3 or newer
- PostgreSQL 13 or newer
- `@neofinancial/chrono` 0.5.0 or newer

## Installation

```sh
npm install @neofinancial/chrono @neofinancial/chrono-postgres-datastore
```

## Setup

Apply the exported migration SQL with your normal migration system, then initialize the datastore with a
`pg` pool:

```typescript
import { Chrono } from "@neofinancial/chrono";
import {
  ChronoPostgresDatastore,
  MIGRATION_UP_SQL,
  type PostgresDatastoreOptions,
} from "@neofinancial/chrono-postgres-datastore";
import { Pool } from "pg";

type TaskMapping = {
  "send-email": { to: string };
};

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(MIGRATION_UP_SQL); // Prefer running this through your migration system.

const datastore = new ChronoPostgresDatastore<TaskMapping>();
await datastore.initialize(pool);

const chrono = new Chrono<TaskMapping, PostgresDatastoreOptions>(datastore);
```

`MIGRATION_UP_SQL`, `MIGRATION_DOWN_SQL`, `migrateUp`, and `migrateDown` are exported. Applications own
migration execution and pool shutdown.

## Configuration

| Option | Default | Purpose |
| --- | ---: | --- |
| `completedDocumentTTLSeconds` | `2592000` | Retention period for completed tasks |
| `cleanupIntervalSeconds` | `60` | Minimum interval between opportunistic cleanup runs |
| `cleanupBatchSize` | `100` | Rows deleted per cleanup statement; each run drains all available batches |
| `initializationTimeoutMs` | `10000` | Maximum wait for `initialize()` |
| `onCleanupError` | none | Receives background cleanup failures |

Cleanup is triggered by `claim()`, runs asynchronously, and uses `FOR UPDATE SKIP LOCKED` so multiple
instances can clean without selecting the same rows. Monitor cleanup errors and retained row counts.

## Transactions and idempotency

Pass a checked-out `PoolClient` when scheduling inside an existing transaction:

```typescript
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await chrono.scheduleTask({
    kind: "send-email",
    when: new Date(),
    data: { to: "person@example.com" },
    idempotencyKey: "welcome-person",
    datastoreOptions: { client },
  });
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
}
```

Idempotency keys are unique across all task kinds. Scheduling the same key returns the original task and
does not abort a caller-owned transaction.

## Verification

Integration tests require `DATABASE_URL`. CI treats a missing URL as an error. The repository load tester
provides concurrent load, retry, idempotency, priority, and lifecycle scenarios:

```sh
docker build -f utils/chrono-load-tester/Dockerfile.postgres -t chrono-load-tester-postgres .
docker run --rm --network none chrono-load-tester-postgres all
```

## License

MIT
