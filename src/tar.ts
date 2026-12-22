import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

// A .box file is a tar archive, usually gzipped (Vagrant docs: boxes/format). stowyard treats
// boxes as opaque, except for two jobs during imports: reading metadata.json to learn a loose
// file's provider, and packing a box installed under ~/.vagrant.d/boxes back into a .box file.

export class TarError extends Error {}

const BLOCK = 512;
const MAX_METADATA_BYTES = 1024 * 1024;

const cstring = (b: Buffer, start: number, length: number) => {
    const raw = b.subarray(start, start + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
};

/** Size fields are octal text, or base-256 binary (high bit set) for files of 8 GiB and more. */
function readSize(header: Buffer): number {
    const field = header.subarray(124, 136);
    if (((field[0] as number) & 0x80) !== 0) {
        let n = 0n;
        for (let i = 1; i < field.length; i++) n = (n << 8n) | BigInt(field[i] as number);
        return Number(n);
    }
    const text = cstring(header, 124, 12).trim();
    if (!/^[0-7]*$/.test(text)) throw new TarError("not a tar archive");
    return text === "" ? 0 : Number.parseInt(text, 8);
}

function paxPath(data: Buffer): string | null {
    for (const line of data.toString("utf8").split("\n")) {
        const m = /^\d+ path=(.*)$/.exec(line);
        if (m) return m[1] as string;
    }
    return null;
}

/**
 * The metadata.json inside a .box file (tar or tar.gz), or null if there is none. Reading stops
 * as soon as it is found; other entries are skipped over, never written anywhere.
 */
export async function readBoxMetadata(path: string): Promise<Record<string, unknown> | null> {
    const handle = await open(path, "r");
    const magic = Buffer.alloc(2);
    await handle.read(magic, 0, 2, 0);
    await handle.close();
    const source = createReadStream(path);
    const stream = magic[0] === 0x1f && magic[1] === 0x8b ? source.pipe(createGunzip()) : source;
    let buf = Buffer.alloc(0);
    let skip = 0;
    let longName: string | null = null;
    let want: { kind: "metadata" | "longname" | "pax"; size: number } | null = null;
    try {
        for await (const chunk of stream) {
            buf = Buffer.concat([buf, chunk as Buffer]);
            for (;;) {
                if (skip > 0) {
                    const n = Math.min(skip, buf.length);
                    buf = buf.subarray(n);
                    skip -= n;
                    if (skip > 0) break;
                    continue;
                }
                if (want) {
                    const padded = Math.ceil(want.size / BLOCK) * BLOCK;
                    if (buf.length < padded) break;
                    const data = buf.subarray(0, want.size);
                    buf = buf.subarray(padded);
                    if (want.kind === "metadata") {
                        try {
                            const parsed = JSON.parse(data.toString("utf8"));
                            return typeof parsed === "object" && parsed !== null ? parsed : null;
                        } catch {
                            throw new TarError("metadata.json in the box is not valid JSON");
                        }
                    }
                    longName =
                        want.kind === "longname" ? cstring(data, 0, data.length) : paxPath(data);
                    want = null;
                    continue;
                }
                if (buf.length < BLOCK) break;
                const header = buf.subarray(0, BLOCK);
                buf = buf.subarray(BLOCK);
                if (header.every((x) => x === 0)) return null;
                const size = readSize(header);
                const type = String.fromCharCode(header[156] as number);
                const ustar = cstring(header, 257, 6).startsWith("ustar");
                const prefix = ustar ? cstring(header, 345, 155) : "";
                const name =
                    longName ??
                    (prefix ? `${prefix}/${cstring(header, 0, 100)}` : cstring(header, 0, 100));
                longName = null;
                if (type === "L") want = { kind: "longname", size };
                else if (type === "x") want = { kind: "pax", size };
                else if (
                    (type === "0" || type === "\0") &&
                    name.replace(/^(\.\/)+/, "") === "metadata.json"
                ) {
                    if (size > MAX_METADATA_BYTES)
                        throw new TarError("metadata.json in the box is too large");
                    want = { kind: "metadata", size };
                } else skip = Math.ceil(size / BLOCK) * BLOCK;
            }
        }
    } catch (err) {
        if (err instanceof TarError) throw err;
        throw new TarError(`could not read the box: ${(err as Error).message}`);
    } finally {
        source.destroy();
    }
    return null;
}

function octal(header: Buffer, offset: number, length: number, value: number): void {
    header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length, "ascii");
}

