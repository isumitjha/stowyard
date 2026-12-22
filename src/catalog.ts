import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    allowed,
    newToken,
    type Principal,
    requireScope,
    requireServerAdmin,
    SCOPES,
    type Scope,
    sha256,
} from "./auth.ts";
import {
    type BoxRow,
    boxesIn,
    boxJson,
    boxSummary,
    type Ctx,
    canSee,
    iso,
    type OrgRow,
    orgByName,
    type ProviderRow,
    providerJson,
    providersOf,
    ready,
    type VersionRow,
    versionJson,
    versionOf,
    versionsOf,
    visibleBox,
} from "./core.ts";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from "./errors.ts";
import { compareVersions } from "./gemver.ts";
import {
    architecture,
    boxName,
    checksumType,
    checksumValue,
    orgName,
    providerName,
    versionName,
} from "./names.ts";
import { cleanLine, cleanText } from "./text.ts";

export type Args = Record<string, string | number | boolean | undefined>;
export interface Result {
    status?: number;
    data: unknown;
    /** Work outside the database (deleting files), done only once the change is committed. */
    after?: () => Promise<void>;
}

export const MAX_OPEN_UPLOADS = 16;
export const UPLOAD_HOURS = 24;
export const stagingDir = (ctx: Ctx) => join(ctx.dataDir, "staging");
export const stagedPath = (ctx: Ctx, id: string) => join(stagingDir(ctx), `${id}.part`);

const text = (v: unknown, max: number) => (typeof v === "string" ? cleanText(v, max) : "");
const has = (a: Args, key: string) => a[key] !== undefined;

function deleteFiles(ctx: Ctx, keys: (string | null)[]): () => Promise<void> {
    return async () => {
        for (const key of keys) if (key) await ctx.storage.remove(key);
    };
}

// --- organisations ------------------------------------------------------------------------

/** An organisation, counting only the boxes `p` can see, so private ones don't show up in totals. */
function orgJson(ctx: Ctx, p: Principal, org: OrgRow) {
    return {
        name: org.name,
        description: org.description,
        boxes: boxesIn(ctx, "b.org_id = $id", { id: org.id }).filter((b) => canSee(p, b)).length,
        created_at: iso(org.created_at),
    };
}

/** An organisation `p` may change at `need`, or 401/403/404 (404 for another org's token). */
function orgForWrite(ctx: Ctx, p: Principal, name: unknown, need: Scope): OrgRow {
    const org = orgByName(ctx, orgName(name));
    if (p.kind === "anonymous") throw unauthorized();
    if (!org || (p.kind === "token" && p.orgId !== null && p.orgId !== org.id)) {
        throw notFound("organisation not found");
    }
    requireScope(p, need, org.id);
    return org;
}

export function listOrgs(ctx: Ctx, p: Principal): Result {
    const orgs = ctx.db.all<OrgRow>("SELECT * FROM orgs ORDER BY name");
    const everything =
        p.kind === "operator" || (p.kind === "token" && p.orgId === null && p.scope === "admin");
    const visible = new Set(
        boxesIn(ctx, "1 = 1", {})
            .filter((b) => canSee(p, b))
            .map((b) => b.org_id),
    );
    return {
        data: {
            orgs: orgs
                .filter((o) => everything || visible.has(o.id) || allowed(p, "read", o.id))
                .map((o) => orgJson(ctx, p, o)),
        },
    };
}

export function createOrg(ctx: Ctx, p: Principal, a: Args): Result {
    requireServerAdmin(p);
    const name = orgName(a.name);
    if (orgByName(ctx, name)) throw conflict(`organisation ${name} already exists`);
    ctx.db.run("INSERT INTO orgs (name, description, created_at) VALUES ($n, $d, $now)", {
        n: name,
        d: text(a.description, 2000),
        now: ctx.now(),
    });
    return { status: 201, data: { org: orgJson(ctx, p, orgByName(ctx, name) as OrgRow) } };
}

export function updateOrg(ctx: Ctx, p: Principal, a: Args): Result {
    const org = orgForWrite(ctx, p, a.org, "admin");
    if (has(a, "description")) {
        ctx.db.run("UPDATE orgs SET description = $d WHERE id = $id", {
            d: text(a.description, 2000),
            id: org.id,
        });
    }
    return { data: { org: orgJson(ctx, p, orgByName(ctx, org.name) as OrgRow) } };
}

