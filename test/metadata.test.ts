import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { type Answer, BASE, bearer, publish, world } from "./helpers.ts";
import { boxAdd, legacyBoxAdd, type Md } from "./vagrant-cli.ts";

const FIXTURE = JSON.parse(
    readFileSync(new URL("./fixtures/metadata.json", import.meta.url), "utf8"),
);
const file = (name: string, arch: string, version: string) =>
    Buffer.from(`${name}-${arch}-${version}`);
const JSON_ACCEPT = { accept: "application/json" };
// The two URLs `vagrant box add acme/base` tries, in order (box_add.rb expands the shorthand).
const API_URL = "/api/v2/vagrant/acme/base";
const SHORT_URL = "/acme/base";

async function acmeBase() {
    const w = world();
    await w.call(OPERATOR, "createOrg", { name: "acme" });
    await w.call(OPERATOR, "createBox", {
        org: "acme",
        name: "base",
        short_description: "Acme base image",
        description: "Debian 13 with the Acme agent installed.",
        private: false,
    });
    await publish(w, "acme/base", "1.9.0", [
        { name: "virtualbox", arch: "unknown", bytes: file("virtualbox", "unknown", "1.9.0") },
    ]);
    await publish(w, "acme/base", "1.10.0", [
        { name: "virtualbox", arch: "amd64", bytes: file("virtualbox", "amd64", "1.10.0") },
        { name: "virtualbox", arch: "arm64", bytes: file("virtualbox", "arm64", "1.10.0") },
        { name: "libvirt", arch: "amd64", bytes: file("libvirt", "amd64", "1.10.0") },
    ]);
    await w.call(OPERATOR, "updateVersion", {
        org: "acme",
        box: "base",
        version: "1.10.0",
        description: "Kernel update",
    });
    return w;
}

