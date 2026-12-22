import { open, unlink } from "node:fs/promises";
import type { Readable } from "node:stream";
import {
    amzDate,
    authorization,
    type Credentials,
    EMPTY_SHA256,
    presign,
    sha256Hex,
    uriEncode,
} from "./sigv4.ts";
import { assertKey, type Storage } from "./types.ts";

export interface S3Config extends Credentials {
    /** Such as https://s3.eu-west-1.amazonaws.com or http://minio:9000. */
    endpoint: string;
    bucket: string;
    /** Prepended to every key, such as "stowyard/". */
    prefix: string;
    /** https://endpoint/bucket/key (true) or https://bucket.endpoint/key (false). */
    pathStyle: boolean;
}

/** S3 refuses parts under 5 MiB (except the last) and more than 10,000 parts. */
export const PART_SIZE = 16 * 1024 * 1024;
/** How long a download link handed to a client stays valid. */
export const SIGNED_URL_SECONDS = 600;

export class S3Error extends Error {}

/**
 * Box files in an S3-compatible bucket. Uploads go up in parts from the staging folder; downloads
 * are redirects to presigned URLs, so file bytes never pass through this server twice.
 */
export class S3Storage implements Storage {
    readonly kind = "s3";
    private readonly cfg: S3Config;
    private readonly fetch: typeof fetch;
    private readonly now: () => number;
    private readonly partSize: number;

    constructor(
        cfg: S3Config,
        fetchFn: typeof fetch = fetch,
        now: () => number = Date.now,
        partSize = PART_SIZE,
    ) {
        this.cfg = { ...cfg, endpoint: cfg.endpoint.replace(/\/+$/, "") };
        this.fetch = fetchFn;
        this.now = now;
        this.partSize = partSize;
    }

    private url(key: string | null, query: Record<string, string> = {}): URL {
        const base = new URL(this.cfg.endpoint);
        const object = key === null ? "" : uriEncode(this.cfg.prefix + key, true);
        const url = this.cfg.pathStyle
            ? new URL(`${base.origin}/${uriEncode(this.cfg.bucket)}${object ? `/${object}` : ""}`)
            : new URL(`${base.protocol}//${this.cfg.bucket}.${base.host}/${object}`);
        for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
        return url;
    }

    private async send(
        method: string,
        key: string | null,
        o: { query?: Record<string, string>; body?: Buffer } = {},
    ): Promise<Response> {
        const url = this.url(key, o.query);
        const ms = this.now();
        const payloadHash = o.body ? sha256Hex(o.body) : EMPTY_SHA256;
        const headers: Record<string, string> = {
            host: url.host,
            "x-amz-content-sha256": payloadHash,
            "x-amz-date": amzDate(ms).stamp,
        };
        headers.authorization = authorization(this.cfg, method, url, headers, payloadHash, ms);
        delete (headers as Record<string, string | undefined>).host;
        const res = await this.fetch(url, {
            method,
            headers,
            ...(o.body ? { body: new Uint8Array(o.body) } : {}),
            signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            const code = /<Code>([^<]{1,100})<\/Code>/.exec(text)?.[1] ?? "no error code";
            throw new S3Error(`S3 ${method} returned ${res.status} (${code})`);
        }
        return res;
    }

    async store(stagedPath: string, key: string, size: number): Promise<void> {
        assertKey(key);
        const file = await open(stagedPath, "r");
        try {
            if (size <= this.partSize) {
                const body = Buffer.alloc(size);
                await file.read(body, 0, size, 0);
                await this.send("PUT", key, { body });
            } else {
                await this.multipart(file, key, size);
            }
        } finally {
            await file.close();
        }
        await unlink(stagedPath);
    }

    private async multipart(
        file: import("node:fs/promises").FileHandle,
        key: string,
        size: number,
    ): Promise<void> {
        const created = await (await this.send("POST", key, { query: { uploads: "" } })).text();
        const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(created)?.[1];
        if (!uploadId) throw new S3Error("S3 did not return an upload ID");
        try {
            const parts: string[] = [];
            const buffer = Buffer.alloc(this.partSize);
            for (let offset = 0, n = 1; offset < size; offset += this.partSize, n++) {
                const length = Math.min(this.partSize, size - offset);
                await file.read(buffer, 0, length, offset);
                const res = await this.send("PUT", key, {
                    query: { partNumber: String(n), uploadId },
                    body: buffer.subarray(0, length),
                });
                const etag = res.headers.get("etag");
                if (!etag) throw new S3Error(`S3 returned no ETag for part ${n}`);
                parts.push(
                    `<Part><PartNumber>${n}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`,
                );
            }
            const body = Buffer.from(
                `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
            );
            const done = await (await this.send("POST", key, { query: { uploadId }, body })).text();
            // S3 can answer 200 and still report a failure in the body.
            if (/<Error>/.test(done)) throw new S3Error("S3 could not complete the upload");
        } catch (err) {
            await this.send("DELETE", key, { query: { uploadId } }).catch(() => {});
            throw err;
        }
    }

    async signedUrl(key: string): Promise<string> {
        assertKey(key);
        return presign(this.cfg, "GET", this.url(key), SIGNED_URL_SECONDS, this.now());
    }

    open(): Readable {
        throw new Error("S3 storage serves files through signed URLs");
    }

    async remove(key: string): Promise<void> {
        assertKey(key);
        await this.send("DELETE", key);
    }

    async check(): Promise<void> {
        await this.send("HEAD", null);
    }
}

/** ETags carry quotes, which are fine in XML text; only markup characters need escaping. */
function escapeXml(text: string): string {
    return text.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
}
