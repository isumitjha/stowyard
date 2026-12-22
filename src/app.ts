import { join } from "node:path";
import { Api } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Ctx } from "./core.ts";
import { Db } from "./db.ts";
import { Limiter } from "./limits.ts";
import { LocalStorage } from "./storage/local.ts";
import { S3Storage } from "./storage/s3.ts";
import type { Storage } from "./storage/types.ts";
import { Web } from "./web.ts";

export interface App {
    db: Db;
    ctx: Ctx;
    api: Api;
    web: Web;
}

export type AppOptions = Pick<
    Config,
    "dbPath" | "baseUrl" | "dataDir" | "maxBoxBytes" | "minFreeBytes"
> & {
    s3?: Config["s3"];
    storage?: Storage;
    now?: () => number;
    log?: (m: string) => void;
};

export function openApp(o: AppOptions): App {
    const now = o.now ?? Date.now;
    const db = new Db(o.dbPath);
    const storage =
        o.storage ?? (o.s3 ? new S3Storage(o.s3) : new LocalStorage(join(o.dataDir, "blobs")));
    const ctx: Ctx = {
        db,
        auth: new Auth(db, now),
        storage,
        limiter: new Limiter(now),
        baseUrl: o.baseUrl,
        dataDir: o.dataDir,
        maxBoxBytes: o.maxBoxBytes,
        minFreeBytes: o.minFreeBytes,
        now,
    };
    const api = new Api(ctx);
    const web = new Web({ api, ...(o.log ? { log: o.log } : {}) });
    return { db, ctx, api, web };
}