export function deleteOrg(ctx: Ctx, p: Principal, a: Args): Result {
    requireServerAdmin(p);
    const org = orgByName(ctx, orgName(a.org));
    if (!org) throw notFound("organisation not found");
    if (boxesIn(ctx, "b.org_id = $id", { id: org.id }).length > 0) {
        throw conflict("delete the organisation's boxes first");
    }
    ctx.db.run("DELETE FROM orgs WHERE id = $id", { id: org.id });
    return { data: { deleted: org.name } };
}

// --- boxes --------------------------------------------------------------------------------

/** A box `p` can see and may change at `need`. */
function boxForWrite(ctx: Ctx, p: Principal, a: Args, need: Scope): BoxRow {
    const box = visibleBox(ctx, p, a.org, a.box);
    requireScope(p, need, box.org_id);
    return box;
}

const touch = (ctx: Ctx, box: BoxRow) =>
    ctx.db.run("UPDATE boxes SET updated_at = $now WHERE id = $id", { now: ctx.now(), id: box.id });

export function listBoxes(ctx: Ctx, p: Principal, a: Args): Result {
    const q = typeof a.q === "string" ? a.q.trim().toLowerCase() : "";
    const org = typeof a.org === "string" && a.org !== "" ? a.org.toLowerCase() : null;
    const boxes = boxesIn(ctx, "1 = 1", {})
        .filter((b) => canSee(p, b))
        .filter((b) => org === null || b.org.toLowerCase() === org)
        .filter(
            (b) =>
                q === "" ||
                `${b.org}/${b.name}`.toLowerCase().includes(q) ||
                b.short_description.toLowerCase().includes(q),
        );
    return { data: { boxes: boxes.map((b) => boxSummary(ctx, b)) } };
}

export function createBox(ctx: Ctx, p: Principal, a: Args): Result {
    const org = orgForWrite(ctx, p, a.org, "upload");
    const name = boxName(a.name);
    if (ctx.db.get("SELECT 1 FROM boxes WHERE org_id = $o AND name = $n", { o: org.id, n: name })) {
        throw conflict(`box ${org.name}/${name} already exists`);
    }
    const now = ctx.now();
    ctx.db.run(
        `INSERT INTO boxes (org_id, name, short_description, description, private, created_at, updated_at)
         VALUES ($o, $n, $s, $d, $p, $now, $now)`,
        {
            o: org.id,
            n: name,
            s: typeof a.short_description === "string" ? cleanLine(a.short_description, 200) : "",
            d: text(a.description, 20_000),
            p: a.private === false ? 0 : 1,
            now,
        },
    );
    const box = visibleBox(ctx, p, org.name, name);
    return { status: 201, data: { box: boxJson(ctx, p, box) } };
}

export function getBox(ctx: Ctx, p: Principal, a: Args): Result {
    return { data: { box: boxJson(ctx, p, visibleBox(ctx, p, a.org, a.box)) } };
}

export function updateBox(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    if (has(a, "short_description")) {
        ctx.db.run("UPDATE boxes SET short_description = $s WHERE id = $id", {
            s: cleanLine(String(a.short_description), 200),
            id: box.id,
        });
    }
    if (has(a, "description")) {
        ctx.db.run("UPDATE boxes SET description = $d WHERE id = $id", {
            d: text(a.description, 20_000),
            id: box.id,
        });
    }
    if (has(a, "private")) {
        ctx.db.run("UPDATE boxes SET private = $p WHERE id = $id", {
            p: a.private ? 1 : 0,
            id: box.id,
        });
    }
    touch(ctx, box);
    return { data: { box: boxJson(ctx, p, visibleBox(ctx, p, box.org, box.name)) } };
}

