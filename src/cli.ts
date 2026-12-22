import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type App, openApp } from "./app.ts";
import { BackupError, backup, inspectBackup, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { ConfigError, loadConfig, parseBytes } from "./config.ts";
import { Db } from "./db.ts";
import { importBoxFiles, importVagrantHome } from "./importer/local.ts";
import { nodeTransport, Pacer, type Transport } from "./importer/net.ts";
import { DEFAULT_API, type ImportSummary, importVagrantCloud } from "./importer/vagrant-cloud.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { architecture, providerName, splitTag, versionName } from "./names.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { readBoxMetadata } from "./tar.ts";
import { digests, sweepUploads } from "./uploads.ts";
import { VERSION } from "./version.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    /** Lets tests replace the network for `import vagrant-cloud` and the API client. */
    transport?: Transport;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const COMMANDS = new Map<string, Operation>(OPERATIONS.map((op) => [kebab(op.name), op]));

const HELP = `stowyard ${VERSION}: a box registry you host yourself, for the Vagrant CLI

Server:
  stowyard serve                        run the server (settings come from the environment)
  stowyard backup FILE                  copy the database to FILE (safe while the server runs),
                                        encrypted when STOWYARD_BACKUP_KEY is set
  stowyard restore FILE [--yes]         replace the database with a backup (server stopped)
  stowyard openapi                      print the OpenAPI document

Publishing:
  stowyard push FILE --box ORG/NAME --version V [--provider P] [--architecture A]
                [--release] [--chunk-size 64M] [--yes]
                                        upload a .box file (resumes if interrupted)

Importing (dry runs unless --yes):
  stowyard import vagrant-cloud ORG [--box NAME]... [--into ORG] [--interval 1] [--yes]
                                        from the Vagrant Cloud API; token in VAGRANT_CLOUD_TOKEN
  stowyard import boxes PATH... --box ORG/NAME --version V [--provider P]
                [--architecture A] [--release] [--yes]
                                        .box files, or folders of them
  stowyard import vagrant-home [DIR] [--org ORG] [--yes]
                                        boxes installed under ~/.vagrant.d/boxes

Agents:
  stowyard mcp [--allow-changes]        an MCP server on stdin and stdout, read-only unless
                                        --allow-changes; changes are dry runs unless a call
                                        sets dryRun to false

API (every operation of the JSON API; "stowyard ops" lists them):
  stowyard create-org --name acme --yes
  stowyard create-token --name ci --scope upload --org acme --yes
  stowyard release-version --org acme --box base --version 1.2.0 --yes

Changes are dry runs unless --yes is given. Commands work on the local database
(STOWYARD_DATA_DIR) as the operator, or on a server when STOWYARD_URL and STOWYARD_TOKEN
(or STOWYARD_TOKEN_FILE) are set.
`;

interface Parsed {
    positional: string[];
    flags: Map<string, string[]>;
}

/** "--name value", "--name=value", repeated flags, and bare "--flag" (true). */
function parseArgs(args: string[]): Parsed {
    const positional: string[] = [];
    const flags = new Map<string, string[]>();
    const add = (k: string, v: string) => flags.set(k, [...(flags.get(k) ?? []), v]);
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) add(a.slice(2, eq), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            add(a.slice(2), args[++i] as string);
        else add(a.slice(2), "true");
    }
    return { positional, flags };
}

const flag = (p: Parsed, name: string) => p.flags.get(name)?.at(-1);
const yes = (p: Parsed) => flag(p, "yes") === "true";

function localApp(env: Io["env"]): App {
    const config = loadConfig(env);
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    return openApp(config);
}

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.STOWYARD_URL;
    if (url) {
        const file = io.env.STOWYARD_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.STOWYARD_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "STOWYARD_URL is set, so STOWYARD_TOKEN (or STOWYARD_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token, io.fetch), close: () => {} };
    }
    const app = localApp(io.env);
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

const errorOf = (data: unknown) => (data as { error?: string }).error ?? JSON.stringify(data);

async function runOperation(op: Operation, p: Parsed, io: Io): Promise<number> {
    const params: Record<string, unknown> = {};
    for (const [k, values] of p.flags)
        if (k !== "yes") params[k.replaceAll("-", "_")] = values.at(-1);
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, isChange(op) && !yes(p));
        if (r.status >= 400) {
            io.err(`error ${r.status}: ${errorOf(r.data)}\n`);
            return 1;
        }
        io.out(`${JSON.stringify(r.data, null, 2)}\n`);
        if (isChange(op) && !yes(p))
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
        return 0;
    } finally {
        close();
    }
}

