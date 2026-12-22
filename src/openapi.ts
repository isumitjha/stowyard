import { ARCHITECTURES } from "./names.ts";
import { isChange, OPERATIONS, type Param } from "./operations.ts";

// openapi.json is generated from the operations table (`stowyard openapi`), plus the paths the
// Vagrant CLI calls, which are written out here. A test checks that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const time = { type: "string", format: "date-time" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const list = (key: string, item: Schema) => obj({ [key]: { type: "array", items: item } });

const STATUS = { type: "string", enum: ["unreleased", "active", "revoked"] };

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str, errors: { type: "array", items: str } }),
    Health: obj({
        status: str,
        name: str,
        version: str,
        storage: { type: "string", enum: ["local", "s3"] },
    }),
    Org: obj({ name: str, description: str, boxes: int, created_at: time }),
    OrgList: list("orgs", ref("Org")),
    OrgResult: obj({ org: ref("Org") }),
    Provider: obj({
        name: str,
        architecture: { type: "string", enum: [...ARCHITECTURES] },
        default_architecture: bool,
        hosted: { type: "boolean", description: "Whether the file is stored by this server" },
        ready: { type: "boolean", description: "Whether there is a file to download" },
        size: nullable(int),
        checksum_type: nullable(str),
        checksum: nullable(str),
        download_url: nullable(str),
        downloads: int,
        created_at: time,
    }),
    ProviderResult: obj({ provider: ref("Provider") }),
    Version: obj({
        version: str,
        status: STATUS,
        description: str,
        created_at: time,
        released_at: nullable(time),
        providers: { type: "array", items: ref("Provider") },
    }),
    VersionResult: obj({ version: ref("Version") }),
    BoxSummary: obj({
        tag: { type: "string", description: "owner/name, as given to vagrant box add" },
        org: str,
        name: str,
        short_description: str,
        private: bool,
        latest_version: nullable(str),
        url: str,
        updated_at: time,
    }),
    BoxList: list("boxes", ref("BoxSummary")),
    Box: {
        allOf: [
            ref("BoxSummary"),
            obj({
                description: str,
                created_at: time,
                versions: { type: "array", items: ref("Version") },
            }),
        ],
    },
    BoxResult: obj({ box: ref("Box") }),
    Upload: obj({
        id: str,
        url: { type: "string", description: "PATCH the file's bytes here" },
        size: int,
        received: int,
        checksum_type: str,
        checksum: str,
        expires_at: time,
    }),
    UploadResult: obj({ upload: ref("Upload") }),
    Token: obj({
        id: int,
        name: str,
        hint: { type: "string", description: "The start and end of the secret, to recognise it" },
        scope: { type: "string", enum: ["read", "upload", "admin"] },
        org: nullable(str),
        created_at: time,
        expires_at: nullable(time),
        last_used_at: nullable(time),
        revoked_at: nullable(time),
    }),
    TokenList: list("tokens", ref("Token")),
    TokenResult: obj({ token: ref("Token") }),
    TokenSecret: obj({
        token: {
            allOf: [
                ref("Token"),
                obj({ secret: { type: "string", description: "Shown only here" } }),
            ],
        },
    }),
    Deleted: { type: "object", additionalProperties: str },
    Metadata: obj({
        name: str,
        description: str,
        short_description: str,
        versions: {
            type: "array",
            items: obj({
                version: str,
                status: { type: "string", enum: ["active"] },
                description_markdown: str,
                providers: {
                    type: "array",
                    items: obj(
                        {
                            name: str,
                            url: str,
                            checksum_type: str,
                            checksum: str,
                            architecture: str,
                            default_architecture: bool,
                        },
                        ["name", "url", "architecture", "default_architecture"],
                    ),
                },
            }),
        },
    }),
    VagrantBox: obj({
        tag: str,
        username: str,
        name: str,
        short_description: str,
        description_markdown: str,
        private: bool,
        downloads: { type: "integer", description: "Downloads of every version" },
        created_at: time,
        updated_at: time,
        current_version: nullable({
            ...obj({
                version: str,
                status: { type: "string", enum: ["active"] },
                description_markdown: str,
                created_at: time,
                providers: {
                    type: "array",
                    items: obj({
                        name: str,
                        architecture: { type: "string", enum: [...ARCHITECTURES] },
                        default_architecture: bool,
                        hosted: bool,
                        original_url: nullable(str),
                        download_url: str,
                        checksum_type: nullable(str),
                        checksum: nullable(str),
                        created_at: time,
                    }),
                },
            }),
            description:
                "The newest released version with a file; null if there is none (never in search results)",
        }),
    }),
    SearchResult: list("boxes", ref("VagrantBox")),
    VagrantOrganization: obj({
        username: str,
        profile_markdown: str,
        boxes: { type: "array", items: ref("VagrantBox") },
    }),
};

