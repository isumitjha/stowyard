import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { type Client, HttpClient, LocalClient } from "../src/client.ts";
import { McpServer, serveStdio } from "../src/mcp.ts";
import { VERSION } from "../src/version.ts";
import { type Answer, BASE, IP, publish, tempDir, world } from "./helpers.ts";

const call = (server: McpServer, name: string, args: Record<string, unknown> = {}) =>
    server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
    }) as Promise<Answer>;

const where = { org: "acme", box: "base", version: "1.0.0" };

const texts = (answer: Answer) => answer.result.content.map((c: Answer) => c.text);

describe("the MCP server", () => {
    it("is read-only by default and never offers tokens or uploads", async () => {
        const w = world();
        const names = (allowChanges: boolean) =>
            new McpServer(new LocalClient(w.app.api), { allowChanges }).tools().map((t) => t.name);
        const readOnly = names(false);
        expect(readOnly).toEqual(expect.arrayContaining(["list_orgs", "list_boxes", "get_box"]));
        expect(readOnly).not.toContain("create_box");
        expect(readOnly).not.toContain("release_version");
        const writer = names(true);
        expect(writer).toEqual(
            expect.arrayContaining(["create_box", "release_version", "delete_box"]),
        );
        for (const secretOrUpload of [
            "list_tokens",
            "create_token",
            "revoke_token",
            "create_upload",
            "get_upload",
            "cancel_upload",
        ]) {
            expect(writer).not.toContain(secretOrUpload);
        }
        const box = new McpServer(new LocalClient(w.app.api), { allowChanges: true })
            .tools()
            .find((t) => t.name === "create_box");
        expect(box?.inputSchema).toMatchObject({
            required: ["org", "name"],
            properties: { private: { type: "boolean" }, dryRun: { default: true } },
            additionalProperties: false,
        });
        expect(box?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    });

    it("makes changes as dry runs unless a call sets dryRun to false", async () => {
        const w = world();
        await w.call(OPERATOR, "createOrg", { name: "acme" });
        const server = new McpServer(new LocalClient(w.app.api), { allowChanges: true });
        const dry = await call(server, "create_box", { org: "acme", name: "base" });
        expect(texts(dry)).toEqual([
            expect.stringContaining('"tag": "acme/base"'),
            "Dry run: nothing was changed.",
        ]);
        expect((await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).status).toBe(404);
        const done = await call(server, "create_box", { org: "acme", name: "base", dryRun: false });
        expect(texts(done)).toHaveLength(1);
        expect((await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).status).toBe(200);
        const failed = await call(server, "create_box", {
            org: "acme",
            name: "base",
            dryRun: false,
        });
        expect(failed?.result).toMatchObject({ isError: true });
        const unknown = await call(new McpServer(new LocalClient(w.app.api)), "create_box", {
            org: "acme",
            name: "other",
        });
        expect(unknown?.error).toEqual({ code: -32602, message: "unknown tool create_box" });
    });

    it("sees only what its token may see when it talks to a server", async () => {
        const w = world();
        await publish(w, "acme/secret", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") },
        ]);
        await publish(
            w,
            "other/base",
            "1.0.0",
            [{ name: "virtualbox", arch: "amd64", bytes: Buffer.from("b") }],
            {
                private: false,
            },
        );
        const through = async (token: string) => {
            const client = new HttpClient("https://boxes.example.com", token, (async (
                url: string | URL | Request,
                init?: RequestInit,
            ) => w.app.web.handle(new Request(url, init), IP)) as typeof fetch);
            const list = await call(new McpServer(client), "list_boxes");
            return JSON.parse(texts(list)[0]).boxes.map((b: Answer) => b.tag);
        };
        expect(await through(await w.token("read", "acme"))).toEqual(["acme/secret", "other/base"]);
        expect(await through(await w.token("read", "other"))).toEqual(["other/base"]);
    });

    it("checks arguments against the tool's parameters before calling the API", async () => {
        const calls: unknown[] = [];
        const spy: Client = {
            call: async (...args) => {
                calls.push(args);
                return { status: 200, data: {} };
            },
            uploadChunk: async () => ({ status: 500, data: {} }),
        };
        const server = new McpServer(spy, { allowChanges: true });
        const refused: [string, Record<string, unknown>][] = [
            ["get_box", { org: "acme", box: "base", extra: 1 }],
            ["get_box", { org: "acme" }],
            ["get_box", { org: "acme", box: 7 }],
            ["get_box", { org: "acme", box: "base", dryRun: true }],
            ["create_box", { org: "acme", name: "base", private: "maybe" }],
            ["create_box", { org: "acme", name: "base", dryRun: "false" }],
            ["delete_provider", { ...where, provider: "virtualbox", architecture: "x86" }],
        ];
        for (const [name, args] of refused) {
            const r = await call(server, name, args);
            expect([name, args, r.result.isError]).toEqual([name, args, true]);
        }
        expect(calls).toEqual([]);
        await call(server, "create_box", { org: "acme", name: "base", private: "false" });
        expect(calls).toEqual([["createBox", { org: "acme", name: "base", private: false }, true]]);
    });

    it("never sends a path value that would reach another endpoint", async () => {
        const w = world();
        await publish(w, "acme/base", "1.0.0", [
            { name: "virtualbox", arch: "amd64", bytes: Buffer.from("a") },
        ]);
        const sent: string[] = [];
        const client = new HttpClient(BASE, await w.token("admin"), (async (
            url: string | URL | Request,
            init?: RequestInit,
        ) => {
            sent.push(`${init?.method} ${new URL(String(url)).pathname}`);
            return w.app.web.handle(new Request(url, init), IP);
        }) as typeof fetch);
        const server = new McpServer(client, { allowChanges: true });
        // Unchecked, this is GET /api/v1/tokens: the token list, which is never offered as a tool.
        const tokens = await call(server, "get_box", { org: "..", box: "tokens" });
        expect(tokens.result.isError).toBe(true);
        for (const bad of ["..", ".", "a/b", "a\\b", "%2e%2e", "%2f"]) {
            const r = await call(server, "delete_version", {
                ...where,
                version: bad,
                dryRun: false,
            });
            expect([bad, r.result.isError]).toEqual([bad, true]);
        }
        expect(sent).toEqual([]);
        expect((await call(server, "get_box", { org: "acme", box: "base" })).result.isError).toBe(
            false,
        );
        expect(sent).toEqual(["GET /api/v1/boxes/acme/base"]);
    });

    it("speaks JSON-RPC over stdio", async () => {
        const w = world();
        const input = new PassThrough();
        const output = new PassThrough();
        // Collect every chunk: a single read() returns only the first one on newer Node versions.
        const received: Buffer[] = [];
        output.on("data", (chunk: Buffer) => received.push(chunk));
        const done = serveStdio(new McpServer(new LocalClient(w.app.api)), input, output);
        input.end(
            [
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: { protocolVersion: "2025-06-18" },
                },
                { jsonrpc: "2.0", method: "notifications/initialized" },
                {
                    jsonrpc: "2.0",
                    id: 2,
                    method: "initialize",
                    params: { protocolVersion: "1999-01-01" },
                },
                { jsonrpc: "2.0", id: 3, method: "ping" },
                { jsonrpc: "2.0", id: 4, method: "resources/list" },
            ]
                .map((m) => JSON.stringify(m))
                .concat(["not json", ""])
                .join("\n"),
        );
        await done;
        const lines = Buffer.concat(received)
            .toString()
            .trim()
            .split("\n")
            .map((l: string) => JSON.parse(l));
        expect(lines).toEqual([
            {
                jsonrpc: "2.0",
                id: 1,
                result: {
                    protocolVersion: "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "stowyard", version: VERSION },
                },
            },
            expect.objectContaining({
                id: 2,
                result: expect.objectContaining({ protocolVersion: "2025-11-25" }),
            }),
            { jsonrpc: "2.0", id: 3, result: {} },
            {
                jsonrpc: "2.0",
                id: 4,
                error: { code: -32601, message: "method not found: resources/list" },
            },
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
        ]);
    });

    it("runs as `stowyard mcp` on the local database", () => {
        const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
        const messages = [
            { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
            {
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "list_orgs", arguments: {} },
            },
        ];
        const r = spawnSync(process.execPath, [bin, "mcp"], {
            input: messages.map((m) => JSON.stringify(m)).join("\n"),
            env: { PATH: process.env.PATH ?? "", STOWYARD_DATA_DIR: tempDir("stowyard-mcp-") },
            encoding: "utf8",
            timeout: 20_000,
        });
        expect(r.status).toBe(0);
        const lines = r.stdout
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l));
        expect(lines.map((l) => l.id)).toEqual([1, 2]);
        expect(JSON.parse(lines[1].result.content[0].text)).toEqual({ orgs: [] });
    });
});
