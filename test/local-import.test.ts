import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { importBoxFiles, importVagrantHome } from "../src/importer/local.ts";
import { attach, ensureBox, ensureVersion } from "../src/importer/store.ts";
import { packBox, readBoxMetadata, tarHeader } from "../src/tar.ts";
import { type Answer, publish, tempDir, world } from "./helpers.ts";

const tar = (...args: string[]) =>
    execFileSync("tar", args, {
        timeout: 10_000,
        env: { ...process.env, COPYFILE_DISABLE: "1" },
    }).toString();

function boxDir(files: Record<string, string>): string {
    const dir = tempDir("stowyard-box-");
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, name, ".."), { recursive: true });
        writeFileSync(join(dir, name), text);
    }
    return dir;
}

describe("tar handling", () => {
    it("packs an installed box into a .box file that tar reads back", async () => {
        const dir = boxDir({
            "metadata.json": '{"provider":"virtualbox"}',
            "box.ovf": "<ovf/>",
            "include/_Vagrantfile": "# defaults",
        });
        symlinkSync("/etc/passwd", join(dir, "escape"));
        const out = join(tempDir(), "packed.box");
        const r = await packBox(dir, out);
        expect(r.skipped).toEqual(["escape"]);
        expect(tar("-tzf", out).split("\n").filter(Boolean).sort()).toEqual([
            "box.ovf",
            "include/_Vagrantfile",
            "metadata.json",
        ]);
        expect(tar("-xzOf", out, "include/_Vagrantfile")).toBe("# defaults");
        expect(await readBoxMetadata(out)).toEqual({ provider: "virtualbox" });
    });

    it("reads metadata.json from a box made by the system tar, gzipped or not", async () => {
        const dir = boxDir({
            "box.ovf": "x".repeat(3000),
            "metadata.json": '{"provider":"libvirt","architecture":"arm64"}',
        });
        const out = tempDir();
        tar("-czf", join(out, "a.box"), "-C", dir, ".");
        tar("-cf", join(out, "b.box"), "-C", dir, "box.ovf", "metadata.json");
        expect(await readBoxMetadata(join(out, "a.box"))).toEqual({
            provider: "libvirt",
            architecture: "arm64",
        });
        expect(await readBoxMetadata(join(out, "b.box"))).toEqual({
            provider: "libvirt",
            architecture: "arm64",
        });
        writeFileSync(
            join(out, "c.box"),
            "not a tar file at all, just text that goes on for a while".repeat(20),
        );
        await expect(readBoxMetadata(join(out, "c.box"))).rejects.toThrow();
    });

    it("writes sizes of 8 GiB and more in base-256, as GNU tar and bsdtar expect", () => {
        const header = tarHeader("disk.vmdk", 9 * 1024 ** 3, 0o644, 0);
        expect(header[124]).toBe(0x80);
        expect(header.subarray(125, 136).readUIntBE(5, 6)).toBe(9 * 1024 ** 3);
        expect(() => tarHeader(`${"d".repeat(160)}/${"f".repeat(120)}`, 1, 0o644, 0)).toThrow(
            /too long/,
        );
    });
});

