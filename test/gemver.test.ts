import { describe, expect, it } from "vitest";
import { OPERATOR } from "../src/auth.ts";
import { Constraint, compareVersions, GemVersion, newestMatching } from "../src/gemver.ts";
import { type Answer, publish, world } from "./helpers.ts";

// Cases follow RubyGems' own Gem::Version and Gem::Requirement semantics, which the Vagrant CLI
// uses for box versions.

describe("version ordering", () => {
    it("orders numerically, segment by segment, like Gem::Version", () => {
        const sorted = [
            "1.10.0",
            "1.2.0",
            "1.9.9",
            "0.9",
            "10.0.0",
            "2.0.0.rc1",
            "2.0.0",
            "2.0.0.beta2",
            "202510.26.0",
        ].sort(compareVersions);
        expect(sorted).toEqual([
            "0.9",
            "1.2.0",
            "1.9.9",
            "1.10.0",
            "2.0.0.beta2",
            "2.0.0.rc1",
            "2.0.0",
            "10.0.0",
            "202510.26.0",
        ]);
    });

    it("treats trailing zeros as equal and prereleases as older", () => {
        expect(compareVersions("1.0", "1.0.0")).toBe(0);
        expect(compareVersions("1", "1.0.0.0")).toBe(0);
        expect(compareVersions("1.0.a", "1.a")).toBe(0);
        expect(compareVersions("1.0.0-rc1", "1.0.0")).toBe(-1);
        expect(new GemVersion("1.0.0-rc1").version).toBe("1.0.0.pre.rc1");
        expect(compareVersions("99999999999999999999.1", "99999999999999999999.0")).toBe(1);
    });

    it("rejects strings Gem::Version can't parse", () => {
        for (const bad of ["1..2", "v1.0", "1.0 beta", "../1"])
            expect(GemVersion.correct(bad)).toBe(false);
        expect(() => new GemVersion("1..2")).toThrow(/malformed/);
    });
});

describe("version constraints", () => {
    const versions = ["0.9.0", "1.0.0", "1.2.0", "1.2.7", "1.3.0", "2.0.0.rc1", "2.0.0"];
    it("matches the operators Vagrant accepts in --box-version", () => {
        expect(newestMatching(versions, ">= 0")).toBe("2.0.0");
        expect(newestMatching(versions, "< 2.0.0")).toBe("2.0.0.rc1");
        expect(newestMatching(versions, ">= 1.0, < 1.3")).toBe("1.2.7");
        expect(newestMatching(versions, "~> 1.2.0")).toBe("1.2.7");
        expect(newestMatching(versions, "~> 1.2")).toBe("1.3.0");
        expect(newestMatching(versions, "= 1.0")).toBe("1.0.0");
        expect(newestMatching(versions, "1.2.0")).toBe("1.2.0");
        expect(newestMatching(versions, "!= 2.0.0, > 1.3")).toBe("2.0.0.rc1");
        expect(newestMatching(versions, "> 2.0.0")).toBeNull();
    });

    it("refuses malformed constraints", () => {
        expect(() => new Constraint(">> 1.0")).toThrow(/invalid version constraint/);
        expect(() => new Constraint(">= 1.0,")).toThrow(/invalid version constraint/);
    });
});

describe("versions in the catalog", () => {
    it("lists versions newest first and refuses a second spelling of the same version", async () => {
        const w = world();
        for (const v of ["1.9.0", "1.10.0", "1.2.0"]) {
            await publish(w, "acme/base", v, [
                { name: "virtualbox", arch: "amd64", bytes: Buffer.from(v) },
            ]);
        }
        const box = (await w.call(OPERATOR, "getBox", { org: "acme", box: "base" })).data.box;
        expect(box.versions.map((v: Answer) => v.version)).toEqual(["1.10.0", "1.9.0", "1.2.0"]);
        expect(box.latest_version).toBe("1.10.0");
        const dup = await w.call(OPERATOR, "createVersion", {
            org: "acme",
            box: "base",
            version: "1.10",
        });
        expect(dup).toEqual({ status: 409, data: { error: "version 1.10.0 already exists" } });
    });
});