function report(io: Io, s: ImportSummary, dryRun: boolean): number {
    io.out(
        `\n${s.boxes} boxes, ${s.versions} versions, ${s.files} files: ${s.skipped} already imported` +
            (dryRun
                ? `, ${s.files - s.skipped} to import\n`
                : `, ${s.imported} imported, ${s.failed} failed\n`),
    );
    if (dryRun) io.err("Dry run: nothing was changed. Rerun with --yes to import.\n");
    else if (s.failed > 0) io.err("Some files failed; rerun the same command to retry them.\n");
    return s.failed > 0 ? 1 : 0;
}

async function runImport(p: Parsed, io: Io): Promise<number> {
    const [, source, ...rest] = p.positional;
    const dryRun = !yes(p);
    const say = (line: string) => io.out(`${line}\n`);
    const app = localApp(io.env);
    try {
        if (source === "vagrant-cloud") {
            const org = rest[0];
            if (!org)
                throw new ConfigError(
                    "usage: stowyard import vagrant-cloud ORG [--box NAME]... [--yes]",
                );
            const tokenFile = flag(p, "token-file");
            const token = (
                tokenFile ? readFileSync(tokenFile, "utf8") : (io.env.VAGRANT_CLOUD_TOKEN ?? "")
            ).trim();
            const interval = Number(flag(p, "interval") ?? 1);
            if (!Number.isFinite(interval) || interval < 0)
                throw new ConfigError("--interval is seconds between API requests");
            const summary = await importVagrantCloud(app.ctx, {
                api: flag(p, "api") ?? DEFAULT_API,
                token: token || null,
                org,
                boxes: p.flags.get("box") ?? null,
                into: flag(p, "into") ?? null,
                dryRun,
                allowHttp: flag(p, "allow-http") === "true",
                transport:
                    io.transport ??
                    nodeTransport({
                        allowPrivate: flag(p, "allow-private-network") === "true",
                        timeoutMs: 60_000,
                    }),
                pacer: new Pacer(interval * 1000, io.sleep),
                out: say,
            });
            return report(io, summary, dryRun);
        }
        if (source === "boxes") {
            const tag = flag(p, "box");
            const version = flag(p, "version");
            if (!tag || !version || rest.length === 0) {
                throw new ConfigError(
                    "usage: stowyard import boxes PATH... --box ORG/NAME --version V [--yes]",
                );
            }
            const provider = flag(p, "provider");
            const arch = flag(p, "architecture");
            const summary = await importBoxFiles(app.ctx, rest, {
                tag,
                version,
                ...(provider ? { provider } : {}),
                ...(arch ? { architecture: arch } : {}),
                release: flag(p, "release") === "true",
                dryRun,
                out: say,
            });
            return report(io, summary, dryRun);
        }
        if (source === "vagrant-home") {
            const dir =
                rest[0] ?? join(io.env.VAGRANT_HOME || join(homedir(), ".vagrant.d"), "boxes");
            const org = flag(p, "org");
            const summary = await importVagrantHome(app.ctx, dir, {
                ...(org ? { org } : {}),
                dryRun,
                out: say,
            });
            return report(io, summary, dryRun);
        }
        throw new ConfigError(
            "import from vagrant-cloud, boxes or vagrant-home; see stowyard help",
        );
    } finally {
        app.db.close();
    }
}