export function deleteBox(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "admin");
    const keys = ctx.db.all<{ storage_key: string | null; id: string | null }>(
        `SELECT p.storage_key, u.id FROM providers p JOIN versions v ON v.id = p.version_id
         LEFT JOIN uploads u ON u.provider_id = p.id WHERE v.box_id = $id`,
        { id: box.id },
    );
    ctx.db.run("DELETE FROM boxes WHERE id = $id", { id: box.id });
    return {
        data: { deleted: `${box.org}/${box.name}` },
        after: async () => {
            await deleteFiles(
                ctx,
                keys.map((k) => k.storage_key),
            )();
            for (const k of keys) if (k.id) rmSync(stagedPath(ctx, k.id), { force: true });
        },
    };
}

// --- versions -----------------------------------------------------------------------------

export function createVersion(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const version = versionName(a.version);
    const same = versionsOf(ctx, box.id).find((v) => compareVersions(v.version, version) === 0);
    // 1.0 and 1.0.0 are the same version to the Vagrant CLI, so only one of them may exist.
    if (same) throw conflict(`version ${same.version} already exists`);
    ctx.db.run(
        "INSERT INTO versions (box_id, version, description, created_at) VALUES ($b, $v, $d, $now)",
        { b: box.id, v: version, d: text(a.description, 20_000), now: ctx.now() },
    );
    touch(ctx, box);
    return { status: 201, data: { version: versionJson(ctx, box, versionOf(ctx, box, version)) } };
}

export function updateVersion(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    if (has(a, "description")) {
        ctx.db.run("UPDATE versions SET description = $d WHERE id = $id", {
            d: text(a.description, 20_000),
            id: v.id,
        });
    }
    return { data: { version: versionJson(ctx, box, versionOf(ctx, box, v.version)) } };
}

function setStatus(ctx: Ctx, box: BoxRow, v: VersionRow, status: VersionRow["status"]): Result {
    ctx.db.run(
        "UPDATE versions SET status = $s, released_at = COALESCE(released_at, $r) WHERE id = $id",
        { s: status, r: status === "active" ? ctx.now() : null, id: v.id },
    );
    touch(ctx, box);
    return { data: { version: versionJson(ctx, box, versionOf(ctx, box, v.version)) } };
}

export function releaseVersion(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    if (v.status === "active") throw conflict(`version ${v.version} is already released`);
    if (!providersOf(ctx, v.id).some(ready)) {
        throw conflict("add a provider with an uploaded file or a URL before releasing");
    }
    return setStatus(ctx, box, v, "active");
}

export function revokeVersion(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    if (v.status !== "active") throw conflict(`version ${v.version} is not released`);
    return setStatus(ctx, box, v, "revoked");
}

export function deleteVersion(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    // Deleting a version people may have installed takes an admin; unreleased ones don't.
    if (v.status !== "unreleased") requireScope(p, "admin", box.org_id);
    const keys = providersOf(ctx, v.id).map((x) => x.storage_key);
    ctx.db.run("DELETE FROM versions WHERE id = $id", { id: v.id });
    touch(ctx, box);
    return { data: { deleted: v.version }, after: deleteFiles(ctx, keys) };
}

// --- providers ----------------------------------------------------------------------------

function providerOf(ctx: Ctx, v: VersionRow, a: Args): ProviderRow {
    const row = ctx.db.get<ProviderRow>(
        "SELECT * FROM providers WHERE version_id = $v AND name = $n AND architecture = $a",
        { v: v.id, n: providerName(a.provider), a: architecture(a.architecture) },
    );
    if (!row) throw notFound("provider not found");
    return row;
}

function makeDefault(ctx: Ctx, row: ProviderRow): void {
    ctx.db.run(
        "UPDATE providers SET default_architecture = (id = $id) WHERE version_id = $v AND name = $n",
        { id: row.id, v: row.version_id, n: row.name },
    );
}

function externalUrl(value: unknown): string {
    if (typeof value !== "string" || value.length > 2000) throw badRequest("invalid url");
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw badRequest("invalid url");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw badRequest("url must start with https:// or http://");
    }
    if (url.username || url.password) throw badRequest("url must not contain credentials");
    return url.toString();
}

