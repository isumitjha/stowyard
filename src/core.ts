import { type Auth, allowed, type Principal } from "./auth.ts";
import type { Db } from "./db.ts";
import { notFound } from "./errors.ts";
import { compareVersions } from "./gemver.ts";
import type { Limiter } from "./limits.ts";
import { boxName, orgName, versionName } from "./names.ts";
import type { Storage } from "./storage/types.ts";

/** Everything an operation needs: one per running server or CLI command. */
export interface Ctx {
    db: Db;
    auth: Auth;
    storage: Storage;
    limiter: Limiter;
    baseUrl: string;
    dataDir: string;
    maxBoxBytes: number;
    minFreeBytes: number;
    now: () => number;
}

export interface OrgRow {
    id: number;
    name: string;
    description: string;
    created_at: number;
}

export interface BoxRow {
    id: number;
    org_id: number;
    org: string;
    name: string;
    short_description: string;
    description: string;
    private: number;
    created_at: number;
    updated_at: number;
}

export type Status = "unreleased" | "active" | "revoked";

export interface VersionRow {
    id: number;
    box_id: number;
    version: string;
    description: string;
    status: Status;
    created_at: number;
    released_at: number | null;
}

export interface ProviderRow {
    id: number;
    version_id: number;
    name: string;
    architecture: string;
    default_architecture: number;
    storage_key: string | null;
    url: string | null;
    size: number | null;
    checksum_type: string | null;
    checksum: string | null;
    downloads: number;
    created_at: number;
}

const BOX_SELECT = "SELECT b.*, o.name AS org FROM boxes b JOIN orgs o ON o.id = b.org_id";

export const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function orgByName(ctx: Ctx, name: string): OrgRow | undefined {
    return ctx.db.get<OrgRow>("SELECT * FROM orgs WHERE name = $name", { name });
}

/** Whether `p` may see the box at all. Private boxes need a read token for their organisation. */
export function canSee(p: Principal, box: BoxRow): boolean {
    return box.private === 0 || allowed(p, "read", box.org_id);
}

/**
 * A box `p` may see, or 404. A private box someone can't see answers exactly like a missing one,
 * so nobody can find out which private boxes exist.
 */
export function visibleBox(ctx: Ctx, p: Principal, org: unknown, box: unknown): BoxRow {
    const row = ctx.db.get<BoxRow>(`${BOX_SELECT} WHERE o.name = $org AND b.name = $box`, {
        org: orgName(org),
        box: boxName(box),
    });
    if (!row || !canSee(p, row)) throw notFound("box not found");
    return row;
}

export function boxesIn(ctx: Ctx, where: string, params: Record<string, string | number>) {
    return ctx.db.all<BoxRow>(`${BOX_SELECT} WHERE ${where} ORDER BY o.name, b.name`, params);
}

/** Versions newest first, in the order the Vagrant CLI ranks them. */
export function versionsOf(ctx: Ctx, boxId: number): VersionRow[] {
    return ctx.db
        .all<VersionRow>("SELECT * FROM versions WHERE box_id = $id", { id: boxId })
        .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * A box's version by any spelling the Vagrant CLI treats as equal: 1.0 finds 1.0.0. Only one
 * spelling can exist, so this is never ambiguous.
 */
export function findVersion(ctx: Ctx, boxId: number, version: string): VersionRow | undefined {
    return ctx.db
        .all<VersionRow>("SELECT * FROM versions WHERE box_id = $id", { id: boxId })
        .find((v) => compareVersions(v.version, version) === 0);
}

export function versionOf(ctx: Ctx, box: BoxRow, version: unknown): VersionRow {
    const row = findVersion(ctx, box.id, versionName(version));
    if (!row) throw notFound("version not found");
    return row;
}

export function providersOf(ctx: Ctx, versionId: number): ProviderRow[] {
    return ctx.db.all<ProviderRow>(
        "SELECT * FROM providers WHERE version_id = $id ORDER BY name, default_architecture DESC, architecture",
        { id: versionId },
    );
}

/** Whether a provider has a file to download: uploaded here, or a URL elsewhere. */
export const ready = (p: ProviderRow) => p.storage_key !== null || p.url !== null;

/** Where the Vagrant CLI downloads a stored file; the path follows the old public registry. */
export function downloadUrl(ctx: Ctx, box: BoxRow, version: string, p: ProviderRow): string {
    if (p.url !== null) return p.url;
    return `${ctx.baseUrl}/${box.org}/boxes/${box.name}/versions/${version}/providers/${p.name}/${p.architecture}/vagrant.box`;
}

export function providerJson(ctx: Ctx, box: BoxRow, version: string, p: ProviderRow) {
    return {
        name: p.name,
        architecture: p.architecture,
        default_architecture: p.default_architecture === 1,
        hosted: p.storage_key !== null,
        ready: ready(p),
        size: p.size,
        checksum_type: p.checksum_type,
        checksum: p.checksum,
        download_url: ready(p) ? downloadUrl(ctx, box, version, p) : null,
        downloads: p.downloads,
        created_at: iso(p.created_at),
    };
}

export function versionJson(ctx: Ctx, box: BoxRow, v: VersionRow) {
    return {
        version: v.version,
        status: v.status,
        description: v.description,
        created_at: iso(v.created_at),
        released_at: iso(v.released_at),
        providers: providersOf(ctx, v.id).map((p) => providerJson(ctx, box, v.version, p)),
    };
}

export function boxSummary(ctx: Ctx, box: BoxRow) {
    const latest = versionsOf(ctx, box.id).find((v) => v.status === "active");
    return {
        tag: `${box.org}/${box.name}`,
        org: box.org,
        name: box.name,
        short_description: box.short_description,
        private: box.private === 1,
        latest_version: latest?.version ?? null,
        url: `${ctx.baseUrl}/${box.org}/${box.name}`,
        updated_at: iso(box.updated_at),
    };
}

/** A box with the versions `p` may see: unreleased and revoked ones only for uploaders. */
export function boxJson(ctx: Ctx, p: Principal, box: BoxRow) {
    const uploader = allowed(p, "upload", box.org_id);
    return {
        ...boxSummary(ctx, box),
        description: box.description,
        created_at: iso(box.created_at),
        versions: versionsOf(ctx, box.id)
            .filter((v) => uploader || v.status === "active")
            .map((v) => versionJson(ctx, box, v)),
    };
}
