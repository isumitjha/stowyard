import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { HttpClient } from "../src/client.ts";
import { ARCHITECTURES } from "../src/names.ts";
import { type Answer, BASE, bearer, IP, publish, type World, world } from "./helpers.ts";

// Names reach the server in URLs, JSON bodies, imports and the CLI. Every one is checked against
// a strict pattern, and none is ever part of a file path.

const HOSTILE = [
    "..",
    ".",
    "../etc",
    "..%2F..%2Fetc",
    "%2e%2e",
    "a%2Fb",
    "a\\b",
    "a%00b",
    "%00",
    "a b",
    "-x",
    "a/../b",
];

describe("path traversal", () => {
    it("is refused in every part of a download URL", async () => {
        const w = world();
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") }],
            { private: false },
        );
        const token = await w.token("admin");
        const parts = ["acme", "base", "1.0.0", "virtualbox", "amd64"];
        for (const bad of HOSTILE) {
            for (let i = 0; i < parts.length; i++) {
                const p = [...parts];
                p[i] = bad;
                const path = `/${p[0]}/boxes/${p[1]}/versions/${p[2]}/providers/${p[3]}/${p[4]}/vagrant.box`;
                const res = await w.request(path, bearer(token));
                expect([400, 404], `${path} -> ${res.status}`).toContain(res.status);
            }
            const md = await w.request(`/api/v2/vagrant/acme/${bad}`, {
                headers: { accept: "application/json" },
            });
            expect([400, 404]).toContain(md.status);
        }
    });

    it("is refused when creating organisations, boxes, versions and providers", async () => {
        const w = world();
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        await w.call(OPERATOR, "createBox", { org: "acme", name: "base" });
        await w.call(OPERATOR, "createVersion", { org: "acme", box: "base", version: "1.0.0" });
        for (const bad of [
            "..",
            "../x",
            "a/b",
            "a\\b",
            "a\u0000b",
            ".hidden",
            "",
            "x".repeat(200),
        ]) {
            expect((await w.call(OPERATOR, "createOrg", { name: bad })).status).toBe(400);
            expect((await w.call(OPERATOR, "createBox", { org: "acme", name: bad })).status).toBe(
                400,
            );
            expect(
                (
                    await w.call(OPERATOR, "createVersion", {
                        org: "acme",
                        box: "base",
                        version: bad,
                    })
                ).status,
            ).toBe(400);
            expect(
                (
                    await w.call(OPERATOR, "createProvider", {
                        org: "acme",
                        box: "base",
                        version: "1.0.0",
                        name: bad,
                    })
                ).status,
            ).toBe(400);
        }
        expect(
            (
                await w.call(OPERATOR, "createProvider", {
                    org: "acme",
                    box: "base",
                    version: "1.0.0",
                    name: "virtualbox",
                    architecture: "../amd64",
                })
            ).status,
        ).toBe(400);
        // Organisation names can't shadow the app's own pages.
        for (const reserved of ["api", "static", "login", "tokens", "Healthz"]) {
            expect((await w.call(OPERATOR, "createOrg", { name: reserved })).status).toBe(400);
        }
    });

    it("is refused through the HTTP API with encoded separators", async () => {
        const w = world();
        const token = await w.token("admin");
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        const res = await w.request("/api/v1/boxes/acme/..%2F..%2Fstaging", bearer(token));
        expect(res.status).toBe(400);
        const upload = await w.request("/api/v1/uploads/..%2F..%2Fstowyard.db", {
            ...bearer(token),
            method: "PATCH",
            body: "x",
        });
        expect(upload.status).toBe(404);
        expect(readdirSync(w.dir).sort()).not.toContain("x");
    });

    it("is refused by the API client before anything is sent", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") },
        ]);
        const { client, sent } = await remote(w);
        // Unchecked, these two become GET /api/v1/tokens and DELETE /api/v1/tokens/1.
        expect((await client.call("getBox", { org: "..", box: "tokens" })).status).toBe(400);
        const revoke = {
            org: "..",
            box: "tokens",
            version: "..",
            provider: "..",
            architecture: "1",
        };
        expect((await client.call("deleteProvider", revoke)).status).toBe(400);
        for (const bad of ["..", ".", "a/b", "a\\b", "%2e%2e", "%2f", ""]) {
            const r = await client.call("getBox", { org: "acme", box: bad });
            expect([bad, r.status, r.data]).toEqual([
                bad,
                400,
                { error: expect.stringContaining("box can't be") },
            ]);
            const provider = { org: "acme", box: "base", version: "1.0.0", provider: "virtualbox" };
            const r2 = await client.call("deleteProvider", { ...provider, architecture: bad });
            expect(r2.status).toBe(400);
            expect((await client.uploadChunk(bad, 0, Buffer.from("x"))).status).toBe(400);
        }
        expect(sent).toEqual([]);
        expect((await client.call("listTokens", {})).status).toBe(200);
        // A base URL with a query would put the path into the query instead.
        const odd = await remote(w, `${BASE}/?x=`);
        expect((await odd.client.call("listOrgs", {})).status).toBe(400);
        expect(odd.sent).toEqual([]);
    });

    it("leaves every legal name intact in the API client's URLs", async () => {
        // Names use letters, digits, ".", "-" and "_" (names.ts), and never start with ".".
        const w = world();
        await w.call(OPERATOR, "createOrg", { name: "Acme_Corp-9" });
        const { client, sent } = await remote(w);
        const where = { org: "Acme_Corp-9", box: "Base.v2_x-y..", version: "10.0.0-rc.1" };
        expect((await client.call("createBox", { org: where.org, name: where.box })).status).toBe(
            201,
        );
        expect((await client.call("createVersion", where)).status).toBe(201);
        for (const architecture of ARCHITECTURES) {
            const provider = { ...where, name: "vmware_desktop-2", architecture };
            expect((await client.call("createProvider", provider)).status).toBe(201);
            const target = { ...where, provider: provider.name, architecture };
            const r = await client.call("updateProvider", {
                ...target,
                default_architecture: true,
            });
            expect([architecture, r.status]).toEqual([architecture, 200]);
        }
        const found = await client.call("getBox", { org: where.org, box: where.box });
        expect((found.data as Answer).box.versions[0].providers).toHaveLength(ARCHITECTURES.length);
        const boxPath = "/api/v1/boxes/Acme_Corp-9/Base.v2_x-y..";
        expect(sent[0]).toBe("POST /api/v1/boxes/Acme_Corp-9");
        expect(sent.slice(1).every((s) => s.split(" ")[1]?.startsWith(boxPath))).toBe(true);
        expect(sent).toContain(
            `PATCH ${boxPath}/versions/10.0.0-rc.1/providers/vmware_desktop-2/ppc64le`,
        );
    });

    it("never turns a request into a file path: stored files have server-chosen names", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") },
        ]);
        expect(readdirSync(join(w.dir, "blobs")).every((f) => /^[0-9a-f-]{36}\.box$/.test(f))).toBe(
            true,
        );
    });
});

/** An API client that talks to `w`'s server, and the requests it sent. */
async function remote(w: World, base = BASE) {
    const sent: string[] = [];
    const client = new HttpClient(base, await w.token("admin"), (async (
        url: string | URL | Request,
        init?: RequestInit,
    ) => {
        sent.push(`${init?.method} ${new URL(String(url)).pathname}`);
        return w.app.web.handle(new Request(url, init), IP);
    }) as typeof fetch);
    return { client, sent };
}
