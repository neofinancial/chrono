# Chrono Architecture

> **Living Document**: Reflects the current architecture (multi-kind `SimpleProcessor` + multi-kind `Datastore.claim` contract). This document will be updated when bulk processing (`SimpleBatchProcessor`) and bulk datastore operations are introduced.

## 1. High-Level Overview

Chrono is split into a datastore-agnostic core engine (`@neofinancial/chrono`) and pluggable datastore backends (`@neofinancial/chrono-mongo-datastore`, `@neofinancial/chrono-memory-datastore`).

```text
                        ┌───────────────────────────────────────┐
                        │           Application Code            │
                        │  (producers / handlers / plugins)     │
                        └──────┬──────────────────────┬─────────┘
                               │                      │
               ChronoTaskScheduler           ChronoHandlerRegistrar
                 scheduleTask()               registerTaskHandler()
                               │                      │
                               ▼                      ▼
                        ┌───────────────────────────────────────┐
                        │   Chrono<TaskMapping, DatastoreOpts>  │
                        │   (EventEmitter<ChronoEventsMap>)     │
                        │                                       │
                        │  • use(plugin) -> ChronoPluginContext │
                        │  • start() / stop()                   │
                        │  • processors: Map<TaskKind, Proc>    │
                        └──────┬──────────────────────┬─────────┘
                               │                      │
                     lifecycle │                      │ 1 processor per registration
                     hooks     ▼                      ▼ (1..N task kinds)
                  ┌──────────────────────┐   ┌───────────────────────────────┐
                  │  ChronoPluginContext │   │   Processor (SimpleProcessor) │
                  │  • onStart (FIFO)    │   │   (EventEmitter<ProcEvents>)  │
                  │  • onStop  (LIFO)    │   │   • Multi-kind dispatch map   │
                  │  • LifecycleContext  │   │   • BackoffStrategy           │
                  │  • ProcessorEventRtr │   │   • promiseWithTimeout        │
                  └──────────────────────┘   └───────────────┬───────────────┘
                                                             │
                                              claim / complete / retry / fail
                                                             │
                                                             ▼
                                             ┌───────────────────────────────┐
                                             │  Datastore<TaskMapping, Opts> │
                                             ├───────────────────────────────┤
                                             │ • ChronoMongoDatastore        │
                                             │ • ChronoMemoryDatastore       │
                                             └───────────────────────────────┘
```

### Package Boundaries

- **`packages/chrono-core` (`@neofinancial/chrono`)**: Defines `Chrono`, `Datastore`, `Task`, `TaskStatus`, `Processor`, `SimpleProcessor`, `createProcessor`, `BackoffStrategy`, `ChronoEvents`, `ProcessorEvents`, and plugin interfaces. Has zero runtime dependencies on storage drivers.
- **`packages/chrono-mongo-datastore` (`@neofinancial/chrono-mongo-datastore`)**: Implements `Datastore<TaskMapping, MongoDatastoreOptions>` backed by MongoDB with index management, TTL cleanup for completed tasks, idempotency deduplication, transaction session forwarding, and configurable pre-initialization behavior.
- **`packages/chrono-memory-datastore` (`@neofinancial/chrono-memory-datastore`)**: Lightweight in-memory `Datastore` implementation for local development and sample apps.
- **`utils/chrono-load-tester`**: Self-contained Dockerized MongoDB load and correctness harness covering `load`, `idempotency`, `priority`, and `multi-kind` scenarios with latency percentile reporting.

---

## 2. Core Type Design & Variance

Chrono is parameterized by two generics:

- `TaskMapping extends Record<string, unknown>` — maps each task `kind` string literal to its strongly typed `data` payload.
- `DatastoreOptions` — datastore-specific scheduling options (e.g., `{ session?: ClientSession }` for MongoDB transactions).

To allow passing a single application-wide `Chrono<AppTaskMapping, MongoDatastoreOptions>` into modules that only know a subset of task kinds **without type casts**, `Chrono` implements two narrow interfaces:

1. **`ChronoTaskScheduler<TaskMapping, DatastoreOptions>`**: Exposes only `scheduleTask()`. Omits `use()` (which introduces invariance on `TaskMapping`), allowing `Chrono<BigMapping>` to satisfy `ChronoTaskScheduler<SmallMapping>` when `BigMapping` is a superset of `SmallMapping`.
2. **`ChronoHandlerRegistrar<out TaskMapping>`**: Annotated `out TaskMapping` (explicitly covariant). Exposes only `registerTaskHandler()`, where task data flows out into the handler callback.

---

## 3. Task Lifecycle & State Machine

Every task transitions through four statuses defined in `TaskStatus`:

