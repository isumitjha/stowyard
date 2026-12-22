import { randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { Api } from "./api.ts";
import { ANONYMOUS, allowed, type Principal } from "./auth.ts";
import {
    boxesIn,
    boxJson,
    boxSummary,
    canSee,
    orgByName,
    providersOf,
    ready,
    versionOf,
    visibleBox,
} from "./core.ts";
import { ApiError, badRequest, notFound } from "./errors.ts";
import { ipKey } from "./limits.ts";
import { boxMetadata, isLegacyClient } from "./metadata.ts";
import { architecture, providerName } from "./names.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import * as pages from "./pages.ts";
import { organisation, searchBoxes } from "./search.ts";
import { STYLE } from "./style.ts";
import { appendChunk } from "./uploads.ts";
import { VERSION } from "./version.ts";

const SECURITY_HEADERS: Record<string, string> = {
    // No scripts at all; styles only from this server; forms only post back here.
    "content-security-policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
};

/** Actions the pages may run through POST /do; everything else needs the API. */
const FORM_OPS = new Set(["releaseVersion", "revokeVersion", "revokeToken"]);
const MAX_FORM_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 256 * 1024;

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    method: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrf: string;
    principal: Principal;
    /** Whether the principal came from an Authorization header (the API ignores cookies). */
    bearer: boolean;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });

const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const redirect = (to: string, status = 303) =>
    new Response(null, { status, headers: { location: to } });

async function readLimited(req: Request, limit: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of (req.body ?? []) as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > limit) throw new ApiError(413, `request body larger than ${limit} bytes`);
        parts.push(Buffer.from(chunk));
    }
    return Buffer.concat(parts);
}

function decode(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        throw badRequest("malformed URL");
    }
}

/**
 * On the paths the Vagrant CLI reads, every miss answers the same plain 404: a bad name, a missing
 * box, version or provider, and one the caller may not see can't be told apart.
 */
function asNotFound<T>(fn: () => T): T {
    try {
        return fn();
    } catch (err) {
        if (err instanceof ApiError && (err.status === 400 || err.status === 404)) throw notFound();
        throw err;
    }
}

const ROUTES = OPERATIONS.map((op) => ({
    op,
    pattern: new RegExp(`^${op.path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)")}$`),
}));

