# Changelog

All notable changes to `@neofinancial/chrono-mongo-datastore` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This package uses [Semantic Versioning](https://semver.org/). While the major version is `0`, breaking changes ship in minor releases.

## [0.8.0] - 2026-12-07

### Breaking changes

- The MongoDB driver moved from `mongodb@^6` to `mongodb@^7.9.1`.
- `mongodb` moved from `dependencies` to `peerDependencies`. Install `mongodb@^7.9.1` in your application. Pass `initialize()` a `Db` from that same install.
- BSON 7 is required for task payloads. Driver 7 rejects BSON 6 values during `schedule()` serialization. This includes `ObjectId` values created by another dependency that still uses BSON 6.
- The `^0.7.1` range does not pick up this release. Ranges such as `*`, `>=0.7`, or `latest` do.

### Changed

- `mongodb-memory-server` is pinned to `11.2.0` for tests.
- The documented Node.js requirement is `>= 20.19.0`.

### Upgrade guide

1. Install the peer driver: `pnpm add mongodb@^7.9.1` (or the equivalent for your package manager).
2. Create the `MongoClient` and `Db` from that install. Do not pass a `Db` from a driver 6 client.
3. Check task payloads for BSON 6 values, such as `ObjectId`s from another package. Convert or recreate them with BSON 7.
4. Keep the `^0.7.1` range until you are ready to move to `0.8.0`.
