---
description: Testing conventions for Vitest, Fishery factories, fake timers, and mongodb-memory-server
paths:
  - "**/test/**"
globs: "**/test/**"
alwaysApply: false
---

# Chrono Testing Rules

- **Vitest environment**:
  - `globals: true`, `restoreMocks: true`, `environment: 'node'`, and `TZ=UTC` are configured in `vitest.base.config.ts` and package scripts.
  - `test/tsconfig.json` is typechecked by `pnpm typecheck` — tests must obey the same strict TypeScript and zero-cast rules as `src/`.
- **Typed mocks without casts**:
  - Use `mock<Datastore<TaskMapping, DatastoreOptions>>()` from `vitest-mock-extended` instead of `as unknown as Datastore` or partial object casts.
- **Factories**:
  - Use `fishery` + `@faker-js/faker` (`defineTaskFactory` in `test/factories/task.factory.ts`) to construct `Task` fixtures.
- **Fake timers with `node:timers/promises`**:
  - Processors sleep using `setTimeout` from `node:timers/promises`. When using `vi.useFakeTimers()`, mock `node:timers/promises` to wrap global `setTimeout` (preserving `AbortSignal` support if used) and always restore with `vi.useRealTimers()` in `afterEach`.
- **MongoDB tests (`packages/chrono-mongo-datastore`)**:
  - `test/database-setup.ts` starts a single `mongodb-memory-server` instance (`wiredTiger`, `dbName: 'test'`, port `27017`) via Vitest `globalSetup`.
  - Clean collections between tests instead of spawning additional `MongoMemoryServer` instances.
- **Test file placement**:
  - Unit tests live in `test/unit/**/*.test.ts`.
  - Core integration tests live in `packages/chrono-core/test/integration/**/*.test.ts` (included by `packages/chrono-core/vitest.config.ts`).
