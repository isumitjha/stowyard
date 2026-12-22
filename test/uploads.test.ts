import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { type Answer, bearer, publish, sha256, sha512, type World, world } from "./helpers.ts";

const BOX = { org: "acme", box: "base", version: "1.0.0" };
const PROVIDER = { ...BOX, provider: "virtualbox", architecture: "amd64" };
const UPLOAD_PATH = "/api/v1/boxes/acme/base/versions/1.0.0/providers/virtualbox/amd64/upload";
const DOWNLOAD = "/acme/boxes/base/versions/1.0.0/providers/virtualbox/amd64/vagrant.box";

async function ready(w: World): Promise<string> {
    await w.call(OPERATOR, "createOrg", { name: "acme" });
    await w.call(OPERATOR, "createBox", { org: "acme", name: "base" });
    await w.call(OPERATOR, "createVersion", BOX);
    await w.call(OPERATOR, "createProvider", { ...BOX, name: "virtualbox", architecture: "amd64" });
    return w.token("upload", "acme");
}

const start = (w: World, token: string, body: Record<string, unknown>) =>
    w.request(UPLOAD_PATH, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
    });

const chunk = (w: World, token: string, id: string, offset: number, bytes: Buffer) =>
    w.request(`/api/v1/uploads/${id}`, {
        method: "PATCH",
        headers: {
            authorization: `Bearer ${token}`,
            "upload-offset": String(offset),
            "content-type": "application/offset+octet-stream",
        },
        body: new Uint8Array(bytes),
    });

describe("uploads", () => {
    it("arrive in chunks, resume from the server's offset, and are verified at the end", async () => {
        const w = world();
        const token = await ready(w);
        const file = Buffer.from("0123456789abcdefghij".repeat(50));
        const res = await start(w, token, {
            size: file.length,
            checksum_type: "sha512",
            checksum: sha512(file),
        });
        expect(res.status).toBe(201);
        const { upload } = (await res.json()) as Answer;
        expect((await chunk(w, token, upload.id, 0, file.subarray(0, 300))).status).toBe(200);
        // A client that lost track (a dropped connection) asks, and resends from there.
        const wrong = await chunk(w, token, upload.id, 0, file.subarray(0, 300));
        expect(wrong.status).toBe(409);
        expect(((await wrong.json()) as Answer).error).toMatch(/has 300 bytes/);
        const state = (await (
            await w.request(`/api/v1/uploads/${upload.id}`, bearer(token))
        ).json()) as Answer;
        expect(state.upload.received).toBe(300);
        // Starting the same file again returns the same session: `stowyard push` resumes this way.
        const again = (await (
            await start(w, token, {
                size: file.length,
                checksum_type: "sha512",
                checksum: sha512(file),
            })
        ).json()) as Answer;
        expect(again.upload).toMatchObject({ id: upload.id, received: 300 });
        const done = await chunk(w, token, upload.id, 300, file.subarray(300));
        expect(done.status).toBe(201);
        const provider = ((await done.json()) as Answer).provider;
        expect(provider).toMatchObject({
            ready: true,
            hosted: true,
            size: file.length,
            checksum_type: "sha256",
            checksum: sha256(file),
        });
        await w.call(OPERATOR, "releaseVersion", BOX);
        const dl = await w.request(DOWNLOAD);
        expect(dl.status).toBe(404); // private box, no token
        const got = await w.request(DOWNLOAD, bearer(token));
        expect(Buffer.from(await got.arrayBuffer()).equals(file)).toBe(true);
        expect(readdirSync(join(w.dir, "staging"))).toEqual([]);
    });

    it("discard a file whose checksum does not match, leaving the provider without a file", async () => {
        const w = world();
        const token = await ready(w);
        const file = Buffer.from("the real box");
        const { upload } = (await (
            await start(w, token, {
                size: file.length,
                checksum_type: "sha256",
                checksum: sha256("something else"),
            })
        ).json()) as Answer;
        const res = await chunk(w, token, upload.id, 0, file);
        expect(res.status).toBe(422);
        expect(((await res.json()) as Answer).error).toMatch(/checksum mismatch.*discarded/);
        const box = (await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).data.box;
        expect(box.versions[0].providers[0]).toMatchObject({ ready: false, size: null });
        expect(existsSync(join(w.dir, "blobs")) ? readdirSync(join(w.dir, "blobs")) : []).toEqual(
            [],
        );
        expect(readdirSync(join(w.dir, "staging"))).toEqual([]);
        expect((await w.request(`/api/v1/uploads/${upload.id}`, bearer(token))).status).toBe(404);
    });

    it("refuse files over the size limit, and data past the declared size", async () => {
        const w = world({ maxBoxBytes: 1000 });
        const token = await ready(w);
        const big = await start(w, token, {
            size: 1001,
            checksum_type: "sha256",
            checksum: sha256("x"),
        });
        expect(big.status).toBe(413);
        const file = Buffer.alloc(100, 1);
        const { upload } = (await (
            await start(w, token, { size: 100, checksum_type: "sha256", checksum: sha256(file) })
        ).json()) as Answer;
        const over = await chunk(w, token, upload.id, 0, Buffer.alloc(150, 1));
        expect(over.status).toBe(413);
        expect(over.headers.get("connection")).toBe("close");
        // Nothing past the limit was kept, so the upload can still finish properly.
        const state = (await (
            await w.request(`/api/v1/uploads/${upload.id}`, bearer(token))
        ).json()) as Answer;
        expect(state.upload.received).toBe(0);
        expect((await chunk(w, token, upload.id, 0, file)).status).toBe(201);
    });

    it("refuse an upload that would leave the disk with less free space than configured", async () => {
        const w = world({ minFreeBytes: Number.MAX_SAFE_INTEGER });
        const token = await ready(w);
        const res = await start(w, token, {
            size: 10,
            checksum_type: "sha256",
            checksum: sha256("0123456789"),
        });
        expect(res.status).toBe(507);
    });

    it("need sha256 or sha512 and a well-formed checksum", async () => {
        const w = world();
        const token = await ready(w);
        expect(
            (await start(w, token, { size: 5, checksum_type: "md5", checksum: "0".repeat(32) }))
                .status,
        ).toBe(400);
        expect(
            (await start(w, token, { size: 5, checksum_type: "sha256", checksum: "abc" })).status,
        ).toBe(400);
        expect(
            (await start(w, token, { size: 0, checksum_type: "sha256", checksum: sha256("") }))
                .status,
        ).toBe(400);
    });

    it("are refused for a provider that already has a file", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") },
        ]);
        const r = await w.call(OPERATOR, "createUpload", {
            ...PROVIDER,
            size: 1,
            checksum_type: "sha256",
            checksum: sha256("b"),
        });
        expect(r.status).toBe(409);
    });
});

