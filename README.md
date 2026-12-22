# stowyard

**Keep `vagrant box add owner/name` and your existing Vagrantfiles working after HashiCorp's box registry closes on 31 December 2026, on your own server.**

HashiCorp is shutting down HCP Vagrant and the public box registry behind it: no new boxes since 1 October 2026, no support since 2 November, and operations end on 31 December 2026 ([HashiCorp's end-of-life notice](https://developer.hashicorp.com/hcp/docs/vagrant/hcp-vagrant-eol)). Every `config.vm.box = "owner/name"` and every private box hosted there loses its home. stowyard is a box registry you host yourself that works with the Vagrant CLI: point `VAGRANT_SERVER_URL` at it, import your boxes before the deadline, and the same commands keep working.

> **Early development.** Everything below is built and covered by tests, but stowyard has not yet run against the real Vagrant CLI binary, the live Vagrant Cloud API or a real S3 bucket. CLI compatibility is checked against the CLI's own source (see [What the Vagrant CLI calls](#what-the-vagrant-cli-calls)), including a line-by-line port of how it picks a version and provider; the importer is tested against response shapes from the API's documentation; the S3 code is checked against AWS's published signature examples and an in-memory fake. Run a dry-run import first, and keep a copy of your boxes until you have pulled them back through stowyard.

## What works today

- **The registry the Vagrant CLI expects.** `vagrant box add owner/name`, `config.vm.box`, `--box-version` constraints, `vagrant box outdated` and `vagrant box update`, `vagrant cloud search`, multiple providers and architectures per version, checksums the CLI verifies, and private boxes behind a token. Older CLIs (before 2.4) get only the default architecture of each provider, as the old registry served them.
- **Catalog.** Organisations (the `owner` part), boxes with short and long descriptions, versions that are released or revoked, providers per architecture with a default architecture, files you upload or URLs elsewhere. Versions are ordered exactly as the CLI orders them (RubyGems version rules: `1.10.0` is newer than `1.9.0`).
- **Tokens with scopes.** `read` downloads private boxes, `upload` also publishes, `admin` also deletes and manages tokens; any token can be limited to one organisation and given an expiry date. Boxes are private unless you make them public.
- **Uploads** in resumable chunks, checked against a SHA-256 or SHA-512 you declare, with a size limit and a free-disk check. `stowyard push` does it in one command and picks up where it stopped.
- **Storage** on local disk (downloads support byte ranges, so the CLI resumes them) or in any S3-compatible bucket (downloads redirect to short-lived signed URLs).
- **Import** from the Vagrant Cloud API (every version, provider and architecture, each file checked against its published checksum), from a folder of `.box` files, or from the boxes already installed in `~/.vagrant.d/boxes`. Dry run by default, rate-limited, and a rerun resumes.
- **API first.** A JSON API described in [`openapi.json`](openapi.json); the `stowyard` CLI's commands and the tools of its MCP server for agents (read-only by default) are generated from the same table of operations, and every change can run as a dry run.
- **A small web UI**: browse boxes and versions, copy the `vagrant box add` command, release and revoke versions, create and revoke tokens. No JavaScript, light and dark, works on a phone.
- **Operations.** One process, one SQLite file, `stowyard backup` (encrypted if you set a key) and `stowyard restore`, `/healthz`, rate limits, a Dockerfile and a compose example. No telemetry, no third-party scripts, styles or fonts.

## Quick start

With Docker:

```sh
git clone https://github.com/isumitjha/stowyard && cd stowyard
# set STOWYARD_BASE_URL in compose.yaml to the address people will use, then:
docker compose up -d
docker compose exec stowyard node dist/bin.js create-org --name acme --yes
docker compose exec stowyard node dist/bin.js create-token --name admin --scope admin --yes
```

The last command prints the token once; keep it. Put a reverse proxy with HTTPS in front of port 8080.

From source (Node.js 24.15 or newer):

```sh
npm ci && npm run build
export STOWYARD_BASE_URL=http://localhost:8080
node dist/bin.js create-org --name acme --yes
node dist/bin.js serve
```

Open the address in a browser and sign in with the token.

## Point the Vagrant CLI at it

```sh
export VAGRANT_SERVER_URL=https://boxes.example.com
vagrant box add acme/base
```

Put the export in your shell profile (or in CI's environment) and Vagrantfiles with `config.vm.box = "acme/base"` work unchanged. For private boxes, give the CLI a token with read access, either in the environment or stored on disk:

```sh
export VAGRANT_CLOUD_TOKEN=sy_...               # or:
vagrant cloud auth login --token sy_...         # stores it in ~/.vagrant.d/data/vagrant_login_token
vagrant cloud auth whoami                       # checks it against stowyard
```

Things to know:

- **Same host.** The CLI sends the token only to the host in `VAGRANT_SERVER_URL`, and stowyard builds download links on `STOWYARD_BASE_URL`, so both must name the same host.
- **A 5-second pause.** When a token is set and the server is not the old public registry, the CLI prints a warning that it is sending the token to a custom host and waits 5 seconds, once per command. That is the CLI, not stowyard.
- **Leftover tokens.** If `VAGRANT_CLOUD_TOKEN` still holds a token for the old registry, the CLI sends it to stowyard, which answers 401. Replace it with a stowyard token.
- **Boxes you already have.** A box added before you switched remembers where it came from (`~/.vagrant.d/boxes/OWNER-VAGRANTSLASH-NAME/metadata_url`), so `vagrant box outdated` keeps asking the old registry. Add it again with `vagrant box add acme/base --force`, or put the new address (`https://boxes.example.com/api/v2/vagrant/acme/base`) in that file.
- **Tokens in URLs.** If `VAGRANT_SERVER_ACCESS_TOKEN_BY_URL` is set, the CLI puts the token in the URL, where it ends up in logs. stowyard refuses such requests; unset the variable.
- **Your own certificate authority.** Set `config.vm.box_download_ca_cert` in the Vagrantfile.

## Import before 31 December

Every import is a dry run until you add `--yes`, and running it again skips what is already in. Run imports on the server (or in the container) so they write to its database and storage.

**From the Vagrant Cloud API**, with a token that can see your private boxes (for organisations already moved to HCP, HashiCorp's docs describe the access token to use):

```sh
export VAGRANT_CLOUD_TOKEN=...                   # your token for the old registry
stowyard import vagrant-cloud acme               # plan: every box, version, provider and file
stowyard import vagrant-cloud acme --yes         # download, verify and store
stowyard import vagrant-cloud acme --box base --box tools --into mirror --yes
```

The importer lists the organisation's boxes (`GET /api/v2/user/acme`), reads each box (`GET /api/v2/box/acme/NAME`), then downloads every file and checks it against the published checksum before storing it. A version is released (or revoked) only once all its files are in. It waits one second between API requests (`--interval`) and backs off when rate-limited. An interrupted download continues where it stopped only when the file has a published checksum and the server confirms (If-Range) that it is still the same file; otherwise it starts over. A provider that already has a file is never overwritten, under any spelling of its version (`1.0` and `1.0.0` are the same version), and a version you revoked stays revoked when you import again. It sends your token only to the API host over HTTPS, never to the storage hosts downloads redirect to, and refuses plain HTTP, URLs with credentials and private network addresses (`--allow-http` and `--allow-private-network` exist for mirrors on your own network).

**From a folder of `.box` files**, as the providers of one version. Each file's provider and architecture come from the `metadata.json` inside it unless you pass `--provider` and `--architecture`:

```sh
stowyard import boxes ./downloads --box acme/base --version 1.2.3 --release --yes
```

**From the boxes Vagrant has installed** on a machine (`~/.vagrant.d/boxes`, or `$VAGRANT_HOME/boxes`). They are unpacked there, so stowyard packs each one into a `.box` file again, which gives it a new checksum. Boxes without an owner in their name go into `--org`:

```sh
stowyard import vagrant-home --org local --yes
```

## Publish boxes

```sh
export STOWYARD_URL=https://boxes.example.com STOWYARD_TOKEN=sy_...   # an upload token
stowyard push virtualbox.box --box acme/base --version 1.3.0 --release --yes
```

`push` creates the box, version and provider if they are missing, reads the provider and architecture from the box's `metadata.json` (or `--provider` and `--architecture`), computes the file's SHA-256, uploads it in 64 MB chunks (`--chunk-size`) and, if interrupted, resumes from what the server already has when you run it again. Without `--yes` it shows what it would do.

The same steps through the API, for other tools:

```sh
curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"size": 123456789, "checksum_type": "sha256", "checksum": "..."}' \
  https://boxes.example.com/api/v1/boxes/acme/base/versions/1.3.0/providers/virtualbox/amd64/upload
# then PATCH the bytes to the returned url with an Upload-Offset header, in one or more chunks
```

## What the Vagrant CLI calls

stowyard implements what the CLI's own source does (read at Vagrant 2.4.10.dev, December 2026):

| CLI behaviour | Source in [hashicorp/vagrant](https://github.com/hashicorp/vagrant) | stowyard |
|---|---|---|
| `VAGRANT_SERVER_URL` replaces the default `https://vagrantcloud.com` | `lib/vagrant/shared_helpers.rb` (`Vagrant.server_url`) | Serve on that address |
| `owner/name` expands to `SERVER/api/v2/vagrant/owner/name` and `SERVER/owner/name`; the first that answers a `HEAD` with `Accept: application/json` and a JSON content type wins | `lib/vagrant/action/builtin/box_add.rb` (`call`, `metadata_url?`) | Both URLs answer `HEAD` and `GET` with the metadata; browsers get the box page at `/owner/name` |
| Metadata fields: `name`, `description`, `versions[].version`, `versions[].providers[]` with `name`, `url`, `checksum_type`, `checksum`, `architecture`, `default_architecture`; versions ordered and matched with RubyGems' `Gem::Version` and `Gem::Requirement`; the host's architecture matched, then `unknown` plus default | `lib/vagrant/box_metadata.rb`; [box catalog format](https://github.com/hashicorp/vagrant/blob/main/docs/content/docs/boxes/box_repository.mdx); [architectures](https://github.com/hashicorp/vagrant/blob/main/docs/content/vagrant-cloud/boxes/architecture.mdx) | Exactly these fields; released versions only; old CLIs get only default architectures; the test suite runs a port of the selection code against the served JSON |
| The metadata `name` must equal the requested name | `box_add.rb` (`BoxAddNameMismatch`) | The stored `owner/name` |
| Downloads with `curl --fail --location --max-redirs 10 --continue-at -`; checksums md5, sha1, sha256, sha384 or sha512 | `lib/vagrant/util/downloader.rb`, `box_add.rb` (`validate_checksum`) | Range requests (206, 416 when complete); SHA-256 of every stored file; redirects for S3 and external URLs |
| `Authorization: Bearer TOKEN` added only when the URL's host is the server's host; token from `VAGRANT_CLOUD_TOKEN`, the stored login token, or `ATLAS_TOKEN` | `plugins/commands/cloud/auth/middleware/add_downloader_authentication.rb`, `plugins/commands/cloud/client/client.rb` | Bearer tokens; download links on the same host |
| `access_token=` in the URL only when `VAGRANT_SERVER_ACCESS_TOKEN_BY_URL` is set | `plugins/commands/cloud/auth/middleware/add_authentication.rb` | Refused (tokens in URLs leak into logs) |
| `vagrant cloud auth login --token` and `whoami` call `GET /api/v2/authenticate` | [hashicorp/vagrant_cloud](https://github.com/hashicorp/vagrant_cloud) `lib/vagrant_cloud/client.rb` (`authentication_token_validate`) | Answers with the token's name |
| `vagrant cloud search QUERY` calls `GET /api/v2/search` with `q` and any of `architecture`, `provider`, `sort`, `order`, `limit` and `page`, then `GET /api/v2/user/:name` for the organisation of each box found, and prints each box's `tag` and `downloads` and the `version`, provider `name`s and `architecture`s of its `current_version`. A box field the client doesn't know fails the search | `plugins/commands/cloud/search.rb`, `plugins/commands/cloud/util.rb` (`format_search_results`); [hashicorp/vagrant_cloud](https://github.com/hashicorp/vagrant_cloud) 3.1 `lib/vagrant_cloud/client.rb` (`search`, `organization_get`), `lib/vagrant_cloud/response/search.rb` (`reload_boxes`), `lib/vagrant_cloud/box.rb` | Boxes the caller can see whose newest released version matches, with only the old registry's box fields; organisations answer with the boxes the caller can see |
| Private boxes answer 404 without a token, so nobody learns they exist | [Private boxes](https://github.com/hashicorp/vagrant/blob/main/docs/content/vagrant-cloud/boxes/private.mdx) | 404 everywhere: metadata, downloads, API, pages |

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `STOWYARD_BASE_URL` | `http://localhost:8080` | The public origin (no path). Download links are built on it, never on the Host header. |
| `STOWYARD_DATA_DIR` | `./data` | The database (`stowyard.db`), local box files (`blobs/`), uploads in progress (`staging/`) and imports in progress (`import/`). |
| `STOWYARD_HOST`, `STOWYARD_PORT` | `127.0.0.1`, `8080` | Where the server listens. |
| `STOWYARD_TRUST_PROXY` | off | Take the client address from `X-Forwarded-For` (behind a reverse proxy). |
| `STOWYARD_MAX_BOX_SIZE` | `16G` | Largest box file accepted. |
| `STOWYARD_MIN_FREE_SPACE` | `2G` | Uploads and imports are refused if they would leave less free disk than this. |
| `STOWYARD_STORAGE` | `local` | `local` or `s3`. |
| `STOWYARD_S3_ENDPOINT`, `STOWYARD_S3_BUCKET`, `STOWYARD_S3_REGION` | –, –, `us-east-1` | The bucket, on AWS or any S3-compatible store (MinIO, Ceph, R2, B2). |
| `STOWYARD_S3_ACCESS_KEY_ID`, `STOWYARD_S3_SECRET_ACCESS_KEY` | – | Keys; each also accepts `_FILE` (a path to a file holding the value, for container secrets). |
| `STOWYARD_S3_PREFIX`, `STOWYARD_S3_PATH_STYLE` | empty, on | Key prefix, and `bucket` in the path (on) or in the host name (off). |
| `STOWYARD_BACKUP_KEY` (or `STOWYARD_BACKUP_KEY_FILE`) | – | Encrypts every backup; see [Backups](#backups). |
| `STOWYARD_URL`, `STOWYARD_TOKEN` (or `STOWYARD_TOKEN_FILE`) | – | For the CLI and the MCP server: work on a server through its API instead of the local database. |

With S3 storage, uploads still pass through `staging/` on the server's disk while they are checked, so it needs room for the uploads in progress.

## Backups

```sh
stowyard backup /backups/stowyard-2026-12-11.db      # safe while the server runs
stowyard restore /backups/stowyard-2026-12-11.db --yes  # server stopped; the old database is kept aside
```

A backup holds the catalog and the token hashes: organisations, boxes, versions, providers, checksums, tokens. The box files are in `STOWYARD_DATA_DIR/blobs` or your bucket; back those up with your usual tools (bucket versioning, snapshots, `rsync`). `restore` refuses to run while a server is using the database.

To keep backups unreadable where you store them (a bucket, another machine), set `STOWYARD_BACKUP_KEY` (or `STOWYARD_BACKUP_KEY_FILE`) to a passphrase of at least 16 characters, such as one from `openssl rand -base64 32`. Every backup is then encrypted with AES-256-GCM under a key derived from it with scrypt, and starts with the line `stowyard encrypted backup 1`. `restore` decrypts it with the same key and still restores backups made without one; a wrong key or a changed byte is refused. The unencrypted copy is made in `STOWYARD_DATA_DIR`, next to the database, and removed straight after. Keep the key somewhere other than the backups: without it they can't be restored.

## Security model

- **Tokens.** Random 32-byte secrets with an `sy_` prefix (easy to spot in secret scanners). Only a SHA-256 of each is stored; the secret is shown once, when created. Scopes are `read`, `upload` (includes read) and `admin` (includes upload), optionally limited to one organisation, optionally expiring. Revoking takes effect on the next request and ends the token's web sessions.
- **Private by default.** New boxes are private. A private box, an unreleased or revoked version, and a box that doesn't exist all answer the same 404, on every URL, and box counts include only boxes the caller can see. Only released files of public boxes may be kept by shared caches.
- **Stored files never change.** Neither an upload nor an import replaces a provider's file; delete the provider to replace it.
- **Downloads.** Checked on every request. With S3 storage the answer is a redirect to a presigned URL valid for 10 minutes; whoever holds that URL can download the file until it expires, as with any presigned link. The CLI's `curl` does not forward the Authorization header to the bucket's host, unless a Vagrantfile sets `config.vm.box_download_location_trusted`.
- **No tokens in URLs or logs.** Tokens are accepted only in the Authorization header; a request with `access_token` in its URL is refused. The request log records method, path (never the query string), status and duration.
- **Uploads.** Need an upload token. The declared size is checked against `STOWYARD_MAX_BOX_SIZE` and free disk before any byte arrives, data past the declared size is refused, at most 16 uploads run at once, unfinished uploads expire after 24 hours, and a file whose checksum doesn't match is discarded.
- **Names and files.** Organisation, box, version, provider and architecture names must match strict patterns, and none is ever used in a file path: stored files get random names. Box files are treated as opaque bytes; nothing is unpacked on the server.
- **The importer.** Talks only HTTPS (redirects included, each hop checked again), sends the source token only to the API host, refuses connections to private, loopback and link-local addresses (checked when connecting, after DNS), and checks every file against its published checksum. Local imports skip symbolic links rather than following them.
- **The web UI.** No JavaScript at all and a Content-Security-Policy that allows none, CSRF tokens on every form and an Origin check, `__Host-` cookies (Secure, HttpOnly, SameSite=Lax) over HTTPS. The JSON API ignores cookies, so another site can't use a signed-in browser. Sign-in attempts and unknown tokens are rate-limited per address (per /64 for IPv6).
- **Not covered.** stowyard has no user accounts or passwords: tokens are the only identity. It does not scan box contents. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Compared with the old public registry

| | Old registry | stowyard |
|---|---|---|
| `vagrant box add owner/name`, versions, providers, architectures, checksums | yes | yes |
| `vagrant box outdated` and `update` | yes | yes |
| Private boxes | yes | yes, with scoped tokens |
| Release and revoke versions | yes | yes |
| `vagrant cloud auth login --token`, `whoami` | yes | yes |
| `vagrant cloud publish`, `box`, `version`, `provider` commands, Packer's upload post-processor | yes | not yet: use `stowyard push` or the API |
| `vagrant cloud search` | yes | yes |
| User accounts, passwords, two-factor sign-in, collaborators | yes | no: tokens per organisation |
| Download counts | yes | yes, per provider |
| Box files hosted for you | yes | on your disk or bucket |
| Encrypted backups | – | yes, with `STOWYARD_BACKUP_KEY` |
| An MCP server for agents | – | yes, read-only by default |

## The API and the CLI

The JSON API lives under `/api/v1` and is described in [`openapi.json`](openapi.json) (also served at `/openapi.json`). Every change accepts `?dry_run=true`. The CLI has a command for each operation (`stowyard ops` lists them):

```sh
stowyard create-box --org acme --name base --short-description "Acme base image" --yes
stowyard create-version --org acme --box base --version 1.3.0 --yes
stowyard release-version --org acme --box base --version 1.3.0 --yes
stowyard revoke-token --id 4 --yes
```

On the server, commands work on the local database as the operator. Elsewhere, set `STOWYARD_URL` and `STOWYARD_TOKEN`.

### MCP server

`stowyard mcp` serves the same operations as tools to an agent, as an MCP server on stdin and stdout:

```sh
STOWYARD_URL=https://boxes.example.com STOWYARD_TOKEN=sy_... stowyard mcp   # sees what the token sees
stowyard mcp --allow-changes                                                # also offers changes
```

Without `--allow-changes` it offers only the operations that read. With it, every change is still a dry run unless the call sets `dryRun` to `false`. Arguments that are not in a tool's input schema, or don't match its types and allowed values, are refused before anything is sent. Token management and uploads are never offered: tokens are secrets, and box files go up with `stowyard push`. Run on the server without `STOWYARD_URL`, it works on the local database as the operator, who can see and change everything; give an agent a `read` token limited to one organisation instead.

## How it is built

TypeScript on Node.js, with no runtime dependencies: `node:sqlite` for the database, `node:http` for the server, and the S3 signing (AWS Signature Version 4) and the `.box` (tar) handling written here. Pages are rendered on the server with one stylesheet.

## Tests

```sh
npm ci
npm run check   # lint, typecheck, tests and build
```

The tests run the server's handler directly and over Node's HTTP parser on an in-memory socket, without binding a port. They cover the metadata document field by field against a fixture derived from the CLI's source, version ordering and constraints, which file the CLI would pick on each host architecture, search results as `vagrant cloud search` prints them, token scopes and private-box denial on every route, uploads (resume, checksum mismatch, size and disk limits), byte ranges, path traversal in every name, the S3 adapter against AWS's signature examples and a fake bucket, the importers (dry run, checksum failure, rate limits, resuming a dropped download, token scoping, private addresses) against recorded-shape fixtures, packing and reading boxes with the system `tar`, backup and restore (encrypted too, with wrong keys and damaged files), the pages, the CLI and the MCP server.

## Trademarks

Vagrant and HashiCorp are trademarks of HashiCorp. stowyard is an independent project that works with the Vagrant CLI; it is not made, endorsed or supported by HashiCorp.

## License

[Apache License 2.0](LICENSE)
