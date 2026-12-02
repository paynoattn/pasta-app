// @vitest-environment node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  extractCargoWorkspaceVersion,
  extractPkgbuildVersion,
  readRepoVersions,
  validateVersions,
} from "./check-versions.mjs";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");

const matching = {
  "Cargo.toml": "1.2.3",
  "package.json": "1.2.3",
  "src-tauri/tauri.conf.json": "1.2.3",
  "packaging/arch/PKGBUILD": "1.2.3",
  "packaging/aur/pasta-bin/PKGBUILD": "1.2.3",
};

describe("extractCargoWorkspaceVersion", () => {
  it("reads the version under [workspace.package]", () => {
    const toml = [
      "[workspace]",
      'members = ["crates/*"]',
      "",
      "[workspace.package]",
      'edition = "2024"',
      'version = "0.4.2"',
      'license = "MIT"',
      "",
      "[workspace.dependencies]",
      'serde = { version = "9.9.9" }',
    ].join("\n");
    expect(extractCargoWorkspaceVersion(toml)).toBe("0.4.2");
  });

  it("reads the version when [workspace.package] is the last section", () => {
    expect(extractCargoWorkspaceVersion('[workspace.package]\nversion = "2.0.0-rc.1"')).toBe(
      "2.0.0-rc.1",
    );
  });

  it("ignores versions in other sections", () => {
    const toml = '[workspace.package]\nedition = "2024"\n\n[dependencies]\nversion = "9.9.9"\n';
    expect(() => extractCargoWorkspaceVersion(toml)).toThrow(
      /version under \[workspace\.package\]/,
    );
  });

  it("throws when there is no [workspace.package] section", () => {
    expect(() => extractCargoWorkspaceVersion('[package]\nversion = "1.0.0"\n')).toThrow(
      /\[workspace\.package\]/,
    );
  });
});

describe("extractPkgbuildVersion", () => {
  it("reads a bare pkgver", () => {
    expect(extractPkgbuildVersion("pkgname=pasta\npkgver=0.1.0\npkgrel=1\n", "PKGBUILD")).toBe(
      "0.1.0",
    );
  });

  it("strips quotes", () => {
    expect(extractPkgbuildVersion("pkgver='1.2.3'\n", "PKGBUILD")).toBe("1.2.3");
    expect(extractPkgbuildVersion('pkgver="1.2.3"\n', "PKGBUILD")).toBe("1.2.3");
  });

  it("stops at a trailing comment", () => {
    expect(extractPkgbuildVersion("pkgver=1.2.3 # bump\n", "PKGBUILD")).toBe("1.2.3");
  });

  it("names the file when pkgver is missing", () => {
    expect(() => extractPkgbuildVersion("pkgname=pasta\n", "packaging/x/PKGBUILD")).toThrow(
      "Could not find pkgver in packaging/x/PKGBUILD",
    );
  });
});

describe("readRepoVersions", () => {
  it("reads all five version sources from the real repo", () => {
    const versions = readRepoVersions(repoRoot);
    expect(Object.keys(versions).sort()).toEqual(Object.keys(matching).sort());
    for (const version of Object.values(versions)) {
      expect(version).toMatch(/^\d+\.\d+\.\d+/);
    }
  });

  it("agrees across every file in the repo", () => {
    const result = validateVersions(readRepoVersions(repoRoot));
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("validateVersions", () => {
  it("accepts matching versions", () => {
    expect(validateVersions(matching)).toEqual({ ok: true, version: "1.2.3", errors: [] });
  });

  it("accepts prerelease and build metadata", () => {
    const versions = Object.fromEntries(
      Object.keys(matching).map((k) => [k, "1.0.0-rc.1+build.5"]),
    );
    expect(validateVersions(versions).ok).toBe(true);
  });

  it("reports a mismatch and names the offending file", () => {
    const result = validateVersions({ ...matching, "package.json": "1.2.4" });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("Version mismatch");
    expect(result.errors[0]).toContain("package.json: 1.2.4");
    expect(result.errors[0]).toContain("Cargo.toml: 1.2.3");
  });

  it("rejects invalid semver", () => {
    const versions = Object.fromEntries(Object.keys(matching).map((k) => [k, "1.2"]));
    const result = validateVersions(versions);
    expect(result.ok).toBe(false);
    expect(result.errors.filter((e) => e.includes("invalid semver"))).toHaveLength(5);
  });

  it("rejects a missing or non-string version", () => {
    const result = validateVersions({ ...matching, "package.json": undefined });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.startsWith("package.json has invalid semver"))).toBe(true);
  });

  it("accepts a tag that matches the version", () => {
    expect(validateVersions(matching, { tag: "v1.2.3" })).toEqual({
      ok: true,
      version: "1.2.3",
      errors: [],
    });
  });

  it("rejects a tag without the v prefix", () => {
    const result = validateVersions(matching, { tag: "1.2.3" });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(['Release tag must start with "v", got "1.2.3"']);
  });

  it("rejects a tag that does not contain semver", () => {
    const result = validateVersions(matching, { tag: "vnext" });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("does not contain a valid semver version");
  });

  it("rejects a tag that does not match the repo version", () => {
    const result = validateVersions(matching, { tag: "v1.2.4" });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(['Release tag "v1.2.4" does not match repo version "1.2.3"']);
  });

  it("does not check the tag when none is given", () => {
    expect(validateVersions(matching, {}).ok).toBe(true);
  });
});
