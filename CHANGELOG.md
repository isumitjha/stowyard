# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- `GET /api/v2/search` and `GET /api/v2/user/:name` for `vagrant cloud search`: the boxes the caller can see, matched on organisation, name or short description, filtered by provider and architecture, sorted by downloads, creation or update, and paged, and the organisation of each. Each box comes with its current version (the newest released one with a file) in the old registry's format.
- Encrypted backups: with `STOWYARD_BACKUP_KEY` (or `STOWYARD_BACKUP_KEY_FILE`) set, `stowyard backup` writes the database encrypted with AES-256-GCM under a scrypt-derived key, and `stowyard restore` decrypts it. Backups made without a key still restore.
- `stowyard mcp`, an MCP server on stdin and stdout whose tools are the API's operations, minus token management and uploads. Read-only unless started with `--allow-changes`, and changes are dry runs unless a call sets `dryRun` to `false`. It works on the local database, or on a server with `STOWYARD_URL` and a token.

## [0.1.0]

### Added

- Box metadata at `/api/v2/vagrant/OWNER/NAME` and `/OWNER/NAME`, in the format the Vagrant CLI reads: released versions, providers per architecture with a default architecture, and checksums. Clients before Vagrant 2.4 get only the default architecture of each provider.
- Box downloads with byte ranges, so the CLI resumes interrupted downloads, and `GET /api/v2/authenticate` for `vagrant cloud auth login --token` and `whoami`.
- A catalog of organisations, boxes, versions (unreleased, released, revoked) and providers, ordered by the same version rules as the CLI. Providers hold an uploaded file or a URL elsewhere.
- Tokens with read, upload and admin scopes, optionally limited to one organisation and given an expiry date. Boxes are private unless made public.
- Resumable chunked uploads checked against a declared SHA-256 or SHA-512, with a size limit and a free-disk check, and `stowyard push` to upload a `.box` file in one command.
- Box files on local disk or in an S3-compatible bucket, served through short-lived signed URLs.
- `stowyard import vagrant-cloud` (from the Vagrant Cloud API, verifying every file against its published checksum), `stowyard import boxes` (a folder of `.box` files) and `stowyard import vagrant-home` (boxes installed under `~/.vagrant.d/boxes`). Dry runs unless `--yes`; a rerun resumes.
- A JSON API described in `openapi.json`, with a CLI command for every operation and a dry run for every change.
- Web pages to browse boxes and versions, copy the `vagrant box add` command, release and revoke versions, and manage tokens. No JavaScript, light and dark, works on a phone.
- `stowyard backup` and `stowyard restore`, `/healthz`, rate limits, a Dockerfile and a compose example.

### Security

- Private boxes, unreleased and revoked versions, and missing boxes all answer the same 404, on every URL; organisation box counts include only boxes the caller can see; only released files of public boxes are marked cacheable.
- A stored file is never replaced: imports skip providers that already have a file under any spelling of the version, and a re-run import leaves revoked versions revoked.
- An interrupted import download is continued only from the same source, with a published checksum, and while the server confirms the file is unchanged (If-Range).
- Tokens are stored as SHA-256 hashes, accepted only in the Authorization header, and never logged; requests with a token in the URL are refused.
- Names are checked against strict patterns and never used in file paths; stored files get random names.
- The importer sends the source token only to the API host over HTTPS, checks every redirect hop, refuses connections to private network addresses, and checks every file's checksum.
- No scripts in the pages, CSRF tokens and an Origin check on forms, `__Host-` cookies, and a JSON API that ignores cookies.
