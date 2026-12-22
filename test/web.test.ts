import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { VERSION } from "../src/version.ts";
import { BASE, publish, type World, world } from "./helpers.ts";

/** A browser with a cookie jar, talking to the handler directly (no port is bound). */
class Browser {
    readonly cookies = new Map<string, string>();
    html = "";
    readonly w: World;

    constructor(w: World) {
        this.w = w;
    }

    async go(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        headers.set("accept", "text/html");
        if (this.cookies.size)
            headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
        const res = await this.w.request(path, { ...init, headers });
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(";");
            const [name, value] = (pair as string).split("=") as [string, string];
            if (/Max-Age=0/.test(c)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
        if ((res.headers.get("content-type") ?? "").startsWith("text/html"))
            this.html = await res.clone().text();
        return res;
    }

    csrf(): string {
        const m = /name="_csrf" value="([^"]+)"/.exec(this.html);
        if (!m) throw new Error("no CSRF token on the last page");
        return m[1] as string;
    }

    post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
        return this.go(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: new URLSearchParams(form).toString(),
        });
    }

    async signIn(token: string) {
        await this.go("/login");
        const res = await this.post("/login", { _csrf: this.csrf(), token });
        if (res.status !== 303) throw new Error(`sign-in failed: ${res.status}`);
    }
}

describe("web pages", () => {
    it("list public boxes, show the add command, and keep private ones for signed-in readers", async () => {
        const w = world();
        await publish(
            w,
            "acme/open",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("o") }],
            { private: false },
        );
        await publish(w, "acme/closed", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("c") },
        ]);
        const b = new Browser(w);
        await b.go("/");
        expect(b.html).toContain("acme/open");
        expect(b.html).not.toContain("acme/closed");
        await b.go("/acme/open");
        expect(b.html).toContain(`export VAGRANT_SERVER_URL=${BASE}\nvagrant box add acme/open`);
        expect(b.html).toContain('config.vm.box = "acme/open"');
        expect((await b.go("/acme/closed")).status).toBe(404);
        await b.signIn(await w.token("read", "acme"));
        await b.go("/");
        expect(b.html).toContain("acme/closed");
        expect(b.html).toContain("read-token (read, one organisation)");
        await b.go("/acme/closed");
        expect(b.html).toContain("VAGRANT_CLOUD_TOKEN");
        expect(b.html).not.toContain("Release");
        await b.post("/logout", { _csrf: b.csrf() });
        expect((await b.go("/acme/closed")).status).toBe(404);
    });

    it("let uploaders release and revoke versions with a form", async () => {
        const w = world();
        await publish(
            w,
            "acme/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("x") }],
            { release: false },
        );
        const b = new Browser(w);
        await b.signIn(await w.token("upload", "acme"));
        await b.go("/acme/base");
        expect(b.html).toContain("unreleased");
        const form = {
            _csrf: b.csrf(),
            _op: "releaseVersion",
            _back: "/acme/base",
            org: "acme",
            box: "base",
            version: "1.0.0",
        };
        const res = await b.post("/do", form);
        expect([res.status, res.headers.get("location")]).toEqual([
            303,
            "/acme/base?done=releaseVersion",
        ]);
        await b.go("/acme/base?done=releaseVersion");
        expect(b.html).toContain("Version released.");
        expect((await b.post("/do", { ...form, _op: "deleteBox" })).status).toBe(400);
        expect(
            (await b.post("/do", { ...form, _csrf: "x".repeat(32), _op: "revokeVersion" })).status,
        ).toBe(403);
        expect(
            (
                await b.post("/do", { ...form, _op: "revokeVersion", _back: "//evil.example" })
            ).headers.get("location"),
        ).toBe("/?done=revokeVersion");
    });

    it("let admins create a token (shown once) and revoke it", async () => {
        const w = world();
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        const b = new Browser(w);
        expect((await b.go("/tokens")).headers.get("location")).toBe("/login");
        await b.signIn(await w.token("admin"));
        await b.go("/tokens");
        const res = await b.post("/tokens", {
            _csrf: b.csrf(),
            name: "ci-uploads",
            scope: "upload",
            org: "acme",
            expires_in_days: "",
        });
        expect(res.status).toBe(200);
        const secret = /<code>(sy_[\w-]+)<\/code>/.exec(b.html)?.[1] as string;
        expect(secret).toMatch(/^sy_/);
        expect(w.app.ctx.auth.fromToken(secret)).toMatchObject({ scope: "upload" });
        await b.go("/tokens");
        expect(b.html).not.toContain(secret);
        const tokens = (await w.call(OPERATOR, "listTokens")).data.tokens;
        const id = tokens.find((t: { name: string }) => t.name === "ci-uploads").id;
        expect(b.html).toContain(`name="id" value="${id}"`);
        await b.post("/do", {
            _csrf: b.csrf(),
            _op: "revokeToken",
            _back: "/tokens",
            id: String(id),
        });
        expect(w.app.ctx.auth.fromToken(secret)).toBeNull();
        const readOnly = new Browser(w);
        await readOnly.signIn(await w.token("read"));
        expect((await readOnly.go("/tokens")).status).toBe(403);
    });

    it("refuse cross-site form posts and bad sign-in tokens", async () => {
        const w = world();
        const b = new Browser(w);
        await b.go("/login");
        const cross = await b.post(
            "/login",
            { _csrf: b.csrf(), token: "x" },
            { origin: "https://evil.example" },
        );
        expect(cross.status).toBe(403);
        await b.go("/login");
        const bad = await b.post("/login", { _csrf: b.csrf(), token: "sy_not-a-real-token" });
        expect(bad.status).toBe(401);
        expect(b.html).toContain("not valid on this server");
    });

    it("send strict security headers and no scripts", async () => {
        const w = world();
        await publish(
            w,
            "acme/open",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("o") }],
            { private: false },
        );
        for (const path of ["/", "/acme/open", "/login", "/acme"]) {
            const res = await w.request(path, { headers: { accept: "text/html" } });
            expect(res.status, path).toBe(200);
            expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
            expect(res.headers.get("x-frame-options")).toBe("DENY");
            expect(res.headers.get("strict-transport-security")).toBeTruthy();
            expect(await res.text()).not.toMatch(/<script|\son[a-z]+=/i);
        }
        const css = await w.request("/static/style.css");
        expect(await css.text()).toContain("prefers-color-scheme: dark");
    });

    it("escape names and descriptions", async () => {
        const w = world();
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        await w.call(OPERATOR, "createBox", {
            org: "acme",
            name: "x",
            private: false,
            short_description: '<img src=x onerror="alert(1)">',
            description: "<script>alert(1)</script>",
        });
        const html = await (
            await w.request("/acme/x", { headers: { accept: "text/html" } })
        ).text();
        expect(html).not.toContain("<script>alert");
        expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    });

    it("serve the health check and the OpenAPI document", async () => {
        const w = world();
        expect(await (await w.request("/healthz")).json()).toEqual({
            status: "ok",
            name: "stowyard",
            version: VERSION,
            storage: "local",
        });
        expect(await (await w.request("/openapi.json")).json()).toEqual(buildOpenApi(BASE));
    });
});
