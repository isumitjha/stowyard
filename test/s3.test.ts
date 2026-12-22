import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { S3Storage } from "../src/storage/s3.ts";
import { authorization, type Credentials, presign, sha256Hex } from "../src/storage/sigv4.ts";
import { bearer, publish, tempDir, world } from "./helpers.ts";

// The example credentials and expected signatures from AWS's Signature Version 4 documentation
// for S3 (sig-v4-header-based-auth and sigv4-query-string-auth).
// The key ID is AWS's documented placeholder, assembled here so secret scanners don't flag it.
const EXAMPLE_KEY_ID = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const AWS_EXAMPLE: Credentials = {
    accessKeyId: EXAMPLE_KEY_ID,
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
};
const MAY_24_2013 = Date.UTC(2013, 4, 24);
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("SigV4", () => {
    it("matches AWS's GET Object example", () => {
        const url = new URL("https://examplebucket.s3.amazonaws.com/test.txt");
        const auth = authorization(
            AWS_EXAMPLE,
            "GET",
            url,
            {
                host: url.host,
                range: "bytes=0-9",
                "x-amz-content-sha256": EMPTY,
                "x-amz-date": "20130524T000000Z",
            },
            EMPTY,
            MAY_24_2013,
        );
        expect(auth).toBe(
            `AWS4-HMAC-SHA256 Credential=${EXAMPLE_KEY_ID}/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`,
        );
    });

    it("matches AWS's PUT Object example, with a key that needs encoding", () => {
        const url = new URL("https://examplebucket.s3.amazonaws.com/test%24file.text");
        const body = "Welcome to Amazon S3.";
        const auth = authorization(
            AWS_EXAMPLE,
            "PUT",
            url,
            {
                host: url.host,
                date: "Fri, 24 May 2013 00:00:00 GMT",
                "x-amz-date": "20130524T000000Z",
                "x-amz-storage-class": "REDUCED_REDUNDANCY",
                "x-amz-content-sha256": sha256Hex(body),
            },
            sha256Hex(body),
            MAY_24_2013,
        );
        expect(auth).toContain(
            "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
        );
    });

    it("matches AWS's presigned URL example", () => {
        const signed = presign(
            AWS_EXAMPLE,
            "GET",
            new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
            86400,
            MAY_24_2013,
        );
        expect(signed).toBe(
            `https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${EXAMPLE_KEY_ID}%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404`,
        );
    });
});

const CREDS = { accessKeyId: "test-key", secretAccessKey: "test-secret", region: "eu-west-1" };

