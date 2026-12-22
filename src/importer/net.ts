import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { VERSION } from "../version.ts";

// The importer fetches URLs that a remote API hands it. Those must not reach this machine's own
// network: loopback, private ranges, link-local (cloud metadata services) and the like are
// refused at connection time, after DNS resolution, so a hostname can't be pointed at them later.

export class FetchError extends Error {}

export interface Fetched {
    status: number;
    headers: IncomingHttpHeaders;
    body: Readable;
}

export type Transport = (url: URL, headers: Record<string, string>) => Promise<Fetched>;

function v4Private(ip: string): boolean {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 192 && b === 0) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
    );
}

/** Whether an address is anything but a public unicast address. */
export function isPrivateAddress(ip: string): boolean {
    const bare = ip.replace(/^\[|\]$/g, "").toLowerCase();
    if (isIP(bare) === 4) return v4Private(bare);
    if (isIP(bare) !== 6) return true;
    const mapped =
        /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare) ?? /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
    if (mapped) return v4Private(mapped[1] as string);
    // IPv4-mapped and NAT64 addresses written in hex can hide any IPv4 address: refuse them all.
    return (
        bare === "::" ||
        bare === "::1" ||
        bare.startsWith("::ffff:") ||
        bare.startsWith("64:ff9b:") ||
        /^f[cd]/.test(bare) ||
        /^fe[89ab]/.test(bare) ||
        bare.startsWith("ff")
    );
}

type LookupCallback = (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
) => void;

function publicOnlyLookup(
    hostname: string,
    options: { all?: boolean },
    callback: LookupCallback,
): void {
    dnsLookup(hostname, { all: true }, (err, addresses) => {
        if (err) return callback(err, []);
        const bad = addresses.find((a) => isPrivateAddress(a.address));
        if (bad || addresses.length === 0) {
            return callback(
                new FetchError(
                    `${hostname} resolves to a private address; use --allow-private-network to allow it`,
                ),
                [],
            );
        }
        if (options.all) return callback(null, addresses);
        const first = addresses[0] as LookupAddress;
        callback(null, first.address, first.family);
    });
}

/** GET over node:http(s), with a timeout, refusing private addresses unless allowed. */
export function nodeTransport(o: { allowPrivate: boolean; timeoutMs: number }): Transport {
    return (url, headers) =>
        new Promise((resolve, reject) => {
            const host = url.hostname.replace(/^\[|\]$/g, "");
            if (!o.allowPrivate && isIP(host) !== 0 && isPrivateAddress(host)) {
                reject(
                    new FetchError(
                        `${host} is a private address; use --allow-private-network to allow it`,
                    ),
                );
                return;
            }
            const request = url.protocol === "https:" ? httpsRequest : httpRequest;
            const req = request(
                url,
                {
                    method: "GET",
                    headers,
                    timeout: o.timeoutMs,
                    ...(o.allowPrivate ? {} : { lookup: publicOnlyLookup as never }),
                },
                (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }),
            );
            req.on("timeout", () =>
                req.destroy(
                    new FetchError(`no answer from ${url.host} within ${o.timeoutMs / 1000}s`),
                ),
            );
            req.on("error", reject);
            req.end();
        });
}

export interface FollowOptions {
    /** Sent as a Bearer token only to this host, over HTTPS; never to redirect targets elsewhere. */
    token: string | null;
    tokenHost: string;
    allowHttp: boolean;
    headers?: Record<string, string>;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** GET `start`, following up to 10 redirects, checking every hop. */
export async function follow(
    transport: Transport,
    start: URL,
    o: FollowOptions,
): Promise<Fetched & { url: URL }> {
    let url = start;
    for (let hop = 0; hop <= 10; hop++) {
        if (url.protocol !== "https:" && !(o.allowHttp && url.protocol === "http:")) {
            throw new FetchError(
                `refusing ${url.protocol}// URL from ${start.host}; only https is allowed`,
            );
        }
        if (url.username || url.password)
            throw new FetchError("refusing a URL with credentials in it");
        const headers: Record<string, string> = {
            "user-agent": `stowyard/${VERSION}`,
            ...o.headers,
        };
        if (o.token && url.host === o.tokenHost && url.protocol === "https:") {
            headers.authorization = `Bearer ${o.token}`;
        }
        const res = await transport(url, headers);
        if (!REDIRECTS.has(res.status)) return { ...res, url };
        res.body.resume();
        const location = res.headers.location;
        if (!location) throw new FetchError(`redirect without a location from ${url.host}`);
        url = new URL(location, url);
    }
    throw new FetchError(`too many redirects from ${start.host}`);
}

/** Keeps requests to a remote API at least `intervalMs` apart. */
export class Pacer {
    private last = Number.NEGATIVE_INFINITY;
    private readonly intervalMs: number;
    readonly sleep: (ms: number) => Promise<void>;
    private readonly now: () => number;

    constructor(
        intervalMs: number,
        sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
        now: () => number = Date.now,
    ) {
        this.intervalMs = intervalMs;
        this.sleep = sleep;
        this.now = now;
    }

    async wait(): Promise<void> {
        const gap = this.last + this.intervalMs - this.now();
        if (gap > 0) await this.sleep(gap);
        this.last = this.now();
    }
}
