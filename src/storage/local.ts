import { createReadStream } from "node:fs";
import { copyFile, mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { assertKey, type Storage } from "./types.ts";

/** Box files in a folder on this server's disk, streamed to clients with range support. */
export class LocalStorage implements Storage {
    readonly kind = "local";
    private readonly root: string;

    constructor(root: string) {
        this.root = root;
    }

    private path(key: string): string {
        assertKey(key);
        return join(this.root, key);
    }

    async store(stagedPath: string, key: string): Promise<void> {
        const target = this.path(key);
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        try {
            await rename(stagedPath, target);
        } catch (err) {
            // Staging and storage on different filesystems (a separate volume for blobs).
            if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
            await copyFile(stagedPath, target);
            await unlink(stagedPath);
        }
    }

    async signedUrl(): Promise<null> {
        return null;
    }

    open(key: string, start: number, end: number): Readable {
        return createReadStream(this.path(key), { start, end });
    }

    async remove(key: string): Promise<void> {
        await rm(this.path(key), { force: true });
    }

    async check(): Promise<void> {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        const probe = join(this.root, ".write-check");
        await writeFile(probe, "");
        await unlink(probe);
    }
}
