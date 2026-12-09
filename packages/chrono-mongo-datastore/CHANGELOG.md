# Changelog

All notable changes to `@neofinancial/chrono-mongo-datastore` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This package uses [Semantic Versioning](https://semver.org/). While the major version is `0`, breaking changes ship in minor releases.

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

1. Install a supported peer driver in your application: `pnpm add mongodb@^6.0.0` or `pnpm add mongodb@^7.0.0` (or the equivalent for your package manager).
2. Create the `MongoClient` and `Db` from that same install and pass the `Db` to `initialize()`.
3. If upgrading to `mongodb` v7, check task payloads for BSON 6 values (such as `ObjectId`s from another package) and convert or recreate them with BSON 7.
4. Keep the `^0.7.1` range until you are ready to move to `0.8.0`.