export function createProvider(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    const name = providerName(a.name);
    const arch = architecture(a.architecture ?? "amd64");
    const siblings = providersOf(ctx, v.id).filter((x) => x.name === name);
    if (siblings.some((x) => x.architecture === arch)) {
        throw conflict(`provider ${name} (${arch}) already exists in version ${v.version}`);
    }
    if (has(a, "checksum") !== has(a, "checksum_type")) {
        throw badRequest("give checksum_type and checksum together");
    }
    if (has(a, "checksum") && !has(a, "url")) {
        throw badRequest("a checksum here is only for a url; uploads are checked as they arrive");
    }
    const type = has(a, "checksum_type") ? checksumType(a.checksum_type) : null;
    const id = ctx.db.run(
        `INSERT INTO providers (version_id, name, architecture, default_architecture, url, checksum_type, checksum, created_at)
         VALUES ($v, $n, $a, $d, $url, $t, $c, $now)`,
        {
            v: v.id,
            n: name,
            a: arch,
            // The first architecture of a provider is its default (docs: boxes/architecture).
            d: siblings.length === 0 ? 1 : 0,
            url: has(a, "url") ? externalUrl(a.url) : null,
            t: type,
            c: type ? checksumValue(type, a.checksum) : null,
            now: ctx.now(),
        },
    ).id;
    const row = ctx.db.get<ProviderRow>("SELECT * FROM providers WHERE id = $id", {
        id,
    }) as ProviderRow;
    if (a.default_architecture === true) makeDefault(ctx, row);
    touch(ctx, box);
    return {
        status: 201,
        data: {
            provider: providerJson(
                ctx,
                box,
                v.version,
                providerOf(ctx, v, { provider: name, architecture: arch }),
            ),
        },
    };
}

export function updateProvider(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    const row = providerOf(ctx, v, a);
    if (a.default_architecture === true) makeDefault(ctx, row);
    else if (a.default_architecture === false && row.default_architecture === 1) {
        throw badRequest("make another architecture the default instead");
    }
    touch(ctx, box);
    return { data: { provider: providerJson(ctx, box, v.version, providerOf(ctx, v, a)) } };
}

export function deleteProvider(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    if (v.status !== "unreleased") requireScope(p, "admin", box.org_id);
    const row = providerOf(ctx, v, a);
    const upload = ctx.db.get<{ id: string }>("SELECT id FROM uploads WHERE provider_id = $id", {
        id: row.id,
    });
    ctx.db.run("DELETE FROM providers WHERE id = $id", { id: row.id });
    const next = providersOf(ctx, v.id).find((x) => x.name === row.name);
    if (row.default_architecture === 1 && next) makeDefault(ctx, next);
    touch(ctx, box);
    return {
        data: { deleted: `${row.name} (${row.architecture})` },
        after: async () => {
            await deleteFiles(ctx, [row.storage_key])();
            if (upload) rmSync(stagedPath(ctx, upload.id), { force: true });
        },
    };
}

// --- uploads ------------------------------------------------------------------------------

export interface UploadRow {
    id: string;
    provider_id: number;
    token_id: number | null;
    size: number;
    received: number;
    checksum_type: string;
    checksum: string;
    created_at: number;
    expires_at: number;
}

export function uploadJson(ctx: Ctx, u: UploadRow) {
    return {
        id: u.id,
        url: `${ctx.baseUrl}/api/v1/uploads/${u.id}`,
        size: u.size,
        received: u.received,
        checksum_type: u.checksum_type,
        checksum: u.checksum,
        expires_at: iso(u.expires_at),
    };
}

/** Bytes promised to uploads in progress that aren't on disk yet. */
function reservedBytes(ctx: Ctx, except: string | null): number {
    return (
        ctx.db.get<{ n: number | null }>(
            "SELECT SUM(size - received) AS n FROM uploads WHERE id != $id",
            { id: except ?? "" },
        )?.n ?? 0
    );
}

