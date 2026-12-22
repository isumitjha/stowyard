import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

// node:sqlite is still marked experimental in Node 24 and 26; this module is the only place
// that touches it.

export const APP_ID = "stowyard";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orgs (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS boxes (
    id INTEGER PRIMARY KEY,
    org_id INTEGER NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    short_description TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    private INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (org_id, name)
);
-- status follows the old public registry: a version is created "unreleased", becomes "active"
-- when released and "revoked" when withdrawn. Only active versions appear in box metadata.
CREATE TABLE IF NOT EXISTS versions (
    id INTEGER PRIMARY KEY,
    box_id INTEGER NOT NULL REFERENCES boxes (id) ON DELETE CASCADE,
    version TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unreleased' CHECK (status IN ('unreleased', 'active', 'revoked')),
    created_at INTEGER NOT NULL,
    released_at INTEGER,
    UNIQUE (box_id, version)
);
-- A provider either points at a file this server stores (storage_key) or at a URL elsewhere.
-- Until its file is uploaded it has neither and is left out of the metadata.
CREATE TABLE IF NOT EXISTS providers (
    id INTEGER PRIMARY KEY,
    version_id INTEGER NOT NULL REFERENCES versions (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    architecture TEXT NOT NULL,
    default_architecture INTEGER NOT NULL DEFAULT 0,
    storage_key TEXT UNIQUE,
    url TEXT,
    size INTEGER,
    checksum_type TEXT,
    checksum TEXT,
    downloads INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (version_id, name, architecture),
    CHECK (storage_key IS NULL OR url IS NULL)
);
-- Only a SHA-256 of each token is kept; the token itself is shown once, when it is created.
CREATE TABLE IF NOT EXISTS tokens (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    hint TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('read', 'upload', 'admin')),
    org_id INTEGER REFERENCES orgs (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    last_used_at INTEGER,
    revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
    hash TEXT PRIMARY KEY,
    token_id INTEGER NOT NULL REFERENCES tokens (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    provider_id INTEGER NOT NULL UNIQUE REFERENCES providers (id) ON DELETE CASCADE,
    token_id INTEGER REFERENCES tokens (id) ON DELETE SET NULL,
    size INTEGER NOT NULL,
    received INTEGER NOT NULL DEFAULT 0,
    checksum_type TEXT NOT NULL,
    checksum TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
`;

type Params = Record<string, SQLInputValue>;

export class Db {
    readonly sql: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private depth = 0;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        this.sql.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
        if (path !== ":memory:") this.sql.exec("PRAGMA journal_mode = WAL;");
        this.sql.exec(SCHEMA);
        const app = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'app'");
        if (app === undefined) {
            this.run("INSERT INTO meta (key, value) VALUES ('app', $app), ('schema', '1')", {
                app: APP_ID,
            });
        } else if (app.value !== APP_ID) {
            throw new Error(`${path} belongs to another application`);
        }
    }

    private prepare(sql: string): StatementSync {
        let stmt = this.statements.get(sql);
        if (stmt === undefined) {
            stmt = this.sql.prepare(sql);
            this.statements.set(sql, stmt);
        }
        return stmt;
    }

    get<T>(sql: string, params: Params = {}): T | undefined {
        return this.prepare(sql).get(params) as T | undefined;
    }

    all<T>(sql: string, params: Params = {}): T[] {
        return this.prepare(sql).all(params) as T[];
    }

    run(sql: string, params: Params = {}): { changes: number; id: number } {
        const r = this.prepare(sql).run(params);
        return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
    }

    /** Runs `fn` in a transaction (a savepoint when nested): all of it happens or none of it. */
    tx<T>(fn: () => T): T {
        return this.scoped(fn, false);
    }

    /** Runs `fn` and then undoes every change it made: a dry run with real validation. */
    rollback<T>(fn: () => T): T {
        return this.scoped(fn, true);
    }

    private scoped<T>(fn: () => T, undo: boolean): T {
        const name = `sp${this.depth}`;
        this.sql.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
        this.depth++;
        try {
            const result = fn();
            this.depth--;
            if (undo) this.abort(name);
            else this.sql.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
            return result;
        } catch (err) {
            this.depth--;
            this.abort(name);
            throw err;
        }
    }

    private abort(name: string): void {
        if (this.depth === 0) this.sql.exec("ROLLBACK");
        else this.sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    }

    close(): void {
        this.statements.clear();
        this.sql.close();
    }
}
