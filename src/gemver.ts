// A port of RubyGems' Gem::Version and Gem::Requirement. The Vagrant CLI orders box versions and
// matches constraints such as ">= 1.0, < 2.0" with them (lib/vagrant/box_metadata.rb), so the
// registry has to agree with it on which version is newest.

const VERSION_PATTERN = "[0-9]+(?:\\.[0-9a-zA-Z]+)*(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const ANCHORED = new RegExp(`^\\s*(?:${VERSION_PATTERN})?\\s*$`);
const REQUIREMENT = new RegExp(`^\\s*(=|!=|>|<|>=|<=|~>)?\\s*(${VERSION_PATTERN})\\s*$`);

type Segment = bigint | string;

export class GemVersion {
    readonly version: string;
    readonly segments: Segment[];
    readonly canonical: Segment[];

    constructor(version: string) {
        if (!ANCHORED.test(version)) throw new Error(`malformed version number string ${version}`);
        const trimmed = version.trim();
        this.version = trimmed === "" ? "0" : trimmed.replaceAll("-", ".pre.");
        this.segments = (this.version.match(/[0-9]+|[a-z]+/gi) ?? []).map((s) =>
            /^\d+$/.test(s) ? BigInt(s) : s,
        );
        // Trailing zeros don't count, separately for the release part and the prerelease part:
        // 1.0 equals 1, and 1.0.a equals 1.a.
        const firstString = this.segments.findIndex((s) => typeof s === "string");
        const numeric = firstString === -1 ? this.segments : this.segments.slice(0, firstString);
        const rest = firstString === -1 ? [] : this.segments.slice(firstString);
        const trim = (list: Segment[]) => {
            const out = [...list];
            while (out.length > 0 && out[out.length - 1] === 0n) out.pop();
            return out;
        };
        this.canonical = [...trim(numeric), ...trim(rest)];
    }

    static correct(version: string): boolean {
        return ANCHORED.test(version);
    }

    get prerelease(): boolean {
        return /[a-zA-Z]/.test(this.version);
    }

    /** The version without its prerelease part: 1.2.b3 becomes 1.2. */
    release(): GemVersion {
        if (!this.prerelease) return this;
        const segs = [...this.segments];
        while (segs.some((s) => typeof s === "string")) segs.pop();
        return new GemVersion(segs.join("."));
    }

    /** The next significant release: 1.2.3 becomes 1.3, 5 becomes 6. Used by "~>". */
    bump(): GemVersion {
        const segs = [...this.segments];
        while (segs.some((s) => typeof s === "string")) segs.pop();
        if (segs.length > 1) segs.pop();
        segs[segs.length - 1] = (segs[segs.length - 1] as bigint) + 1n;
        return new GemVersion(segs.join("."));
    }

    compare(other: GemVersion): -1 | 0 | 1 {
        if (this.version === other.version) return 0;
        const a = this.canonical;
        const b = other.canonical;
        const limit = Math.max(a.length, b.length);
        for (let i = 0; i < limit; i++) {
            const l = a[i] ?? 0n;
            const r = b[i] ?? 0n;
            if (l === r) continue;
            if (typeof l === "string" && typeof r !== "string") return -1;
            if (typeof l !== "string" && typeof r === "string") return 1;
            return l < r ? -1 : 1;
        }
        return 0;
    }

    toString(): string {
        return this.version;
    }
}

export function compareVersions(a: string, b: string): number {
    return new GemVersion(a).compare(new GemVersion(b));
}

type Op = "=" | "!=" | ">" | "<" | ">=" | "<=" | "~>";

const OPS: Record<Op, (v: GemVersion, r: GemVersion) => boolean> = {
    "=": (v, r) => v.compare(r) === 0,
    "!=": (v, r) => v.compare(r) !== 0,
    ">": (v, r) => v.compare(r) > 0,
    "<": (v, r) => v.compare(r) < 0,
    ">=": (v, r) => v.compare(r) >= 0,
    "<=": (v, r) => v.compare(r) <= 0,
    "~>": (v, r) => v.compare(r) >= 0 && v.release().compare(r.bump()) < 0,
};

/**
 * A constraint the way Vagrant reads `--box-version` and `config.vm.box_version`: requirements
 * separated by commas, all of which must hold.
 */
export class Constraint {
    private readonly parts: { op: Op; version: GemVersion }[];

    constructor(text: string) {
        this.parts = text.split(",").map((piece) => {
            const m = REQUIREMENT.exec(piece.trim());
            if (!m) throw new Error(`invalid version constraint: ${piece.trim()}`);
            return { op: (m[1] ?? "=") as Op, version: new GemVersion(m[2] as string) };
        });
    }

    satisfiedBy(version: string): boolean {
        const v = new GemVersion(version);
        return this.parts.every((p) => OPS[p.op](v, p.version));
    }
}

/** The newest version that satisfies `constraint`, as `vagrant box add --box-version` picks it. */
export function newestMatching(versions: string[], constraint: string): string | null {
    const c = new Constraint(constraint);
    const sorted = [...versions].sort(compareVersions).reverse();
    return sorted.find((v) => c.satisfiedBy(v)) ?? null;
}
