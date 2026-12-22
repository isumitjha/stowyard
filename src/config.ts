import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { S3Config } from "./storage/s3.ts";

export interface Config {
    dataDir: string;
    dbPath: string;
    /** The public origin, such as https://boxes.example.com. Box download URLs are built on it. */
    baseUrl: string;
    host: string;
    port: number;
    trustProxy: boolean;
    /** Largest box file accepted, in bytes. */
    maxBoxBytes: number;
    /** Uploads and imports are refused when they would leave less free disk than this. */
    minFreeBytes: number;
    /** null keeps box files on local disk under dataDir/blobs. */
    s3: S3Config | null;
    /** Encrypts every backup, and decrypts encrypted ones on restore. */
    backupKey: string | null;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
function secret(env: Env, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
}

const UNITS: Record<string, number> = { "": 1, K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 };

/** "16G", "500M" or a plain number of bytes. */
export function parseBytes(name: string, value: string): number {
    const m = /^\s*(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?\s*$/i.exec(value);
    if (!m) throw new ConfigError(`${name} must be a size such as 16G or 500M`);
    return Math.floor(Number(m[1]) * (UNITS[(m[2] as string).toUpperCase()] as number));
}

export function dataDir(env: Env): string {
    return resolve(env.STOWYARD_DATA_DIR || "./data");
}

const flag = (v: string | undefined) => ["1", "true", "yes"].includes((v ?? "").toLowerCase());

function s3Config(env: Env): S3Config | null {
    const storage = (env.STOWYARD_STORAGE || "local").toLowerCase();
    if (storage === "local") return null;
    if (storage !== "s3") throw new ConfigError("STOWYARD_STORAGE must be local or s3");
    const need = (name: string) => {
        const v = secret(env, name);
        if (!v) throw new ConfigError(`STOWYARD_STORAGE=s3 needs ${name}`);
        return v;
    };
    const endpoint = need("STOWYARD_S3_ENDPOINT");
    if (!/^https?:\/\/[^/]+\/?$/.test(endpoint)) {
        throw new ConfigError(
            "STOWYARD_S3_ENDPOINT must be an origin such as https://s3.amazonaws.com",
        );
    }
    return {
        endpoint,
        bucket: need("STOWYARD_S3_BUCKET"),
        region: env.STOWYARD_S3_REGION || "us-east-1",
        accessKeyId: need("STOWYARD_S3_ACCESS_KEY_ID"),
        secretAccessKey: need("STOWYARD_S3_SECRET_ACCESS_KEY"),
        prefix: env.STOWYARD_S3_PREFIX || "",
        pathStyle: env.STOWYARD_S3_PATH_STYLE === undefined || flag(env.STOWYARD_S3_PATH_STYLE),
    };
}

export function loadConfig(env: Env): Config {
    const raw = (env.STOWYARD_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`STOWYARD_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash ||
        base.username
    ) {
        throw new ConfigError(
            "STOWYARD_BASE_URL must be an origin such as https://boxes.example.com, without a path",
        );
    }
    const port = Number(env.STOWYARD_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ConfigError("STOWYARD_PORT must be a port number");
    }
    const dir = dataDir(env);
    return {
        dataDir: dir,
        dbPath: join(dir, "stowyard.db"),
        baseUrl: base.origin,
        host: env.STOWYARD_HOST || "127.0.0.1",
        port,
        trustProxy: flag(env.STOWYARD_TRUST_PROXY),
        maxBoxBytes: parseBytes("STOWYARD_MAX_BOX_SIZE", env.STOWYARD_MAX_BOX_SIZE || "16G"),
        minFreeBytes: parseBytes("STOWYARD_MIN_FREE_SPACE", env.STOWYARD_MIN_FREE_SPACE || "2G"),
        s3: s3Config(env),
        backupKey: backupKey(env),
    };
}

function backupKey(env: Env): string | null {
    const key = secret(env, "STOWYARD_BACKUP_KEY");
    if (key === undefined) return null;
    if (key.length < 16) {
        throw new ConfigError(
            "STOWYARD_BACKUP_KEY must be at least 16 characters; `openssl rand -base64 32` makes one",
        );
    }
    return key;
}