/** Uploads a .box file in chunks, creating the box, version and provider as needed. */
async function push(p: Parsed, io: Io): Promise<number> {
    const file = p.positional[1];
    const tag = flag(p, "box");
    const versionFlag = flag(p, "version");
    if (!file || !tag || !versionFlag) {
        throw new ConfigError("usage: stowyard push FILE --box ORG/NAME --version V [--yes]");
    }
    const { org, box } = splitTag(tag);
    const version = versionName(versionFlag);
    const size = statSync(file).size;
    const meta =
        flag(p, "provider") && flag(p, "architecture") ? {} : ((await readBoxMetadata(file)) ?? {});
    const providerValue = flag(p, "provider") ?? meta.provider;
    if (providerValue === undefined)
        throw new ConfigError("the box has no metadata.json with a provider; pass --provider");
    const provider = providerName(providerValue);
    const arch = architecture(flag(p, "architecture") ?? meta.architecture ?? "unknown");
    const chunk = parseBytes("--chunk-size", flag(p, "chunk-size") ?? "64M");
    if (chunk < 1024 * 1024) throw new ConfigError("--chunk-size must be at least 1M");
    io.err(`Reading ${file} (${size} bytes) to compute its sha256...\n`);
    const { sha256 } = await digests(file, "sha256");
    const where = { org, box, version };
    const target = { ...where, provider, architecture: arch };
    const { client: c, close } = client(io);
    const must = async (op: string, params: Record<string, unknown>) => {
        const r = await c.call(op, params);
        if (r.status >= 400)
            throw new ConfigError(`${op} failed (${r.status}): ${errorOf(r.data)}`);
        return r.data as Record<string, never>;
    };
    try {
        const existing = await c.call("getBox", { org, box });
        if (existing.status !== 200 && existing.status !== 404)
            throw new ConfigError(`getBox failed: ${errorOf(existing.data)}`);
        // biome-ignore lint/suspicious/noExplicitAny: reading the API's JSON answer
        const found = existing.status === 200 ? (existing.data as any).box : null;
        // biome-ignore lint/suspicious/noExplicitAny: reading the API's JSON answer
        const v = found?.versions.find((x: any) => x.version === version);
        // biome-ignore lint/suspicious/noExplicitAny: reading the API's JSON answer
        const prov = v?.providers.find((x: any) => x.name === provider && x.architecture === arch);
        const steps = [
            ...(found ? [] : [`create private box ${org}/${box}`]),
            ...(v ? [] : [`create version ${version}`]),
            ...(prov ? [] : [`add provider ${provider} (${arch})`]),
            `upload ${size} bytes (sha256 ${sha256})`,
            ...(flag(p, "release") === "true" ? [`release ${version}`] : []),
        ];
        if (prov?.ready)
            throw new ConfigError(
                `${provider} (${arch}) of ${tag} ${version} already has a file; delete it first`,
            );
        if (!yes(p)) {
            io.out(`${steps.map((s) => `would ${s}`).join("\n")}\n`);
            io.err("Dry run: nothing was changed. Rerun with --yes to do it.\n");
            return 0;
        }
        if (!found) await must("createBox", { org, name: box });
        if (!v) await must("createVersion", where);
        if (!prov) await must("createProvider", { ...where, name: provider, architecture: arch });
        const started = await must("createUpload", {
            ...target,
            size,
            checksum_type: "sha256",
            checksum: sha256,
        });
        const upload = started.upload as unknown as { id: string; received: number };
        let received = upload.received;
        let failures = 0;
        const handle = await open(file, "r");
        try {
            while (received < size) {
                const length = Math.min(chunk, size - received);
                const bytes = Buffer.alloc(length);
                await handle.read(bytes, 0, length, received);
                let r: Awaited<ReturnType<Client["uploadChunk"]>> | null = null;
                try {
                    r = await c.uploadChunk(upload.id, received, bytes);
                } catch (err) {
                    io.err(`upload interrupted (${(err as Error).message}); resuming\n`);
                }
                if (r && r.status === 201) {
                    received = size;
                    break;
                }
                if (r && r.status === 200) {
                    // biome-ignore lint/suspicious/noExplicitAny: reading the API's JSON answer
                    received = (r.data as any).upload.received;
                    failures = 0;
                    io.err(
                        `${Math.floor((received / size) * 100)}% (${received} of ${size} bytes)\n`,
                    );
                    continue;
                }
                if (r && r.status !== 409 && r.status < 500)
                    throw new ConfigError(`upload failed (${r.status}): ${errorOf(r.data)}`);
                if (++failures > 5)
                    throw new ConfigError(
                        "upload failed five times in a row; run the same command again to resume",
                    );
                await (io.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms))))(
                    1000 * failures,
                );
                const state = await must("getUpload", { id: upload.id });
                received = (state.upload as unknown as { received: number }).received;
            }
        } finally {
            await handle.close();
        }
        io.out(`Uploaded ${tag} ${version} ${provider} (${arch}), sha256 ${sha256}\n`);
        if (flag(p, "release") === "true") {
            await must("releaseVersion", where);
            io.out(`Released ${tag} ${version}\n`);
        }
        return 0;
    } finally {
        close();
    }
}

