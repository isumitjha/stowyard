import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readdir, rm } from "node:fs/promises";
import type { Principal } from "./auth.ts";
import { stagedPath, stagingDir, type UploadRow, uploadFor, uploadJson } from "./catalog.ts";
import { type Ctx, type ProviderRow, providerJson } from "./core.ts";
import { ApiError, conflict } from "./errors.ts";

/** Uploads a request is writing to right now; a second writer would corrupt the file. */
const busy = new Set<string>();

/** The SHA-256 and one other digest of a file, read once. */
export async function digests(
    path: string,
    other: string,
): Promise<{ sha256: string; other: string }> {
    const a = createHash("sha256");
    const b = createHash(other);
    for await (const chunk of createReadStream(path)) {
        a.update(chunk as Buffer);
        b.update(chunk as Buffer);
    }
    return { sha256: a.digest("hex"), other: b.digest("hex") };
}

/**
 * Appends one chunk to an upload, starting at `offset` (which must be what the server already
 * has). When the last byte arrives the file is checked against the declared checksum and moved
 * into storage; a mismatch discards it. Returns the session, or the provider once complete.
 */
export async function appendChunk(
    ctx: Ctx,
    p: Principal,
    id: string,
    offset: number,
    body: AsyncIterable<Uint8Array> | Iterable<Uint8Array> | null,
): Promise<{ status: number; data: unknown; headers: Record<string, string> }> {
    const { upload } = uploadFor(ctx, p, id);
    if (busy.has(upload.id)) throw conflict("another request is writing to this upload");
    if (!Number.isSafeInteger(offset) || offset !== upload.received) {
        throw new ApiError(409, `this upload has ${upload.received} bytes; send from there`);
    }
    busy.add(upload.id);
    let received = upload.received;
    try {
        const file = await open(stagedPath(ctx, upload.id), "r+");
        try {
            for await (const chunk of body ?? []) {
                if (received + chunk.length > upload.size) {
                    throw new ApiError(
                        413,
                        `this upload is ${upload.size} bytes; the data goes past that`,
                    );
                }
                await file.write(chunk, 0, chunk.length, received);
                received += chunk.length;
            }
        } catch (err) {
            // Keep what arrived intact: the client can ask for the offset and go on from there.
            await file.truncate(received);
            if ((err as NodeJS.ErrnoException).code === "ENOSPC") {
                throw new ApiError(507, "the server ran out of disk space");
            }
            throw err;
        } finally {
            await file.close();
            ctx.db.run(
                "UPDATE uploads SET received = $r, expires_at = MAX(expires_at, $exp) WHERE id = $id",
                { r: received, exp: ctx.now() + 3_600_000, id: upload.id },
            );
        }
        if (received < upload.size) {
            const fresh = ctx.db.get<UploadRow>("SELECT * FROM uploads WHERE id = $id", {
                id,
            }) as UploadRow;
            return {
                status: 200,
                data: { upload: uploadJson(ctx, fresh) },
                headers: { "upload-offset": String(received) },
            };
        }
        return await finish(ctx, upload);
    } finally {
        busy.delete(upload.id);
    }
}

async function finish(
    ctx: Ctx,
    upload: UploadRow,
): Promise<{ status: number; data: unknown; headers: Record<string, string> }> {
    const staged = stagedPath(ctx, upload.id);
    const sums = await digests(staged, upload.checksum_type);
    if (sums.other !== upload.checksum) {
        ctx.db.run("DELETE FROM uploads WHERE id = $id", { id: upload.id });
        await rm(staged, { force: true });
        throw new ApiError(
            422,
            `checksum mismatch: the file's ${upload.checksum_type} is ${sums.other}, expected ${upload.checksum}; the upload was discarded`,
        );
    }
    const key = `${randomUUID()}.box`;
    await ctx.storage.store(staged, key, upload.size);
    const changed = ctx.db.tx(() => {
        ctx.db.run("DELETE FROM uploads WHERE id = $id", { id: upload.id });
        return ctx.db.run(
            `UPDATE providers SET storage_key = $k, size = $size, checksum_type = 'sha256', checksum = $sum
             WHERE id = $id AND storage_key IS NULL AND url IS NULL`,
            { k: key, size: upload.size, sum: sums.sha256, id: upload.provider_id },
        ).changes;
    });
    if (changed === 0) {
        await ctx.storage.remove(key);
        throw conflict("the provider was deleted or given a file while this upload ran");
    }
    const row = ctx.db.get<ProviderRow & { version: string; box_id: number }>(
        `SELECT p.*, v.version, v.box_id FROM providers p JOIN versions v ON v.id = p.version_id WHERE p.id = $id`,
        { id: upload.provider_id },
    ) as ProviderRow & { version: string; box_id: number };
    const box = ctx.db.get<import("./core.ts").BoxRow>(
        "SELECT b.*, o.name AS org FROM boxes b JOIN orgs o ON o.id = b.org_id WHERE b.id = $id",
        { id: row.box_id },
    ) as import("./core.ts").BoxRow;
    ctx.db.run("UPDATE boxes SET updated_at = $now WHERE id = $id", { now: ctx.now(), id: box.id });
    return {
        status: 201,
        data: { provider: providerJson(ctx, box, row.version, row) },
        headers: { "upload-offset": String(upload.size) },
    };
}

/** Drops expired uploads and staged files that no upload owns. Safe to run at any time. */
export async function sweepUploads(ctx: Ctx): Promise<number> {
    const expired = ctx.db.all<{ id: string }>("SELECT id FROM uploads WHERE expires_at <= $now", {
        now: ctx.now(),
    });
    for (const { id } of expired) {
        if (busy.has(id)) continue;
        ctx.db.run("DELETE FROM uploads WHERE id = $id", { id });
    }
    const live = new Set(ctx.db.all<{ id: string }>("SELECT id FROM uploads").map((r) => r.id));
    let removed = 0;
    const names = await readdir(stagingDir(ctx)).catch(() => [] as string[]);
    for (const name of names) {
        const id = name.replace(/\.part$/, "");
        if (!name.endsWith(".part") || live.has(id) || busy.has(id)) continue;
        await rm(stagedPath(ctx, id), { force: true });
        removed++;
    }
    return removed;
}
