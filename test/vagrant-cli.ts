import { Constraint, compareVersions } from "../src/gemver.ts";

// How the Vagrant CLI picks a version and provider from box metadata, ported line for line from
// lib/vagrant/box_metadata.rb (BoxMetadata#version and Version#provider, Vagrant 2.4) so tests can
// check that what stowyard serves sends `vagrant box add` to the right file. Kept separate from
// src/ on purpose: it models the client, not the server.

export interface MdProvider {
    name: string;
    url: string;
    checksum_type?: string;
    checksum?: string;
    architecture?: string;
    default_architecture?: boolean;
}
export interface MdVersion {
    version: string;
    providers: MdProvider[];
}
export interface Md {
    name: string;
    versions: MdVersion[];
}

/** `:auto` (match the host, as config.vm.box_architecture defaults to), a name, or nil. */
export type Arch = { auto: string } | string | null;

const isAuto = (a: Arch): a is { auto: string } => typeof a === "object" && a !== null;

/** Version#provider(name, architecture) */
export function provider(v: MdVersion, name: string, architecture: Arch): MdProvider | null {
    const list = v.providers.filter((p) => p.name === name);
    if (list.length === 0) return null;
    const archName = isAuto(architecture) ? architecture.auto : architecture;
    if (archName) {
        const match = list.find((p) => p.architecture === archName);
        if (match || !isAuto(architecture)) return match ?? null;
    }
    if (isAuto(architecture)) {
        const match = list.find((p) => p.architecture === "unknown" && p.default_architecture);
        if (match) return match;
    }
    if (architecture === null) {
        const match = list.find((p) => p.default_architecture);
        if (match) return match;
    }
    // Provider#architecture_support? is "default_architecture is not nil".
    if (list.length === 1 && (list[0] as MdProvider).default_architecture === undefined)
        return list[0] as MdProvider;
    return null;
}

/** BoxMetadata#version(constraint, provider:, architecture:) */
export function version(
    md: Md,
    constraint: string,
    providers: string[] | null,
    architecture: Arch,
): MdVersion | null {
    const c = new Constraint(constraint);
    const sorted = [...md.versions].sort((a, b) => compareVersions(b.version, a.version));
    for (const v of sorted) {
        if (!c.satisfiedBy(v.version)) continue;
        let valid = [...new Set(v.providers.map((p) => p.name))];
        if (providers) valid = valid.filter((p) => providers.includes(p));
        if (valid.length === 0) continue;
        if (architecture !== null && valid.every((p) => provider(v, p, architecture) === null))
            continue;
        return v;
    }
    return null;
}

/** `vagrant box add NAME --provider P [--box-version C]` on a host of architecture `host`. */
export function boxAdd(
    md: Md,
    o: { provider: string; host: string; constraint?: string },
): { version: string; url: string } | null {
    const arch: Arch = { auto: o.host };
    const v = version(md, o.constraint ?? ">= 0", [o.provider], arch);
    if (!v) return null;
    const p = provider(v, o.provider, arch);
    return p ? { version: v.version, url: p.url } : null;
}

/** Vagrant before 2.4 kept providers in a hash keyed by name: the last one listed wins. */
export function legacyBoxAdd(
    md: Md,
    o: { provider: string },
): { version: string; url: string } | null {
    const sorted = [...md.versions].sort((a, b) => compareVersions(b.version, a.version));
    for (const v of sorted) {
        const p = v.providers.filter((x) => x.name === o.provider).at(-1);
        if (p) return { version: v.version, url: p.url };
    }
    return null;
}
