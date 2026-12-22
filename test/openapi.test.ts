import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildOpenApi } from "../src/openapi.ts";
import { OPERATIONS } from "../src/operations.ts";

describe("the API contract", () => {
    it("is the committed openapi.json, generated from the operations table", () => {
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(buildOpenApi("http://localhost:8080"));
    });

    it("documents every operation and the paths the Vagrant CLI calls", () => {
        const doc = buildOpenApi("http://localhost:8080") as {
            paths: Record<string, Record<string, { operationId: string }>>;
        };
        const ids = Object.values(doc.paths).flatMap((methods) =>
            Object.values(methods).map((m) => m.operationId),
        );
        for (const op of OPERATIONS) expect(ids).toContain(op.name);
        for (const id of [
            "vagrantMetadata",
            "vagrantMetadataShort",
            "downloadBox",
            "vagrantAuthenticate",
            "vagrantSearch",
            "vagrantOrganization",
            "uploadChunk",
            "health",
        ]) {
            expect(ids).toContain(id);
        }
    });
});
