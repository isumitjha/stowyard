import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApp } from "../src/app.ts";
import { OPERATOR } from "../src/auth.ts";
import { backup, inspect, restore, takeLease } from "../src/backup.ts";
import { Db } from "../src/db.ts";
import { BASE, sha256, tempDir } from "./helpers.ts";

function seeded(dir: string) {
    const dbPath = join(dir, "stowyard.db");
    const app = openApp({
        dbPath,
        baseUrl: BASE,
        dataDir: dir,
        maxBoxBytes: 1024,
        minFreeBytes: 0,
    });
    return {
        app,
        dbPath,
        call: (op: string, params: Record<string, unknown>) =>
            app.api.call(OPERATOR, "local", op, params),
    };
}

const versions = (db: Db) => db.all("SELECT version, status FROM versions ORDER BY id");

describe("backup and restore", () => {
    it("round-trips the catalog and tokens, keeping the replaced database aside", async () => {
        const dir = tempDir();
        const { app, dbPath, call } = seeded(dir);
        await call("createOrg", { name: "acme" });
        await call("createBox", { org: "acme", name: "base" });
        await call("createVersion", { org: "acme", box: "base", version: "1.0.0" });
        await call("createProvider", {
            org: "acme",
            box: "base",
            version: "1.0.0",
            name: "virtualbox",
            url: "https://files.example.org/a.box",
            checksum_type: "sha256",
            checksum: sha256("a"),
        });
        await call("releaseVersion", { org: "acme", box: "base", version: "1.0.0" });
        const token = (await call("createToken", { name: "ci", scope: "read" })).data as {
            token: { secret: string };
        };
        const file = join(dir, "backup.db");
        expect(backup(app.db, file).summary).toEqual({
            orgs: 1,
            boxes: 1,
            versions: 1,
            providers: 1,
            tokens: 1,
        });
        expect(() => backup(app.db, file)).toThrow(/already exists/);
        const kept = versions(app.db);
        await call("createVersion", { org: "acme", box: "base", version: "2.0.0" });
        app.db.close();
        const r = restore(dbPath, file, Date.now(), (p) => new Db(p));
        expect(r.saved && existsSync(r.saved)).toBe(true);
        const back = openApp({
            dbPath,
            baseUrl: BASE,
            dataDir: dir,
            maxBoxBytes: 1024,
            minFreeBytes: 0,
        });
        expect(versions(back.db)).toEqual(kept);
        // Tokens survive a restore: CI keeps working.
        expect(back.ctx.auth.fromToken(token.token.secret)).toMatchObject({
            kind: "token",
            scope: "read",
        });
        expect(versions(new Db(r.saved as string))).toHaveLength(2);
        back.db.close();
    });

    it("refuses files that are not stowyard databases, and a database a server is using", async () => {
        const dir = tempDir();
        const { app, dbPath } = seeded(dir);
        const junk = join(dir, "junk.db");
        writeFileSync(junk, "not a database at all");
        expect(() => inspect(junk)).toThrow(/not a SQLite database|could not be read|damaged/);
        const other = join(dir, "other.db");
        const plain = new Db(other);
        plain.run("UPDATE meta SET value = 'something-else' WHERE key = 'app'");
        plain.close();
        expect(() => inspect(other)).toThrow(/not a stowyard database/);
        expect(() => new Db(other)).toThrow(/another application/);
        const file = join(dir, "good.db");
        backup(app.db, file);
        expect(takeLease(app.db, "server-1", Date.now())).toBe(true);
        expect(takeLease(app.db, "server-2", Date.now())).toBe(false);
        app.db.close();
        expect(() => restore(dbPath, file, Date.now(), (p) => new Db(p))).toThrow(
            /server is using/,
        );
    });
});