async function serve(io: Io): Promise<number> {
    const config = loadConfig(io.env);
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const log = (m: string) => io.out(`${new Date().toISOString()} ${m}\n`);
    const app = openApp({ ...config, log });
    await app.ctx.storage.check();
    const owner = randomUUID();
    if (!takeLease(app.db, owner, Date.now())) {
        app.db.close();
        throw new ConfigError("another stowyard server is using this database");
    }
    const renew = setInterval(() => takeLease(app.db, owner, Date.now()), 30_000);
    const sweep = setInterval(
        () => void sweepUploads(app.ctx).catch((e) => log(`sweep failed: ${e}`)),
        3_600_000,
    );
    await sweepUploads(app.ctx);
    const server = await listen((req, ip) => app.web.handle(req, ip), { ...config, log });
    log(
        `stowyard ${VERSION} listening on ${config.host}:${config.port} for ${config.baseUrl} (${app.ctx.storage.kind} storage)`,
    );
    await new Promise<void>((resolve) => {
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
    });
    clearInterval(renew);
    clearInterval(sweep);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    releaseLease(app.db, owner);
    app.db.close();
    return 0;
}

export async function main(args: string[], io: Io): Promise<number> {
    const p = parseArgs(args);
    const command = p.positional[0];
    try {
        if (command === "version" || flag(p, "version") === "true") {
            io.out(`${VERSION}\n`);
            return 0;
        }
        if (!command || command === "help" || flag(p, "help") === "true") {
            io.out(HELP);
            return 0;
        }
        if (command === "serve") return await serve(io);
        if (command === "openapi") {
            io.out(`${JSON.stringify(buildOpenApi(loadConfig(io.env).baseUrl), null, 2)}\n`);
            return 0;
        }
        if (command === "ops") {
            for (const op of OPERATIONS)
                io.out(`${kebab(op.name).padEnd(18)} ${op.method.padEnd(6)} ${op.summary}\n`);
            return 0;
        }
        if (command === "backup") {
            const file = p.positional[1];
            if (!file) throw new ConfigError("usage: stowyard backup FILE");
            const config = loadConfig(io.env);
            const db = new Db(config.dbPath);
            try {
                const r = backup(
                    db,
                    file,
                    config.backupKey === null
                        ? undefined
                        : { key: config.backupKey, scratch: config.dataDir },
                );
                io.out(`${JSON.stringify(r, null, 2)}\n`);
                io.err(
                    "This copies the database. Back up the box files (STOWYARD_DATA_DIR/blobs or your bucket) separately.\n",
                );
            } finally {
                db.close();
            }
            return 0;
        }
        if (command === "restore") {
            const file = p.positional[1];
            if (!file) throw new ConfigError("usage: stowyard restore FILE [--yes]");
            const config = loadConfig(io.env);
            mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
            if (!yes(p)) {
                const summary = inspectBackup(file, config.backupKey, config.dataDir);
                io.out(`${JSON.stringify({ wouldRestore: summary }, null, 2)}\n`);
                io.err("Dry run: nothing was changed. Stop the server, then rerun with --yes.\n");
                return 0;
            }
            const r = restore(
                config.dbPath,
                file,
                Date.now(),
                (path) => new Db(path),
                config.backupKey,
            );
            io.out(`${JSON.stringify(r, null, 2)}\n`);
            return 0;
        }
        if (command === "mcp") {
            const { client: c, close } = client(io);
            try {
                const server = new McpServer(c, {
                    allowChanges: flag(p, "allow-changes") === "true",
                });
                await serveStdio(server, process.stdin, process.stdout);
            } finally {
                close();
            }
            return 0;
        }
        if (command === "import") return await runImport(p, io);
        if (command === "push") return await push(p, io);
        const op = COMMANDS.get(command);
        if (op) return await runOperation(op, p, io);
        io.err(`unknown command: ${command}\n\n${HELP}`);
        return 2;
    } catch (err) {
        if (err instanceof ConfigError || err instanceof BackupError) {
            io.err(`${err.message}\n`);
            return 1;
        }
        if (err instanceof Error && "status" in err) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