describe("downloads", () => {
    it("support the byte ranges curl sends to resume, and 416 once complete", async () => {
        const w = world();
        const file = Buffer.from("abcdefghijklmnopqrstuvwxyz");
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: file }],
            { private: false },
        );
        const part = await w.request(DOWNLOAD, { headers: { range: "bytes=10-" } });
        expect(part.status).toBe(206);
        expect(part.headers.get("content-range")).toBe("bytes 10-25/26");
        expect(await part.text()).toBe("klmnopqrstuvwxyz");
        const suffix = await w.request(DOWNLOAD, { headers: { range: "bytes=-3" } });
        expect(await suffix.text()).toBe("xyz");
        const done = await w.request(DOWNLOAD, { headers: { range: "bytes=26-" } });
        expect(done.status).toBe(416);
        expect(done.headers.get("content-range")).toBe("bytes */26");
        const head = await w.request(DOWNLOAD, { method: "HEAD" });
        expect([
            head.status,
            head.headers.get("content-length"),
            head.headers.get("accept-ranges"),
        ]).toEqual([200, "26", "bytes"]);
        // Resumed ranges and HEAD probes are not new downloads; a full GET is.
        const count = async () =>
            (await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).data.box.versions[0]
                .providers[0].downloads;
        expect(await count()).toBe(0);
        expect(await (await w.request(DOWNLOAD)).text()).toBe(file.toString());
        expect(await count()).toBe(1);
    });

    it("of unreleased and revoked versions are only for uploaders", async () => {
        const w = world();
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") }],
            { release: false, private: false },
        );
        expect((await w.request(DOWNLOAD)).status).toBe(404);
        const read = await w.token("read", "acme");
        expect((await w.request(DOWNLOAD, bearer(read))).status).toBe(404);
        const upload = await w.token("upload", "acme");
        expect((await w.request(DOWNLOAD, bearer(upload))).status).toBe(200);
        await w.call(OPERATOR, "releaseVersion", BOX);
        expect((await w.request(DOWNLOAD)).status).toBe(200);
        await w.call(OPERATOR, "revokeVersion", BOX);
        expect((await w.request(DOWNLOAD)).status).toBe(404);
    });

    it("of a provider with an external URL redirect there", async () => {
        const w = world();
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        await w.call(OPERATOR, "createBox", { org: "acme", name: "base", private: false });
        await w.call(OPERATOR, "createVersion", BOX);
        const url = "https://files.example.org/base-1.0.0.box";
        const r = await w.call(OPERATOR, "createProvider", {
            ...BOX,
            name: "virtualbox",
            architecture: "amd64",
            url,
            checksum_type: "sha256",
            checksum: sha256("x"),
        });
        expect(r.status).toBe(201);
        expect(r.data.provider.download_url).toBe(url);
        await w.call(OPERATOR, "releaseVersion", BOX);
        const res = await w.request(DOWNLOAD);
        expect([res.status, res.headers.get("location")]).toEqual([302, url]);
        const md = (await (
            await w.request("/api/v2/vagrant/acme/base", {
                headers: { accept: "application/json" },
            })
        ).json()) as Answer;
        expect(md.versions[0].providers[0].url).toBe(url);
        const bad = await w.call(OPERATOR, "createProvider", {
            ...BOX,
            name: "libvirt",
            url: "file:///etc/passwd",
        });
        expect(bad.status).toBe(400);
    });

    it("store files under random names, never under names from the request", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("payload") },
        ]);
        const files = readdirSync(join(w.dir, "blobs"));
        expect(files).toHaveLength(1);
        expect(files[0]).toMatch(/^[0-9a-f-]{36}\.box$/);
        expect(readFileSync(join(w.dir, "blobs", files[0] as string), "utf8")).toBe("payload");
    });
});

