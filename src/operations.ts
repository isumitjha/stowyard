import type { Principal } from "./auth.ts";
import * as c from "./catalog.ts";
import type { Ctx } from "./core.ts";
import { ARCHITECTURES, CHECKSUM_TYPES } from "./names.ts";

// Every operation of the JSON API, in one table. The HTTP router, openapi.json and the CLI's
// commands are all built from it, so none of them can drift from the others.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
}

/** Who may call it, for the documentation; each handler enforces it. */
export type Access = "anyone" | "read" | "upload" | "admin" | "server admin";

export interface Operation {
    name: string;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    run: (ctx: Ctx, p: Principal, a: c.Args) => c.Result;
}

export const isChange = (op: Operation) => op.method !== "GET";

const path = (name: string, description: string, type: ParamType = "string"): Param => ({
    name,
    in: "path",
    type,
    required: true,
    description,
});
const query = (name: string, description: string): Param => ({
    name,
    in: "query",
    type: "string",
    required: false,
    description,
});
const body = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({ name, in: "body", type, required: false, description, ...extra });
const required = { required: true };

const ORG = path("org", "Organisation name");
const BOX = [ORG, path("box", "Box name")];
const VERSION = [...BOX, path("version", "Version, such as 1.2.3")];
const PROVIDER = [
    ...VERSION,
    path("provider", "Provider, such as virtualbox"),
    { ...path("architecture", "Architecture, such as amd64"), enum: ARCHITECTURES },
];
const BOX_PATH = "/api/v1/boxes/{org}/{box}";
const VERSION_PATH = `${BOX_PATH}/versions/{version}`;
const PROVIDER_PATH = `${VERSION_PATH}/providers/{provider}/{architecture}`;
const DESCRIPTION = body("description", "string", "Markdown description");