const errors = (codes: number[]) =>
    Object.fromEntries(
        codes.map((c) => [
            String(c),
            { description: "Error", content: { "application/json": { schema: ref("Error") } } },
        ]),
    );

const schemaOf = (p: Param): Schema => ({
    type: p.type,
    ...(p.enum ? { enum: [...p.enum] } : {}),
});

export function buildOpenApi(baseUrl: string): Schema {
    const paths: Record<string, Record<string, Schema>> = {};
    for (const op of OPERATIONS) {
        const inUrl = op.params.filter((p) => p.in !== "body");
        const inBody = op.params.filter((p) => p.in === "body");
        const parameters = inUrl.map((p) => ({
            name: p.name,
            in: p.in,
            required: p.required,
            description: p.description,
            schema: schemaOf(p),
        }));
        if (isChange(op)) {
            parameters.push({
                name: "dry_run",
                in: "query",
                required: false,
                description: "Run every check and answer as if done, then change nothing",
                schema: { type: "boolean" },
            });
        }
        const operation: Schema = {
            operationId: op.name,
            summary: op.summary,
            description: `Access: ${op.access}.`,
            parameters,
            responses: {
                [op.method === "POST" && op.name.startsWith("create") ? "201" : "200"]: {
                    description: "Success",
                    content: { "application/json": { schema: ref(op.result) } },
                },
                ...errors([400, 401, 403, 404, 409, 429]),
            },
        };
        if (op.access !== "anyone") operation.security = [{ token: [] }];
        if (inBody.length > 0) {
            operation.requestBody = {
                required: inBody.some((p) => p.required),
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            properties: Object.fromEntries(
                                inBody.map((p) => [
                                    p.name,
                                    { ...schemaOf(p), description: p.description },
                                ]),
                            ),
                            required: inBody.filter((p) => p.required).map((p) => p.name),
                        },
                    },
                },
            };
        }
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: operation };
    }
    const named = (n: string, d: string, extra: Schema = {}) => ({
        name: n,
        in: "path",
        required: true,
        description: d,
        schema: { type: "string", ...extra },
    });
    const box = [named("org", "Organisation"), named("box", "Box name")];
    const metadata = {
        summary: "Box catalog metadata, as `vagrant box add owner/name` downloads it",
        description:
            "Released versions only. Vagrant CLI clients older than 2.4.0 (by User-Agent) get only the default architecture of each provider. Private boxes answer 404 without a read token.",
        security: [{}, { token: [] }],
        parameters: box,
        responses: {
            "200": {
                description: "Metadata",
                content: { "application/json": { schema: ref("Metadata") } },
            },
            ...errors([401, 404, 429]),
        },
    };
    paths["/api/v2/vagrant/{org}/{box}"] = { get: { operationId: "vagrantMetadata", ...metadata } };
    paths["/{org}/{box}"] = {
        get: {
            operationId: "vagrantMetadataShort",
            ...metadata,
            description: `${metadata.description} Send Accept: application/json; browsers get the box page.`,
        },
    };
    paths["/{org}/boxes/{box}/versions/{version}/providers/{provider}/{architecture}/vagrant.box"] =
        {
            get: {
                operationId: "downloadBox",
                summary:
                    "Download a box file (supports Range); S3 storage answers with a redirect to a signed URL",
                security: [{}, { token: [] }],
                parameters: [
                    ...box,
                    named("version", "Version"),
                    named("provider", "Provider"),
                    named("architecture", "Architecture", { enum: [...ARCHITECTURES] }),
                ],
                responses: {
                    "200": {
                        description: "The box file",
                        content: { "application/octet-stream": {} },
                    },
                    "206": { description: "Part of the box file" },
                    "302": { description: "Redirect to a signed storage URL or an external URL" },
                    ...errors([401, 404, 416, 429]),
                },
            },
        };
    paths["/api/v2/authenticate"] = {
        get: {
            operationId: "vagrantAuthenticate",
            summary: "Check a token, as `vagrant cloud auth login --token` and `whoami` do",
            security: [{ token: [] }],
            responses: {
                "200": {
                    description: "The token is valid",
                    content: {
                        "application/json": {
                            schema: obj({
                                user: obj({ username: str }),
                                token: obj({ scope: str }),
                            }),
                        },
                    },
                },
                ...errors([401]),
            },
        },
    };
    const search = (name: string, description: string, schema: Schema) => ({
        name,
        in: "query",
        required: false,
        description,
        schema,
    });
    paths["/api/v2/search"] = {
        get: {
            operationId: "vagrantSearch",
            summary: "Search boxes, as `vagrant cloud search` does",
            description:
                "Boxes the caller can see whose current version (the newest released one with a file) matches. Private boxes need a read token.",
            security: [{}, { token: [] }],
            parameters: [
                search("q", "Text in the organisation, name or short description", str),
                search("provider", "Only boxes with this provider", str),
                search("architecture", "Only boxes with this architecture", {
                    type: "string",
                    enum: [...ARCHITECTURES],
                }),
                search("sort", "Default downloads", {
                    type: "string",
                    enum: ["downloads", "created", "updated"],
                }),
                search("order", "Default desc", { type: "string", enum: ["desc", "asc"] }),
                search("limit", "Default 10", { ...int, minimum: 1, maximum: 100 }),
                search("page", "Default 1", { ...int, minimum: 1 }),
            ],
            responses: {
                "200": {
                    description: "Matching boxes",
                    content: { "application/json": { schema: ref("SearchResult") } },
                },
                ...errors([400, 401, 429]),
            },
        },
    };
    paths["/api/v2/user/{username}"] = {
        get: {
            operationId: "vagrantOrganization",
            summary: "An organisation and its boxes, as `vagrant cloud search` reads them",
            description:
                "The boxes the caller can see. 404 for callers who can neither see one of its boxes nor read the organisation.",
            security: [{}, { token: [] }],
            parameters: [named("username", "Organisation")],
            responses: {
                "200": {
                    description: "The organisation",
                    content: { "application/json": { schema: ref("VagrantOrganization") } },
                },
                ...errors([400, 401, 404, 429]),
            },
        },
    };
    paths["/api/v1/uploads/{id}"] = {
        ...paths["/api/v1/uploads/{id}"],
        patch: {
            operationId: "uploadChunk",
            summary: "Append bytes to an upload at Upload-Offset; the last chunk completes it",
            security: [{ token: [] }],
            parameters: [
                named("id", "Upload ID"),
                {
                    name: "Upload-Offset",
                    in: "header",
                    required: true,
                    description: "Bytes the server already has (from the upload's `received`)",
                    schema: int,
                },
            ],
            requestBody: { required: true, content: { "application/offset+octet-stream": {} } },
            responses: {
                "200": {
                    description: "More bytes are expected",
                    content: { "application/json": { schema: ref("UploadResult") } },
                },
                "201": {
                    description: "Complete and verified",
                    content: { "application/json": { schema: ref("ProviderResult") } },
                },
                ...errors([401, 404, 409, 413, 422, 507]),
            },
        },
    };
    paths["/healthz"] = {
        get: {
            operationId: "health",
            summary: "Health check",
            security: [{}],
            responses: {
                "200": {
                    description: "OK",
                    content: { "application/json": { schema: ref("Health") } },
                },
            },
        },
    };
    return {
        openapi: "3.0.3",
        info: {
            title: "stowyard",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "A self-hosted box registry that works with the Vagrant CLI. Changes accept ?dry_run=true. Tokens go in an Authorization: Bearer header, never in the URL.",
            license: { name: "Apache-2.0", url: "https://www.apache.org/licenses/LICENSE-2.0" },
        },
        servers: [{ url: baseUrl }],
        components: {
            securitySchemes: { token: { type: "http", scheme: "bearer" } },
            schemas: SCHEMAS,
        },
        security: [{ token: [] }],
        paths,
    };
}
