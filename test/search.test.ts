import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { type Answer, bearer, publish, world } from "./helpers.ts";

const box = (text: string) => Buffer.from(text);

/** What `vagrant cloud search` prints for each box (util.rb, format_search_results). */
const table = (body: Answer) =>
    body.boxes.map((b: Answer) => ({
        name: b.tag,
        version: b.current_version.version,
        downloads: b.downloads,
        providers: [...new Set(b.current_version.providers.map((p: Answer) => p.name))].join(", "),
        architectures: b.current_version.providers.map((p: Answer) => p.architecture).join(", "),
    }));

/**
 * The fields of a box vagrant_cloud 3.1 accepts (lib/vagrant_cloud/box.rb). Each search result
 * goes through Box.new, which raises on any other field and fails the whole search.
 */
const BOX_FIELDS = [
    "name",
    "created_at",
    "updated_at",
    "tag",
    "short_description",
    "description_html",
    "description_markdown",
    "private",
    "downloads",
    "current_version",
    "versions",
    "description",
    "username",
];

async function registry() {
    const w = world();
    await publish(
        w,
        "acme/base",
        "1.0.0",
        [{ name: "virtualbox", arch: "amd64", bytes: box("a") }],
        {
            private: false,
        },
    );
    await publish(w, "acme/base", "1.1.0", [
        { name: "virtualbox", arch: "amd64", bytes: box("b") },
        { name: "virtualbox", arch: "arm64", bytes: box("c") },
    ]);
    w.now.ms += 60_000;
    await publish(w, "acme/tools", "0.1.0", [{ name: "hyperv", arch: "amd64", bytes: box("d") }]);
    w.now.ms += 60_000;
    await publish(
        w,
        "acme/draft",
        "0.1.0",
        [{ name: "virtualbox", arch: "amd64", bytes: box("e") }],
        {
            private: false,
            release: false,
        },
    );
    w.now.ms += 60_000;
    await publish(w, "other/web", "2.0.0", [{ name: "libvirt", arch: "amd64", bytes: box("f") }], {
        private: false,
    });
    await w.call(OPERATOR, "updateBox", {
        org: "other",
        box: "web",
        short_description: "Nginx web server",
    });
    // Downloads of every version count: 1.0.0 twice and 1.1.0 once, against web's two.
    const file = (tag: string, v: string, p: string, a: string) => {
        const [org, name] = tag.split("/");
        return `/${org}/boxes/${name}/versions/${v}/providers/${p}/${a}/vagrant.box`;
    };
    for (const path of [
        file("acme/base", "1.0.0", "virtualbox", "amd64"),
        file("acme/base", "1.0.0", "virtualbox", "amd64"),
        file("acme/base", "1.1.0", "virtualbox", "arm64"),
        file("other/web", "2.0.0", "libvirt", "amd64"),
        file("other/web", "2.0.0", "libvirt", "amd64"),
    ]) {
        expect((await w.request(path)).status).toBe(200);
    }
    return w;
}

const search = async (w: Awaited<ReturnType<typeof registry>>, query = "", init = {}) => {
    const res = await w.request(`/api/v2/search${query}`, init);
    return { status: res.status, body: (await res.json()) as Answer };
};

