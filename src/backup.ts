import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import {
    closeSync,
    copyFileSync,
    existsSync,
    openSync,
    readFileSync,
    readSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APP_ID, type Db } from "./db.ts";

// Backups cover the database: organisations, boxes, versions, providers, checksums and tokens.
// Box files live in storage (a folder or a bucket) and are backed up with it.

const LEASE_MS = 90_000;

export class BackupError extends Error {}

// An encrypted backup is this line, then a scrypt salt, an AES-256-GCM nonce and tag, and the
// encrypted database. The first line says what the file is to anyone who looks at it.
const MAGIC = Buffer.from("stowyard encrypted backup 1\n", "ascii");
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const keyFrom = (passphrase: string, salt: Buffer) => scryptSync(passphrase, salt, 32, SCRYPT);

function seal(plain: Buffer, passphrase: string): Buffer {
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keyFrom(passphrase, salt), nonce);
    cipher.setAAD(MAGIC);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, salt, nonce, cipher.getAuthTag(), body]);
}

function unseal(file: string, sealed: Buffer, passphrase: string): Buffer {
    const at = MAGIC.length;
    const salt = sealed.subarray(at, at + 16);
    const nonce = sealed.subarray(at + 16, at + 28);
    const tag = sealed.subarray(at + 28, at + 44);
    try {
        const decipher = createDecipheriv("aes-256-gcm", keyFrom(passphrase, salt), nonce);
        decipher.setAAD(MAGIC);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(sealed.subarray(at + 44)), decipher.final()]);
    } catch {
        throw new BackupError(
            `${file} could not be decrypted: STOWYARD_BACKUP_KEY is not the key it was made with, or the file is damaged`,
        );
    }
}

export function isEncrypted(file: string): boolean {
    if (!existsSync(file)) return false;
    const head = Buffer.alloc(MAGIC.length);
    const fd = openSync(file, "r");
    try {
        readSync(fd, head, 0, head.length, 0);
    } finally {
        closeSync(fd);
    }
    return head.equals(MAGIC);
}

/**
 * Runs `use` on the database a backup holds. An encrypted one is first decrypted into a file in
 * `scratch` (the data directory, where the database is unencrypted anyway), removed afterwards.
 */
function plainBackup<T>(
    file: string,
    key: string | null,
    scratch: string,
    use: (plain: string) => T,
): T {
    if (!isEncrypted(file)) return use(file);
    if (key === null)
        throw new BackupError(
            `${file} is encrypted; set STOWYARD_BACKUP_KEY to the key it was made with`,
        );
    const plain = join(scratch, `backup-${randomUUID()}.db`);
    writeFileSync(plain, unseal(file, readFileSync(file), key), { flag: "wx", mode: 0o600 });
    try {
        return use(plain);
    } finally {
        rmSync(plain, { force: true });
    }
}

/** One server per database: a lease renewed while it runs, which restore also respects. */
export function takeLease(db: Db, owner: string, now: number): boolean {
    return db.tx(() => {
        const held = db.get<{ owner: string; expires_at: number }>(
            "SELECT owner, expires_at FROM lease WHERE id = 1",
        );
        if (held && held.owner !== owner && held.expires_at > now) return false;
        db.run(
            "INSERT INTO lease (id, owner, expires_at) VALUES (1, $o, $e) ON CONFLICT (id) DO UPDATE SET owner = $o, expires_at = $e",
            { o: owner, e: now + LEASE_MS },
        );
        return true;
    });
}

export function releaseLease(db: Db, owner: string): void {
    db.run("DELETE FROM lease WHERE id = 1 AND owner = $o", { o: owner });
}

export function leaseHeld(db: Db, now: number): boolean {
    return db.get("SELECT 1 FROM lease WHERE id = 1 AND expires_at > $now", { now }) !== undefined;
}

/**
 * A consistent copy of the database, safe to take while the server runs. Never overwrites. With
 * `encrypt`, the copy is made in its scratch directory and only the encrypted file reaches `file`.
 */
