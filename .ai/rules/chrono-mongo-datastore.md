---
description: MongoDB datastore conventions, index alignment, session forwarding, and uninitialized behavior rules
paths:
  - "packages/chrono-mongo-datastore/**"
globs: "packages/chrono-mongo-datastore/**"
alwaysApply: false
---

# Chrono MongoDB Datastore Rules

- **Database access via `getDatabase()` / `collection()`**:
  - Never read `this.database` directly inside datastore operations. Always go through `await this.getDatabase()` or `await this.collection<TaskKind>()` so `uninitializedDatastoreBehavior` (`'queue'` with `maxQueueSize` vs `'throw'`) is consistently enforced.
- **Session forwarding (`MongoDatastoreOptions`)**:
  - When accepting `datastoreOptions?: MongoDatastoreOptions`, forward `{ session: datastoreOptions.session }` to every MongoDB operation in that call path (including idempotency fallback reads).
  - Use `ignoreUndefined: true` on inserts so optional fields like `idempotencyKey` are not persisted as `null` (which would break sparse unique indexes).
- **Index alignment (`src/mongo-indexes.ts`)**:
  - Keep `IndexNames` constants in sync with `ensureIndexes()` and any query `hint` usage.
  - Be mindful of MongoDB `IndexOptionsConflict` when changing key specs or options on an existing named index.
- **Document mapping (`toObject`)**:
  - Convert MongoDB `ObjectId` `_id` via `.toHexString()` into `Task.id` and map optional fields explicitly without type casts.
  - Keep `TaskDocument<TaskKind, TaskData>` aligned with `Task<TaskKind, TaskData>` from `@neofinancial/chrono`.
- **No casts on Mongo errors or results**:
  - Narrow caught errors via `error instanceof Error && 'code' in error` (or a dedicated type guard) rather than casting to `MongoServerError` or `any`.
