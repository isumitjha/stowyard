import { randomUUID } from "node:crypto";
import { copyFile, lstat, readdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Ctx } from "../core.ts";
import { architecture, boxName, orgName, providerName, splitTag, versionName } from "../names.ts";
import { packBox, readBoxMetadata } from "../tar.ts";
import { digests } from "../uploads.ts";
import {
    alreadyImported,
    attach,
    checkRoom,
    ensureBox,
    ensureVersion,
    importDir,
    setImportedStatus,
    type Target,
} from "./store.ts";
import type { ImportSummary } from "./vagrant-cloud.ts";

// Imports from files on this machine: loose .box files (a folder of downloads), and the boxes
// the Vagrant CLI has installed under ~/.vagrant.d/boxes, which are unpacked and get packed again.
// Symbolic links are skipped, never followed.

interface LocalItem extends Target {
    /** A .box file, or an installed box's folder to pack. */
    source: string;
    kind: "file" | "folder";
}

export interface LocalOptions {
    dryRun: boolean;
    out: (line: string) => void;
}

const empty = (): ImportSummary => ({
    boxes: 0,
    versions: 0,
    files: 0,
    skipped: 0,
    imported: 0,
    failed: 0,
});

async function run(
    ctx: Ctx,
    items: LocalItem[],
    release: boolean,
    o: LocalOptions,
): Promise<ImportSummary> {
    const summary = empty();
    const boxes = new Set(items.map((i) => `${i.org}/${i.box}`));
    const versions = new Set(items.map((i) => `${i.org}/${i.box}@${i.version}`));
    summary.boxes = boxes.size;
    summary.versions = versions.size;
    for (const item of items) {
        summary.files++;
        const done = alreadyImported(ctx, item);
        if (done) summary.skipped++;
        o.out(
            `${item.org}/${item.box} ${item.version} ${item.provider} ${item.architecture}: ${done ? "already imported" : `${o.dryRun ? "would import" : "import"} ${item.source}`}`,
        );
    }
    if (o.dryRun) return summary;
    const failedVersions = new Set<string>();
    for (const item of items) {
        if (alreadyImported(ctx, item)) continue;
        const staged = join(importDir(ctx), `${randomUUID()}.part`);
        try {
            const box = ensureBox(ctx, item.org, item.box, {
                private: true,
                shortDescription: "",
                description: "",
            });
            const version = ensureVersion(ctx, box, item.version, "");
            if (item.kind === "file") {
                const st = await lstat(item.source);
                checkRoom(ctx, importDir(ctx), st.size);
                await copyFile(item.source, staged);
                const sums = await digests(staged, "sha256");
                await attach(ctx, version, item, staged, st.size, sums.sha256);
            } else {
                checkRoom(ctx, importDir(ctx), 0);
                const packed = await packBox(item.source, staged);
                for (const s of packed.skipped)
                    o.out(`  skipped ${s} in ${item.source}: not a regular file`);
                checkRoom(ctx, importDir(ctx), 0);
                if (packed.size > ctx.maxBoxBytes)
                    throw new Error("packed box is larger than STOWYARD_MAX_BOX_SIZE");
                await attach(ctx, version, item, staged, packed.size, packed.sha256);
            }
            summary.imported++;
        } catch (err) {
            await rm(staged, { force: true });
            summary.failed++;
            failedVersions.add(`${item.org}/${item.box}@${item.version}`);
            o.out(
                `  FAILED ${item.org}/${item.box} ${item.version} ${item.provider}: ${(err as Error).message}`,
            );
        }
    }
    if (release) {
        for (const item of items) {
            const key = `${item.org}/${item.box}@${item.version}`;
            if (failedVersions.has(key)) continue;
            const box = ensureBox(ctx, item.org, item.box, {
                private: true,
                shortDescription: "",
                description: "",
            });
            setImportedStatus(ctx, ensureVersion(ctx, box, item.version, ""), "active");
        }
    }
    return summary;
}

async function fromMetadata(path: string, fallback: { provider?: string; architecture?: string }) {
    const meta = (await readBoxMetadata(path)) ?? {};
    const provider = fallback.provider ?? meta.provider;
    if (provider === undefined)
        throw new Error("the box has no metadata.json with a provider; pass --provider");
    return {
        provider: providerName(provider),
        architecture: architecture(fallback.architecture ?? meta.architecture ?? "unknown"),
    };
}

/**
 * Imports .box files (or every .box file in the given folders) as providers of one version.
 * Each file's provider and architecture come from its metadata.json unless given.
 */
