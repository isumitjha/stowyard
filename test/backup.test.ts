import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApp } from "../src/app.ts";
import { OPERATOR } from "../src/auth.ts";
import { backup, inspect, inspectBackup, isEncrypted, restore, takeLease } from "../src/backup.ts";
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

    it("encrypts a backup with STOWYARD_BACKUP_KEY and restores it only with that key", async () => {
        const dir = tempDir();
        const { app, dbPath, call } = seeded(dir);
        await call("createOrg", { name: "secret-org" });
        await call("createBox", { org: "secret-org", name: "internal-box" });
        const key = "correct horse battery staple";
        const scratch = tempDir();
        const file = join(dir, "backup.sealed");
        const r = backup(app.db, file, { key, scratch });
        expect(r).toMatchObject({ encrypted: true, summary: { orgs: 1, boxes: 1 } });
        expect(isEncrypted(file)).toBe(true);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        const bytes = readFileSync(file);
        expect(bytes.subarray(0, 27).toString()).toBe("stowyard encrypted backup 1");
        for (const text of ["SQLite format 3", "secret-org", "internal-box"])
            expect(bytes.includes(text)).toBe(false);
        // The unencrypted copy is made in the scratch directory and removed.
        expect(readdirSync(scratch)).toEqual([]);
        expect(() => backup(app.db, file, { key, scratch })).toThrow(/already exists/);

        expect(inspectBackup(file, key, scratch)).toMatchObject({ orgs: 1, boxes: 1 });
        expect(() => inspectBackup(file, null, scratch)).toThrow(/is encrypted/);
        expect(() => inspectBackup(file, "a different key entirely", scratch)).toThrow(
            /could not be decrypted/,
        );
        const tampered = join(dir, "tampered.sealed");
        const copy = Buffer.from(bytes);
        copy[copy.length - 100] = (copy[copy.length - 100] as number) ^ 1;
        writeFileSync(tampered, copy);
        expect(() => inspectBackup(tampered, key, scratch)).toThrow(/could not be decrypted/);
        writeFileSync(tampered, bytes.subarray(0, 40));
        expect(() => inspectBackup(tampered, key, scratch)).toThrow(/could not be decrypted/);
        expect(readdirSync(scratch)).toEqual([]);

        await call("createOrg", { name: "later" });
        app.db.close();
        expect(() => restore(dbPath, file, Date.now(), (p) => new Db(p))).toThrow(/is encrypted/);
        restore(dbPath, file, Date.now(), (p) => new Db(p), key);
        const back = new Db(dbPath);
        expect(back.all("SELECT name FROM orgs")).toEqual([{ name: "secret-org" }]);
        back.close();
        expect(readdirSync(dir).filter((f) => f.startsWith("backup-"))).toEqual([]);

        // Backups made before the key was set still restore.
        const plainFile = join(dir, "plain.db");
        const db = new Db(dbPath);
        backup(db, plainFile);
        db.close();
        expect(isEncrypted(plainFile)).toBe(false);
        expect(restore(dbPath, plainFile, Date.now(), (p) => new Db(p), key).summary.orgs).toBe(1);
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