export function createUpload(ctx: Ctx, p: Principal, a: Args): Result {
    const box = boxForWrite(ctx, p, a, "upload");
    const v = versionOf(ctx, box, a.version);
    const row = providerOf(ctx, v, a);
    if (ready(row)) throw conflict("this provider already has a file; delete it to replace it");
    const type = checksumType(a.checksum_type);
    if (type !== "sha256" && type !== "sha512") {
        throw badRequest("uploads are checked with sha256 or sha512");
    }
    const checksum = checksumValue(type, a.checksum);
    const size = a.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
        throw badRequest("size must be the file's size in bytes");
    }
    if (size > ctx.maxBoxBytes) {
        throw new ApiError(413, `box files are limited to ${ctx.maxBoxBytes} bytes on this server`);
    }
    // Expired sessions stop counting now; their staged files go with the next sweep.
    ctx.db.run("DELETE FROM uploads WHERE expires_at <= $now", { now: ctx.now() });
    const existing = ctx.db.get<UploadRow>("SELECT * FROM uploads WHERE provider_id = $id", {
        id: row.id,
    });
    // The same file again resumes where it stopped; a different one starts over.
    if (existing && existing.size === size && existing.checksum === checksum) {
        return { data: { upload: uploadJson(ctx, existing) } };
    }
    const open = ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM uploads WHERE id != $id", {
        id: existing?.id ?? "",
    })?.n as number;
    if (open >= MAX_OPEN_UPLOADS) {
        throw new ApiError(503, "too many uploads in progress; try again later", 60);
    }
    mkdirSync(stagingDir(ctx), { recursive: true, mode: 0o700 });
    const fs = statfsSync(stagingDir(ctx));
    const free = Number(fs.bavail) * Number(fs.bsize);
    if (free - reservedBytes(ctx, existing?.id ?? null) - size < ctx.minFreeBytes) {
        throw new ApiError(507, "not enough free disk space on the server for this upload");
    }
    if (existing) ctx.db.run("DELETE FROM uploads WHERE id = $id", { id: existing.id });
    const id = randomUUID();
    const now = ctx.now();
    ctx.db.run(
        `INSERT INTO uploads (id, provider_id, token_id, size, checksum_type, checksum, created_at, expires_at)
         VALUES ($id, $p, $t, $size, $type, $sum, $now, $exp)`,
        {
            id,
            p: row.id,
            t: p.kind === "token" ? p.tokenId : null,
            size,
            type,
            sum: checksum,
            now,
            exp: now + UPLOAD_HOURS * 3_600_000,
        },
    );
    const upload = ctx.db.get<UploadRow>("SELECT * FROM uploads WHERE id = $id", {
        id,
    }) as UploadRow;
    return {
        status: 201,
        data: { upload: uploadJson(ctx, upload) },
        after: async () => {
            if (existing) rmSync(stagedPath(ctx, existing.id), { force: true });
            writeFileSync(stagedPath(ctx, id), "", { mode: 0o600 });
        },
    };
}

/** An upload session and its box, if `p` may write to it. */
export function uploadFor(ctx: Ctx, p: Principal, id: unknown) {
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw notFound("upload not found");
    const u = ctx.db.get<
        UploadRow & { box_id: number; version: string; provider: string; architecture: string }
    >(
        `SELECT u.*, v.box_id, v.version, p.name AS provider, p.architecture FROM uploads u
         JOIN providers p ON p.id = u.provider_id JOIN versions v ON v.id = p.version_id
         WHERE u.id = $id`,
        { id },
    );
    if (!u) throw notFound("upload not found");
    const box = ctx.db.get<BoxRow>(
        "SELECT b.*, o.name AS org FROM boxes b JOIN orgs o ON o.id = b.org_id WHERE b.id = $id",
        { id: u.box_id },
    ) as BoxRow;
    if (!allowed(p, "upload", box.org_id)) {
        if (p.kind === "anonymous") throw unauthorized();
        throw notFound("upload not found");
    }
    return { upload: u, box };
}

export function getUpload(ctx: Ctx, p: Principal, a: Args): Result {
    const { upload, box } = uploadFor(ctx, p, a.id);
    return {
        data: {
            upload: {
                ...uploadJson(ctx, upload),
                box: `${box.org}/${box.name}`,
                version: upload.version,
                provider: upload.provider,
                architecture: upload.architecture,
            },
        },
    };
}

export function cancelUpload(ctx: Ctx, p: Principal, a: Args): Result {
    const { upload } = uploadFor(ctx, p, a.id);
    ctx.db.run("DELETE FROM uploads WHERE id = $id", { id: upload.id });
    return {
        data: { cancelled: upload.id },
        after: async () => rmSync(stagedPath(ctx, upload.id), { force: true }),
    };
}