export const OPERATIONS: Operation[] = [
    {
        name: "listOrgs",
        method: "GET",
        path: "/api/v1/orgs",
        summary: "List organisations with boxes the caller can see",
        access: "anyone",
        params: [],
        result: "OrgList",
        run: (ctx, p) => c.listOrgs(ctx, p),
    },
    {
        name: "createOrg",
        method: "POST",
        path: "/api/v1/orgs",
        summary: "Create an organisation (the owner part of owner/name)",
        access: "server admin",
        params: [body("name", "string", "Organisation name", required), DESCRIPTION],
        result: "OrgResult",
        run: c.createOrg,
    },
    {
        name: "updateOrg",
        method: "PATCH",
        path: "/api/v1/orgs/{org}",
        summary: "Change an organisation's description",
        access: "admin",
        params: [ORG, DESCRIPTION],
        result: "OrgResult",
        run: c.updateOrg,
    },
    {
        name: "deleteOrg",
        method: "DELETE",
        path: "/api/v1/orgs/{org}",
        summary: "Delete an organisation that has no boxes",
        access: "server admin",
        params: [ORG],
        result: "Deleted",
        run: c.deleteOrg,
    },
    {
        name: "listBoxes",
        method: "GET",
        path: "/api/v1/boxes",
        summary: "List the boxes the caller can see",
        access: "anyone",
        params: [
            query("org", "Only this organisation"),
            query("q", "Text in the name or short description"),
        ],
        result: "BoxList",
        run: c.listBoxes,
    },
    {
        name: "createBox",
        method: "POST",
        path: "/api/v1/boxes/{org}",
        summary: "Create a box; boxes are private unless private is false",
        access: "upload",
        params: [
            ORG,
            body("name", "string", "Box name", required),
            body("short_description", "string", "One line shown in lists"),
            DESCRIPTION,
            body("private", "boolean", "Whether downloading needs a token (default true)"),
        ],
        result: "BoxResult",
        run: c.createBox,
    },
    {
        name: "getBox",
        method: "GET",
        path: BOX_PATH,
        summary: "A box with its versions and providers",
        access: "anyone",
        params: BOX,
        result: "BoxResult",
        run: c.getBox,
    },
    {
        name: "updateBox",
        method: "PATCH",
        path: BOX_PATH,
        summary: "Change a box's descriptions or visibility",
        access: "upload",
        params: [
            ...BOX,
            body("short_description", "string", "One line shown in lists"),
            DESCRIPTION,
            body("private", "boolean", "Whether downloading needs a token"),
        ],
        result: "BoxResult",
        run: c.updateBox,
    },
    {
        name: "deleteBox",
        method: "DELETE",
        path: BOX_PATH,
        summary: "Delete a box, all its versions and their files",
        access: "admin",
        params: BOX,
        result: "Deleted",
        run: c.deleteBox,
    },
    {
        name: "createVersion",
        method: "POST",
        path: `${BOX_PATH}/versions`,
        summary: "Add an unreleased version",
        access: "upload",
        params: [
            ...BOX,
            body("version", "string", "Version, such as 1.2.3", required),
            DESCRIPTION,
        ],
        result: "VersionResult",
        run: c.createVersion,
    },
    {
        name: "updateVersion",
        method: "PATCH",
        path: VERSION_PATH,
        summary: "Change a version's description",
        access: "upload",
        params: [...VERSION, DESCRIPTION],
        result: "VersionResult",
        run: c.updateVersion,
    },
    {
        name: "releaseVersion",
        method: "POST",
        path: `${VERSION_PATH}/release`,
        summary: "Release a version so the Vagrant CLI can install it",
        access: "upload",
        params: VERSION,
        result: "VersionResult",
        run: c.releaseVersion,
    },
    {
        name: "revokeVersion",
        method: "POST",
        path: `${VERSION_PATH}/revoke`,
        summary: "Withdraw a released version; it disappears from box metadata",
        access: "upload",
        params: VERSION,
        result: "VersionResult",
        run: c.revokeVersion,
    },
    {
        name: "deleteVersion",
        method: "DELETE",
        path: VERSION_PATH,
        summary: "Delete a version and its files (admin, unless it was never released)",
        access: "upload",
        params: VERSION,
        result: "Deleted",
        run: c.deleteVersion,
    },
    {
        name: "createProvider",
        method: "POST",
        path: `${VERSION_PATH}/providers`,
        summary: "Add a provider and architecture; upload its file, or give a URL elsewhere",
        access: "upload",
        params: [
            ...VERSION,
            body("name", "string", "Provider, such as virtualbox or libvirt", required),
            body("architecture", "string", "Architecture (default amd64)", { enum: ARCHITECTURES }),
            body(
                "default_architecture",
                "boolean",
                "Serve this one to clients that don't ask for an architecture",
            ),
            body("url", "string", "Where the file is, if it isn't uploaded here"),
            body("checksum_type", "string", "Checksum type of the file at url", {
                enum: CHECKSUM_TYPES,
            }),
            body("checksum", "string", "Checksum of the file at url"),
        ],
        result: "ProviderResult",
        run: c.createProvider,
    },
    {
        name: "updateProvider",
        method: "PATCH",
        path: PROVIDER_PATH,
        summary: "Make this architecture the provider's default",
        access: "upload",
        params: [
            ...PROVIDER,
            body("default_architecture", "boolean", "true to make it the default"),
        ],
        result: "ProviderResult",
        run: c.updateProvider,
    },
    {
        name: "deleteProvider",
        method: "DELETE",
        path: PROVIDER_PATH,
        summary: "Delete a provider and its file (admin, unless the version is unreleased)",
        access: "upload",
        params: PROVIDER,
        result: "Deleted",
        run: c.deleteProvider,
    },
    {
        name: "createUpload",
        method: "POST",
        path: `${PROVIDER_PATH}/upload`,
        summary:
            "Start (or resume) uploading a provider's file; send it with PATCH to the upload URL",
        access: "upload",
        params: [
            ...PROVIDER,
            body("size", "integer", "File size in bytes", required),
            body("checksum_type", "string", "sha256 or sha512", {
                ...required,
                enum: ["sha256", "sha512"],
            }),
            body(
                "checksum",
                "string",
                "The file's checksum; a mismatch discards the upload",
                required,
            ),
        ],
        result: "UploadResult",
        run: c.createUpload,
    },
    {
        name: "getUpload",
        method: "GET",
        path: "/api/v1/uploads/{id}",
        summary: "How much of an upload has arrived",
        access: "upload",
        params: [path("id", "Upload ID")],
        result: "UploadResult",
        run: c.getUpload,
    },
    {
        name: "cancelUpload",
        method: "DELETE",
        path: "/api/v1/uploads/{id}",
        summary: "Cancel an upload and discard what arrived",
        access: "upload",
        params: [path("id", "Upload ID")],
        result: "Deleted",
        run: c.cancelUpload,
    },
    {
        name: "listTokens",
        method: "GET",
        path: "/api/v1/tokens",
        summary: "List the tokens the caller administers (never their secrets)",
        access: "admin",
        params: [],
        result: "TokenList",
        run: (ctx, p) => c.listTokens(ctx, p),
    },
    {
        name: "createToken",
        method: "POST",
        path: "/api/v1/tokens",
        summary: "Create a token; its secret is in this answer only",
        access: "admin",
        params: [
            body("name", "string", "What the token is for, such as ci-uploads", required),
            body("scope", "string", "read, upload (includes read) or admin (includes upload)", {
                ...required,
                enum: ["read", "upload", "admin"],
            }),
            body("org", "string", "Limit the token to one organisation"),
            body("expires_in_days", "integer", "Days until the token stops working"),
        ],
        result: "TokenSecret",
        run: c.createToken,
    },
    {
        name: "revokeToken",
        method: "DELETE",
        path: "/api/v1/tokens/{id}",
        summary: "Revoke a token; it stops working at once",
        access: "admin",
        params: [path("id", "Token ID", "integer")],
        result: "TokenResult",
        run: c.revokeToken,
    },
];

export const BY_NAME = new Map(OPERATIONS.map((op) => [op.name, op]));
