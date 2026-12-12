# Chrono — AI & Contributor Guide

Monorepo for `@neofinancial/chrono`, a type-safe, datastore-agnostic TypeScript task scheduling and processing library.

- Architecture, task lifecycle, plugin ordering, Mongo internals: [`docs/architecture.md`](docs/architecture.md)
- Detailed scoped rules: `.ai/rules/` (`chrono-typescript.md`, `chrono-mongo-datastore.md`, `chrono-testing.md`), symlinked into `.cursor/rules/` and `.claude/rules/`

## Monorepo Map

| Path | Package | Role |
| --- | --- | --- |
| `packages/chrono-core` | `@neofinancial/chrono` | Core `Chrono`, `Datastore` contract, processors, backoff, events, plugins |
| `packages/chrono-mongo-datastore` | `@neofinancial/chrono-mongo-datastore` | Production MongoDB datastore, indexes, TTL, session forwarding |
| `packages/chrono-memory-datastore` | `@neofinancial/chrono-memory-datastore` | Private in-memory datastore for dev/examples |
| `utils/chrono-load-tester` | `chrono-load-tester` | Dockerized MongoDB load/correctness harness (`load`, `idempotency`, `priority`, `multi-kind`) |
| `examples/sample-memory-datastore-app` | `sample-mongo-datastore-app` | Minimal runnable example app |

## Commands

```sh
pnpm build        # Build all workspace packages (tsdown for packages/*, tsc for utils/examples)
pnpm typecheck    # Typecheck src and test tsconfigs across all packages
pnpm check        # Biome format + lint + import-order check
pnpm format       # Auto-format with Biome
pnpm lint         # Biome lint only
pnpm test         # Run Vitest suites across packages/* (NODE_ENV=test TZ=UTC)
```

Scoped package example: `pnpm --filter @neofinancial/chrono test`

Load tester (embedded MongoDB):

```sh
docker build -f utils/chrono-load-tester/Dockerfile -t chrono-load-tester .
docker run --rm --network none chrono-load-tester load
```

**Verification gate:** `pnpm build && pnpm typecheck && pnpm check && pnpm lint && pnpm test`.

## Non-Negotiable Rules

- **Zero TypeScript casts**: No `as`, `<Type>`, or `!` (only `as const` on literals). No `any`. Narrow `unknown` with type guards. (Details: `.ai/rules/chrono-typescript.md`)
- **Strict compiler**: `isolatedDeclarations: true` (explicit types on all exports), `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`.
- **Variance**: Preserve `out TaskMapping` covariance on `ChronoHandlerRegistrar` and narrow `ChronoTaskScheduler`.
- **Core boundary**: `packages/chrono-core` must remain datastore-agnostic (no storage driver imports).
- **Plugin hooks**: Register before `start()`; `onStart` runs FIFO before processors start, `onStop` runs LIFO before processors stop.
- **Formatting**: Biome (`biome.json`), enforced on pre-commit via Husky + `lint-staged`.
- **Local specs**: Put local-only specs, drafts, and scratchpad docs in `docs/local-specs/` (gitignored — never commit).
