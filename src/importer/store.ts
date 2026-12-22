import { randomUUID } from "node:crypto";
import { mkdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import {
    type BoxRow,
    type Ctx,
    findVersion,
    type OrgRow,
    orgByName,
    type ProviderRow,
    type VersionRow,
} from "../core.ts";

// Writing imported boxes into the catalog. Importers run as the operator on the server's own
// database, so they write rows directly, inside transactions, after the same name checks the
// API makes.

export interface Target {
    org: string;
    box: string;
    version: string;
    provider: string;
    architecture: string;
    defaultArchitecture: boolean;
}

export const importDir = (ctx: Ctx) => join(ctx.dataDir, "import");

export function ensureBox(
    ctx: Ctx,
    org: string,
    box: string,
    o: { private: boolean; shortDescription: string; description: string },
): BoxRow {
    const now = ctx.now();
    return ctx.db.tx(() => {
        let orgRow = orgByName(ctx, org);
        if (!orgRow) {
            ctx.db.run("INSERT INTO orgs (name, created_at) VALUES ($n, $now)", { n: org, now });
            orgRow = orgByName(ctx, org) as OrgRow;
        }
        const find = () =>
            ctx.db.get<BoxRow>(
                "SELECT b.*, o.name AS org FROM boxes b JOIN orgs o ON o.id = b.org_id WHERE b.org_id = $o AND b.name = $n",
                { o: orgRow.id, n: box },
            );
        const existing = find();
        if (existing) return existing;
        ctx.db.run(
            `INSERT INTO boxes (org_id, name, short_description, description, private, created_at, updated_at)
             VALUES ($o, $n, $s, $d, $p, $now, $now)`,
            {
                o: orgRow.id,
                n: box,
                s: o.shortDescription,
                d: o.description,
                p: o.private ? 1 : 0,
                now,
            },
        );
        return find() as BoxRow;
    });
}

/** The version, created unreleased if missing. Equivalent spellings (1.0, 1.0.0) are one version. */
export function ensureVersion(
    ctx: Ctx,
    box: BoxRow,
    version: string,
    description: string,
): VersionRow {
    const found = findVersion(ctx, box.id, version);
    if (found) return found;
    ctx.db.run(
        "INSERT INTO versions (box_id, version, description, created_at) VALUES ($b, $v, $d, $now)",
        { b: box.id, v: version, d: description, now: ctx.now() },
    );
    return findVersion(ctx, box.id, version) as VersionRow;
}

export function findProvider(
    ctx: Ctx,
    versionId: number,
    name: string,
    arch: string,
): ProviderRow | undefined {
    return ctx.db.get<ProviderRow>(
        "SELECT * FROM providers WHERE version_id = $v AND name = $n AND architecture = $a",
        { v: versionId, n: name, a: arch },
    );
}

const hasFile = (p: ProviderRow | undefined) =>
    p !== undefined && (p.storage_key !== null || p.url !== null);

/** Whether a provider already has its file (under any spelling of the version), so a rerun skips it. */
export function alreadyImported(ctx: Ctx, t: Target): boolean {
    const box = ctx.db.get<{ id: number }>(
        "SELECT b.id FROM boxes b JOIN orgs o ON o.id = b.org_id WHERE o.name = $org AND b.name = $box",
        { org: t.org, box: t.box },
    );
    const version = box && findVersion(ctx, box.id, t.version);
    return (
        version !== undefined && hasFile(findProvider(ctx, version.id, t.provider, t.architecture))
    );
}

/** Refuses a file that is too large, or would leave less free disk than configured. */
export function checkRoom(ctx: Ctx, dir: string, size: number): void {
    if (size > ctx.maxBoxBytes)
        throw new Error(`larger than the ${ctx.maxBoxBytes}-byte limit (STOWYARD_MAX_BOX_SIZE)`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fs = statfsSync(dir);
    if (Number(fs.bavail) * Number(fs.bsize) - size < ctx.minFreeBytes) {
        throw new Error("not enough free disk space (STOWYARD_MIN_FREE_SPACE)");
    }
}

/** Moves a verified staged file into storage and records it as the target provider's file. */
export async function attach(
    ctx: Ctx,
    version: VersionRow,
    t: Target,
    staged: string,
    size: number,
    sha256: string,
): Promise<void> {
    if (size === 0) throw new Error("the file is empty");
    const taken = "this provider already has a file; a stored file is never replaced";
    if (hasFile(findProvider(ctx, version.id, t.provider, t.architecture))) throw new Error(taken);
    const key = `${randomUUID()}.box`;
    await ctx.storage.store(staged, key, size);
    const stored = ctx.db.tx(() => {
        const existing = findProvider(ctx, version.id, t.provider, t.architecture);
        if (existing) {
            // A provider waiting for its upload gets the file; one that has a file keeps it.
            const changed = ctx.db.run(
                `UPDATE providers SET storage_key = $k, size = $s, checksum_type = 'sha256', checksum = $c
                 WHERE id = $id AND storage_key IS NULL AND url IS NULL`,
                { k: key, s: size, c: sha256, id: existing.id },
            ).changes;
            if (changed === 0) return false;
        } else {
            const first = !ctx.db.get(
                "SELECT 1 FROM providers WHERE version_id = $v AND name = $n",
                {
                    v: version.id,
                    n: t.provider,
                },
            );
            ctx.db.run(
                `INSERT INTO providers (version_id, name, architecture, default_architecture, storage_key, size, checksum_type, checksum, created_at)
                 VALUES ($v, $n, $a, $d, $k, $s, 'sha256', $c, $now)`,
                {
                    v: version.id,
                    n: t.provider,
                    a: t.architecture,
                    d: first ? 1 : 0,
                    k: key,
                    s: size,
                    c: sha256,
                    now: ctx.now(),
                },
            );
        }
        const row = findProvider(ctx, version.id, t.provider, t.architecture) as ProviderRow;
        if (t.defaultArchitecture) {
            ctx.db.run(
                "UPDATE providers SET default_architecture = (id = $id) WHERE version_id = $v AND name = $n",
                { id: row.id, v: version.id, n: t.provider },
            );
        }
        ctx.db.run("UPDATE boxes SET updated_at = $now WHERE id = $b", {
            now: ctx.now(),
            b: version.box_id,
        });
        return true;
    });
    if (!stored) {
        await ctx.storage.remove(key);
        throw new Error(taken);
    }
}

/** Sets an imported version's status once all its files are in. */
export function setImportedStatus(
    ctx: Ctx,
    version: VersionRow,
    status: VersionRow["status"],
): void {
    // Only a version this import is still filling goes live; one revoked here stays revoked.
    if (version.status !== "unreleased" || status === "unreleased") return;
    ctx.db.run(
        "UPDATE versions SET status = $s, released_at = COALESCE(released_at, $r) WHERE id = $id",
        {
            s: status,
            r: ctx.now(),
            id: version.id,
        },
    );
}
