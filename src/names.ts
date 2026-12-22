import { badRequest } from "./errors.ts";
import { GemVersion } from "./gemver.ts";

// Names arrive in URLs, forms, imports and the CLI. Each one is checked against a strict pattern
// before it reaches the database, and none is ever used to build a file path or a storage key:
// stored files get random keys.

/** The architectures the Vagrant CLI knows (Vagrant::Util::Platform.architecture), and "unknown". */
export const ARCHITECTURES = [
    "amd64",
    "i386",
    "arm",
    "arm64",
    "ppc64le",
    "ppc64",
    "mips64le",
    "mips64",
    "mipsle",
    "mips",
    "s390x",
    "unknown",
] as const;

export type Architecture = (typeof ARCHITECTURES)[number];

/** Checksum types the Vagrant CLI can verify (Vagrant::Util::FileChecksum). */
export const CHECKSUM_TYPES = ["md5", "sha1", "sha256", "sha384", "sha512"] as const;
export type ChecksumType = (typeof CHECKSUM_TYPES)[number];
export const CHECKSUM_HEX_LENGTH: Record<ChecksumType, number> = {
    md5: 32,
    sha1: 40,
    sha256: 64,
    sha384: 96,
    sha512: 128,
};

/** Top-level paths of the web app, so no organisation can shadow them. */
const RESERVED = new Set([
    "api",
    "static",
    "login",
    "logout",
    "tokens",
    "healthz",
    "openapi.json",
    "uploads",
    "boxes",
    "orgs",
    "search",
    "admin",
    "settings",
    "favicon.ico",
    "robots.txt",
    "well-known",
]);

const ORG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const BOX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const VERSION = /^[0-9][0-9A-Za-z.-]{0,63}$/;
const PROVIDER = /^[a-z0-9][a-z0-9_-]{0,49}$/;

function check(kind: string, value: unknown, pattern: RegExp, rule: string): string {
    if (typeof value !== "string" || !pattern.test(value)) {
        throw badRequest(`invalid ${kind}: ${rule}`);
    }
    return value;
}

export function orgName(value: unknown): string {
    const name = check(
        "organisation name",
        value,
        ORG,
        "1 to 39 letters, digits, hyphens or underscores, starting with a letter or digit",
    );
    if (RESERVED.has(name.toLowerCase())) throw badRequest(`"${name}" is a reserved name`);
    return name;
}

export function boxName(value: unknown): string {
    return check(
        "box name",
        value,
        BOX,
        "1 to 100 letters, digits, dots, hyphens or underscores, starting with a letter or digit",
    );
}

export function versionName(value: unknown): string {
    const v = check(
        "version",
        value,
        VERSION,
        "a version such as 1.2.3 (digits and letters separated by dots, up to 64 characters)",
    );
    if (!GemVersion.correct(v)) throw badRequest(`invalid version: ${v} is not a version number`);
    return v;
}

export function providerName(value: unknown): string {
    return check(
        "provider",
        value,
        PROVIDER,
        "lowercase letters, digits, hyphens or underscores, such as virtualbox or libvirt",
    );
}

export function architecture(value: unknown): Architecture {
    if (typeof value === "string" && (ARCHITECTURES as readonly string[]).includes(value)) {
        return value as Architecture;
    }
    throw badRequest(`invalid architecture: one of ${ARCHITECTURES.join(", ")}`);
}

export function checksumType(value: unknown): ChecksumType {
    if (typeof value === "string" && (CHECKSUM_TYPES as readonly string[]).includes(value)) {
        return value as ChecksumType;
    }
    throw badRequest(`invalid checksum type: one of ${CHECKSUM_TYPES.join(", ")}`);
}

export function checksumValue(type: ChecksumType, value: unknown): string {
    const len = CHECKSUM_HEX_LENGTH[type];
    if (typeof value !== "string" || !new RegExp(`^[0-9a-fA-F]{${len}}$`).test(value.trim())) {
        throw badRequest(`invalid checksum: a ${type} checksum is ${len} hexadecimal characters`);
    }
    return value.trim().toLowerCase();
}

/** "acme/base" into its organisation and box names. */
export function splitTag(tag: unknown): { org: string; box: string } {
    if (typeof tag !== "string" || tag.split("/").length !== 2) {
        throw badRequest("a box is named ORGANISATION/NAME, such as acme/base");
    }
    const [org, box] = tag.split("/") as [string, string];
    return { org: orgName(org), box: boxName(box) };
}
