import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";
import { forbidden, unauthorized } from "./errors.ts";

export const SCOPES = ["read", "upload", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

/** Each scope includes the ones before it: upload can read, admin can upload. */
const RANK: Record<Scope, number> = { read: 1, upload: 2, admin: 3 };

export type Principal =
    | { kind: "anonymous" }
    /** The stowyard CLI on the server itself, working on the database directly. */
    | { kind: "operator" }
    | { kind: "token"; tokenId: number; name: string; scope: Scope; orgId: number | null };

export const ANONYMOUS: Principal = { kind: "anonymous" };
export const OPERATOR: Principal = { kind: "operator" };

const TOKEN_PREFIX = "sy_";
const SESSION_HOURS = 12;

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A new secret: 32 random bytes, prefixed so it is easy to recognise in a secret scanner. */
export function newToken(): string {
    return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

/** Whether `p` holds at least `need` for boxes of organisation `orgId`. */
export function allowed(p: Principal, need: Scope, orgId: number): boolean {
    if (p.kind === "operator") return true;
    if (p.kind === "anonymous") return false;
    return RANK[p.scope] >= RANK[need] && (p.orgId === null || p.orgId === orgId);
}

/** Throws 401 for anonymous callers and 403 for tokens without `need` on `orgId`. */
export function requireScope(p: Principal, need: Scope, orgId: number): void {
    if (allowed(p, need, orgId)) return;
    throw p.kind === "anonymous" ? unauthorized() : forbidden();
}

/** Admin rights over the whole server: organisations and every token. */
export function requireServerAdmin(p: Principal): void {
    if (p.kind === "operator") return;
    if (p.kind === "anonymous") throw unauthorized();
    if (p.scope !== "admin" || p.orgId !== null) {
        throw forbidden("this needs an admin token that is not limited to one organisation");
    }
}

interface TokenRow {
    id: number;
    name: string;
    hash: string;
    scope: Scope;
    org_id: number | null;
    expires_at: number | null;
    last_used_at: number | null;
    revoked_at: number | null;
}

export class Auth {
    private readonly db: Db;
    private readonly now: () => number;

    constructor(db: Db, now: () => number) {
        this.db = db;
        this.now = now;
    }

    /** The principal for a presented token, or null if it is unknown, revoked or expired. */
    fromToken(raw: string): Principal | null {
        if (!raw.startsWith(TOKEN_PREFIX) || raw.length > 200) return null;
        const hash = sha256(raw);
        const row = this.db.get<TokenRow>("SELECT * FROM tokens WHERE hash = $hash", { hash });
        // The lookup is by hash, so its timing reveals nothing about the token; compare anyway.
        if (!row || !timingSafeEqual(Buffer.from(row.hash), Buffer.from(hash))) return null;
        return this.active(row);
    }

    private active(row: TokenRow): Principal | null {
        const now = this.now();
        if (row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= now)) {
            return null;
        }
        if (row.last_used_at === null || now - row.last_used_at > 60_000) {
            this.db.run("UPDATE tokens SET last_used_at = $now WHERE id = $id", {
                now,
                id: row.id,
            });
        }
        return {
            kind: "token",
            tokenId: row.id,
            name: row.name,
            scope: row.scope,
            orgId: row.org_id,
        };
    }

    /** Starts a web session for a token; returns the cookie value. */
    startSession(tokenId: number): string {
        const raw = randomBytes(32).toString("base64url");
        const now = this.now();
        this.db.run("DELETE FROM sessions WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO sessions (hash, token_id, created_at, expires_at) VALUES ($h, $t, $now, $exp)",
            { h: sha256(raw), t: tokenId, now, exp: now + SESSION_HOURS * 3_600_000 },
        );
        return raw;
    }

    /** The principal behind a session cookie, while both the session and its token are valid. */
    fromSession(raw: string): Principal | null {
        if (!/^[\w-]{20,100}$/.test(raw)) return null;
        const row = this.db.get<TokenRow & { session_expires: number }>(
            `SELECT t.*, s.expires_at AS session_expires FROM sessions s
             JOIN tokens t ON t.id = s.token_id WHERE s.hash = $h`,
            { h: sha256(raw) },
        );
        if (!row || row.session_expires <= this.now()) return null;
        return this.active(row);
    }

    endSession(raw: string): void {
        this.db.run("DELETE FROM sessions WHERE hash = $h", { h: sha256(raw) });
    }
}
