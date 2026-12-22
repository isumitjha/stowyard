import type { Api, CallResult } from "./api.ts";
import { OPERATOR } from "./auth.ts";
import { ApiError, badRequest } from "./errors.ts";
import { BY_NAME } from "./operations.ts";
import { appendChunk } from "./uploads.ts";

/** How the CLI reaches the API: the local database as the operator, or a server with a token. */
export interface Client {
    call(op: string, params: Record<string, unknown>, dryRun?: boolean): Promise<CallResult>;
    uploadChunk(id: string, offset: number, bytes: Uint8Array): Promise<CallResult>;
}

const refused = (err: unknown): CallResult => {
    if (err instanceof ApiError) return { status: err.status, data: { error: err.message } };
    throw err;
};

/**
 * A path parameter for a URL. URL parsing drops "." and ".." segments, which would send the
 * request to a different path, and "/", "\" or "%" could be read as separators by whatever
 * decodes the path next. No name the API accepts is empty or contains them.
 */
function segment(key: string, value: unknown): string {
    const text = String(value ?? "");
    if (text === "" || text === "." || text === ".." || /[/\\%]/.test(text))
        throw badRequest(`${key} can't be empty, "." or "..", or contain "/", "\\" or "%"`);
    return encodeURIComponent(text);
}

export class LocalClient implements Client {
    private readonly api: Api;

    constructor(api: Api) {
        this.api = api;
    }

    call(op: string, params: Record<string, unknown>, dryRun = false): Promise<CallResult> {
        return this.api.call(OPERATOR, "local", op, params, dryRun);
    }

    async uploadChunk(id: string, offset: number, bytes: Uint8Array): Promise<CallResult> {
        try {
            const r = await appendChunk(this.api.ctx, OPERATOR, id, offset, [bytes]);
            return { status: r.status, data: r.data };
        } catch (err) {
            if (err instanceof ApiError)
                return { status: err.status, data: { error: err.message } };
            throw err;
        }
    }
}

export class HttpClient implements Client {
    private readonly base: string;
    private readonly token: string;
    private readonly fetch: typeof fetch;

    constructor(base: string, token: string, fetchFn: typeof fetch = fetch) {
        this.base = base.replace(/\/+$/, "");
        this.token = token;
        this.fetch = fetchFn;
    }

    private async send(url: string, init: RequestInit): Promise<CallResult> {
        const res = await this.fetch(url, {
            ...init,
            headers: {
                authorization: `Bearer ${this.token}`,
                accept: "application/json",
                ...init.headers,
            },
            signal: AbortSignal.timeout(600_000),
        });
        const text = await res.text();
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch {
            data = { error: text.slice(0, 500) || res.statusText };
        }
        return { status: res.status, data };
    }

    /** `path` on the server, refused unless parsing the URL leaves the path exactly as built. */
    private url(path: string): URL {
        const url = new URL(this.base + path);
        if (url.pathname !== new URL(this.base).pathname.replace(/\/+$/, "") + path)
            throw badRequest(`refusing to send ${path} to ${url.pathname}`);
        return url;
    }

    async call(name: string, params: Record<string, unknown>, dryRun = false): Promise<CallResult> {
        const op = BY_NAME.get(name);
        if (!op) return { status: 404, data: { error: `no operation ${name}` } };
        const rest = { ...params };
        let url: URL;
        try {
            url = this.url(
                op.path.replace(/\{(\w+)\}/g, (_, key: string) => {
                    const value = segment(key, rest[key]);
                    delete rest[key];
                    return value;
                }),
            );
        } catch (err) {
            return refused(err);
        }
        const hasBody = op.method === "POST" || op.method === "PATCH";
        if (!hasBody) for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, String(v));
        if (dryRun) url.searchParams.set("dry_run", "true");
        return this.send(url.toString(), {
            method: op.method,
            ...(hasBody
                ? { body: JSON.stringify(rest), headers: { "content-type": "application/json" } }
                : {}),
        });
    }

    async uploadChunk(id: string, offset: number, bytes: Uint8Array): Promise<CallResult> {
        let url: URL;
        try {
            url = this.url(`/api/v1/uploads/${segment("id", id)}`);
        } catch (err) {
            return refused(err);
        }
        return this.send(url.toString(), {
            method: "PATCH",
            body: bytes,
            headers: {
                "content-type": "application/offset+octet-stream",
                "upload-offset": String(offset),
            },
        });
    }
}
