# Changelog

All notable changes to `redisover` are documented here. The project follows [semver](https://semver.org/).

Each release has its own file in this folder, named after the version (`2.2.0.md`, `2.2.1.md`, `3.0.0.md`, ...).

## Releases

| Version | Type | Date |
| --- | --- | --- |
| [2.2.0](2.2.0.md) | minor | 2026-11-29 |

## Adding a release

1. Create `changelog/<version>.md` using the template below. The version must match `version` in `package.json`.
2. Add a row at the **top** of the table above.
3. Leave out sections that have no entries.

```markdown
# <version>

Type: patch | minor | major · Released: YYYY-MM-DD

## Added

- ...

## Changed

- ...

## Deprecated

- ...

## Removed

- ...

## Fixed

- ...

## Security

- ...
```