export async function importBoxFiles(
    ctx: Ctx,
    paths: string[],
    o: LocalOptions & {
        tag: string;
        version: string;
        provider?: string;
        architecture?: string;
        release: boolean;
    },
): Promise<ImportSummary> {
    const { org, box } = splitTag(o.tag);
    const version = versionName(o.version);
    const files: string[] = [];
    for (const path of paths) {
        const st = await lstat(path);
        if (st.isSymbolicLink()) o.out(`skipped ${path}: symbolic link`);
        else if (st.isFile()) files.push(path);
        else if (st.isDirectory()) {
            for (const name of (await readdir(path)).sort()) {
                if (!name.endsWith(".box")) continue;
                const child = join(path, name);
                const cst = await lstat(child);
                if (cst.isFile()) files.push(child);
                else o.out(`skipped ${child}: not a regular file`);
            }
        }
    }
    const items: LocalItem[] = [];
    const seen = new Set<string>();
    for (const file of files) {
        try {
            const m = await fromMetadata(file, {
                ...(o.provider ? { provider: o.provider } : {}),
                ...(o.architecture ? { architecture: o.architecture } : {}),
            });
            const key = `${m.provider}/${m.architecture}`;
            if (seen.has(key)) {
                o.out(
                    `skipped ${basename(file)}: another file is already ${m.provider} ${m.architecture}`,
                );
                continue;
            }
            seen.add(key);
            items.push({
                org,
                box,
                version,
                provider: m.provider,
                architecture: m.architecture,
                defaultArchitecture: m.architecture === "unknown",
                source: file,
                kind: "file",
            });
        } catch (err) {
            o.out(`skipped ${file}: ${(err as Error).message}`);
        }
    }
    return run(ctx, items, o.release, o);
}

const undirName = (name: string) =>
    name.replaceAll("-VAGRANTCOLON-", ":").replaceAll("-VAGRANTSLASH-", "/");

async function dirs(path: string): Promise<string[]> {
    const out: string[] = [];
    for (const name of (await readdir(path)).sort()) {
        if (name.startsWith(".")) continue;
        if ((await lstat(join(path, name))).isDirectory()) out.push(name);
    }
    return out;
}

async function providerOf(dir: string, fallbackName: string): Promise<string> {
    try {
        const meta = JSON.parse(await readFile(join(dir, "metadata.json"), "utf8"));
        if (typeof meta?.provider === "string") return providerName(meta.provider);
    } catch {}
    return providerName(fallbackName);
}

const isProviderDir = async (dir: string) => {
    try {
        return (await lstat(join(dir, "metadata.json"))).isFile();
    } catch {
        return false;
    }
};

/**
 * Imports the boxes the Vagrant CLI installed: boxes/NAME/VERSION/[ARCH/]PROVIDER, where NAME
 * spells "/" as -VAGRANTSLASH-. Names without an owner go into `org`, if given.
 */
export async function importVagrantHome(
    ctx: Ctx,
    root: string,
    o: LocalOptions & { org?: string },
): Promise<ImportSummary> {
    const items: LocalItem[] = [];
    for (const dirName of await dirs(root)) {
        const name = undirName(dirName);
        const parts = name.split("/");
        let org: string;
        let box: string;
        try {
            if (parts.length === 2) {
                org = orgName(parts[0]);
                box = boxName(parts[1]);
            } else if (parts.length === 1 && o.org) {
                org = orgName(o.org);
                box = boxName(parts[0]);
            } else {
                o.out(`skipped ${name}: no owner in the name (pass --org to import it)`);
                continue;
            }
        } catch {
            o.out(`skipped ${name}: not a name this registry accepts`);
            continue;
        }
        for (const v of await dirs(join(root, dirName))) {
            let version: string;
            try {
                version = versionName(v);
            } catch {
                o.out(`skipped ${name} ${v}: not a valid version`);
                continue;
            }
            const vdir = join(root, dirName, v);
            const found: { dir: string; provider: string; architecture: string }[] = [];
            for (const child of await dirs(vdir)) {
                const cdir = join(vdir, child);
                if (await isProviderDir(cdir)) {
                    // Installed before Vagrant 2.4: no architecture level.
                    found.push({
                        dir: cdir,
                        provider: await providerOf(cdir, child),
                        architecture: "unknown",
                    });
                    continue;
                }
                let arch: string;
                try {
                    arch = architecture(child);
                } catch {
                    o.out(`skipped ${name} ${version} ${child}: not an architecture or provider`);
                    continue;
                }
                for (const p of await dirs(cdir)) {
                    const pdir = join(cdir, p);
                    if (await isProviderDir(pdir))
                        found.push({
                            dir: pdir,
                            provider: await providerOf(pdir, p),
                            architecture: arch,
                        });
                }
            }
            for (const f of found) {
                try {
                    items.push({
                        org,
                        box,
                        version,
                        provider: f.provider,
                        architecture: f.architecture,
                        defaultArchitecture: f.architecture === "unknown",
                        source: f.dir,
                        kind: "folder",
                    });
                } catch (err) {
                    o.out(`skipped ${f.dir}: ${(err as Error).message}`);
                }
            }
        }
    }
    return run(ctx, items, true, o);
}