describe("upload sessions", () => {
    it("stop counting toward the limit once they expire", async () => {
        const w = world();
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        await w.call(OPERATOR, "createBox", { org: "acme", name: "base" });
        await w.call(OPERATOR, "createVersion", BOX);
        for (let i = 0; i < 17; i++) {
            await w.call(OPERATOR, "createProvider", {
                ...BOX,
                name: `p${i}`,
                architecture: "amd64",
            });
        }
        const begin = (i: number) =>
            w.call(OPERATOR, "createUpload", {
                ...BOX,
                provider: `p${i}`,
                architecture: "amd64",
                size: 1,
                checksum_type: "sha256",
                checksum: sha256("x"),
            });
        for (let i = 0; i < 16; i++) expect((await begin(i)).status).toBe(201);
        expect((await begin(16)).status).toBe(503);
        w.now.ms += 25 * 3_600_000;
        expect((await begin(16)).status).toBe(201);
    });
});

describe("download answers", () => {
    it("are one identical 404 for a missing, hidden or malformed version, provider or box", async () => {
        const w = world();
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("1") }],
            { private: false },
        );
        await publish(
            w,
            "acme/base",
            "2.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("2") }],
            { release: false },
        );
        await publish(w, "acme/base", "0.9.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("0") },
        ]);
        await w.call(OPERATOR, "revokeVersion", { ...BOX, version: "0.9.0" });
        await publish(w, "acme/secret", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("s") },
        ]);
        const url = (box: string, v: string, p = "virtualbox", a = "amd64") =>
            `/acme/boxes/${box}/versions/${v}/providers/${p}/${a}/vagrant.box`;
        const paths = [
            url("base", "2.0.0"),
            url("base", "0.9.0"),
            url("base", "3.0.0"),
            url("base", "1.0.0", "libvirt"),
            url("base", "1.0.0", "virtualbox", "arm64"),
            url("base", "1.0.0", "virtualbox", "nope"),
            url("secret", "1.0.0"),
            url("nothing", "1.0.0"),
            url("base", ".."),
        ];
        const answers = await Promise.all(
            paths.map(async (p) => {
                const r = await w.request(p);
                return `${r.status} ${await r.text()}`;
            }),
        );
        expect(new Set(answers)).toEqual(new Set([answers[0]]));
        expect(answers[0]).toMatch(/^404 /);
    });

    it("let shared caches keep only released files of public boxes", async () => {
        const w = world();
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("1") }],
            { private: false },
        );
        await publish(
            w,
            "acme/base",
            "2.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("2") }],
            { release: false },
        );
        const upload = await w.token("upload", "acme");
        const at = (v: string) =>
            `/acme/boxes/base/versions/${v}/providers/virtualbox/amd64/vagrant.box`;
        expect((await w.request(at("1.0.0"))).headers.get("cache-control")).toBe(
            "public, max-age=300",
        );
        const unreleased = await w.request(at("2.0.0"), bearer(upload));
        expect([unreleased.status, unreleased.headers.get("cache-control")]).toEqual([
            200,
            "private, no-store",
        ]);
    });
});
