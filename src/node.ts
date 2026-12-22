import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * The client's IP. Behind a reverse proxy (`trustProxy`), the address the proxy saw is the last
 * entry it appended to X-Forwarded-For; entries before it come from the client and can be forged.
 */
export function clientIp(msg: IncomingMessage, trustProxy: boolean): string {
    const direct = msg.socket.remoteAddress ?? "unknown";
    if (!trustProxy) return direct;
    const header = msg.headers["x-forwarded-for"];
    const value = Array.isArray(header) ? header.join(",") : (header ?? "");
    const last = value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .pop();
    return last ?? direct;
}

/**
 * A WHATWG Request from Node's request, with the body still streaming (uploads are gigabytes).
 * The URL is built on the configured base URL, never on the Host header, so a forged Host can't
 * change download links or redirects.
 */
export function toRequest(msg: IncomingMessage, baseUrl: string): Request {
    const method = msg.method ?? "GET";
    const headers = new Headers();
    for (const [k, v] of Object.entries(msg.headers)) {
        if (v === undefined) continue;
        for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
    }
    const path = (msg.url ?? "/").startsWith("/") ? (msg.url ?? "/") : "/";
    const hasBody = method !== "GET" && method !== "HEAD";
    // Concatenated, not resolved: "//other.example/x" must stay a path on this server.
    return new Request(new URL(baseUrl + path), {
        method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(msg) as ReadableStream, duplex: "half" } : {}),
    } as RequestInit);
}

export async function writeResponse(out: ServerResponse, res: Response, head: boolean) {
    const headers: Record<string, string | string[]> = {};
    res.headers.forEach((value, key) => {
        if (key !== "set-cookie") headers[key] = value;
    });
    const cookies = res.headers.getSetCookie();
    if (cookies.length > 0) headers["set-cookie"] = cookies;
    out.writeHead(res.status, headers);
    if (head || res.body === null) {
        await res.body?.cancel();
        out.end();
        return;
    }
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), out);
}

export type Handler = (req: Request, ip: string) => Promise<Response>;

export interface ServeOptions {
    baseUrl: string;
    trustProxy: boolean;
    log: (m: string) => void;
}

/** The request listener: Node's request in, `handle`'s Response streamed out. */
export function requestListener(handle: Handler, opts: ServeOptions) {
    return async (msg: IncomingMessage, out: ServerResponse) => {
        try {
            const req = toRequest(msg, opts.baseUrl);
            await writeResponse(
                out,
                await handle(req, clientIp(msg, opts.trustProxy)),
                req.method === "HEAD",
            );
        } catch (err) {
            if (out.headersSent) {
                out.destroy();
                return;
            }
            opts.log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
            out.writeHead(400, { "content-type": "text/plain", connection: "close" });
            out.end("Bad request");
        }
    };
}

/** An HTTP server for `handle`. Idle connections are dropped; long transfers are not. */
export function createHttpServer(handle: Handler, opts: ServeOptions): Server {
    const server = createServer(requestListener(handle, opts));
    // Uploads and downloads of several gigabytes take longer than any fixed request timeout;
    // a connection that sends or receives nothing for two minutes is dropped instead.
    server.requestTimeout = 0;
    server.headersTimeout = 15_000;
    server.timeout = 120_000;
    return server;
}

export function listen(
    handle: Handler,
    opts: ServeOptions & { host: string; port: number },
): Promise<Server> {
    return new Promise((resolve, reject) => {
        const server = createHttpServer(handle, opts);
        server.on("error", reject);
        server.listen(opts.port, opts.host, () => resolve(server));
    });
}
