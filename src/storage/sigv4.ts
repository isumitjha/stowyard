import { createHash, createHmac } from "node:crypto";

// AWS Signature Version 4, as S3 and S3-compatible stores (MinIO, Ceph, R2, B2, ...) expect it.
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html

export interface Credentials {
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
}

export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
    createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding: everything but unreserved characters; "/" kept when encoding a path. */
export function uriEncode(text: string, keepSlash = false): string {
    const out = encodeURIComponent(text).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return keepSlash ? out.replaceAll("%2F", "/") : out;
}

export function amzDate(ms: number): { day: string; stamp: string } {
    const stamp = new Date(ms)
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "");
    return { day: stamp.slice(0, 8), stamp };
}

function canonicalQuery(url: URL): string {
    return [...url.searchParams]
        .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
        .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
}

function signature(
    creds: Credentials,
    method: string,
    url: URL,
    headers: Record<string, string>,
    payloadHash: string,
    ms: number,
): { signature: string; signedHeaders: string; scope: string } {
    const { day, stamp } = amzDate(ms);
    const names = Object.keys(headers)
        .map((h) => h.toLowerCase())
        .sort();
    const lower = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")]),
    );
    const signedHeaders = names.join(";");
    const canonical = [
        method,
        url.pathname,
        canonicalQuery(url),
        `${names.map((n) => `${n}:${lower[n]}`).join("\n")}\n`,
        signedHeaders,
        payloadHash,
    ].join("\n");
    const scope = `${day}/${creds.region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonical)].join("\n");
    const key = hmac(
        hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, day), creds.region), "s3"),
        "aws4_request",
    );
    return {
        signature: createHmac("sha256", key).update(toSign).digest("hex"),
        signedHeaders,
        scope,
    };
}

/**
 * The Authorization header for a request. `headers` must hold every header to sign, including
 * host, x-amz-date and x-amz-content-sha256.
 */
export function authorization(
    creds: Credentials,
    method: string,
    url: URL,
    headers: Record<string, string>,
    payloadHash: string,
    ms: number,
): string {
    const s = signature(creds, method, url, headers, payloadHash, ms);
    return `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${s.scope},SignedHeaders=${s.signedHeaders},Signature=${s.signature}`;
}

/** A presigned URL: anyone holding it can make this one request until it expires. */
export function presign(
    creds: Credentials,
    method: string,
    url: URL,
    expiresSeconds: number,
    ms: number,
): string {
    const signed = new URL(url);
    const { day, stamp } = amzDate(ms);
    signed.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
    signed.searchParams.set(
        "X-Amz-Credential",
        `${creds.accessKeyId}/${day}/${creds.region}/s3/aws4_request`,
    );
    signed.searchParams.set("X-Amz-Date", stamp);
    signed.searchParams.set("X-Amz-Expires", String(expiresSeconds));
    signed.searchParams.set("X-Amz-SignedHeaders", "host");
    const s = signature(creds, method, signed, { host: signed.host }, "UNSIGNED-PAYLOAD", ms);
    // Rebuilt by hand so the query uses the same encoding that was signed.
    return `${signed.origin}${signed.pathname}?${canonicalQuery(signed)}&X-Amz-Signature=${s.signature}`;
}
