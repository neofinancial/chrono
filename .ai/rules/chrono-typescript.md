---
description: Strict TypeScript safety, zero-cast policy, isolatedDeclarations, variance, and Biome style rules for Chrono
paths:
  - "**/*.ts"
globs: "**/*.ts"
alwaysApply: false
---

# Chrono TypeScript Rules

## Zero Type Casts (Extreme Type Safety)

- **Never use type assertions / casts**: No `as SomeType`, no `<SomeType>expr`, no `as unknown as ...`, and no non-null assertions (`expr!`).
  - Only `as const` on literal objects/tuples/strings is permitted because it narrows literal types rather than bypassing the type checker.
- **Never use `any`**: Use `unknown` or properly constrained generics instead.
- **Always narrow `unknown` with type guards**:
  - Use `typeof`, `instanceof`, `in`, `Array.isArray`, or user-defined type predicates (`(value: unknown): value is Target`) to narrow `unknown` values, caught errors (`catch (error)`), and union members.
  - When touching existing code that contains a legacy cast, replace the cast with a proper type guard or narrower type signature whenever safe and in scope.
- **Exhaustive checks**: Use `const _exhaustive: never = value;` in `switch` / discriminated union fallthroughs.

## Compiler & Build Invariants

- **`isolatedDeclarations: true`** is enabled in `tsconfig.base.json`:
  - Every exported function, class method, exported constant, and public class property must have explicit parameter and return/value type annotations.
- **`strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`** are all enabled:
  - Handle `undefined` from indexed array/record lookups instead of asserting non-null.
  - Mark overridden class methods with `override`.
- **Type variance on narrow interfaces**:
  - Preserve `out TaskMapping` covariance on `ChronoHandlerRegistrar<out TaskMapping>` and keep `ChronoTaskScheduler<TaskMapping, DatastoreOptions>` free of invariant methods.
  - Verify `pnpm build` (tsdown `.d.mts`/`.d.cts` emit) and `pnpm typecheck` after any public type changes.

## Formatting & Linting (Biome)

- 2-space indentation, 120-character line width, single quotes, organized imports (`pnpm check` / `pnpm format`).
- Do not introduce `chrono-mongo-datastore` or `mongodb` imports into `packages/chrono-core`.
