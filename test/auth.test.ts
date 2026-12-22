import { describe, expect, it } from "vitest";
import { ANONYMOUS, OPERATOR } from "../src/auth.ts";
import { bearer, publish, world } from "./helpers.ts";

const JSON_ACCEPT = { accept: "application/json" };
const DOWNLOAD = "/acme/boxes/secret/versions/1.0.0/providers/virtualbox/amd64/vagrant.box";
const api = (token: string | null, method: string, body?: unknown) => ({
    method,
    headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function twoOrgs() {
    const w = world();
    await publish(w, "acme/secret", "1.0.0", [
        { name: "virtualbox", arch: "amd64", bytes: Buffer.from("acme") },
    ]);
    await publish(w, "other/thing", "1.0.0", [
        { name: "virtualbox", arch: "amd64", bytes: Buffer.from("other") },
    ]);
    return w;
}

describe("private boxes", () => {
    it("deny metadata, downloads and the API to callers without a read token for the org", async () => {
        const w = await twoOrgs();
        const otherOrg = await w.token("admin", "other");
        for (const auth of [null, otherOrg]) {
            const h = auth ? bearer(auth, JSON_ACCEPT) : { headers: JSON_ACCEPT };
            expect((await w.request("/api/v2/vagrant/acme/secret", h)).status).toBe(404);
            expect((await w.request("/acme/secret", h)).status).toBe(404);
            expect((await w.request(DOWNLOAD, h)).status).toBe(404);
            expect((await w.request(DOWNLOAD, { ...h, method: "HEAD" })).status).toBe(404);
            expect((await w.request("/api/v1/boxes/acme/secret", h)).status).toBe(404);
            const list = await (await w.request("/api/v1/boxes", h)).json();
            expect(JSON.stringify(list)).not.toContain("acme/secret");
        }
        const read = await w.token("read", "acme");
        expect((await w.request(DOWNLOAD, bearer(read))).status).toBe(200);
        const global = await w.token("read");
        expect((await w.request(DOWNLOAD, bearer(global))).status).toBe(200);
    });

    it("answer exactly like a box that doesn't exist", async () => {
        const w = await twoOrgs();
        const a = await w.request("/api/v2/vagrant/acme/secret", { headers: JSON_ACCEPT });
        const b = await w.request("/api/v2/vagrant/acme/nothing", { headers: JSON_ACCEPT });
        expect([a.status, await a.text()]).toEqual([b.status, await b.text()]);
    });

    it("ignore the web session cookie on the JSON API, so other sites can't use a signed-in browser", async () => {
        const w = await twoOrgs();
        const token = await w.token("admin");
        const session = w.app.ctx.auth.startSession(1);
        expect(session).toBeTruthy();
        const res = await w.request("/api/v1/boxes/acme/secret", {
            headers: { cookie: `__Host-sy_session=${session}` },
        });
        expect(res.status).toBe(404);
        expect((await w.request("/api/v1/boxes/acme/secret", bearer(token))).status).toBe(200);
    });
});

describe("token scopes", () => {
    it("read can download, upload can publish, admin can delete and manage tokens", async () => {
        const w = await twoOrgs();
        const read = await w.token("read", "acme");
        const upload = await w.token("upload", "acme");
        const admin = await w.token("admin", "acme");
        let n = 0;
        const newVersion = (t: string) =>
            w.request(
                "/api/v1/boxes/acme/secret/versions",
                api(t, "POST", { version: `2.0.${n++}` }),
            );
        expect((await newVersion(read)).status).toBe(403);
        expect((await newVersion(upload)).status).toBe(201);
        expect((await w.request("/api/v1/boxes/acme/secret", api(upload, "DELETE"))).status).toBe(
            403,
        );
        expect((await w.request("/api/v1/tokens", api(upload, "GET"))).status).toBe(403);
        expect(
            (await w.request("/api/v1/tokens", api(admin, "POST", { name: "ci", scope: "read" })))
                .status,
        ).toBe(403);
        expect(
            (
                await w.request(
                    "/api/v1/tokens",
                    api(admin, "POST", { name: "ci", scope: "read", org: "acme" }),
                )
            ).status,
        ).toBe(201);
        expect(
            (
                await w.request(
                    "/api/v1/tokens",
                    api(admin, "POST", { name: "x", scope: "read", org: "other" }),
                )
            ).status,
        ).toBe(404);
        expect((await w.request("/api/v1/orgs", api(admin, "POST", { name: "new" }))).status).toBe(
            403,
        );
        expect((await w.request("/api/v1/boxes/acme/secret", api(admin, "DELETE"))).status).toBe(
            200,
        );
    });

    it("an org's tokens can't touch another org, even its public boxes", async () => {
        const w = await twoOrgs();
        await w.call(OPERATOR, "updateBox", { org: "other", box: "thing", private: false });
        const upload = await w.token("upload", "acme");
        const res = await w.request(
            "/api/v1/boxes/other/thing/versions",
            api(upload, "POST", { version: "9.0.0" }),
        );
        expect(res.status).toBe(403);
        expect(
            (
                await w.request(
                    "/api/v1/boxes/other/thing/versions",
                    api(null, "POST", { version: "9.0.0" }),
                )
            ).status,
        ).toBe(401);
    });

    it("revoked and expired tokens stop working at once", async () => {
        const w = await twoOrgs();
        const r = await w.call(OPERATOR, "createToken", {
            name: "short",
            scope: "read",
            expires_in_days: 1,
        });
        const token = r.data.token.secret as string;
        expect((await w.request(DOWNLOAD, bearer(token))).status).toBe(200);
        w.now.ms += 86_400_000 + 1;
        expect((await w.request(DOWNLOAD, bearer(token))).status).toBe(401);
        const other = await w.token("read");
        expect((await w.request(DOWNLOAD, bearer(other))).status).toBe(200);
        await w.call(OPERATOR, "revokeToken", { id: 2 });
        expect((await w.request(DOWNLOAD, bearer(other))).status).toBe(401);
    });

    it("stores only a hash of each token and lists none of the secrets", async () => {
        const w = world();
        const token = await w.token("admin");
        const rows = JSON.stringify(w.app.db.all("SELECT * FROM tokens"));
        expect(rows).not.toContain(token);
        const list = await (await w.request("/api/v1/tokens", bearer(token))).text();
        expect(list).not.toContain(token);
        expect(list).toContain(`${token.slice(0, 3)}…${token.slice(-4)}`);
    });

    it("rate-limits guessing: after 20 unknown tokens an address gets 429, even with a good one", async () => {
        const w = await twoOrgs();
        const good = await w.token("read");
        for (let i = 0; i < 20; i++) {
            expect((await w.request(DOWNLOAD, bearer(`sy_wrong${i}`), "198.51.100.4")).status).toBe(
                401,
            );
        }
        const blocked = await w.request(DOWNLOAD, bearer(good), "198.51.100.4");
        expect(blocked.status).toBe(429);
        expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
        expect((await w.request(DOWNLOAD, bearer(good), "198.51.100.5")).status).toBe(200);
    });

    it("dry runs check permissions and change nothing", async () => {
        const w = await twoOrgs();
        const denied = await w.call(ANONYMOUS, "createOrg", { name: "x" }, true);
        expect(denied.status).toBe(401);
        const dry = await w.call(OPERATOR, "deleteBox", { org: "acme", box: "secret" }, true);
        expect(dry.status).toBe(200);
        expect((await w.call(OPERATOR, "getBox", { org: "acme", box: "secret" })).status).toBe(200);
    });
});

describe("what callers can see", () => {
    it("organisation box counts include only boxes the caller can see", async () => {
        const w = world();
        await publish(
            w,
            "acme/open",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("o") }],
            { private: false },
        );
        await publish(w, "acme/one", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("1") },
        ]);
        await publish(w, "acme/two", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("2") },
        ]);
        expect(await (await w.request("/api/v1/orgs")).json()).toMatchObject({
            orgs: [{ name: "acme", boxes: 1 }],
        });
        const read = await w.token("read", "acme");
        expect(await (await w.request("/api/v1/orgs", bearer(read))).json()).toMatchObject({
            orgs: [{ name: "acme", boxes: 3 }],
        });
    });

    it("an organisation's admin lists and revokes only that organisation's tokens", async () => {
        const w = await twoOrgs();
        const acmeAdmin = await w.token("admin", "acme");
        await w.token("read", "acme");
        await w.token("read", "other");
        await w.token("read");
        const listed = (
            (await (await w.request("/api/v1/tokens", bearer(acmeAdmin))).json()) as {
                tokens: { id: number; org: string | null }[];
            }
        ).tokens;
        expect(listed.map((t) => t.org)).toEqual(["acme", "acme"]);
        const all = (await w.call(OPERATOR, "listTokens")).data.tokens as {
            id: number;
            org: string | null;
        }[];
        const otherOrg = all.find((t) => t.org === "other")?.id;
        const global = all.find((t) => t.org === null)?.id;
        const own =
            all.find((t) => t.org === "acme" && t.id !== listed[0]?.id)?.id ?? listed[1]?.id;
        expect(
            (await w.request(`/api/v1/tokens/${otherOrg}`, api(acmeAdmin, "DELETE"))).status,
        ).toBe(404);
        expect((await w.request(`/api/v1/tokens/${global}`, api(acmeAdmin, "DELETE"))).status).toBe(
            404,
        );
        expect((await w.request(`/api/v1/tokens/${own}`, api(acmeAdmin, "DELETE"))).status).toBe(
            200,
        );
        const serverAdmin = await w.token("admin");
        expect(
            (await w.request(`/api/v1/tokens/${otherOrg}`, api(serverAdmin, "DELETE"))).status,
        ).toBe(200);
    });

    it("read tokens can't release, revoke or change a box, even a public one", async () => {
        const w = world();
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") }],
            { private: false },
        );
        const read = await w.token("read", "acme");
        expect(
            (await w.request("/api/v1/boxes/acme/base/versions/1.0.0/revoke", api(read, "POST")))
                .status,
        ).toBe(403);
        expect(
            (await w.request("/api/v1/boxes/acme/base", api(read, "PATCH", { private: true })))
                .status,
        ).toBe(403);
        expect(
            (await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).data.box,
        ).toMatchObject({ private: false, versions: [{ status: "active" }] });
    });

    it("deleting released versions and their providers takes an admin token", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") },
        ]);
        await publish(
            w,
            "acme/base",
            "2.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("b") }],
            { release: false },
        );
        const upload = await w.token("upload", "acme");
        const admin = await w.token("admin", "acme");
        const released = "/api/v1/boxes/acme/base/versions/1.0.0";
        expect(
            (await w.request(`${released}/providers/virtualbox/amd64`, api(upload, "DELETE")))
                .status,
        ).toBe(403);
        expect((await w.request(released, api(upload, "DELETE"))).status).toBe(403);
        expect(
            (await w.request("/api/v1/boxes/acme/base/versions/2.0.0", api(upload, "DELETE")))
                .status,
        ).toBe(200);
        expect(
            (await w.request(`${released}/providers/virtualbox/amd64`, api(admin, "DELETE")))
                .status,
        ).toBe(200);
        expect((await w.request(released, api(admin, "DELETE"))).status).toBe(200);
    });

    it("an upload in progress is reachable only with upload rights for its organisation", async () => {
        const w = await twoOrgs();
        await w.call(OPERATOR, "createVersion", { org: "acme", box: "secret", version: "2.0.0" });
        await w.call(OPERATOR, "createProvider", {
            org: "acme",
            box: "secret",
            version: "2.0.0",
            name: "virtualbox",
            architecture: "amd64",
        });
        const started = await w.call(OPERATOR, "createUpload", {
            org: "acme",
            box: "secret",
            version: "2.0.0",
            provider: "virtualbox",
            architecture: "amd64",
            size: 1,
            checksum_type: "sha256",
            checksum: "0".repeat(64),
        });
        const path = `/api/v1/uploads/${started.data.upload.id}`;
        const patch = (t: string | null) => ({
            ...api(t, "PATCH"),
            headers: { ...api(t, "PATCH").headers, "upload-offset": "0" },
            body: "x",
        });
        for (const t of [await w.token("read", "acme"), await w.token("upload", "other")]) {
            expect((await w.request(path, bearer(t))).status).toBe(404);
            expect((await w.request(path, patch(t))).status).toBe(404);
            expect((await w.request(path, api(t, "DELETE"))).status).toBe(404);
        }
        expect((await w.request(path)).status).toBe(401);
        expect((await w.request(path, patch(null))).status).toBe(401);
        expect((await w.request(path, bearer(await w.token("upload", "acme")))).status).toBe(200);
    });
});
