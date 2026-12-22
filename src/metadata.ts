import { type BoxRow, type Ctx, downloadUrl, providersOf, ready, versionsOf } from "./core.ts";

// The box catalog metadata the Vagrant CLI downloads for `vagrant box add owner/name`, read by
// lib/vagrant/box_metadata.rb: name, description, and versions[].providers[] with name, url,
// checksum_type, checksum, architecture and default_architecture. Field names and value types
// here must not change: a malformed document makes `vagrant box add` fail.

export interface MetadataProvider {
    name: string;
    url: string;
    checksum_type?: string;
    checksum?: string;
    architecture: string;
    default_architecture: boolean;
}

export interface Metadata {
    name: string;
    description: string;
    short_description: string;
    versions: {
        version: string;
        status: "active";
        description_markdown: string;
        providers: MetadataProvider[];
    }[];
}

/**
 * Vagrant before 2.4.0 keys providers by name only, so with two architectures of one provider the
 * last one listed wins. Those clients get only the default architecture of each provider, as the
 * old public registry served them (docs: vagrant-cloud/boxes/architecture).
 */
export function isLegacyClient(userAgent: string | null): boolean {
    const m = /^Vagrant\/(\d+)\.(\d+)\.(\d+)/.exec(userAgent ?? "");
    if (!m) return false;
    const [major, minor] = [Number(m[1]), Number(m[2])];
    return major < 2 || (major === 2 && minor < 4);
}

/** Released versions only, newest first, each with the providers that have a file. */
export function boxMetadata(ctx: Ctx, box: BoxRow, legacyClient: boolean): Metadata {
    const versions = versionsOf(ctx, box.id)
        .filter((v) => v.status === "active")
        .map((v) => ({
            version: v.version,
            status: "active" as const,
            description_markdown: v.description,
            providers: providersOf(ctx, v.id)
                .filter((p) => ready(p) && (!legacyClient || p.default_architecture === 1))
                .map((p) => ({
                    name: p.name,
                    url: downloadUrl(ctx, box, v.version, p),
                    ...(p.checksum_type && p.checksum
                        ? { checksum_type: p.checksum_type, checksum: p.checksum }
                        : {}),
                    architecture: p.architecture,
                    default_architecture: p.default_architecture === 1,
                })),
        }))
        .filter((v) => v.providers.length > 0);
    return {
        name: `${box.org}/${box.name}`,
        description: box.description,
        short_description: box.short_description,
        versions,
    };
}