describe("import from ~/.vagrant.d/boxes", () => {
    function home(): string {
        const root = join(tempDir("stowyard-home-"), "boxes");
        const provider = (path: string, meta: Record<string, string>) => {
            mkdirSync(join(root, path), { recursive: true });
            writeFileSync(join(root, path, "metadata.json"), JSON.stringify(meta));
            writeFileSync(join(root, path, "box.ovf"), `<ovf path="${path}"/>`);
        };
        provider("acme-VAGRANTSLASH-base/1.0.0/amd64/virtualbox", {
            provider: "virtualbox",
            architecture: "amd64",
        });
        provider("acme-VAGRANTSLASH-base/1.0.0/arm64/virtualbox", {
            provider: "virtualbox",
            architecture: "arm64",
        });
        provider("acme-VAGRANTSLASH-base/0.9.0/virtualbox", { provider: "virtualbox" });
        provider("standalone/0/libvirt", { provider: "libvirt" });
        writeFileSync(
            join(root, "acme-VAGRANTSLASH-base", "metadata_url"),
            "https://vagrantcloud.com/api/v2/vagrant/acme/base",
        );
        symlinkSync(
            "/etc",
            join(root, "acme-VAGRANTSLASH-base", "1.0.0", "amd64", "virtualbox", "etc-link"),
        );
        return root;
    }

    it("plans in a dry run, then imports each version, architecture and provider", async () => {
        const w = world();
        const root = home();
        const lines: string[] = [];
        const dry = await importVagrantHome(w.app.ctx, root, {
            dryRun: true,
            out: (l) => lines.push(l),
        });
        expect(dry).toMatchObject({ boxes: 1, versions: 2, files: 3, imported: 0 });
        expect(lines.join("\n")).toContain(
            "skipped standalone: no owner in the name (pass --org to import it)",
        );
        expect(w.app.db.all("SELECT * FROM boxes")).toEqual([]);
        const done = await importVagrantHome(w.app.ctx, root, {
            dryRun: false,
            out: (l) => lines.push(l),
        });
        expect(done).toMatchObject({ files: 3, imported: 3, failed: 0 });
        expect(lines.join("\n")).toContain("skipped etc-link");
        const box = (await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).data.box;
        expect(box.private).toBe(true);
        expect(
            box.versions.map((v: Answer) => [
                v.version,
                v.status,
                v.providers.map(
                    (p: Answer) => `${p.name}/${p.architecture}/${p.default_architecture}`,
                ),
            ]),
        ).toEqual([
            ["1.0.0", "active", ["virtualbox/amd64/true", "virtualbox/arm64/false"]],
            ["0.9.0", "active", ["virtualbox/unknown/true"]],
        ]);
        const token = await w.token("read");
        const res = await w.request(
            "/acme/boxes/base/versions/1.0.0/providers/virtualbox/arm64/vagrant.box",
            { headers: { authorization: `Bearer ${token}` } },
        );
        const file = join(tempDir(), "got.box");
        writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        expect(tar("-tzf", file).split("\n").filter(Boolean).sort()).toEqual([
            "box.ovf",
            "metadata.json",
        ]);
        expect(tar("-xzOf", file, "box.ovf")).toBe(
            '<ovf path="acme-VAGRANTSLASH-base/1.0.0/arm64/virtualbox"/>',
        );
        const again = await importVagrantHome(w.app.ctx, root, { dryRun: false, out: () => {} });
        expect(again).toMatchObject({ skipped: 3, imported: 0 });
    });

    it("puts boxes without an owner into --org", async () => {
        const w = world();
        const s = await importVagrantHome(w.app.ctx, home(), {
            org: "local",
            dryRun: false,
            out: () => {},
        });
        expect(s.imported).toBe(4);
        expect(
            (await w.call(OPERATOR, "getBox", { org: "local", box: "standalone" })).data.box
                .versions[0].version,
        ).toBe("0");
    });
});

