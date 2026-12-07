// @vitest-environment node
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  bumpPatch,
  compareSemver,
  discoverWorkspacePackageNames,
  findLatestTag,
  resolveReleaseVersion,
  updateCargoLock,
  updateCargoToml,
  updateJsonVersion,
  updatePkgbuild,
  writeRepoVersions,
} from "./bump-version.mjs";
import { readRepoVersions, validateVersions } from "./check-versions.mjs";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");

describe("compareSemver", () => {
  it("orders major, minor, and patch numerically", () => {
    expect(compareSemver("0.1.0", "0.1.0")).toBe(0);
    expect(compareSemver("0.1.10", "0.1.2")).toBe(1);
    expect(compareSemver("0.2.0", "0.1.9")).toBe(1);
    expect(compareSemver("1.0.0", "0.99.99")).toBe(1);
    expect(compareSemver("0.1.1", "0.1.2")).toBe(-1);
  });

  it("ranks stable releases above prereleases of the same version", () => {
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.0-rc.2", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-beta.1")).toBe(-1);
  });
});

describe("bumpPatch", () => {
  it("increments z in x.y.z", () => {
    expect(bumpPatch("0.1.0")).toBe("0.1.1");
    expect(bumpPatch("0.1.9")).toBe("0.1.10");
    expect(bumpPatch("2.4.0")).toBe("2.4.1");
  });
});

describe("findLatestTag", () => {
  it("finds the highest semver v* tag and ignores non-semver tags", () => {
    expect(findLatestTag(["v0.1.0", "v0.1.10", "v0.1.2", "nightly", "vbad"])).toEqual({
      tag: "v0.1.10",
      version: "0.1.10",
    });
  });

  it("returns null when there are no matching tags", () => {
    expect(findLatestTag([])).toBeNull();
    expect(findLatestTag(["release-1", "vnext"])).toBeNull();
  });
});

describe("resolveReleaseVersion", () => {
  it("uses the repo version without bumping on the first release", () => {
    expect(resolveReleaseVersion({ repoVersion: "0.1.0", existingTags: [] })).toEqual({
      version: "0.1.0",
      tag: "v0.1.0",
      bumped: false,
      previousTag: null,
    });
  });

  it("bumps z when repo version matches the last released tag", () => {
    expect(resolveReleaseVersion({ repoVersion: "0.1.0", existingTags: ["v0.1.0"] })).toEqual({
      version: "0.1.1",
      tag: "v0.1.1",
      bumped: true,
      previousTag: "v0.1.0",
    });
  });

  it("uses a manual version bump when repo version is ahead of the latest tag", () => {
    expect(
      resolveReleaseVersion({ repoVersion: "0.2.0", existingTags: ["v0.1.0", "v0.1.1"] }),
    ).toEqual({
      version: "0.2.0",
      tag: "v0.2.0",
      bumped: false,
      previousTag: "v0.1.1",
    });
  });

  it("bumps past the highest tag when repo version lags behind existing tags", () => {
    expect(
      resolveReleaseVersion({
        repoVersion: "0.1.0",
        existingTags: ["v0.1.0", "v0.1.1", "v0.1.2"],
      }),
    ).toEqual({
      version: "0.1.3",
      tag: "v0.1.3",
      bumped: true,
      previousTag: "v0.1.2",
    });
  });
});

