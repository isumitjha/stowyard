import { allowed, type Principal } from "./auth.ts";
import {
    type BoxRow,
    boxesIn,
    type Ctx,
    canSee,
    downloadUrl,
    iso,
    orgByName,
    providersOf,
    ready,
    versionsOf,
} from "./core.ts";
import { badRequest, notFound } from "./errors.ts";
import { architecture, orgName, providerName } from "./names.ts";

// `vagrant cloud search` (plugins/commands/cloud/search.rb) calls GET /api/v2/search with q,
// architecture, provider, sort, order, limit and page (hashicorp/vagrant_cloud, Client#search),
// then GET /api/v2/user/:name for the organisation of every box found (Response::Search,
// reload_boxes), and prints each box's tag, downloads, and the version, provider names and
// architectures of its current_version (plugins/commands/cloud/util.rb, format_search_results).
// The boxes have the shape of the old registry's box API, the same one the importer reads, and
// only its fields: vagrant_cloud's Box refuses any field it doesn't know.

const SORTS = ["downloads", "created", "updated"] as const;
const ORDERS = ["desc", "asc"] as const;

function oneOf<T extends string>(name: string, value: string | null, allowed: readonly T[]): T {
    if (value === null || value === "") return allowed[0] as T;
    if ((allowed as readonly string[]).includes(value)) return value as T;
    throw badRequest(`${name} must be ${allowed.join(", ")}`);
}

function whole(name: string, value: string | null, fallback: number, max: number): number {
    if (value === null || value === "") return fallback;
    const n = /^\d{1,9}$/.test(value) ? Number(value) : 0;
    if (n < 1 || n > max) throw badRequest(`${name} must be a whole number from 1 to ${max}`);
    return n;
}

/**
 * The boxes `p` may see whose current version (the newest released one with a file) matches,
 * sorted by downloads (all versions together), creation or last update. The text matches the
 * organisation, the name or the short description.
 */
export function searchBoxes(ctx: Ctx, p: Principal, query: URLSearchParams) {
    const text = (query.get("q") ?? "").trim().toLowerCase().slice(0, 200);
    const provider = query.get("provider") ? providerName(query.get("provider")) : null;
    const arch = query.get("architecture") ? architecture(query.get("architecture")) : null;
    const sort = oneOf("sort", query.get("sort"), SORTS);
    const order = oneOf("order", query.get("order"), ORDERS);
    const limit = whole("limit", query.get("limit"), 10, 100);
    const page = whole("page", query.get("page"), 1, 100_000);

    const found = boxesIn(ctx, "1 = 1", {})
        .filter((b) => canSee(p, b))
        .filter(
            (b) =>
                !text || `${b.org}/${b.name} ${b.short_description}`.toLowerCase().includes(text),
        )
        .flatMap((b) => {
            const current = currentVersion(ctx, b);
            if (current === null) return [];
            const match = current.providers.some(
                (x) =>
                    (provider === null || x.name === provider) &&
                    (arch === null || x.architecture === arch),
            );
            return match ? [{ box: b, current, downloads: downloadsOf(ctx, b) }] : [];
        });
    const key = (r: (typeof found)[number]) =>
        sort === "downloads"
            ? r.downloads
            : sort === "created"
              ? r.box.created_at
              : r.box.updated_at;
    found.sort((a, b) => {
        const d = order === "desc" ? key(b) - key(a) : key(a) - key(b);
        return d !== 0
            ? d
            : `${a.box.org}/${a.box.name}`.localeCompare(`${b.box.org}/${b.box.name}`);
    });
    return {
        boxes: found
            .slice((page - 1) * limit, page * limit)
            .map((r) => boxJson(r.box, r.current, r.downloads)),
    };
}

/**
 * An organisation and the boxes `p` may see in it. Like the organisation list, it answers 404 to
 * callers who can neither see one of its boxes nor read the organisation.
 */
export function organisation(ctx: Ctx, p: Principal, name: string) {
    const org = orgByName(ctx, orgName(name));
    const boxes = org
        ? boxesIn(ctx, "b.org_id = $id", { id: org.id }).filter((b) => canSee(p, b))
        : [];
    if (!org || (boxes.length === 0 && !allowed(p, "read", org.id)))
        throw notFound("organisation not found");
    return {
        username: org.name,
        profile_markdown: org.description,
        boxes: boxes.map((b) => boxJson(b, currentVersion(ctx, b), downloadsOf(ctx, b))),
    };
}

function boxJson(box: BoxRow, current: ReturnType<typeof currentVersion>, downloads: number) {
    return {
        tag: `${box.org}/${box.name}`,
        username: box.org,
        name: box.name,
        short_description: box.short_description,
        description_markdown: box.description,
        private: box.private === 1,
        downloads,
        created_at: iso(box.created_at),
        updated_at: iso(box.updated_at),
        current_version: current,
    };
}

function downloadsOf(ctx: Ctx, box: BoxRow): number {
    return (
        ctx.db.get<{ n: number }>(
            "SELECT COALESCE(SUM(p.downloads), 0) AS n FROM providers p JOIN versions v ON v.id = p.version_id WHERE v.box_id = $id",
            { id: box.id },
        )?.n ?? 0
    );
}

/** The version `vagrant box add` would install: the newest released one with a file. */
function currentVersion(ctx: Ctx, box: BoxRow) {
    for (const v of versionsOf(ctx, box.id)) {
        if (v.status !== "active") continue;
        const providers = providersOf(ctx, v.id).filter(ready);
        if (providers.length === 0) continue;
        return {
            version: v.version,
            status: "active" as const,
            description_markdown: v.description,
            created_at: iso(v.created_at),
            providers: providers.map((x) => ({
                name: x.name,
                architecture: x.architecture,
                default_architecture: x.default_architecture === 1,
                hosted: x.storage_key !== null,
                original_url: x.url,
                download_url: downloadUrl(ctx, box, v.version, x),
                checksum_type: x.checksum_type,
                checksum: x.checksum,
                created_at: iso(x.created_at),
            })),
        };
    }
    return null;
}
