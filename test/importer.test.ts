import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import {
    type Fetched,
    isPrivateAddress,
    nodeTransport,
    Pacer,
    type Transport,
} from "../src/importer/net.ts";
import { importVagrantCloud, type VagrantCloudOptions } from "../src/importer/vagrant-cloud.ts";
import { type Answer, sha256, type World, world } from "./helpers.ts";

// The importer only ever sees recorded-shape fixtures here (test/fixtures/vagrant-cloud, shaped
// like the responses in the Vagrant Cloud API v2 docs); no test touches the network.

const fixture = (name: string) =>
    readFileSync(new URL(`./fixtures/vagrant-cloud/${name}`, import.meta.url));
const content = (box: string, v: string, p: string, a: string) =>
    Buffer.from(`vagrant-cloud:${box}:${v}:${p}:${a}`);
const TOKEN = "vc-token-for-tests";

interface Call {
    url: string;
    headers: Record<string, string>;
}

/**
 * A fake of the API host and the storage host its download URLs redirect to. `files` maps
 * "box/version/provider/arch" to the bytes served; `cut` serves only that many bytes once and
 * then fails, like a dropped connection.
 */
function fakeCloud(
    o: { cut?: number; tamper?: string; rateLimitOnce?: boolean; noRange?: boolean } = {},
) {
    const calls: Call[] = [];
    let cut = o.cut;
    let limited = !o.rateLimitOnce;
    const reply = (
        status: number,
        body: Buffer | string | Readable,
        headers: Record<string, string> = {},
    ): Fetched => ({
        status,
        headers,
        body: body instanceof Readable ? body : Readable.from([Buffer.from(body)]),
    });
    const transport: Transport = async (url, headers) => {
        calls.push({ url: url.toString(), headers });
        if (url.host === "vagrantcloud.com") {
            if (!limited) {
                limited = true;
                return reply(429, "slow down", { "retry-after": "7" });
            }
            const auth = headers.authorization === `Bearer ${TOKEN}`;
            if (url.pathname === "/api/v2/user/acme") return reply(200, fixture("user-acme.json"));
            if (url.pathname === "/api/v2/box/acme/base")
                return reply(200, fixture("box-acme-base.json"));
            if (url.pathname === "/api/v2/box/acme/tools")
                return auth ? reply(200, fixture("box-acme-tools.json")) : reply(404, "{}");
            const m =
                /^\/acme\/boxes\/(\w+)\/versions\/([^/]+)\/providers\/(\w+)\/(\w+)\/vagrant\.box$/.exec(
                    url.pathname,
                );
            if (m)
                return reply(302, "", {
                    location: `https://archivist.example.net/v2/object/${m.slice(1).join("-")}?sig=abc`,
                });
            return reply(404, "{}");
        }
        if (url.host === "archivist.example.net") {
            const [box, version, provider, arch] = (url.pathname.split("/").pop() as string).split(
                "-",
            ) as [string, string, string, string];
            let bytes = content(box, version, provider, arch);
            if (o.tamper === `${box}/${version}/${provider}/${arch}`)
                bytes = Buffer.from("tampered");
            const etag = `"${sha256(bytes).slice(0, 16)}"`;
            const range = /^bytes=(\d+)-$/.exec(headers.range ?? "");
            // Like S3: a Range is honoured only while If-Range still names this file.
            if (range && !o.noRange && headers["if-range"] === etag) {
                const from = Number(range[1]);
                return reply(206, bytes.subarray(from), {
                    "content-range": `bytes ${from}-${bytes.length - 1}/${bytes.length}`,
                    "content-length": String(bytes.length - from),
                    etag,
                });
            }
            if (cut !== undefined) {
                const n = cut;
                cut = undefined;
                async function* dropped() {
                    yield bytes.subarray(0, n);
                    throw new Error("connection reset");
                }
                return reply(200, Readable.from(dropped()), {
                    "content-length": String(bytes.length),
                    etag,
                });
            }
            return reply(200, bytes, { "content-length": String(bytes.length), etag });
        }
        throw new Error(`unexpected host ${url.host}`);
    };
    return { calls, transport };
}

function options(transport: Transport, extra: Partial<VagrantCloudOptions> = {}) {
    const lines: string[] = [];
    const slept: number[] = [];
    const o: VagrantCloudOptions = {
        api: "https://vagrantcloud.com",
        token: TOKEN,
        org: "acme",
        boxes: null,
        into: null,
        dryRun: false,
        allowHttp: false,
        transport,
        pacer: new Pacer(0, async (ms) => {
            slept.push(ms);
        }),
        out: (l) => lines.push(l),
        ...extra,
    };
    return { o, lines, slept };
}