/** A ustar header; long names use the prefix field, large sizes base-256. */
export function tarHeader(name: string, size: number, mode: number, mtimeSeconds: number): Buffer {
    const header = Buffer.alloc(BLOCK);
    let base = name;
    let prefix = "";
    if (Buffer.byteLength(name) > 100) {
        const cut = name.lastIndexOf("/", 155);
        if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) {
            throw new TarError(`file name too long to pack: ${name}`);
        }
        prefix = name.slice(0, cut);
        base = name.slice(cut + 1);
    }
    header.write(base, 0, 100, "utf8");
    octal(header, 100, 8, mode & 0o7777);
    octal(header, 108, 8, 0);
    octal(header, 116, 8, 0);
    if (size < 8 ** 11) {
        octal(header, 124, 12, size);
    } else {
        header[124] = 0x80;
        let n = BigInt(size);
        for (let i = 135; i > 124; i--) {
            header[i] = Number(n & 0xffn);
            n >>= 8n;
        }
    }
    octal(header, 136, 12, Math.max(0, Math.floor(mtimeSeconds)));
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write(prefix, 345, 155, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return header;
}

interface Entry {
    name: string;
    path: string;
    size: number;
    mode: number;
    mtime: number;
}

/** Regular files under `dir`, sorted. Symbolic links and special files are skipped, never followed. */
async function walk(dir: string, prefix = ""): Promise<{ files: Entry[]; skipped: string[] }> {
    const files: Entry[] = [];
    const skipped: string[] = [];
    for (const name of (await readdir(dir)).sort()) {
        const path = join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const st = await lstat(path);
        if (st.isDirectory()) {
            const sub = await walk(path, rel);
            files.push(...sub.files);
            skipped.push(...sub.skipped);
        } else if (st.isFile()) {
            files.push({ name: rel, path, size: st.size, mode: st.mode, mtime: st.mtimeMs / 1000 });
        } else {
            skipped.push(rel);
        }
    }
    return { files, skipped };
}

/**
 * Packs the files of an installed box into a gzipped tar at `out`, the way `vagrant box
 * repackage` does, and returns its size and SHA-256.
 */
export async function packBox(
    dir: string,
    out: string,
): Promise<{ size: number; sha256: string; skipped: string[] }> {
    const { files, skipped } = await walk(dir);
    async function* tarStream() {
        for (const f of files) {
            yield tarHeader(f.name, f.size, f.mode, f.mtime);
            let sent = 0;
            for await (const chunk of createReadStream(f.path)) {
                sent += (chunk as Buffer).length;
                yield chunk as Buffer;
            }
            if (sent !== f.size) throw new TarError(`${f.name} changed while it was being packed`);
            const pad = (BLOCK - (f.size % BLOCK)) % BLOCK;
            if (pad) yield Buffer.alloc(pad);
        }
        yield Buffer.alloc(BLOCK * 2);
    }
    const hash = createHash("sha256");
    let size = 0;
    const tap = new Transform({
        transform(chunk: Buffer, _enc, done) {
            hash.update(chunk);
            size += chunk.length;
            done(null, chunk);
        },
    });
    await pipeline(
        Readable.from(tarStream()),
        createGzip(),
        tap,
        createWriteStream(out, { mode: 0o600 }),
    );
    return { size, sha256: hash.digest("hex"), skipped };
}