describe("box metadata for the Vagrant CLI", () => {
    it("is exactly the document box_metadata.rb reads, on both shorthand URLs", async () => {
        const w = await acmeBase();
        for (const path of [API_URL, SHORT_URL]) {
            const res = await w.request(path, { headers: JSON_ACCEPT });
            expect(res.status).toBe(200);
            expect(res.headers.get("content-type")).toMatch(/application\/json/);
            expect(await res.json()).toEqual(FIXTURE);
        }
    });

    it("answers the CLI's HEAD probe with a JSON content type and no body", async () => {
        const w = await acmeBase();
        // metadata_url? sends `curl -I -H "Accept: application/json"` and matches the Content-Type.
        const res = await w.request(API_URL, { method: "HEAD", headers: JSON_ACCEPT });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toMatch(/application\/json/);
    });

    it("leads `vagrant box add` to the right file for each host architecture and constraint", async () => {
        const w = await acmeBase();
        const md = (await (await w.request(API_URL, { headers: JSON_ACCEPT })).json()) as Md;
        const url = (v: string, p: string, a: string) =>
            `${BASE}/acme/boxes/base/versions/${v}/providers/${p}/${a}/vagrant.box`;
        expect(boxAdd(md, { provider: "virtualbox", host: "amd64" })).toEqual({
            version: "1.10.0",
            url: url("1.10.0", "virtualbox", "amd64"),
        });
        expect(boxAdd(md, { provider: "virtualbox", host: "arm64" })).toEqual({
            version: "1.10.0",
            url: url("1.10.0", "virtualbox", "arm64"),
        });
        // No libvirt build for arm64 in 1.10.0, and 1.9.0 has no libvirt at all.
        expect(boxAdd(md, { provider: "libvirt", host: "arm64" })).toBeNull();
        // 1.9.0's only build is "unknown" + default, which matches any host.
        expect(boxAdd(md, { provider: "virtualbox", host: "s390x", constraint: "< 1.10" })).toEqual(
            {
                version: "1.9.0",
                url: url("1.9.0", "virtualbox", "unknown"),
            },
        );
        expect(
            boxAdd(md, { provider: "virtualbox", host: "amd64", constraint: "~> 1.9.0" })?.version,
        ).toBe("1.9.0");
    });

    it("serves Vagrant before 2.4 only the default architecture of each provider", async () => {
        const w = await acmeBase();
        const get = async (ua: string) =>
            (await (
                await w.request(API_URL, { headers: { ...JSON_ACCEPT, "user-agent": ua } })
            ).json()) as Md;
        const old = await get("Vagrant/2.3.7 (+https://www.vagrantup.com; ruby3.1.4)");
        const current = await get("Vagrant/2.4.9 (+https://www.vagrantup.com; ruby3.3.8)");
        expect(old.versions[0]?.providers.map((p) => `${p.name}/${p.architecture}`)).toEqual([
            "libvirt/amd64",
            "virtualbox/amd64",
        ]);
        expect(current.versions[0]?.providers).toHaveLength(3);
        // Why: an old client keeps the last "virtualbox" entry, which would be the arm64 build.
        expect(legacyBoxAdd(old, { provider: "virtualbox" })?.url).toContain("/virtualbox/amd64/");
        expect(legacyBoxAdd(current, { provider: "virtualbox" })?.url).toContain(
            "/virtualbox/arm64/",
        );
    });

    it("lists released versions only, and leaves out providers still waiting for a file", async () => {
        const w = await acmeBase();
        await publish(
            w,
            "acme/base",
            "2.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("x") }],
            { release: false },
        );
        await w.call(OPERATOR, "createProvider", {
            org: "acme",
            box: "base",
            version: "1.10.0",
            name: "hyperv",
            architecture: "amd64",
        });
        await w.call(OPERATOR, "revokeVersion", { org: "acme", box: "base", version: "1.9.0" });
        const md = (await (await w.request(API_URL, { headers: JSON_ACCEPT })).json()) as Answer;
        expect(md.versions.map((v: Answer) => v.version)).toEqual(["1.10.0"]);
        expect(md.versions[0].providers.map((p: Answer) => p.name)).not.toContain("hyperv");
    });

    it("gives browsers the box page and the CLI JSON at the same URL", async () => {
        const w = await acmeBase();
        const page = await w.request(SHORT_URL, {
            headers: { accept: "text/html,application/xhtml+xml,*/*" },
        });
        expect(page.headers.get("content-type")).toMatch(/text\/html/);
        expect(await page.text()).toContain("vagrant box add acme/base");
    });

    it("hides private boxes behind 404, and checks tokens the way `vagrant cloud auth` does", async () => {
        const w = world();
        await publish(w, "acme/secret", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("s") },
        ]);
        expect(
            (await w.request("/api/v2/vagrant/acme/secret", { headers: JSON_ACCEPT })).status,
        ).toBe(404);
        expect(
            (await w.request("/api/v2/vagrant/acme/missing", { headers: JSON_ACCEPT })).status,
        ).toBe(404);
        const token = await w.token("read", "acme");
        expect(
            (await w.request("/api/v2/vagrant/acme/secret", bearer(token, JSON_ACCEPT))).status,
        ).toBe(200);
        const who = await w.request("/api/v2/authenticate", bearer(token));
        expect(await who.json()).toEqual({
            user: { username: "read-token" },
            token: { scope: "read" },
        });
        expect((await w.request("/api/v2/authenticate")).status).toBe(401);
    });

    it("refuses tokens in the URL instead of letting them reach logs", async () => {
        const w = await acmeBase();
        const lines: string[] = [];
        const { openApp } = await import("../src/app.ts");
        const app = openApp({
            dbPath: ":memory:",
            baseUrl: BASE,
            dataDir: w.dir,
            maxBoxBytes: 1,
            minFreeBytes: 0,
            log: (m) => lines.push(m),
        });
        const res = await app.web.handle(
            new Request(`${BASE}${API_URL}?access_token=sy_secretvalue`, { headers: JSON_ACCEPT }),
            "203.0.113.1",
        );
        expect(res.status).toBe(400);
        expect(await res.text()).toMatch(/Authorization header/);
        expect(lines.join("\n")).not.toContain("sy_secretvalue");
        expect(lines.join("\n")).toContain(`GET ${API_URL} 400`);
    });
});
