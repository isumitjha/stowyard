import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Ctx } from "../core.ts";
import {
    architecture,
    boxName,
    CHECKSUM_HEX_LENGTH,
    CHECKSUM_TYPES,
    type ChecksumType,
    orgName,
    providerName,
    versionName,
} from "../names.ts";
import { cleanLine, cleanText } from "../text.ts";
import { digests } from "../uploads.ts";
import { FetchError, follow, type Pacer, type Transport } from "./net.ts";
import {
    alreadyImported,
    attach,
    checkRoom,
    ensureBox,
    ensureVersion,
    importDir,
    setImportedStatus,
    type Target,
} from "./store.ts";

// Import from the Vagrant Cloud API v2 (docs: vagrant-cloud/api/v2): GET /api/v2/user/:name lists
// an organisation's boxes, GET /api/v2/box/:name/:box returns each box with its versions and
// providers. Every file is then downloaded, checked against the published checksum, and stored.

export const DEFAULT_API = "https://vagrantcloud.com";
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const MAX_RETRIES = 5;

export interface VagrantCloudOptions {
    api: string;
    token: string | null;
    /** The organisation (user) to import from. */
    org: string;
    /** Only these boxes; null for all of the organisation's boxes. */
    boxes: string[] | null;
    /** The organisation to import into; the same name by default. */
    into: string | null;
    dryRun: boolean;
    allowHttp: boolean;
    transport: Transport;
    pacer: Pacer;
    out: (line: string) => void;
}

interface PlanItem extends Target {
    status: "active" | "revoked" | "unreleased";
    url: URL;
    checksumType: ChecksumType | null;
    checksum: string | null;
    done: boolean;
}

interface BoxPlan {
    org: string;
    box: string;
    private: boolean;
    shortDescription: string;
    description: string;
    versions: Map<string, { status: PlanItem["status"]; description: string; items: PlanItem[] }>;
}