const box = async (w: World, name: string) =>
    (await w.call(OPERATOR, "getBox", { org: "acme", box: name })).data.box;

describe("import from the Vagrant Cloud API", () => {
    it("dry run: plans every box, version and file and changes nothing", async () => {
        const w = world();
        const cloud = fakeCloud();
        const { o, lines } = options(cloud.transport, { dryRun: true });
        const summary = await importVagrantCloud(w.app.ctx, o);
        expect(summary).toEqual({
            boxes: 2,
            versions: 3,
            files: 5,
            skipped: 0,
            imported: 0,
            failed: 0,
        });
        expect(lines.join("\n")).toContain("1.2.3 active virtualbox arm64: would download (md5");
        expect(lines.join("\n")).toContain(
            'skipped acme/base version "latest": not a valid version',
        );
        expect(w.app.db.all("SELECT * FROM orgs")).toEqual([]);
        expect(cloud.calls.some((c) => c.url.includes("archivist"))).toBe(false);
    });

    it("imports boxes, versions, providers and architectures, verifying every checksum", async () => {
        const w = world();
        const cloud = fakeCloud();
        const { o } = options(cloud.transport);
        const summary = await importVagrantCloud(w.app.ctx, o);
        expect(summary).toMatchObject({ files: 5, imported: 5, failed: 0 });
        const base = await box(w, "base");
        expect(base).toMatchObject({
            private: false,
            short_description: "Acme base image",
            description: "Debian with the Acme agent.",
        });
        expect(base.versions.map((v: Answer) => [v.version, v.status])).toEqual([
            ["1.2.3", "active"],
            ["1.1.0", "revoked"],
        ]);
        const providers = base.versions[0].providers.map((p: Answer) => [
            p.name,
            p.architecture,
            p.default_architecture,
            p.checksum,
        ]);
        expect(providers).toEqual([
            ["libvirt", "unknown", true, sha256(content("base", "1.2.3", "libvirt", "unknown"))],
            ["virtualbox", "amd64", true, sha256(content("base", "1.2.3", "virtualbox", "amd64"))],
            ["virtualbox", "arm64", false, sha256(content("base", "1.2.3", "virtualbox", "arm64"))],
        ]);
        expect((await box(w, "tools")).private).toBe(true);
        const dl = await w.request(
            "/acme/boxes/base/versions/1.2.3/providers/virtualbox/arm64/vagrant.box",
        );
        expect(
            Buffer.from(await dl.arrayBuffer()).equals(
                content("base", "1.2.3", "virtualbox", "arm64"),
            ),
        ).toBe(true);
    });

    it("sends the token to the API host only, never to the storage host it redirects to", async () => {
        const w = world();
        const cloud = fakeCloud();
        await importVagrantCloud(w.app.ctx, options(cloud.transport).o);
        const api = cloud.calls.filter((c) => c.url.startsWith("https://vagrantcloud.com/"));
        const storage = cloud.calls.filter((c) =>
            c.url.startsWith("https://archivist.example.net/"),
        );
        expect(api.length).toBeGreaterThan(0);
        expect(storage.length).toBe(5);
        expect(api.every((c) => c.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
        expect(storage.every((c) => c.headers.authorization === undefined)).toBe(true);
    });

    it("resumes: a dropped download continues with a Range request, and a rerun skips what is done", async () => {
        const w = world();
        const cloud = fakeCloud({ cut: 10 });
        const first = await importVagrantCloud(
            w.app.ctx,
            options(cloud.transport, { boxes: ["base"] }).o,
        );
        expect(first.failed).toBe(1);
        // The version with the failed file stays unreleased until it is complete.
        expect(
            (await box(w, "base")).versions.find((v: Answer) => v.version === "1.2.3").status,
        ).toBe("unreleased");
        const parts = readdirSync(join(w.dir, "import")).filter((f) => f.endsWith(".part"));
        expect(parts).toHaveLength(1);
        const partial = statSync(join(w.dir, "import", parts[0] as string)).size;
        expect(partial).toBeGreaterThan(0);
        const again = fakeCloud();
        const second = await importVagrantCloud(
            w.app.ctx,
            options(again.transport, { boxes: ["base"] }).o,
        );
        expect(second).toMatchObject({ skipped: 3, imported: 1, failed: 0 });
        expect(again.calls.find((c) => c.headers.range)?.headers.range).toBe(`bytes=${partial}-`);
        expect((await box(w, "base")).versions.map((v: Answer) => v.status)).toEqual([
            "active",
            "revoked",
        ]);
        const third = await importVagrantCloud(
            w.app.ctx,
            options(fakeCloud().transport, { boxes: ["base"] }).o,
        );
        expect(third).toMatchObject({ skipped: 4, imported: 0 });
    });

    it("starts a download over when the server ignores the Range request", async () => {
        const w = world();
        await importVagrantCloud(
            w.app.ctx,
            options(fakeCloud({ cut: 5 }).transport, { boxes: ["base"] }).o,
        );
        const second = await importVagrantCloud(
            w.app.ctx,
            options(fakeCloud({ noRange: true }).transport, { boxes: ["base"] }).o,
        );
        expect(second.failed).toBe(0);
        const v = (await box(w, "base")).versions[0];
        expect(v.providers.every((p: Answer) => p.ready)).toBe(true);
    });

    it("refuses a file that doesn't match the published checksum", async () => {
        const w = world();
        const { o, lines } = options(
            fakeCloud({ tamper: "base/1.2.3/virtualbox/amd64" }).transport,
            { boxes: ["base"] },
        );
        const summary = await importVagrantCloud(w.app.ctx, o);
        expect(summary.failed).toBe(1);
        expect(lines.join("\n")).toMatch(
            /FAILED acme\/base 1\.2\.3 virtualbox amd64: checksum mismatch/,
        );
        expect(
            existsSync(join(w.dir, "import")) &&
                readdirSync(join(w.dir, "import")).some((f) => f.endsWith(".part")),
        ).toBe(false);
    });

    it("waits when rate limited, and keeps API requests apart", async () => {
        const w = world();
        const { o, slept } = options(fakeCloud({ rateLimitOnce: true }).transport, {
            dryRun: true,
            boxes: ["base"],
        });
        await importVagrantCloud(w.app.ctx, o);
        expect(slept).toContain(7000);
        const times: number[] = [];
        let clock = 0;
        const pacer = new Pacer(
            1000,
            async (ms) => {
                clock += ms;
            },
            () => clock,
        );
        for (let i = 0; i < 3; i++) {
            await pacer.wait();
            times.push(clock);
        }
        expect(times).toEqual([0, 1000, 2000]);
    });

    it("imports into another organisation name, and reports private boxes it can't see", async () => {
        const w = world();
        const { o, lines } = options(fakeCloud().transport, { token: null, into: "mirror" });
        const summary = await importVagrantCloud(w.app.ctx, o);
        expect(summary.boxes).toBe(1);
        expect(lines.join("\n")).toMatch(/skipped box "tools": .*404.*VAGRANT_CLOUD_TOKEN/);
        expect((await w.call(OPERATOR, "getBox", { org: "mirror", box: "base" })).status).toBe(200);
    });
});

describe("network safety", () => {
    it("refuses plain http and credentials in URLs from the API", async () => {
        const w = world();
        const http: Transport = async (url) => {
            if (url.pathname === "/api/v2/box/acme/base") {
                const body = JSON.parse(fixture("box-acme-base.json").toString());
                body.versions[0].providers[0].download_url = "http://insecure.example.net/x.box";
                return {
                    status: 200,
                    headers: {},
                    body: Readable.from([Buffer.from(JSON.stringify(body))]),
                };
            }
            return fakeCloud().transport(url, {});
        };
        const { o, lines } = options(http, { boxes: ["base"] });
        const s = await importVagrantCloud(w.app.ctx, o);
        expect(s.failed).toBe(1);
        expect(lines.join("\n")).toMatch(/refusing http:\/\/ URL/);
    });

    it("classifies loopback, private, link-local and mapped addresses as private", () => {
        for (const ip of [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "::",
            "fe80::1",
            "fd00::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "224.0.0.1",
            "not-an-ip",
        ]) {
            expect(isPrivateAddress(ip), ip).toBe(true);
        }
        for (const ip of ["93.184.215.14", "2606:4700::6810:85e5", "8.8.8.8"])
            expect(isPrivateAddress(ip), ip).toBe(false);
    });

    it("refuses to connect to a private address, such as a cloud metadata service", async () => {
        const transport = nodeTransport({ allowPrivate: false, timeoutMs: 1000 });
        await expect(
            transport(new URL("http://169.254.169.254/latest/meta-data/"), {}),
        ).rejects.toThrow(/private address/);
        await expect(transport(new URL("https://[::1]/"), {})).rejects.toThrow(/private address/);
    });
});

/**
 * One public box acme/solo whose only file comes from `source`, with an ETag per content. A Range
 * is honoured unless If-Range names other content; `cut` drops the connection once.
 */
function oneFile(o: { source: string; bytes: Buffer; published: Buffer | null; cut?: number }) {
    const calls: Call[] = [];
    let cut = o.cut;
    const transport: Transport = async (url, headers) => {
        calls.push({ url: url.toString(), headers });
        const ok = (
            status: number,
            body: Buffer | Readable,
            h: Record<string, string> = {},
        ): Fetched => ({
            status,
            headers: h,
            body: body instanceof Readable ? body : Readable.from([body]),
        });
        if (url.toString() === "https://vagrantcloud.com/api/v2/box/acme/solo") {
            const provider = {
                name: "virtualbox",
                architecture: "amd64",
                default_architecture: true,
                download_url: o.source,
                checksum_type: o.published ? "sha256" : null,
                checksum: o.published ? sha256(o.published) : null,
            };
            const box = {
                name: "solo",
                private: false,
                versions: [{ version: "1.0.0", status: "active", providers: [provider] }],
            };
            return ok(200, Buffer.from(JSON.stringify(box)));
        }
        if (url.toString() !== o.source) throw new Error(`unexpected ${url}`);
        const etag = `"${sha256(o.bytes).slice(0, 16)}"`;
        const range = /^bytes=(\d+)-$/.exec(headers.range ?? "");
        if (range && (headers["if-range"] === undefined || headers["if-range"] === etag)) {
            const from = Number(range[1]);
            return ok(206, o.bytes.subarray(from), {
                "content-range": `bytes ${from}-${o.bytes.length - 1}/${o.bytes.length}`,
                etag,
            });
        }
        if (cut !== undefined) {
            const n = cut;
            cut = undefined;
            const bytes = o.bytes;
            async function* dropped() {
                yield bytes.subarray(0, n);
                throw new Error("connection reset");
            }
            return ok(200, Readable.from(dropped()), { etag });
        }
        return ok(200, o.bytes, { etag });
    };
    return { calls, transport };
}

const A = Buffer.from("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
const B = Buffer.from("BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB");
const SOLO = "/acme/boxes/solo/versions/1.0.0/providers/virtualbox/amd64/vagrant.box";
const soloRun = (w: World, f: ReturnType<typeof oneFile>) =>
    importVagrantCloud(w.app.ctx, options(f.transport, { boxes: ["solo"] }).o);
const ranged = (f: ReturnType<typeof oneFile>) =>
    f.calls.filter((c) => c.headers.range !== undefined);

describe("resuming an interrupted download", () => {
    it("never continues a partial file from a different source", async () => {
        const w = world();
        expect(
            (
                await soloRun(
                    w,
                    oneFile({
                        source: "https://mirror-a.example.net/solo.box",
                        bytes: A,
                        published: A,
                        cut: 10,
                    }),
                )
            ).failed,
        ).toBe(1);
        const second = oneFile({
            source: "https://mirror-b.example.net/solo.box",
            bytes: B,
            published: B,
        });
        expect((await soloRun(w, second)).imported).toBe(1);
        expect(ranged(second)).toEqual([]);
        expect(Buffer.from(await (await w.request(SOLO)).arrayBuffer()).equals(B)).toBe(true);
    });

    it("continues only while the server confirms it is the same file (If-Range)", async () => {
        const w = world();
        // The source served the wrong file at first, and then the right one.
        expect(
            (
                await soloRun(
                    w,
                    oneFile({
                        source: "https://files.example.net/solo.box",
                        bytes: A,
                        published: B,
                        cut: 10,
                    }),
                )
            ).failed,
        ).toBe(1);
        const second = oneFile({
            source: "https://files.example.net/solo.box",
            bytes: B,
            published: B,
        });
        expect(await soloRun(w, second)).toMatchObject({ imported: 1, failed: 0 });
        expect(ranged(second)[0]?.headers["if-range"]).toBe(`"${sha256(A).slice(0, 16)}"`);
        expect(Buffer.from(await (await w.request(SOLO)).arrayBuffer()).equals(B)).toBe(true);
    });

    it("starts over when no checksum is published, since nothing could catch a spliced file", async () => {
        const w = world();
        expect(
            (
                await soloRun(
                    w,
                    oneFile({
                        source: "https://files.example.net/solo.box",
                        bytes: A,
                        published: null,
                        cut: 10,
                    }),
                )
            ).failed,
        ).toBe(1);
        const second = oneFile({
            source: "https://files.example.net/solo.box",
            bytes: B,
            published: null,
        });
        expect((await soloRun(w, second)).imported).toBe(1);
        expect(ranged(second)).toEqual([]);
        expect(Buffer.from(await (await w.request(SOLO)).arrayBuffer()).equals(B)).toBe(true);
    });
});

describe("DNS checks", () => {
    it("refuses a host name that resolves to a private address", async () => {
        const transport = nodeTransport({ allowPrivate: false, timeoutMs: 2000 });
        await expect(transport(new URL("https://localhost:9/box"), {})).rejects.toThrow(
            /localhost resolves to a private address/,
        );
    });
});