describe("vagrant cloud search", () => {
    it("lists the released public boxes by downloads, in the shape the CLI prints", async () => {
        const w = await registry();
        const { status, body } = await search(w);
        expect(status).toBe(200);
        expect(table(body)).toEqual([
            {
                name: "acme/base",
                version: "1.1.0",
                downloads: 3,
                providers: "virtualbox",
                architectures: "amd64, arm64",
            },
            {
                name: "other/web",
                version: "2.0.0",
                downloads: 2,
                providers: "libvirt",
                architectures: "amd64",
            },
        ]);
        expect(Object.keys(body)).toEqual(["boxes"]);
        for (const b of body.boxes) {
            expect(BOX_FIELDS).toEqual(expect.arrayContaining(Object.keys(b)));
        }
        expect(body.boxes[0]).toMatchObject({
            username: "acme",
            name: "base",
            private: false,
            current_version: {
                status: "active",
                providers: [
                    {
                        name: "virtualbox",
                        architecture: "amd64",
                        default_architecture: true,
                        hosted: true,
                        download_url:
                            "https://boxes.example.com/acme/boxes/base/versions/1.1.0/providers/virtualbox/amd64/vagrant.box",
                        checksum_type: "sha256",
                    },
                    { architecture: "arm64", default_architecture: false },
                ],
            },
        });
    });

    it("matches text in the organisation, name or short description, and filters by provider and architecture", async () => {
        const w = await registry();
        const names = async (query: string) =>
            table((await search(w, query)).body).map((r: Answer) => r.name);
        expect(await names("?q=NGINX")).toEqual(["other/web"]);
        expect(await names("?q=acme/")).toEqual(["acme/base"]);
        expect(await names("?q=nothing-like-this")).toEqual([]);
        expect(await names("?provider=libvirt")).toEqual(["other/web"]);
        expect(await names("?architecture=arm64")).toEqual(["acme/base"]);
        expect(await names("?provider=libvirt&architecture=arm64")).toEqual([]);
    });

    it("shows private boxes only to read tokens for their organisation, never through cookies", async () => {
        const w = await registry();
        await publish(w, "other/ci", "1.0.0", [{ name: "docker", arch: "amd64", bytes: box("g") }]);
        const acme = await w.token("read", "acme");
        const names = async (init = {}) =>
            table((await search(w, "", init)).body).map((r: Answer) => r.name);
        expect(await names(bearer(acme))).toEqual(["acme/base", "other/web", "acme/tools"]);
        expect(await names(bearer(await w.token("read", "other")))).toEqual([
            "acme/base",
            "other/web",
            "other/ci",
        ]);
        expect(await names()).toEqual(["acme/base", "other/web"]);
        const signedIn = w.app.ctx.auth.fromToken(acme);
        if (signedIn?.kind !== "token") throw new Error("the token should be valid");
        const session = w.app.ctx.auth.startSession(signedIn.tokenId);
        expect(await names({ headers: { cookie: `__Host-sy_session=${session}` } })).toEqual([
            "acme/base",
            "other/web",
        ]);
    });

    it("reports the newest released version with a file, skipping revoked ones", async () => {
        const w = await registry();
        await w.call(OPERATOR, "revokeVersion", { org: "acme", box: "base", version: "1.1.0" });
        await publish(
            w,
            "acme/base",
            "1.2.0",
            [{ name: "virtualbox", arch: "amd64", bytes: box("h") }],
            {
                release: false,
            },
        );
        const base = table((await search(w, "?q=acme")).body);
        expect(base).toEqual([
            {
                name: "acme/base",
                version: "1.0.0",
                downloads: 3,
                providers: "virtualbox",
                architectures: "amd64",
            },
        ]);
    });

    it("sorts, orders and pages", async () => {
        const w = await registry();
        const names = async (query: string) =>
            table((await search(w, query)).body).map((r: Answer) => r.name);
        expect(await names("?sort=created&order=asc")).toEqual(["acme/base", "other/web"]);
        expect(await names("?sort=created")).toEqual(["other/web", "acme/base"]);
        expect(await names("?order=asc")).toEqual(["other/web", "acme/base"]);
        expect(await names("?limit=1")).toEqual(["acme/base"]);
        expect(await names("?limit=1&page=2")).toEqual(["other/web"]);
        expect(await names("?limit=1&page=3")).toEqual([]);
    });

    it("answers the organisation lookup the CLI makes for every box it found", async () => {
        const w = await registry();
        await publish(w, "hidden/ci", "1.0.0", [
            { name: "docker", arch: "amd64", bytes: box("g") },
        ]);
        const user = async (name: string, init = {}) => {
            const res = await w.request(`/api/v2/user/${name}`, init);
            return { status: res.status, body: (await res.json()) as Answer };
        };
        for (const found of (await search(w)).body.boxes) {
            const { status, body } = await user(found.username);
            expect([found.username, status]).toEqual([found.username, 200]);
            expect(body.username).toBe(found.username);
        }
        const acme = await user("acme");
        expect(acme.body.boxes.map((b: Answer) => b.tag)).toEqual(["acme/base", "acme/draft"]);
        expect(acme.body.boxes[1].current_version).toBeNull();
        expect((await user("hidden")).status).toBe(404);
        expect((await user("nobody")).status).toBe(404);
        const reader = bearer(await w.token("read", "hidden"));
        expect((await user("hidden", reader)).body.boxes.map((b: Answer) => b.tag)).toEqual([
            "hidden/ci",
        ]);
    });

    it("refuses parameters it doesn't understand instead of ignoring them", async () => {
        const w = await registry();
        for (const query of [
            "?sort=name",
            "?order=up",
            "?limit=0",
            "?limit=101",
            "?limit=ten",
            "?page=0",
            "?provider=Virtual%20Box",
            "?architecture=x86",
        ]) {
            const { status, body } = await search(w, query);
            expect([query, status]).toEqual([query, 400]);
            expect(body.error).toBeTypeOf("string");
        }
    });
});
