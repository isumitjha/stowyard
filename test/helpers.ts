import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type App, openApp } from "../src/app.ts";
import { OPERATOR, type Principal } from "../src/auth.ts";
import type { Storage } from "../src/storage/types.ts";
import { appendChunk } from "../src/uploads.ts";

export const BASE = "https://boxes.example.com";
export const IP = "203.0.113.9";

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
export type Answer = any;

export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export const sha512 = (b: Buffer | string) => createHash("sha512").update(b).digest("hex");

export interface World {
    app: App;
    dir: string;
    now: { ms: number };
    call: (
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
        dryRun?: boolean,
    ) => Promise<{ status: number; data: Answer }>;
    /** A new token's secret. */
    token: (scope: "read" | "upload" | "admin", org?: string) => Promise<string>;
    request: (path: string, init?: RequestInit, ip?: string) => Promise<Response>;
}

export function tempDir(prefix = "stowyard-test-"): string {
    return mkdtempSync(join(tmpdir(), prefix));
}

export function world(
    o: { storage?: Storage; maxBoxBytes?: number; minFreeBytes?: number } = {},
): World {
    const dir = tempDir();
    const now = { ms: Date.UTC(2026, 11, 1, 12) };
    const app = openApp({
        dbPath: ":memory:",
        baseUrl: BASE,
        dataDir: dir,
        maxBoxBytes: o.maxBoxBytes ?? 1024 * 1024,
        minFreeBytes: o.minFreeBytes ?? 0,
        now: () => now.ms,
        ...(o.storage ? { storage: o.storage } : {}),
    });
    const call: World["call"] = async (who, op, params = {}, dryRun = false) =>
        app.api.call(who, IP, op, params, dryRun);
    return {
        app,
        dir,
        now,
        call,
        token: async (scope, org) => {
            const r = await call(OPERATOR, "createToken", {
                name: `${scope}-token`,
                scope,
                ...(org ? { org } : {}),
            });
            if (r.status !== 201) throw new Error(`token: ${JSON.stringify(r.data)}`);
            return r.data.token.secret;
        },
        request: (path, init = {}, ip = IP) =>
            app.web.handle(new Request(`${BASE}${path}`, init), ip),
    };
}

async function ok(p: Promise<{ status: number; data: Answer }>): Promise<Answer> {
    const r = await p;
    if (r.status >= 400) throw new Error(`setup failed: ${JSON.stringify(r.data)}`);
    return r.data;
}

/** Uploads `bytes` as the file of an existing provider, in one chunk. */
export async function upload(
    w: World,
    tag: string,
    version: string,
    provider: string,
    arch: string,
    bytes: Buffer,
) {
    const [org, box] = tag.split("/");
    const u = await ok(
        w.call(OPERATOR, "createUpload", {
            org,
            box,
            version,
            provider,
            architecture: arch,
            size: bytes.length,
            checksum_type: "sha256",
            checksum: sha256(bytes),
        }),
    );
    return appendChunk(w.app.ctx, OPERATOR, u.upload.id, 0, [new Uint8Array(bytes)]);
}

/**
 * Publishes a box: organisation, box, version, and one uploaded file per provider. Released
 * unless `release` is false.
 */
export async function publish(
    w: World,
    tag: string,
    version: string,
    providers: { name: string; arch: string; bytes: Buffer; default?: boolean }[],
    o: { private?: boolean; release?: boolean } = {},
) {
    const [org, box] = tag.split("/") as [string, string];
    if ((await w.call(OPERATOR, "listOrgs")).data.orgs.every((x: Answer) => x.name !== org)) {
        await ok(w.call(OPERATOR, "createOrg", { name: org }));
    }
    if ((await w.call(OPERATOR, "getBox", { org, box })).status === 404) {
        await ok(
            w.call(OPERATOR, "createBox", {
                org,
                name: box,
                short_description: `${box} box`,
                private: o.private ?? true,
            }),
        );
    }
    await ok(w.call(OPERATOR, "createVersion", { org, box, version }));
    for (const p of providers) {
        await ok(
            w.call(OPERATOR, "createProvider", {
                org,
                box,
                version,
                name: p.name,
                architecture: p.arch,
                ...(p.default ? { default_architecture: true } : {}),
            }),
        );
        await upload(w, tag, version, p.name, p.arch, p.bytes);
    }
    if (o.release !== false) await ok(w.call(OPERATOR, "releaseVersion", { org, box, version }));
}

export const bearer = (token: string, extra: Record<string, string> = {}) => ({
    headers: { authorization: `Bearer ${token}`, ...extra },
});