describe("file updaters", () => {
  it("updates only [workspace.package] version in Cargo.toml", () => {
    const input = [
      "[workspace]",
      'members = ["src-tauri"]',
      "",
      "[workspace.package]",
      'version = "0.1.0"',
      'edition = "2024"',
      "",
      "[workspace.dependencies]",
      'serde = { version = "1" }',
      "",
    ].join("\n");
    const out = updateCargoToml(input, "0.1.1");
    expect(out).toContain('[workspace.package]\nversion = "0.1.1"');
    expect(out).toContain('serde = { version = "1" }');
  });

  it("updates JSON version while preserving formatting", () => {
    const input = '{\n  "name": "pasta-app",\n  "version": "0.1.0"\n}\n';
    expect(updateJsonVersion(input, "0.1.1", "package.json")).toBe(
      '{\n  "name": "pasta-app",\n  "version": "0.1.1"\n}\n',
    );
  });

  it("updates PKGBUILD pkgver", () => {
    const input = "pkgname=pasta\npkgver=0.1.0\npkgrel=1\n";
    expect(updatePkgbuild(input, "0.1.1", "PKGBUILD")).toBe(
      "pkgname=pasta\npkgver=0.1.1\npkgrel=1\n",
    );
  });

  it("updates only local workspace packages in Cargo.lock", () => {
    const input = [
      "version = 4",
      "",
      "[[package]]",
      'name = "pasta-app"',
      'version = "0.1.0"',
      'dependencies = ["serde"]',
      "",
      "[[package]]",
      'name = "pasta-core"',
      'version = "0.1.0"',
      "",
      "[[package]]",
      'name = "serde"',
      'version = "0.1.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      "",
    ].join("\n");

    const out = updateCargoLock(input, "0.1.1", ["pasta-app", "pasta-core"]);
    expect(out).toContain('name = "pasta-app"\nversion = "0.1.1"');
    expect(out).toContain('name = "pasta-core"\nversion = "0.1.1"');
    expect(out).toContain('name = "serde"\nversion = "0.1.0"');
  });

  it("discovers all workspace crate names in the real repo", () => {
    const names = discoverWorkspacePackageNames(repoRoot).sort();
    expect(names).toEqual([
      "pasta-app",
      "pasta-clipboard",
      "pasta-core",
      "pasta-crypto",
      "pasta-net",
      "pasta-store",
    ]);
  });

  it("writes all version files and Cargo.lock in a temporary copy and passes check-versions", () => {
    const dir = mkdtempSync(join(tmpdir(), "pasta-bump-test-"));
    try {
      mkdirSync(join(dir, "src-tauri"), { recursive: true });
      mkdirSync(join(dir, "crates/pasta-core"), { recursive: true });
      mkdirSync(join(dir, "packaging/arch"), { recursive: true });
      mkdirSync(join(dir, "packaging/aur/pasta-bin"), { recursive: true });

      writeFileSync(
        join(dir, "Cargo.toml"),
        '[workspace]\nmembers = ["src-tauri", "crates/*"]\n\n[workspace.package]\nversion = "0.1.0"\n',
      );
      writeFileSync(
        join(dir, "src-tauri/Cargo.toml"),
        '[package]\nname = "pasta-app"\nversion.workspace = true\n',
      );
      writeFileSync(
        join(dir, "crates/pasta-core/Cargo.toml"),
        '[package]\nname = "pasta-core"\nversion.workspace = true\n',
      );
      writeFileSync(
        join(dir, "Cargo.lock"),
        '[[package]]\nname = "pasta-app"\nversion = "0.1.0"\n\n[[package]]\nname = "pasta-core"\nversion = "0.1.0"\n',
      );
      writeFileSync(join(dir, "package.json"), '{\n  "version": "0.1.0"\n}\n');
      writeFileSync(join(dir, "src-tauri/tauri.conf.json"), '{\n  "version": "0.1.0"\n}\n');
      writeFileSync(join(dir, "packaging/arch/PKGBUILD"), "pkgname=pasta\npkgver=0.1.0\n");
      writeFileSync(
        join(dir, "packaging/aur/pasta-bin/PKGBUILD"),
        "pkgname=pasta-bin\npkgver=0.1.0\n",
      );

      writeRepoVersions(dir, "0.1.1");

      const check = validateVersions(readRepoVersions(dir), { tag: "v0.1.1" });
      expect(check).toEqual({ ok: true, version: "0.1.1", errors: [] });
      expect(readFileSync(join(dir, "Cargo.lock"), "utf8")).toContain(
        'name = "pasta-app"\nversion = "0.1.1"',
      );
      expect(readFileSync(join(dir, "Cargo.lock"), "utf8")).toContain(
        'name = "pasta-core"\nversion = "0.1.1"',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
