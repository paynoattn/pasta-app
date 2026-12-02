#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function extractCargoWorkspaceVersion(toml) {
  const sectionMatch = toml.match(/\[workspace\.package\]([\s\S]*?)(?:\n\[|$)/);
  if (!sectionMatch) {
    throw new Error("Could not find [workspace.package] in Cargo.toml");
  }
  const versionMatch = sectionMatch[1].match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!versionMatch) {
    throw new Error("Could not find version under [workspace.package] in Cargo.toml");
  }
  return versionMatch[1];
}

export function extractPkgbuildVersion(pkgbuild, label) {
  const match = pkgbuild.match(/^\s*pkgver=([^\s#]+)/m);
  if (!match) {
    throw new Error(`Could not find pkgver in ${label}`);
  }
  return match[1].replace(/^['"]|['"]$/g, "");
}

export function readRepoVersions(rootDir) {
  const cargoToml = readFileSync(resolve(rootDir, "Cargo.toml"), "utf8");
  const packageJson = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
  const tauriConf = JSON.parse(readFileSync(resolve(rootDir, "src-tauri/tauri.conf.json"), "utf8"));
  const archPkg = readFileSync(resolve(rootDir, "packaging/arch/PKGBUILD"), "utf8");
  const aurPkg = readFileSync(resolve(rootDir, "packaging/aur/pasta-bin/PKGBUILD"), "utf8");

  return {
    "Cargo.toml": extractCargoWorkspaceVersion(cargoToml),
    "package.json": packageJson.version,
    "src-tauri/tauri.conf.json": tauriConf.version,
    "packaging/arch/PKGBUILD": extractPkgbuildVersion(archPkg, "packaging/arch/PKGBUILD"),
    "packaging/aur/pasta-bin/PKGBUILD": extractPkgbuildVersion(
      aurPkg,
      "packaging/aur/pasta-bin/PKGBUILD",
    ),
  };
}

export function validateVersions(versions, { tag } = {}) {
  const errors = [];
  const entries = Object.entries(versions);
  for (const [file, version] of entries) {
    if (typeof version !== "string" || !SEMVER_RE.test(version)) {
      errors.push(`${file} has invalid semver version: ${String(version)}`);
    }
  }

  const unique = new Set(entries.map(([, version]) => version));
  if (unique.size !== 1) {
    const summary = entries.map(([file, version]) => `  ${file}: ${version}`).join("\n");
    errors.push(`Version mismatch across files:\n${summary}`);
  }

  const resolvedVersion = entries[0]?.[1];
  if (tag !== undefined) {
    if (!tag.startsWith("v")) {
      errors.push(`Release tag must start with "v", got "${tag}"`);
    } else {
      const tagVersion = tag.slice(1);
      if (!SEMVER_RE.test(tagVersion)) {
        errors.push(`Release tag "${tag}" does not contain a valid semver version`);
      } else if (resolvedVersion && tagVersion !== resolvedVersion) {
        errors.push(`Release tag "${tag}" does not match repo version "${resolvedVersion}"`);
      }
    }
  }

  return { ok: errors.length === 0, version: resolvedVersion, errors };
}

function parseArgs(argv) {
  let tag;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--tag") {
      tag = argv[i + 1];
      if (!tag) {
        throw new Error("--tag requires a value");
      }
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return { tag };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { tag } = parseArgs(process.argv.slice(2));
    const rootDir = resolve(fileURLToPath(import.meta.url), "../..");
    const versions = readRepoVersions(rootDir);
    const result = validateVersions(versions, { tag });
    if (!result.ok) {
      for (const error of result.errors) {
        console.error(error);
      }
      process.exit(1);
    }
    console.log(result.version);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