```text
                    schedule()
                        │
                        ▼
                   ┌─────────┐◄──────────────────────────────┐
                   │ PENDING │                               │
                   └────┬────┘                               │
                        │ claim()                            │ retry(taskId, retryAt)
                        │ (scheduledAt <= now)               │ retryCount < maxRetries
                        ▼                                    │ (increments retryCount,
                   ┌─────────┐                               │  sets new scheduledAt)
          ┌───────►│ CLAIMED │───────────────────────────────┤
          │        └─┬──┬──┬─┘                               │
          │          │  │  │                                 │
          │  stale   │  │  │ complete(taskId)                │
          │  reclaim │  │  ▼                                 │
          └──────────┘  │ ┌───────────┐                      │
       (claimedAt <=    │ │ COMPLETED │ (eligible for TTL)   │
        now - staleMs)  │ └───────────┘                      │
                        │                                    │
                        │ fail(taskId)                       │
                        │ (retryCount >= maxRetries)         │
                        ▼                                    │
                   ┌────────┐                                │
                   │ FAILED │                                │
                   └────────┘                                │
```

- **Deletion**: `datastore.delete(taskId | { kind, idempotencyKey }, options?)` deletes only `PENDING` tasks by default and throws if missing or in another state. With `{ force: true }`, it deletes tasks in any state and returns `undefined` if not found.
- **Stale-claim recovery**: A `CLAIMED` task whose `claimedAt <= now - claimStaleTimeoutMs` becomes eligible for `claim()` again so crashed or hung workers do not strand tasks.

---

## 4. Processor Execution Model (`SimpleProcessor`)

Each `registerTaskHandler()` call creates one `Processor` instance via `createProcessor()` (currently always `SimpleProcessor` with `type?: 'simple'`). A single processor can serve one or multiple task kinds via `{ handlers }` (keys define the handled kinds), reducing redundant polling loops against the datastore. Every registered `kind` is mapped to its processor in `Chrono` (duplicate kind registration and empty `handlers` throw). The legacy single-kind `{ kind, handler }` overload remains supported and is marked `@deprecated`.

### Defaults & Validation

| Setting | Default | Constraint |
| --- | --- | --- |
| `maxConcurrency` | `1` | Spawns `maxConcurrency` independent poll loops |
| `claimIntervalMs` | `50` | Must be `< idleIntervalMs` |
| `idleIntervalMs` | `5_000` | Wait time after an empty `claim()` |
| `claimStaleTimeoutMs` | `10_000` | Must be `> taskHandlerTimeoutMs` |
| `taskHandlerTimeoutMs` | `5_000` | Per-invocation timeout via `promiseWithTimeout` |
| `taskHandlerMaxRetries` | `5` | Retries before transitioning to `FAILED` |
| `processLoopRetryIntervalMs` | `20_000` | Cooldown after an unexpected loop error |

### Loop Behavior

1. `start()` spawns `maxConcurrency` concurrent `runProcessLoop` coroutines, each owning an internal `exitChannel`.
2. Each loop calls `datastore.claim({ kinds, claimStaleTimeoutMs })` (datastores also support the `@deprecated` single-kind `{ kind, claimStaleTimeoutMs }` overload):
   - If `undefined`: sleeps `idleIntervalMs` and repeats.
   - If a task is claimed: emits `ProcessorEvents.TASK_CLAIMED`, dispatches to `handlers[task.kind](task)` wrapped in `promiseWithTimeout(..., taskHandlerTimeoutMs)`:
     - **Handler resolves**: calls `datastore.complete(task.id)` and emits `TASK_COMPLETED`. If `complete()` throws, emits `TASK_COMPLETION_FAILURE` (duplicate processing expected once claim goes stale).
     - **Handler throws / times out**:
       - If `task.retryCount >= taskHandlerMaxRetries`: calls `datastore.fail(task.id)` and emits `TASK_FAILED`.
       - Otherwise: computes delay via `BackoffStrategy` (`none` | `fixed` | `linear` [default: 2000ms increment] | `exponential` with `none` | `full` | `equal` jitter), calls `datastore.retry(task.id, retryAt)`, and emits `TASK_RETRY_SCHEDULED`.
   - Sleeps `claimIntervalMs` before the next poll.
3. Unexpected errors outside handler execution emit `ProcessorEvents.UNKNOWN_PROCESSING_ERROR` and sleep `processLoopRetryIntervalMs`.
4. `stop()` sets `stopRequested = true` and awaits all `exitChannel` signals. `Chrono.stop()` stops each unique processor once (deduplicated across multi-kind registrations), wraps all processor stops in `promiseWithTimeout(..., 60_000)`, and emits `ChronoEvents.STOP_ABORTED` on timeout.

---

## 5. Plugin System & Lifecycle Ordering

Plugins implement `ChronoPlugin<TaskMapping, DatastoreOptions, PluginAPI>` and are registered via `chrono.use(plugin)` **before** `chrono.start()` (calling `use()` after `start()` throws).

- **Registration phase (`PluginRegistrationContext`)**:
  - `chrono`: restricted surface (`use`, `registerTaskHandler`, `scheduleTask`, `deleteTask`).
  - `hooks.onStart(fn)` / `hooks.onStop(fn)`: register lifecycle hooks.
