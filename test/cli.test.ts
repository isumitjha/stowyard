import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { tempDir } from "./helpers.ts";

const PACKAGE_VERSION = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

function cli(env: Record<string, string> = {}) {
    const dataDir = tempDir("stowyard-cli-");
    const run = async (...args: string[]) => {
        let out = "";
        let err = "";
        const code = await main(args, {
            env: { STOWYARD_DATA_DIR: dataDir, STOWYARD_MIN_FREE_SPACE: "0", ...env },
            out: (t) => {
                out += t;
            },
            err: (t) => {
                err += t;
            },
            sleep: async () => {},
        });
        return { code, out, err };
    };
    return { run, dataDir };
}

describe("the stowyard command", () => {
    it("prints the version from package.json", async () => {
        const { run } = cli();
        expect((await run("--version")).out.trim()).toBe(PACKAGE_VERSION);
        expect((await run("help")).out).toContain(`stowyard ${PACKAGE_VERSION}`);
    });

    it("runs API operations as dry runs unless --yes is given", async () => {
        const { run } = cli();
        const dry = await run("create-org", "--name", "acme");
        expect(dry.code).toBe(0);
        expect(dry.err).toContain("Dry run");
        expect((await run("list-orgs")).out).not.toContain("acme");
        expect((await run("create-org", "--name", "acme", "--yes")).code).toBe(0);
        expect((await run("list-orgs")).out).toContain('"name": "acme"');
        const bad = await run("create-org", "--name", "../x", "--yes");
        expect([bad.code, bad.err]).toEqual([
            1,
            expect.stringContaining("invalid organisation name"),
        ]);
        expect(
            (
                await run(
                    "create-box",
                    "--org",
                    "acme",
                    "--name",
                    "base",
                    "--short-description",
                    "Base",
                    "--yes",
                )
            ).out,
        ).toContain('"short_description": "Base"');
    });

    it("pushes a .box file in chunks, creating what is missing, and releases it", async () => {
        const { run } = cli();
        const file = join(tempDir(), "base.box");
        writeFileSync(file, Buffer.alloc(3 * 1024 * 1024 + 7, 7));
        const args = [
            "push",
            file,
            "--box",
            "acme/base",
            "--version",
            "1.0.0",
            "--provider",
            "virtualbox",
            "--architecture",
            "amd64",
            "--chunk-size",
            "1M",
            "--release",
        ];
        const dry = await run(...args);
        expect(dry.out).toContain("would create private box acme/base");
        expect((await run("list-boxes")).out).not.toContain("acme/base");
        await run("create-org", "--name", "acme", "--yes");
        const done = await run(...args, "--yes");
        expect(done.code).toBe(0);
        expect(done.out).toContain("Released acme/base 1.0.0");
        const box = JSON.parse((await run("get-box", "--org", "acme", "--box", "base")).out).box;
        expect(box.versions[0]).toMatchObject({
            version: "1.0.0",
            status: "active",
            providers: [{ size: 3 * 1024 * 1024 + 7, ready: true }],
        });
        const again = await run(...args, "--yes");
        expect([again.code, again.err]).toEqual([1, expect.stringContaining("already has a file")]);
    });

    it("backs up the database and refuses to overwrite a backup", async () => {
        const { run } = cli();
        await run("create-org", "--name", "acme", "--yes");
        const file = join(tempDir(), "backup.db");
        const r = await run("backup", file);
        expect(r.code).toBe(0);
        expect(JSON.parse(r.out).summary.orgs).toBe(1);
        expect((await run("backup", file)).err).toContain("already exists");
        const restore = await run("restore", file);
        expect(restore.err).toContain("Dry run");
    });

    it("encrypts backups when STOWYARD_BACKUP_KEY or STOWYARD_BACKUP_KEY_FILE is set", async () => {
        const keyFile = join(tempDir(), "key");
        writeFileSync(keyFile, "0123456789abcdef0123456789abcdef\n");
        const { run, dataDir } = cli({ STOWYARD_BACKUP_KEY_FILE: keyFile });
        await run("create-org", "--name", "acme", "--yes");
        const file = join(tempDir(), "backup.sealed");
        const r = await run("backup", file);
        expect(JSON.parse(r.out)).toMatchObject({ encrypted: true, summary: { orgs: 1 } });
        expect(readFileSync(file).includes("acme")).toBe(false);
        expect(JSON.parse((await run("restore", file)).out).wouldRestore.orgs).toBe(1);
        const keyless = await main(["restore", file], {
            env: { STOWYARD_DATA_DIR: dataDir },
            out: () => {},
            err: (t) => {
                expect(t).toContain("STOWYARD_BACKUP_KEY");
            },
        });
        expect(keyless).toBe(1);
        const short = await cli({ STOWYARD_BACKUP_KEY: "too short" }).run("backup", file);
        expect([short.code, short.err]).toEqual([1, expect.stringContaining("at least 16")]);
    });

    it("explains configuration mistakes instead of crashing", async () => {
        const { run } = cli({ STOWYARD_BASE_URL: "https://boxes.example.com/sub" });
        const r = await run("list-orgs");
        expect([r.code, r.err]).toEqual([1, expect.stringContaining("without a path")]);
        const remote = cli({ STOWYARD_URL: "https://boxes.example.com" });
        expect((await remote.run("list-orgs")).err).toContain("STOWYARD_TOKEN");
        expect((await cli().run("frobnicate")).code).toBe(2);
    });
});