export interface ImportSummary {
    boxes: number;
    versions: number;
    files: number;
    skipped: number;
    imported: number;
    failed: number;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");

async function readJson(o: VagrantCloudOptions, path: string): Promise<Json> {
    const base = new URL(o.api);
    const url = new URL(path, base);
    for (let attempt = 1; ; attempt++) {
        await o.pacer.wait();
        const res = await follow(o.transport, url, {
            token: o.token,
            tokenHost: base.host,
            allowHttp: o.allowHttp,
        });
        if (res.status === 429 && attempt <= MAX_RETRIES) {
            res.body.resume();
            const after = Number(res.headers["retry-after"]);
            const reset = Number(res.headers["x-ratelimit-reset"]) * 1000 - Date.now();
            const wait = Math.min(600_000, after > 0 ? after * 1000 : reset > 0 ? reset : 30_000);
            o.out(`  rate limited by ${base.host}; waiting ${Math.ceil(wait / 1000)}s`);
            await o.pacer.sleep(wait);
            continue;
        }
        if (res.status !== 200) {
            res.body.resume();
            const hint =
                res.status === 404 || res.status === 401
                    ? " (missing, or private: is VAGRANT_CLOUD_TOKEN set?)"
                    : "";
            throw new FetchError(`${base.host} answered ${res.status} for ${url.pathname}${hint}`);
        }
        const parts: Buffer[] = [];
        let size = 0;
        for await (const chunk of res.body) {
            size += (chunk as Buffer).length;
            if (size > MAX_JSON_BYTES)
                throw new FetchError(`answer for ${url.pathname} is too large`);
            parts.push(chunk as Buffer);
        }
        try {
            const parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
            if (typeof parsed === "object" && parsed !== null) return parsed as Json;
        } catch {}
        throw new FetchError(`answer for ${url.pathname} is not JSON`);
    }
}

/** Reads a box from the API into a plan, skipping anything malformed with a warning. */
function planBox(ctx: Ctx, o: VagrantCloudOptions, into: string, raw: Json): BoxPlan {
    const box = boxName(raw.name);
    const plan: BoxPlan = {
        org: into,
        box,
        private: raw.private !== false,
        shortDescription: cleanLine(str(raw.short_description), 200),
        description: cleanText(str(raw.description_markdown), 20_000),
        versions: new Map(),
    };
    for (const rv of Array.isArray(raw.versions) ? (raw.versions as Json[]) : []) {
        let version: string;
        try {
            version = versionName(str(rv.version ?? rv.number));
        } catch {
            o.out(
                `  skipped ${into}/${box} version ${JSON.stringify(rv.version)}: not a valid version`,
            );
            continue;
        }
        const status = rv.status === "active" || rv.status === "revoked" ? rv.status : "unreleased";
        const items: PlanItem[] = [];
        for (const rp of Array.isArray(rv.providers) ? (rv.providers as Json[]) : []) {
            try {
                const name = providerName(rp.name);
                const arch = architecture(rp.architecture ?? "unknown");
                const rawUrl = str(rp.download_url) || str(rp.url) || str(rp.original_url);
                const url = new URL(rawUrl);
                const type = (CHECKSUM_TYPES as readonly string[]).includes(str(rp.checksum_type))
                    ? (str(rp.checksum_type) as ChecksumType)
                    : null;
                const checksum =
                    type &&
                    new RegExp(`^[0-9a-fA-F]{${CHECKSUM_HEX_LENGTH[type]}}$`).test(str(rp.checksum))
                        ? str(rp.checksum).toLowerCase()
                        : null;
                const target: Target = {
                    org: into,
                    box,
                    version,
                    provider: name,
                    architecture: arch,
                    defaultArchitecture: rp.default_architecture !== false,
                };
                items.push({
                    ...target,
                    status,
                    url,
                    checksumType: checksum ? type : null,
                    checksum,
                    done: alreadyImported(ctx, target),
                });
            } catch {
                o.out(
                    `  skipped a provider of ${into}/${box} ${version}: malformed name, architecture or URL`,
                );
            }
        }
        plan.versions.set(version, {
            status,
            description: cleanText(str(rv.description_markdown), 20_000),
            items,
        });
    }
    return plan;
}

/** The response's strong ETag, or else its Last-Modified: what If-Range can check. */
function validatorOf(headers: import("node:http").IncomingHttpHeaders): string | null {
    const etag = headers.etag;
    if (typeof etag === "string" && !etag.startsWith("W/")) return etag;
    return typeof headers["last-modified"] === "string" ? headers["last-modified"] : null;
}

/**
 * Downloads `url` to `part`. A partial file from an earlier run is continued only when `resume`
 * is allowed and the server confirms (If-Range) that the file is still the one it started;
 * otherwise the download starts over. Returns the file's size.
 */
async function download(
    ctx: Ctx,
    o: VagrantCloudOptions,
    url: URL,
    part: string,
    resume: boolean,
): Promise<number> {
    const validatorFile = `${part}.validator`;
    const validator =
        resume && existsSync(validatorFile) ? readFileSync(validatorFile, "utf8") : "";
    let have = existsSync(part) ? statSync(part).size : 0;
    if (have > 0 && !validator) {
        await rm(part, { force: true });
        have = 0;
    }
    const res = await follow(o.transport, url, {
        token: o.token,
        tokenHost: new URL(o.api).host,
        allowHttp: o.allowHttp,
        ...(have > 0 ? { headers: { range: `bytes=${have}-`, "if-range": validator } } : {}),
    });
    const contentRange = String(res.headers["content-range"] ?? "");
    if (res.status === 416 && have > 0 && contentRange === `bytes */${have}`) {
        res.body.resume();
        return have;
    }
    const resuming = res.status === 206 && contentRange.startsWith(`bytes ${have}-`);
    if (res.status !== 200 && !resuming) {
        res.body.resume();
        // A partial answer that doesn't continue our file: start over next time.
        if (res.status === 206) await rm(part, { force: true });
        throw new FetchError(`download answered ${res.status}`);
    }
    if (!resuming) {
        const fresh = validatorOf(res.headers);
        if (fresh) writeFileSync(validatorFile, fresh, { mode: 0o600 });
        else await rm(validatorFile, { force: true });
    }
    const start = resuming ? have : 0;
    const length = Number(res.headers["content-length"]);
    if (Number.isFinite(length)) checkRoom(ctx, importDir(ctx), start + length);
    // Each chunk is written before the next is read, so a dropped connection keeps every byte
    // that arrived and the next run can continue from there.
    let size = start;
    const file = await open(part, resuming ? "a" : "w", 0o600);
    try {
        for await (const chunk of res.body) {
            size += (chunk as Buffer).length;
            if (size > ctx.maxBoxBytes)
                throw new FetchError("file is larger than STOWYARD_MAX_BOX_SIZE");
            await file.write(chunk as Buffer);
        }
    } finally {
        await file.close();
    }
    return size;
}

async function importItem(
    ctx: Ctx,
    o: VagrantCloudOptions,
    version: import("../core.ts").VersionRow,
    item: PlanItem,
) {
    // The source and its checksum are part of the name, so a partial file is only ever continued
    // from the same source, for the same published file.
    const id = createHash("sha256")
        .update(
            [
                `${item.org}/${item.box}/${item.version}/${item.provider}/${item.architecture}`,
                item.url.toString(),
                `${item.checksumType}:${item.checksum}`,
            ].join("\n"),
        )
        .digest("hex")
        .slice(0, 32);
    const part = join(importDir(ctx), `${id}.part`);
    checkRoom(ctx, importDir(ctx), 0);
    // Without a published checksum nothing could catch a spliced file, so never resume then.
    const size = await download(ctx, o, item.url, part, item.checksum !== null);
    const sums = await digests(part, item.checksumType ?? "sha256");
    await rm(`${part}.validator`, { force: true });
    if (item.checksum && sums.other !== item.checksum) {
        await rm(part, { force: true });
        throw new Error(
            `checksum mismatch (${item.checksumType} ${sums.other}, published ${item.checksum})`,
        );
    }
    await attach(ctx, version, item, part, size, sums.sha256);
}

/** Plans the import, prints it, and (unless a dry run) downloads and stores every missing file. */
export async function importVagrantCloud(ctx: Ctx, o: VagrantCloudOptions): Promise<ImportSummary> {
    const source = orgName(o.org);
    const into = orgName(o.into ?? source);
    const names = o.boxes
        ? o.boxes.map(boxName)
        : (
              ((await readJson(o, `/api/v2/user/${encodeURIComponent(source)}`)).boxes as
                  | Json[]
                  | undefined) ?? []
          ).map((b) => str(b.name));
    const plans: BoxPlan[] = [];
    for (const name of names) {
        try {
            const raw = await readJson(
                o,
                `/api/v2/box/${encodeURIComponent(source)}/${encodeURIComponent(boxName(name))}`,
            );
            plans.push(planBox(ctx, o, into, raw));
        } catch (err) {
            o.out(`  skipped box ${JSON.stringify(name)}: ${(err as Error).message}`);
        }
    }
    const summary: ImportSummary = {
        boxes: plans.length,
        versions: 0,
        files: 0,
        skipped: 0,
        imported: 0,
        failed: 0,
    };
    for (const plan of plans) {
        o.out(`${plan.org}/${plan.box}${plan.private ? " (private)" : ""}`);
        for (const [version, v] of plan.versions) {
            summary.versions++;
            for (const item of v.items) {
                summary.files++;
                if (item.done) summary.skipped++;
                const sum = item.checksum
                    ? `${item.checksumType} ${item.checksum.slice(0, 12)}…`
                    : "no published checksum";
                o.out(
                    `  ${version} ${v.status} ${item.provider} ${item.architecture}: ${item.done ? "already imported" : `${o.dryRun ? "would download" : "download"} (${sum})`}`,
                );
            }
        }
    }
    if (o.dryRun) return summary;
    for (const plan of plans) {
        const box = ensureBox(ctx, plan.org, plan.box, plan);
        for (const [version, v] of plan.versions) {
            const row = ensureVersion(ctx, box, version, v.description);
            let complete = true;
            for (const item of v.items) {
                if (item.done) continue;
                try {
                    await importItem(ctx, o, row, item);
                    summary.imported++;
                    o.out(
                        `  imported ${plan.org}/${plan.box} ${version} ${item.provider} ${item.architecture}`,
                    );
                } catch (err) {
                    complete = false;
                    summary.failed++;
                    o.out(
                        `  FAILED ${plan.org}/${plan.box} ${version} ${item.provider} ${item.architecture}: ${(err as Error).message}`,
                    );
                }
            }
            // A version goes live only when all of its files are in; a rerun finishes the rest.
            if (complete && v.items.length > 0) setImportedStatus(ctx, row, v.status);
        }
    }
    return summary;
}
