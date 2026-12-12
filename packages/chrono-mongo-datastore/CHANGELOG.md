# Changelog

All notable changes to `@neofinancial/chrono-mongo-datastore` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This package uses [Semantic Versioning](https://semver.org/). While the major version is `0`, breaking changes ship in minor releases.

## [0.9.0] - 2026-12-11

### Breaking changes

- Minimum supported Node.js version is now `>= 22.22.1`.

### Added

- Support for multi-kind task claiming via `claim({ kinds, ... })` using `$in` queries for shared multi-kind processors.
- `disableAutoIndexDrop` option on `ChronoMongoDatastoreConfig` (default `false`) to preserve unrecognized `chrono-*` indexes and log a warning instead of dropping them during `initialize()`.

### Changed

- Replaced the legacy claim index (`chrono-claim-document-index`) with a partial ESR-ordered compound index (`chrono-claim-document-v2-index`) scoped to `PENDING` and `CLAIMED` documents. During `initialize()`, unrecognized `chrono-*` indexes are automatically dropped after creating expected indexes unless `disableAutoIndexDrop: true` is set.

### Deprecated

- Single-kind `claim({ kind, ... })` input in favor of multi-kind `claim({ kinds, ... })`.

## [0.8.0] - 2026-12-07

### Breaking changes

- `mongodb` moved from `dependencies` to `peerDependencies` with range `^6.0.0 || ^7.0.0`, supporting both MongoDB Node.js driver v6 and v7. Install `mongodb` in your application and pass `initialize()` a `Db` from that same install.
- Do not mix `mongodb` v6 and v7 (BSON 6 and BSON 7) in the same application. When using driver 7, task payloads must use BSON 7 values (including `ObjectId`s from other dependencies), as driver 7 rejects BSON 6 values during `schedule()` serialization.
- The `^0.7.1` range does not pick up this release. Ranges such as `*`, `>=0.7`, or `latest` do.

### Changed

- Added support for `mongodb` driver v7 alongside v6 via `peerDependencies` (`^6.0.0 || ^7.0.0`).
- Updated `devDependencies` to `mongodb@^7.9.1` and pinned `mongodb-memory-server` to `11.2.0` for tests.
- The documented Node.js requirement is `>= 20.19.0`.

### Upgrade guide

Move to driver 7 and this package `0.8.0` in the same change. `^0.7.1` depends on `mongodb@^6` and does not work with driver 7. If you are not ready to upgrade this package, keep the `^0.7.1` range and keep driver 6.

1. Install the peer driver: `pnpm add mongodb@^7.9.1` (or the equivalent for your package manager).
2. Create the `MongoClient` and `Db` from that install. Do not pass a `Db` from a driver 6 client.
3. Check task payloads for BSON 6 values, such as `ObjectId`s from another package. Convert or recreate them with BSON 7.
