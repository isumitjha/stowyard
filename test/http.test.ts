import { duplexPair } from "node:stream";
import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { createHttpServer } from "../src/node.ts";
import { BASE, publish, sha256, type World, world } from "./helpers.ts";

// Real HTTP/1.1 through Node's own parser and the streaming adapter, over an in-memory socket
// pair, so no port is bound. Requests are written the way curl writes them for the Vagrant CLI.

function connect(w: World) {
    const server = createHttpServer((req, ip) => w.app.web.handle(req, ip), {
        baseUrl: BASE,
        trustProxy: false,
        log: () => {},
    });
    return async (raw: Buffer | string): Promise<{ head: string; body: Buffer }> => {
        const [client, socket] = duplexPair();
        server.emit("connection", socket);
        const chunks: Buffer[] = [];
        client.on("data", (c: Buffer) => chunks.push(c));
        const ended = new Promise<void>((resolve) => {
            client.on("end", resolve);
            client.on("close", resolve);
        });
        client.write(raw);
        await ended;
        const all = Buffer.concat(chunks);
        const split = all.indexOf("\r\n\r\n");
        return { head: all.subarray(0, split).toString("latin1"), body: all.subarray(split + 4) };
    };
}

/** The body of a response sent with Transfer-Encoding: chunked. */
function dechunk(body: Buffer): Buffer {
    const out: Buffer[] = [];
    let at = 0;
    for (;;) {
        const eol = body.indexOf("\r\n", at);
        const size = Number.parseInt(body.subarray(at, eol).toString(), 16);
        if (!size) return Buffer.concat(out);
        out.push(body.subarray(eol + 2, eol + 2 + size));
        at = eol + 2 + size + 2;
    }
}

const request = (lines: string[], body: Buffer | string = "") =>
    Buffer.concat([
        Buffer.from(
            `${[...lines, "Host: boxes.example.com", "Connection: close"].join("\r\n")}\r\n\r\n`,
        ),
        Buffer.from(body),
    ]);

describe("over HTTP", () => {
    it("answers the CLI's HEAD probe and serves byte ranges from disk", async () => {
        const w = world();
        const file = Buffer.alloc(200_000, "v");
        file.write("START", 0);
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: file }],
            { private: false },
        );
        const send = connect(w);
        const head = await send(
            request([
                "HEAD /api/v2/vagrant/acme/base HTTP/1.1",
                "Accept: application/json",
                "User-Agent: Vagrant/2.4.9",
            ]),
        );
        expect(head.head).toMatch(/^HTTP\/1\.1 200 OK/);
        expect(head.head).toMatch(/content-type: application\/json/i);
        expect(head.body.length).toBe(0);
        const full = await send(
            request([
                "GET /acme/boxes/base/versions/1.0.0/providers/virtualbox/amd64/vagrant.box HTTP/1.1",
            ]),
        );
        expect(sha256(full.body)).toBe(sha256(file));
        const part = await send(
            request([
                "GET /acme/boxes/base/versions/1.0.0/providers/virtualbox/amd64/vagrant.box HTTP/1.1",
                "Range: bytes=199995-",
            ]),
        );
        expect(part.head).toMatch(/^HTTP\/1\.1 206/);
        expect(part.body.toString()).toBe("vvvvv");
    });

    it("streams an upload chunk through to disk, and closes the connection on a refused one", async () => {
        const w = world({ maxBoxBytes: 4 * 1024 * 1024 });
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        await w.call(OPERATOR, "createBox", { org: "acme", name: "base" });
        await w.call(OPERATOR, "createVersion", { org: "acme", box: "base", version: "1.0.0" });
        await w.call(OPERATOR, "createProvider", {
            org: "acme",
            box: "base",
            version: "1.0.0",
            name: "virtualbox",
            architecture: "amd64",
        });
        const token = await w.token("upload", "acme");
        const file = Buffer.alloc(3 * 1024 * 1024, 3);
        const start = await w.call(OPERATOR, "createUpload", {
            org: "acme",
            box: "base",
            version: "1.0.0",
            provider: "virtualbox",
            architecture: "amd64",
            size: file.length,
            checksum_type: "sha256",
            checksum: sha256(file),
        });
        const id = start.data.upload.id;
        const send = connect(w);
        const patch = (offset: number, body: Buffer) =>
            send(
                request(
                    [
                        `PATCH /api/v1/uploads/${id} HTTP/1.1`,
                        `Authorization: Bearer ${token}`,
                        `Upload-Offset: ${offset}`,
                        `Content-Length: ${body.length}`,
                        "Content-Type: application/offset+octet-stream",
                    ],
                    body,
                ),
            );
        const wrong = await patch(5, file.subarray(0, 10));
        expect(wrong.head).toMatch(/^HTTP\/1\.1 409/);
        expect(wrong.head).toMatch(/connection: close/i);
        const done = await patch(0, file);
        expect(done.head).toMatch(/^HTTP\/1\.1 201/);
        expect(done.head).toMatch(/transfer-encoding: chunked/i);
        expect(JSON.parse(dechunk(done.body).toString()).provider.checksum).toBe(sha256(file));
    });

    it("builds URLs on the configured origin, whatever Host the client sends", async () => {
        const w = world();
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("x") }],
            { private: false },
        );
        const send = connect(w);
        const raw = Buffer.from(
            "GET /api/v2/vagrant/acme/base HTTP/1.1\r\nHost: attacker.example\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
        );
        const res = await send(raw);
        const body = (
            /transfer-encoding: chunked/i.test(res.head) ? dechunk(res.body) : res.body
        ).toString();
        expect(body).toContain(`${BASE}/acme/boxes/base/`);
        expect(body).not.toContain("attacker.example");
    });
});