/**
 * Every route: what the Vagrant CLI calls (box metadata, downloads, token check), the JSON API,
 * chunked uploads, the pages and their forms, and the health check.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;

    constructor(o: { api: Api; log?: (message: string) => void }) {
        this.api = o.api;
        this.origin = new URL(o.api.ctx.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(this.origin), null, 2);
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAge: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        const started = this.ctx.now();
        const url = new URL(req.url);
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("sy_csrf")) ?? "";
        const v: Visit = {
            req,
            url,
            ip,
            method: req.method === "HEAD" ? "GET" : req.method,
            cookies,
            setCookies: [],
            csrf: /^[\w-]{20,100}$/.test(seed) ? seed : "",
            principal: ANONYMOUS,
            bearer: false,
        };
        let res: Response;
        try {
            res = await this.route(v);
        } catch (err) {
            res = this.failure(v, err);
        }
        for (const [k, value] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, value);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of v.setCookies) res.headers.append("set-cookie", c);
        // The path only: query strings and headers can carry tokens and never reach the log.
        this.log(`${req.method} ${url.pathname} ${res.status} ${this.ctx.now() - started}ms`);
        return res;
    }

    private failure(v: Visit, err: unknown): Response {
        if (!(err instanceof ApiError)) {
            this.log(
                `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
            );
            return new Response("Something went wrong.", {
                status: 500,
                headers: { "content-type": "text/plain" },
            });
        }
        const headers: Record<string, string> = {};
        if (err.retryAfter !== null) headers["retry-after"] = String(err.retryAfter);
        if (err.status === 401) headers["www-authenticate"] = 'Bearer realm="stowyard"';
        const html =
            !v.url.pathname.startsWith("/api/") &&
            (v.req.headers.get("accept") ?? "").includes("text/html");
        if (html) {
            const r = page(err.status, pages.errorPage(this.viewer(v), err.status, err.message));
            for (const [k, value] of Object.entries(headers)) r.headers.set(k, value);
            return r;
        }
        return json(err.status, { error: err.message, errors: [err.message] }, headers);
    }

    /** Who is calling: a bearer token, else a web session cookie, else nobody. */
    private identify(v: Visit): void {
        if (v.url.searchParams.has("access_token")) {
            throw badRequest(
                "send the token in an Authorization header, not in the URL (unset VAGRANT_SERVER_ACCESS_TOKEN_BY_URL)",
            );
        }
        const header = v.req.headers.get("authorization") ?? "";
        const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
        if (bearer) {
            const key = ipKey(v.ip);
            this.ctx.limiter.check("badToken", key);
            const p = this.ctx.auth.fromToken(bearer);
            if (!p) {
                this.ctx.limiter.take("badToken", key);
                throw new ApiError(
                    401,
                    "this token is not valid on this server; if VAGRANT_CLOUD_TOKEN still holds a token for another registry, replace it",
                );
            }
            v.principal = p;
            v.bearer = true;
            return;
        }
        const session = v.cookies.get(this.cookieName("sy_session"));
        if (session) v.principal = this.ctx.auth.fromSession(session) ?? ANONYMOUS;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css") {
            return new Response(STYLE, {
                headers: {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        }
        if (path === "/openapi.json") {
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        }
        this.identify(v);
        const seg = path.split("/").slice(1).map(decode);
        if (seg[0] === "api") return this.apiRoute(v, seg);
        if (path === "/login") return this.login(v);
        if (path === "/logout" && v.method === "POST") return this.logout(v);
        if (path === "/tokens") return this.tokens(v);
        if (path === "/do" && v.method === "POST") return this.formAction(v);
        if (v.method !== "GET") throw new ApiError(405, "method not allowed");
        if (
            seg.length === 9 &&
            seg[1] === "boxes" &&
            seg[3] === "versions" &&
            seg[5] === "providers" &&
            seg[8] === "vagrant.box"
        ) {
            return this.download(v, seg as string[]);
        }
        if (seg.length === 2 && seg[1] !== "") {
            const accept = v.req.headers.get("accept") ?? "";
            if (accept.includes("application/json") && !accept.includes("text/html")) {
                return this.metadata(v, seg[0] as string, seg[1] as string);
            }
            return this.boxPage(v, seg[0] as string, seg[1] as string);
        }
        if (seg.length === 1 && seg[0] !== "") return this.orgPage(v, seg[0] as string);
        if (path === "/") return this.home(v);
        throw notFound();
    }

    private health(): Response {
        this.ctx.db.get("SELECT 1");
        return json(200, {
            status: "ok",
            name: "stowyard",
            version: VERSION,
            storage: this.ctx.storage.kind,
        });
    }

    // --- what the Vagrant CLI calls ----------------------------------------------------------

    private async apiRoute(v: Visit, seg: string[]): Promise<Response> {
        if (seg[1] === "v2" && seg[2] === "vagrant" && seg.length === 5 && v.method === "GET") {
            return this.metadata(v, seg[3] as string, seg[4] as string);
        }
        // `vagrant cloud auth login --token` and `whoami` check a token here.
        if (
            seg[1] === "v2" &&
            seg[2] === "authenticate" &&
            seg.length === 3 &&
            v.method === "GET"
        ) {
            if (v.principal.kind !== "token") throw new ApiError(401, "a valid token is required");
            return json(200, {
                user: { username: v.principal.name },
                token: { scope: v.principal.scope },
            });
        }
        // `vagrant cloud search`, and the organisation of each box it finds. Like the rest of the
        // API, they ignore cookies.
        if (seg[1] === "v2" && seg[2] === "search" && seg.length === 3 && v.method === "GET") {
            this.ctx.limiter.take("read", ipKey(v.ip));
            return json(
                200,
                searchBoxes(this.ctx, v.bearer ? v.principal : ANONYMOUS, v.url.searchParams),
            );
        }
        if (seg[1] === "v2" && seg[2] === "user" && seg.length === 4 && v.method === "GET") {
            this.ctx.limiter.take("read", ipKey(v.ip));
            const who = v.bearer ? v.principal : ANONYMOUS;
            return json(200, organisation(this.ctx, who, seg[3] as string));
        }
        if (
            seg[1] === "v1" &&
            seg[2] === "uploads" &&
            seg.length === 4 &&
            v.req.method === "PATCH"
        ) {
            return this.uploadChunk(v, seg[3] as string);
        }
        return this.operation(v);
    }

    private metadata(v: Visit, org: string, box: string): Response {
        this.ctx.limiter.take("read", ipKey(v.ip));
        const row = asNotFound(() => visibleBox(this.ctx, v.principal, org, box));
        const body = boxMetadata(this.ctx, row, isLegacyClient(v.req.headers.get("user-agent")));
        return json(200, body, { "cache-control": row.private ? "private, no-store" : "no-cache" });
    }

    private async download(v: Visit, seg: string[]): Promise<Response> {
        this.ctx.limiter.take("read", ipKey(v.ip));
        const p = v.principal;
        const { box, row, version } = asNotFound(() => {
            const box = visibleBox(this.ctx, p, seg[0], seg[2]);
            const version = versionOf(this.ctx, box, seg[4]);
            // Unreleased and revoked versions are only for the people who publish the box.
            if (version.status !== "active" && !allowed(p, "upload", box.org_id)) throw notFound();
            const name = providerName(seg[6]);
            const arch = architecture(seg[7]);
            const row = providersOf(this.ctx, version.id).find(
                (x) => x.name === name && x.architecture === arch,
            );
            if (!row || !ready(row)) throw notFound();
            return { box, row, version };
        });
        const range = v.req.headers.get("range");
        const counts = v.req.method === "GET" && (!range || /^bytes=0-/.test(range));
        const count = () =>
            counts &&
            this.ctx.db.run("UPDATE providers SET downloads = downloads + 1 WHERE id = $id", {
                id: row.id,
            });
        if (row.url !== null) {
            count();
            return redirect(row.url, 302);
        }
        const key = row.storage_key as string;
        const signed = await this.ctx.storage.signedUrl(key);
        if (signed !== null) {
            count();
            return redirect(signed, 302);
        }
        const size = row.size as number;
        const filename = `${box.org}-${box.name}-${version.version}-${row.name}-${row.architecture}.box`;
        const headers: Record<string, string> = {
            "content-type": "application/octet-stream",
            "accept-ranges": "bytes",
            "content-disposition": `attachment; filename="${filename}"`,
            // Shared caches may keep only what anyone may download: released files of public boxes.
            "cache-control":
                box.private || version.status !== "active"
                    ? "private, no-store"
                    : "public, max-age=300",
        };
        let start = 0;
        let end = size - 1;
        let status = 200;
        if (range) {
            const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
            const [s, e] = [m?.[1] ?? "", m?.[2] ?? ""];
            if (m && (s !== "" || e !== "")) {
                if (s === "") {
                    start = Math.max(0, size - Number(e));
                } else {
                    start = Number(s);
                    if (e !== "") end = Math.min(end, Number(e));
                }
                if (start > end || start >= size) {
                    return new Response(null, {
                        status: 416,
                        headers: { ...headers, "content-range": `bytes */${size}` },
                    });
                }
                status = 206;
                headers["content-range"] = `bytes ${start}-${end}/${size}`;
            }
        }
        headers["content-length"] = String(end - start + 1);
        count();
        if (v.req.method === "HEAD") return new Response(null, { status, headers });
        const stream = Readable.toWeb(this.ctx.storage.open(key, start, end)) as ReadableStream;
        return new Response(stream, { status, headers });
    }

    // --- the JSON API ------------------------------------------------------------------------

    private async operation(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const matches = ROUTES.map((r) => ({ op: r.op, m: r.pattern.exec(path) })).filter(
            (r) => r.m,
        );
        if (matches.length === 0) throw notFound("no such API path");
        const hit = matches.find((r) => r.op.method === v.method);
        if (!hit) throw new ApiError(405, "method not allowed");
        const op: Operation = hit.op;
        const params: Record<string, unknown> = {};
        for (const [k, value] of Object.entries(hit.m?.groups ?? {})) params[k] = decode(value);
        let dryRun = false;
        for (const [k, value] of v.url.searchParams) {
            if (k === "dry_run" && isChange(op)) dryRun = value === "true" || value === "1";
            else params[k] = value;
        }
        if (v.method === "POST" || v.method === "PATCH") {
            const raw = await readLimited(v.req, MAX_JSON_BYTES);
            if (raw.length > 0) {
                if (!(v.req.headers.get("content-type") ?? "").includes("application/json")) {
                    throw new ApiError(415, "send a JSON body with Content-Type: application/json");
                }
                let parsed: unknown;
                try {
                    parsed = JSON.parse(raw.toString("utf8"));
                } catch {
                    throw badRequest("the body is not valid JSON");
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    throw badRequest("the body must be a JSON object");
                }
                Object.assign(params, parsed);
            }
        }
        // The API trusts only Authorization headers, so another site can't use a signed-in browser.
        const who = v.bearer ? v.principal : ANONYMOUS;
        const r = await this.api.call(who, v.ip, op.name, params, dryRun);
        const headers: Record<string, string> = {};
        if (r.retryAfter !== undefined) headers["retry-after"] = String(r.retryAfter);
        if (r.status === 401) headers["www-authenticate"] = 'Bearer realm="stowyard"';
        if (dryRun) headers["x-dry-run"] = "true";
        return json(r.status, r.data, headers);
    }

    private async uploadChunk(v: Visit, id: string): Promise<Response> {
        const who = v.bearer ? v.principal : ANONYMOUS;
        if (who.kind === "token") this.ctx.limiter.take("write", `t${who.tokenId}`);
        const offset = Number(v.req.headers.get("upload-offset") ?? "NaN");
        try {
            const r = await appendChunk(
                this.ctx,
                who,
                id,
                offset,
                v.req.body as AsyncIterable<Uint8Array> | null,
            );
            return json(r.status, r.data, r.headers);
        } catch (err) {
            // Close the connection instead of reading the rest of a body that was refused.
            const res = this.failure(v, err);
            res.headers.set("connection", "close");
            return res;
        }
    }

    // --- pages ---------------------------------------------------------------------------------

    private viewer(v: Visit): pages.Viewer {
        if (!v.csrf) {
            v.csrf = randomBytes(24).toString("base64url");
            v.setCookies.push(this.cookie("sy_csrf", v.csrf, 86_400));
        }
        return { principal: v.principal, csrf: v.csrf };
    }

    private home(v: Visit): Response {
        const q = (v.url.searchParams.get("q") ?? "").slice(0, 200);
        const lower = q.trim().toLowerCase();
        const boxes = boxesIn(this.ctx, "1 = 1", {})
            .filter((b) => canSee(v.principal, b))
            .filter(
                (b) =>
                    !lower ||
                    `${b.org}/${b.name} ${b.short_description}`.toLowerCase().includes(lower),
            )
            .map((b) => boxSummary(this.ctx, b));
        return page(
            200,
            pages.homePage(this.viewer(v), boxes, q, v.principal.kind !== "anonymous"),
        );
    }

    private orgPage(v: Visit, name: string): Response {
        const org = asNotFound(() => orgByName(this.ctx, name));
        const boxes = org
            ? boxesIn(this.ctx, "b.org_id = $id", { id: org.id }).filter((b) =>
                  canSee(v.principal, b),
              )
            : [];
        if (!org || (boxes.length === 0 && !allowed(v.principal, "read", org.id))) throw notFound();
        return page(
            200,
            pages.orgPage(
                this.viewer(v),
                org.name,
                org.description,
                boxes.map((b) => boxSummary(this.ctx, b)),
            ),
        );
    }

    private boxPage(v: Visit, org: string, name: string): Response {
        const row = asNotFound(() => visibleBox(this.ctx, v.principal, org, name));
        const detail = boxJson(this.ctx, v.principal, row);
        const done = v.url.searchParams.get("done");
        const notice =
            done === "releaseVersion"
                ? "Version released."
                : done === "revokeVersion"
                  ? "Version revoked."
                  : null;
        return page(
            200,
            pages.boxPage(
                this.viewer(v),
                { ...detail, org: row.org, name: row.name },
                this.origin,
                allowed(v.principal, "upload", row.org_id),
                notice,
            ),
        );
    }

    /** Form fields, after checking the CSRF token and the Origin header. */
    private async form(v: Visit): Promise<Map<string, string>> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        ) {
            throw new ApiError(415, "expected a form");
        }
        const origin = v.req.headers.get("origin");
        if (origin !== null && origin !== this.origin)
            throw new ApiError(403, "cross-site form posts are refused");
        const fields = new Map(
            new URLSearchParams((await readLimited(v.req, MAX_FORM_BYTES)).toString("utf8")),
        );
        const sent = Buffer.from(fields.get("_csrf") ?? "");
        const expected = Buffer.from(v.csrf);
        if (!v.csrf || sent.length !== expected.length || !timingSafeEqual(sent, expected)) {
            throw new ApiError(403, "this form has expired; reload the page and try again");
        }
        return fields;
    }

    private async login(v: Visit): Promise<Response> {
        if (v.method === "GET") return page(200, pages.loginPage(this.viewer(v), null));
        if (v.method !== "POST") throw new ApiError(405, "method not allowed");
        const fields = await this.form(v);
        this.ctx.limiter.take("signIn", ipKey(v.ip));
        const p = this.ctx.auth.fromToken((fields.get("token") ?? "").trim());
        if (p?.kind !== "token") {
            return page(
                401,
                pages.loginPage(this.viewer(v), "That token is not valid on this server."),
            );
        }
        const session = this.ctx.auth.startSession(p.tokenId);
        v.setCookies.push(this.cookie("sy_session", session, 12 * 3600));
        return redirect("/");
    }

    private async logout(v: Visit): Promise<Response> {
        await this.form(v);
        const session = v.cookies.get(this.cookieName("sy_session"));
        if (session) this.ctx.auth.endSession(session);
        v.setCookies.push(this.cookie("sy_session", "", 0));
        return redirect("/");
    }

    private async tokens(v: Visit): Promise<Response> {
        const p = v.principal;
        if (p.kind !== "token") return redirect("/login");
        if (p.scope !== "admin") throw new ApiError(403, "managing tokens needs an admin token");
        const orgs =
            p.orgId === null
                ? this.ctx.db
                      .all<{ name: string }>("SELECT name FROM orgs ORDER BY name")
                      .map((o) => o.name)
                : this.ctx.db
                      .all<{ name: string }>("SELECT name FROM orgs WHERE id = $id", {
                          id: p.orgId,
                      })
                      .map((o) => o.name);
        let created: { name: string; secret: string } | null = null;
        let error: string | null = null;
        let status = 200;
        if (v.method === "POST") {
            const fields = await this.form(v);
            const params: Record<string, unknown> = {
                name: fields.get("name") ?? "",
                scope: fields.get("scope") ?? "",
                org: fields.get("org") ?? "",
                expires_in_days: fields.get("expires_in_days") ?? "",
            };
            const r = await this.api.call(p, v.ip, "createToken", params);
            if (r.status === 201) {
                const t = (r.data as { token: { name: string; secret: string } }).token;
                created = { name: t.name, secret: t.secret };
            } else {
                error = (r.data as { error: string }).error;
                status = r.status;
            }
        } else if (v.method !== "GET") {
            throw new ApiError(405, "method not allowed");
        }
        const list = await this.api.call(p, v.ip, "listTokens", {});
        const tokens = (list.data as { tokens: pages.TokenView[] }).tokens ?? [];
        return page(status, pages.tokensPage(this.viewer(v), tokens, orgs, created, error));
    }

    private async formAction(v: Visit): Promise<Response> {
        const fields = await this.form(v);
        const op = fields.get("_op") ?? "";
        if (!FORM_OPS.has(op)) throw badRequest("unknown action");
        const back = fields.get("_back") ?? "/";
        const params: Record<string, unknown> = {};
        for (const [k, value] of fields) if (!k.startsWith("_")) params[k] = value;
        const r = await this.api.call(v.principal, v.ip, op, params);
        if (r.status >= 400) throw new ApiError(r.status, (r.data as { error: string }).error);
        // Only paths on this server: "//other.example" would leave it.
        const safe = /^\/(?!\/)[\w./-]*$/.test(back) ? back : "/";
        return redirect(`${safe}?done=${op}`);
    }
}