// --- tokens -------------------------------------------------------------------------------

interface TokenRow {
    id: number;
    name: string;
    hint: string;
    scope: Scope;
    org_id: number | null;
    org: string | null;
    created_at: number;
    expires_at: number | null;
    last_used_at: number | null;
    revoked_at: number | null;
}

const TOKEN_SELECT = "SELECT t.*, o.name AS org FROM tokens t LEFT JOIN orgs o ON o.id = t.org_id";

function tokenJson(t: TokenRow) {
    return {
        id: t.id,
        name: t.name,
        hint: t.hint,
        scope: t.scope,
        org: t.org,
        created_at: iso(t.created_at),
        expires_at: iso(t.expires_at),
        last_used_at: iso(t.last_used_at),
        revoked_at: iso(t.revoked_at),
    };
}

/** Admins of the whole server manage every token; an organisation's admins manage its tokens. */
function canManage(p: Principal, orgId: number | null): boolean {
    if (p.kind === "operator") return true;
    if (p.kind !== "token" || p.scope !== "admin") return false;
    return p.orgId === null || p.orgId === orgId;
}

export function listTokens(ctx: Ctx, p: Principal): Result {
    if (p.kind === "anonymous") throw unauthorized();
    if (p.kind === "token" && p.scope !== "admin") throw forbidden();
    const rows = ctx.db.all<TokenRow>(`${TOKEN_SELECT} ORDER BY t.revoked_at IS NOT NULL, t.id`);
    return { data: { tokens: rows.filter((t) => canManage(p, t.org_id)).map(tokenJson) } };
}

export function createToken(ctx: Ctx, p: Principal, a: Args): Result {
    const name = typeof a.name === "string" ? cleanLine(a.name, 100) : "";
    if (!name) throw badRequest("give the token a name, such as ci-uploads");
    const scope = a.scope;
    if (typeof scope !== "string" || !(SCOPES as readonly string[]).includes(scope)) {
        throw badRequest(`scope must be one of ${SCOPES.join(", ")}`);
    }
    let orgId: number | null = null;
    if (typeof a.org === "string" && a.org !== "") {
        orgId = orgForWrite(ctx, p, a.org, "admin").id;
    } else {
        requireServerAdmin(p);
    }
    let expires: number | null = null;
    if (a.expires_in_days !== undefined) {
        const days = a.expires_in_days;
        if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650) {
            throw badRequest("expires_in_days must be a whole number of days, 1 to 3650");
        }
        expires = ctx.now() + days * 86_400_000;
    }
    const secret = newToken();
    const id = ctx.db.run(
        `INSERT INTO tokens (name, hash, hint, scope, org_id, created_at, expires_at)
         VALUES ($n, $h, $hint, $s, $o, $now, $exp)`,
        {
            n: name,
            h: sha256(secret),
            hint: `${secret.slice(0, 3)}…${secret.slice(-4)}`,
            s: scope,
            o: orgId,
            now: ctx.now(),
            exp: expires,
        },
    ).id;
    const row = ctx.db.get<TokenRow>(`${TOKEN_SELECT} WHERE t.id = $id`, { id }) as TokenRow;
    return { status: 201, data: { token: { ...tokenJson(row), secret } } };
}

export function revokeToken(ctx: Ctx, p: Principal, a: Args): Result {
    const row = ctx.db.get<TokenRow>(`${TOKEN_SELECT} WHERE t.id = $id`, { id: Number(a.id) });
    if (!row || !canManage(p, row.org_id)) {
        if (p.kind === "anonymous") throw unauthorized();
        throw notFound("token not found");
    }
    ctx.db.run("UPDATE tokens SET revoked_at = COALESCE(revoked_at, $now) WHERE id = $id", {
        now: ctx.now(),
        id: row.id,
    });
    ctx.db.run("DELETE FROM sessions WHERE token_id = $id", { id: row.id });
    return {
        data: {
            token: tokenJson(
                ctx.db.get<TokenRow>(`${TOKEN_SELECT} WHERE t.id = $id`, {
                    id: row.id,
                }) as TokenRow,
            ),
        },
    };
}