export function backup(
    db: Db,
    file: string,
    encrypt?: { key: string; scratch: string },
): { file: string; bytes: number; encrypted: boolean; summary: BackupSummary } {
    if (existsSync(file)) throw new BackupError(`${file} already exists; choose a new file name`);
    if (encrypt === undefined) {
        db.sql.prepare("VACUUM INTO ?").run(file);
        return { file, bytes: statSync(file).size, encrypted: false, summary: inspect(file) };
    }
    const plain = join(encrypt.scratch, `backup-${randomUUID()}.db`);
    try {
        db.sql.prepare("VACUUM INTO ?").run(plain);
        const summary = inspect(plain);
        writeFileSync(file, seal(readFileSync(plain), encrypt.key), { flag: "wx", mode: 0o600 });
        return { file, bytes: statSync(file).size, encrypted: true, summary };
    } finally {
        rmSync(plain, { force: true });
    }
}

export interface BackupSummary {
    orgs: number;
    boxes: number;
    versions: number;
    providers: number;
    tokens: number;
}

/** Checks that a backup, encrypted or not, holds an intact stowyard database, and counts it. */
export function inspectBackup(file: string, key: string | null, scratch: string): BackupSummary {
    return plainBackup(file, key, scratch, inspect);
}

/** Checks that a file is an intact stowyard database and counts what is in it. */
export function inspect(file: string): BackupSummary {
    if (!existsSync(file)) throw new BackupError(`${file} does not exist`);
    let db: DatabaseSync;
    try {
        db = new DatabaseSync(file, { readOnly: true });
    } catch {
        throw new BackupError(`${file} is not a SQLite database`);
    }
    try {
        const integrity = db.prepare("PRAGMA integrity_check").get() as
            | { integrity_check: string }
            | undefined;
        if (integrity?.integrity_check !== "ok") throw new BackupError(`${file} is damaged`);
        let app: { value: string } | undefined;
        try {
            app = db.prepare("SELECT value FROM meta WHERE key = 'app'").get() as
                | { value: string }
                | undefined;
        } catch {
            app = undefined;
        }
        if (app?.value !== APP_ID) throw new BackupError(`${file} is not a stowyard database`);
        const count = (table: string) =>
            (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
        return {
            orgs: count("orgs"),
            boxes: count("boxes"),
            versions: count("versions"),
            providers: count("providers"),
            tokens: count("tokens"),
        };
    } catch (err) {
        if (err instanceof BackupError) throw err;
        throw new BackupError(`${file} could not be read: ${(err as Error).message}`);
    } finally {
        db.close();
    }
}

/**
 * Replaces the database with a backup, decrypting it with `key` if it is encrypted. Refuses while
 * a server holds the lease. The current database is first saved next to it as
 * stowyard.db.before-restore-<time>.
 */
export function restore(
    dbPath: string,
    file: string,
    now: number,
    open: (path: string) => Db,
    key: string | null = null,
): { saved: string | null; summary: BackupSummary } {
    return plainBackup(file, key, dirname(dbPath), (plain) =>
        restorePlain(dbPath, plain, now, open),
    );
}

function restorePlain(
    dbPath: string,
    file: string,
    now: number,
    open: (path: string) => Db,
): { saved: string | null; summary: BackupSummary } {
    const summary = inspect(file);
    let saved: string | null = null;
    if (existsSync(dbPath)) {
        const db = open(dbPath);
        try {
            if (leaseHeld(db, now))
                throw new BackupError("a stowyard server is using this database; stop it first");
            saved = `${dbPath}.before-restore-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
            db.sql.prepare("VACUUM INTO ?").run(saved);
        } finally {
            db.close();
        }
    }
    const temp = `${dbPath}.restoring`;
    copyFileSync(file, temp);
    for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    renameSync(temp, dbPath);
    // A backup taken while the server ran carries its lease and its upload sessions, whose
    // staged files are not part of the backup.
    const restored = open(dbPath);
    try {
        restored.run("DELETE FROM lease");
        restored.run("DELETE FROM uploads");
    } finally {
        restored.close();
    }
    return { saved, summary };
}