- **Lifecycle phase (`PluginLifecycleContext`)**:
  - Passed to `onStart` and `onStop` callbacks with read-only access: `getRegisteredTaskKinds()`, `getDatastore()`, `getProcessorEvents(kind)`.
  - For shared multi-kind processors, `ChronoPluginContext` uses a `WeakMap`-cached `ProcessorEventRouter` that attaches a single listener per event to the underlying processor and demultiplexes task events to per-kind `EventEmitter` instances in O(1), preventing `MaxListenersExceededWarning` across plugins and kinds.
- **Execution order**:
  - `chrono.start()`:
    1. Marks instance started (idempotent on repeated calls).
    2. Runs plugin `onStart` hooks in **FIFO** order (plugin registration order, hook registration order within each plugin).
    3. Starts each unique registered processor once.
    4. Emits `ChronoEvents.STARTED`.
  - `chrono.stop()`:
    1. Runs plugin `onStop` hooks in **LIFO** order (reverse plugin order, reverse hook order within each plugin).
    2. Stops each unique registered processor in parallel with `exitTimeoutMs` (60s) guard.

---

## 6. MongoDB Datastore (`ChronoMongoDatastore`)

### Initialization & Uninitialized Behavior

`ChronoMongoDatastore` can be constructed before a MongoDB `Db` connection is ready and later bound via `initialize(db)` (calling `initialize()` twice throws):

- `uninitializedDatastoreBehavior: 'queue'` (default): operations awaiting `getDatabase()` queue promises (bounded by optional `maxQueueSize`) and resolve once `initialize(db)` finishes creating indexes.
- `uninitializedDatastoreBehavior: 'throw'`: `getDatabase()` throws immediately if `initialize(db)` has not been called.

### Document Schema (`chrono-tasks` by default)

Stored as `TaskDocument<TaskKind, TaskData> = WithId<Omit<Task<TaskKind, TaskData>, 'id'>>`:

| Field | Type | Notes |
| --- | --- | --- |
| `_id` | `ObjectId` | Mapped to hex string `task.id` via `toObject()` |
| `kind` | `string` | Task kind discriminator |
| `status` | `TaskStatus` | `'PENDING' \| 'CLAIMED' \| 'COMPLETED' \| 'FAILED'` |
| `data` | `TaskData` | Task payload |
| `priority` | `number?` | Optional; Mongo `claim()` sorts `{ priority: -1, scheduledAt: 1 }` (higher numbers claimed first) |
| `idempotencyKey` | `string?` | Optional unique sparse deduplication key |
| `originalScheduleDate` | `Date` | Initial `when` timestamp |
| `scheduledAt` | `Date` | Next eligible run timestamp (updated on `retry()`) |
| `claimedAt` | `Date?` | Set when claimed |
| `completedAt` | `Date?` | Set on completion; drives TTL expiry |
| `lastExecutedAt` | `Date?` | Set in DB on `complete()` / `fail()` |
| `retryCount` | `number` | Starts at `0`; `$inc: 1` on `retry()` |

### Indexes (`packages/chrono-mongo-datastore/src/mongo-indexes.ts`)

Created automatically during `initialize(db)`:

1. **`chrono-completed-document-ttl-index`**: `{ completedAt: -1 }`, partial filter `{ completedAt: { $exists: true }, status: { $eq: 'COMPLETED' } }`, `expireAfterSeconds` default 30 days (`2_592_000`).
2. **`chrono-claim-document-v2-index`**: `{ kind: 1, status: 1, priority: -1, scheduledAt: 1, claimedAt: 1 }`, partial filter `{ status: { $in: ['PENDING', 'CLAIMED'] } }` (excludes 30-day `COMPLETED` TTL backlog; `claim()` always queries `kind: { $in: [...kinds] }`, which MongoDB canonicalizes to equality for single-kind arrays and serves with non-blocking `SORT_MERGE` for multi-kind arrays without in-memory `SORT`; `ensureIndexes` creates all expected indexes first, then drops any unrecognized `chrono-*` indexes unless `disableAutoIndexDrop: true` is configured—in which case it preserves them and logs a warning—while always preserving `_id_` and custom non-`chrono-` indexes).
3. **`chrono-idempotency-key-index`**: `{ idempotencyKey: 1 }`, `{ unique: true, sparse: true }`.

### Idempotency & Transactions

- `schedule()` inserts with `ignoreUndefined: true` and forwards `input.datastoreOptions?.session` if provided.
- On Mongo duplicate key error (`11000` / `11001`) when `input.idempotencyKey` is set, `schedule()` queries the existing document using `hint: IndexNames.IDEMPOTENCY_KEY_INDEX` (also forwarding `session`) and returns it idempotently.

---

## 7. Memory Datastore (`ChronoMemoryDatastore`)

Private in-memory `Map`-backed implementation intended only for local development and sample apps. Known differences from `ChronoMongoDatastore`:

- Does not enforce `scheduledAt <= now` or `priority` ordering during `claim()`.
- Generates IDs via `this.store.size.toString()` (can collide after `delete()`).
- Scopes idempotency lookup by `(kind, idempotencyKey)` rather than globally across the collection.