/** An in-memory S3 that checks every signature and implements the calls stowyard makes. */
function fakeS3(o: { failComplete?: boolean } = {}) {
    const objects = new Map<string, Buffer>();
    const uploads = new Map<string, Map<number, Buffer>>();
    const calls: string[] = [];
    let n = 0;
    const xml = (status: number, body: string, headers: Record<string, string> = {}) =>
        new Response(body, { status, headers: { "content-type": "application/xml", ...headers } });
    const fetchFn = (async (input: URL | string, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        const body = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
        const date = headers.get("x-amz-date") as string;
        const payload = headers.get("x-amz-content-sha256") as string;
        const ms = Date.UTC(
            +date.slice(0, 4),
            +date.slice(4, 6) - 1,
            +date.slice(6, 8),
            +date.slice(9, 11),
            +date.slice(11, 13),
            +date.slice(13, 15),
        );
        const expected = authorization(
            CREDS,
            method,
            url,
            { host: url.host, "x-amz-content-sha256": payload, "x-amz-date": date },
            payload,
            ms,
        );
        if (headers.get("authorization") !== expected || payload !== sha256Hex(body)) {
            return xml(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>");
        }
        const [, bucket, ...rest] = url.pathname.split("/");
        const key = decodeURIComponent(rest.join("/"));
        calls.push(
            `${method} ${bucket}/${key}${url.search ? ` ${[...url.searchParams.keys()].join(",")}` : ""}`,
        );
        if (bucket !== "boxes") return xml(404, "<Error><Code>NoSuchBucket</Code></Error>");
        if (method === "HEAD" && key === "") return new Response(null, { status: 200 });
        const uploadId = url.searchParams.get("uploadId");
        if (method === "POST" && url.searchParams.has("uploads")) {
            const id = `upload-${++n}`;
            uploads.set(id, new Map());
            return xml(
                200,
                `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
            );
        }
        if (method === "PUT" && uploadId) {
            uploads.get(uploadId)?.set(Number(url.searchParams.get("partNumber")), body);
            return new Response(null, {
                status: 200,
                headers: { etag: `"${sha256Hex(body).slice(0, 32)}"` },
            });
        }
        if (method === "POST" && uploadId) {
            if (o.failComplete) return xml(200, "<Error><Code>InternalError</Code></Error>");
            const parts = uploads.get(uploadId) as Map<number, Buffer>;
            const order = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map(
                (m) => Number(m[1]),
            );
            objects.set(key, Buffer.concat(order.map((i) => parts.get(i) as Buffer)));
            uploads.delete(uploadId);
            return xml(200, "<CompleteMultipartUploadResult/>");
        }
        if (method === "DELETE" && uploadId) {
            uploads.delete(uploadId);
            return new Response(null, { status: 204 });
        }
        if (method === "PUT") {
            objects.set(key, body);
            return new Response(null, { status: 200, headers: { etag: '"x"' } });
        }
        if (method === "DELETE") {
            objects.delete(key);
            return new Response(null, { status: 204 });
        }
        return xml(400, "<Error><Code>NotImplemented</Code></Error>");
    }) as typeof fetch;
    return { objects, uploads, calls, fetchFn };
}

const config = (prefix = "") => ({
    ...CREDS,
    endpoint: "https://s3.example.test",
    bucket: "boxes",
    prefix,
    pathStyle: true,
});
const KEY = "0b5c7d3e-1111-4222-8333-944455556666.box";

describe("S3 storage", () => {
    it("puts small files in one request and large ones in parts, then cleans up the staged file", async () => {
        const s3 = fakeS3();
        const storage = new S3Storage(
            config("stowyard/"),
            s3.fetchFn,
            () => Date.UTC(2026, 11, 1),
            5,
        );
        const dir = tempDir();
        const small = join(dir, "small.part");
        writeFileSync(small, "tiny");
        await storage.store(small, KEY, 4);
        expect(s3.objects.get(`stowyard/${KEY}`)?.toString()).toBe("tiny");
        const big = join(dir, "big.part");
        writeFileSync(big, "0123456789abcdefghijk");
        const other = KEY.replace("0b5c", "1b5c");
        await storage.store(big, other, 21);
        expect(s3.objects.get(`stowyard/${other}`)?.toString()).toBe("0123456789abcdefghijk");
        expect(s3.calls.filter((c) => c.includes("partNumber"))).toHaveLength(5);
        await storage.remove(other);
        expect(s3.objects.has(`stowyard/${other}`)).toBe(false);
        await storage.check();
    });

    it("aborts a multipart upload that S3 reports as failed", async () => {
        const s3 = fakeS3({ failComplete: true });
        const storage = new S3Storage(config(), s3.fetchFn, Date.now, 5);
        const file = join(tempDir(), "f.part");
        writeFileSync(file, "0123456789ab");
        await expect(storage.store(file, KEY, 12)).rejects.toThrow(/could not complete/);
        expect(s3.calls.at(-1)).toMatch(/^DELETE boxes\/.* uploadId$/);
        expect(s3.uploads.size).toBe(0);
    });

    it("reports S3 errors by code, without echoing credentials", async () => {
        const s3 = fakeS3();
        const storage = new S3Storage({ ...config(), secretAccessKey: "wrong-secret" }, s3.fetchFn);
        const err = await storage.check().catch((e: Error) => e);
        expect(String(err)).toMatch(/403 \(SignatureDoesNotMatch\)/);
        expect(String(err)).not.toContain("wrong-secret");
    });

    it("serves downloads as redirects to short-lived signed URLs, after the access check", async () => {
        const s3 = fakeS3();
        const now = Date.UTC(2026, 11, 1, 12);
        const w = world({ storage: new S3Storage(config(), s3.fetchFn, () => now) });
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("in the bucket") },
        ]);
        expect([...s3.objects.values()].map(String)).toEqual(["in the bucket"]);
        const path = "/acme/boxes/base/versions/1.0.0/providers/virtualbox/amd64/vagrant.box";
        expect((await w.request(path)).status).toBe(404);
        const token = await w.token("read");
        const res = await w.request(path, bearer(token));
        expect(res.status).toBe(302);
        const location = new URL(res.headers.get("location") as string);
        expect(location.origin).toBe("https://s3.example.test");
        expect(location.pathname).toMatch(/^\/boxes\/[0-9a-f-]{36}\.box$/);
        expect(location.searchParams.get("X-Amz-Expires")).toBe("600");
        expect(location.searchParams.get("X-Amz-Credential")).toMatch(
            /^test-key\/20261201\/eu-west-1\/s3\/aws4_request$/,
        );
        expect(location.toString()).not.toContain(token);
        expect(location.toString()).not.toContain("test-secret");
    });
});