describe("import from .box files", () => {
    it("reads each file's provider and architecture, skips links, and releases on request", async () => {
        const w = world();
        const dir = tempDir("stowyard-files-");
        const vbox = boxDir({
            "metadata.json": '{"provider":"virtualbox","architecture":"amd64"}',
            "box.ovf": "vb",
        });
        const libvirt = boxDir({ "metadata.json": '{"provider":"libvirt"}', "box.img": "lv" });
        tar("-czf", join(dir, "vbox.box"), "-C", vbox, ".");
        tar("-czf", join(dir, "libvirt.box"), "-C", libvirt, ".");
        symlinkSync(join(dir, "vbox.box"), join(dir, "link.box"));
        writeFileSync(join(dir, "notes.txt"), "not a box");
        const lines: string[] = [];
        const dry = await importBoxFiles(w.app.ctx, [dir], {
            tag: "acme/files",
            version: "2.0.0",
            release: true,
            dryRun: true,
            out: (l) => lines.push(l),
        });
        expect(dry).toMatchObject({ files: 2, imported: 0 });
        expect(lines.join("\n")).toMatch(/skipped .*link\.box: not a regular file/);
        const s = await importBoxFiles(w.app.ctx, [dir], {
            tag: "acme/files",
            version: "2.0.0",
            release: true,
            dryRun: false,
            out: () => {},
        });
        expect(s).toMatchObject({ imported: 2, failed: 0 });
        const v = (await w.call(OPERATOR, "getBox", { org: "acme", box: "files" })).data.box
            .versions[0];
        expect(v.status).toBe("active");
        expect(v.providers.map((p: Answer) => `${p.name}/${p.architecture}`)).toEqual([
            "libvirt/unknown",
            "virtualbox/amd64",
        ]);
    });

    it("refuses files over the size limit", async () => {
        const w = world({ maxBoxBytes: 10 });
        const dir = tempDir();
        const src = boxDir({
            "metadata.json": '{"provider":"virtualbox"}',
            "disk.vmdk": "x".repeat(5000),
        });
        tar("-czf", join(dir, "big.box"), "-C", src, ".");
        const lines: string[] = [];
        const s = await importBoxFiles(w.app.ctx, [join(dir, "big.box")], {
            tag: "acme/big",
            version: "1.0.0",
            release: false,
            dryRun: false,
            out: (l) => lines.push(l),
        });
        expect(s.failed).toBe(1);
        expect(lines.join("\n")).toMatch(/larger than the 10-byte limit/);
    });
});

describe("a stored file never changes", () => {
    const original = Buffer.from("original file");
    const blobs = (w: ReturnType<typeof world>) => readdirSync(join(w.dir, "blobs"));
    const provider = async (w: ReturnType<typeof world>) =>
        (await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).data.box.versions[0]
            .providers[0];

    it("an import under another spelling of a released version skips it", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: original },
        ]);
        const before = await provider(w);
        const dir = tempDir();
        const src = boxDir({
            "metadata.json": '{"provider":"virtualbox","architecture":"amd64"}',
            "box.ovf": "replacement",
        });
        tar("-czf", join(dir, "x.box"), "-C", src, ".");
        const s = await importBoxFiles(w.app.ctx, [join(dir, "x.box")], {
            tag: "acme/base",
            version: "1.0",
            release: true,
            dryRun: false,
            out: () => {},
        });
        expect(s).toMatchObject({ skipped: 1, imported: 0, failed: 0 });
        expect(await provider(w)).toMatchObject({
            checksum: before.checksum,
            size: original.length,
        });
        expect(blobs(w)).toHaveLength(1);
    });

    it("attaching a file to a provider that has one fails and leaves no orphaned file", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: original },
        ]);
        const box = ensureBox(w.app.ctx, "acme", "base", {
            private: true,
            shortDescription: "",
            description: "",
        });
        const version = ensureVersion(w.app.ctx, box, "1.0.0", "");
        const staged = join(w.dir, "other.part");
        writeFileSync(staged, "replacement");
        const target = {
            org: "acme",
            box: "base",
            version: "1.0.0",
            provider: "virtualbox",
            architecture: "amd64",
            defaultArchitecture: true,
        };
        await expect(
            attach(w.app.ctx, version, target, staged, 11, "0".repeat(64)),
        ).rejects.toThrow(/never replaced/);
        expect((await provider(w)).size).toBe(original.length);
        expect(blobs(w)).toHaveLength(1);
    });

    it("a version revoked here stays revoked when the same import runs again", async () => {
        const w = world();
        const root = join(tempDir("stowyard-home-"), "boxes");
        mkdirSync(join(root, "acme-VAGRANTSLASH-base", "1.0.0", "amd64", "virtualbox"), {
            recursive: true,
        });
        writeFileSync(
            join(root, "acme-VAGRANTSLASH-base", "1.0.0", "amd64", "virtualbox", "metadata.json"),
            '{"provider":"virtualbox"}',
        );
        await importVagrantHome(w.app.ctx, root, { dryRun: false, out: () => {} });
        await w.call(OPERATOR, "revokeVersion", { org: "acme", box: "base", version: "1.0.0" });
        await importVagrantHome(w.app.ctx, root, { dryRun: false, out: () => {} });
        expect(
            (await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).data.box.versions[0]
                .status,
        ).toBe("revoked");
    });
});
