// @vitest-environment node
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildLatestManifest,
  classifyUpdaterArtifact,
  extractSignedVersion,
  parseMinisignPublicKey,
  parseMinisignSignature,
  validateUpdaterSignature,
} from "./generate-latest-json.mjs";

const SIG_COMMENT = "untrusted comment: signature from tauri secret key";

/** Generates a real Ed25519 keypair laid out like a Tauri/minisign key. */
function makeKeys(keyId = randomBytes(8)) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublicKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const payload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPublicKey]);
  const publicKeyFile = `untrusted comment: minisign public key: ${keyId.toString("hex").toUpperCase()}\n${payload.toString("base64")}\n`;
  return {
    privateKey,
    keyId,
    publicKeyFile,
    // The base64-wrapped single-line form used in tauri.conf.json.
    publicKey: Buffer.from(publicKeyFile, "utf8").toString("base64"),
  };
}

function trustedCommentFor(version) {
  return `timestamp:1700000000\tfile:pasta${version ? `\tversion:${version}` : ""}`;
}

/**
 * Signs `bytes` the way `tauri signer sign` does. `alg` "ED" signs the BLAKE2b-512 prehash,
 * `alg` "Ed" signs the raw bytes. Returns the individual parts so tests can corrupt them.
 */
function signParts({ keys, bytes, alg = "ED", version, trusted }) {
  const trustedComment = trusted ?? trustedCommentFor(version);
  const message = alg === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
  const signature = cryptoSign(null, message, keys.privateKey);
  const globalSignature = cryptoSign(
    null,
    Buffer.concat([signature, Buffer.from(trustedComment, "utf8")]),
    keys.privateKey,
  );
  return { alg, keyId: keys.keyId, signature, trustedComment, globalSignature };
}

/** Serialises parts into the base64-wrapped minisign `.sig` Tauri uploads. */
function assemble({ alg, keyId, signature, trustedComment, globalSignature }) {
  const payload = Buffer.concat([Buffer.from(alg, "ascii"), keyId, signature]);
  const text = [
    SIG_COMMENT,
    payload.toString("base64"),
    `trusted comment: ${trustedComment}`,
    globalSignature.toString("base64"),
    "",
  ].join("\n");
  return Buffer.from(text, "utf8").toString("base64");
}

/** Like `assemble`, but appends `padding` after the base64 global signature on line 4. */
function withPaddedGlobalSignature(parts, padding) {
  const text = [
    SIG_COMMENT,
    Buffer.concat([Buffer.from(parts.alg, "ascii"), parts.keyId, parts.signature]).toString(
      "base64",
    ),
    `trusted comment: ${parts.trustedComment}`,
    `${parts.globalSignature.toString("base64")}${padding}`,
    "",
  ].join("\n");
  return Buffer.from(text, "utf8").toString("base64");
}

function signArtifact(options) {
  return assemble(signParts(options));
}

const KEYS = makeKeys();
const ARTIFACT = Buffer.from(
  "pasta artifact bytes \u0000\u0001\u0002 not a real installer",
  "utf8",
);

/** A real signature by the shared key; tests of structure and version binding use this. */
function makeSig({ version, trusted, alg } = {}) {
  return signArtifact({ keys: KEYS, bytes: ARTIFACT, alg, version, trusted });
}

describe("classifyUpdaterArtifact", () => {
  it("maps the macOS app archive to every darwin key", () => {
    expect(classifyUpdaterArtifact("Pasta.app.tar.gz")).toEqual([
      "darwin-aarch64",
      "darwin-x86_64",
      "darwin-aarch64-app",
      "darwin-x86_64-app",
    ]);
  });

  it("maps Windows installers to the nsis keys", () => {
    const expected = ["windows-x86_64", "windows-x86_64-nsis"];
    expect(classifyUpdaterArtifact("Pasta_0.1.0_x64-setup.exe")).toEqual(expected);
    expect(classifyUpdaterArtifact("Pasta_0.1.0_x64-setup.nsis.zip")).toEqual(expected);
  });

  it("maps the AppImage only to linux-x86_64-appimage", () => {
    expect(classifyUpdaterArtifact("Pasta_0.1.0_amd64.AppImage")).toEqual([
      "linux-x86_64-appimage",
    ]);
    expect(classifyUpdaterArtifact("Pasta_0.1.0_amd64.AppImage.tar.gz")).toEqual([
      "linux-x86_64-appimage",
    ]);
  });

  it("never registers a bare linux-x86_64 key", () => {
    for (const name of ["a.AppImage", "a.AppImage.tar.gz", "a.deb", "a.rpm", "a.tar.gz"]) {
      expect(classifyUpdaterArtifact(name)).not.toContain("linux-x86_64");
    }
  });

  it("returns nothing for .deb, .dmg and unrelated files", () => {
    for (const name of [
      "Pasta_0.1.0_amd64.deb",
      "Pasta_0.1.0_aarch64.dmg",
      "Pasta-0.1.0.pkg.tar.zst",
      "Pasta_0.1.0_x64_en-US.msi",
      "latest.json",
      "SHA256SUMS",
      "Pasta.app.tar.gz.sig",
    ]) {
      expect(classifyUpdaterArtifact(name)).toEqual([]);
    }
  });
});

describe("parseMinisignPublicKey", () => {
  it("parses the base64-wrapped single-line form", () => {
    const keys = makeKeys();
    const parsed = parseMinisignPublicKey(keys.publicKey);
    expect(parsed.keyId.equals(keys.keyId)).toBe(true);
    expect(parsed.keyObject.type).toBe("public");
    expect(parsed.keyObject.asymmetricKeyType).toBe("ed25519");
  });

  it("parses a raw two-line .pub file and tolerates surrounding whitespace", () => {
    const keys = makeKeys();
    expect(parseMinisignPublicKey(keys.publicKeyFile).keyId.equals(keys.keyId)).toBe(true);
    expect(parseMinisignPublicKey(`\uFEFF${keys.publicKeyFile}`).keyId.equals(keys.keyId)).toBe(
      true,
    );
    expect(parseMinisignPublicKey(`\n\n${keys.publicKeyFile}`).keyId.equals(keys.keyId)).toBe(true);
    expect(parseMinisignPublicKey(`\n  ${keys.publicKey}  \n`).keyId.equals(keys.keyId)).toBe(true);
  });

  it("rejects trailing spaces or tabs on a raw .pub payload line", () => {
    const keys = makeKeys();
    const padded = keys.publicKeyFile.replace(/\n$/, " \t\n");
    expect(() => parseMinisignPublicKey(padded)).toThrow(
      "Invalid base64 encoding for public key payload",
    );
  });

  it("rejects an empty key", () => {
    expect(() => parseMinisignPublicKey("  \n")).toThrow("Empty minisign public key");
  });

  it("rejects invalid or non-canonical base64", () => {
    expect(() => parseMinisignPublicKey("not base64!!")).toThrow(/Invalid base64 encoding/);
    expect(() => parseMinisignPublicKey("QR==")).toThrow(/Invalid base64 encoding/);
    const badPayload = "untrusted comment: minisign public key: AB\n!!!notbase64!!!\n";
    expect(() => parseMinisignPublicKey(badPayload)).toThrow(
      "Invalid base64 encoding for public key payload",
    );
  });

  it("rejects a key with the wrong shape, length or algorithm", () => {
    const keys = makeKeys();
    const payload = keys.publicKeyFile.split("\n")[1];
    const raw = Buffer.from(payload, "base64");
    const bad = [
      "untrusted comment: only a comment",
      `not a comment\n${payload}`,
      `untrusted comment: x\n${raw.subarray(0, 41).toString("base64")}`,
      `untrusted comment: x\n${Buffer.concat([Buffer.from("XX"), raw.subarray(2)]).toString("base64")}`,
    ];
    for (const text of bad) {
      expect(() => parseMinisignPublicKey(text)).toThrow(/Invalid|Unsupported/);
    }
  });
});

describe("parseMinisignSignature", () => {
  it.each(["ED", "Ed"])("parses a %s signature", (alg) => {
    const parts = signParts({ keys: KEYS, bytes: ARTIFACT, alg, version: "1.2.3" });
    const parsed = parseMinisignSignature(assemble(parts), "a.exe");
    expect(parsed.alg).toBe(alg);
    expect(parsed.keyId.equals(KEYS.keyId)).toBe(true);
    expect(parsed.signatureBytes.equals(parts.signature)).toBe(true);
    expect(parsed.globalSig.equals(parts.globalSignature)).toBe(true);
    expect(parsed.trustedComment).toBe(parts.trustedComment);
  });

  it("returns the trimmed raw signature", () => {
    const sig = makeSig({ version: "1.2.3" });
    expect(parseMinisignSignature(`  ${sig}\n`).raw).toBe(sig);
  });

  it("rejects an empty signature", () => {
    expect(() => parseMinisignSignature("  \n", "a.exe")).toThrow("Empty signature for a.exe");
  });

  it("rejects invalid base64", () => {
    expect(() => parseMinisignSignature("not base64!!", "a.exe")).toThrow(
      "Invalid base64 encoding for signature for a.exe",
    );
    expect(() => parseMinisignSignature("abc", "a.exe")).toThrow(/Invalid base64 encoding/);
  });

  it("rejects invalid base64 inside the signature or global signature lines", () => {
    const wrap = (lines) => Buffer.from(lines.join("\n"), "utf8").toString("base64");
    const good = Buffer.concat([Buffer.from("Ed"), Buffer.alloc(72, 1)]).toString("base64");
    expect(() =>
      parseMinisignSignature(wrap([SIG_COMMENT, "!!!!", "trusted comment: t", good])),
    ).toThrow("Invalid base64 encoding for signature payload");
    expect(() =>
      parseMinisignSignature(wrap([SIG_COMMENT, good, "trusted comment: t", "!!!!"])),
    ).toThrow("Invalid base64 encoding for global signature");
  });

  it("rejects a payload that is not minisign shaped", () => {
    const bad = [
      "just some text",
      "untrusted comment: x\nkey\nnot trusted\nsig\n",
      "untrusted comment: x\nkey\ntrusted comment: y\n\n",
      "untrusted comment: x\nkey\ntrusted comment: y\nsig\nextra\n",
    ].map((text) => Buffer.from(text, "utf8").toString("base64"));
    for (const sig of bad) {
      expect(() => parseMinisignSignature(sig, "a")).toThrow(
        "Invalid minisign signature format for a",
      );
    }
  });

  it("rejects a signature payload of the wrong binary length", () => {
    const parts = signParts({ keys: KEYS, bytes: ARTIFACT, version: "1.2.3" });
    for (const signature of [
      parts.signature.subarray(0, 63),
      Buffer.concat([parts.signature, Buffer.from([0])]),
    ]) {
      expect(() => parseMinisignSignature(assemble({ ...parts, signature }), "a")).toThrow(
        "Invalid minisign signature payload for a",
      );
    }
  });

  it("rejects an unknown signature algorithm", () => {
    const parts = signParts({ keys: KEYS, bytes: ARTIFACT, version: "1.2.3" });
    expect(() => parseMinisignSignature(assemble({ ...parts, alg: "XX" }), "a")).toThrow(
      "Invalid minisign signature payload for a",
    );
  });

  it("rejects a global signature of the wrong binary length", () => {
    const parts = signParts({ keys: KEYS, bytes: ARTIFACT, version: "1.2.3" });
    for (const globalSignature of [
      parts.globalSignature.subarray(0, 63),
      Buffer.concat([parts.globalSignature, Buffer.from([0])]),
    ]) {
      expect(() => parseMinisignSignature(assemble({ ...parts, globalSignature }), "a")).toThrow(
        "Invalid minisign global signature for a",
      );
    }
  });
});

describe("extractSignedVersion", () => {
  it("extracts a tab-delimited version field", () => {
    expect(extractSignedVersion("timestamp:1\tfile:app\tversion:0.1.0")).toBe("0.1.0");
    expect(extractSignedVersion("version:0.1.0")).toBe("0.1.0");
  });

  it("returns null when there is no version field or it is empty", () => {
    expect(extractSignedVersion("timestamp:1\tfile:app")).toBeNull();
    expect(extractSignedVersion("timestamp:1\tversion:")).toBeNull();
  });

  it("ignores a version: embedded inside another field", () => {
    expect(extractSignedVersion("timestamp:1\tfile:app version:0.1.0\tother:x")).toBeNull();
    expect(extractSignedVersion("file:app-version:0.1.0")).toBeNull();
    expect(extractSignedVersion("file:preversion:1.2.3")).toBeNull();
  });

  it("rejects duplicate version fields", () => {
    expect(() => extractSignedVersion("version:1.0.0\tfile:app\tversion:1.0.0")).toThrow(
      "Trusted comment contains duplicate version fields",
    );
    expect(() => extractSignedVersion("version:1.0.0\tversion:2.0.0")).toThrow(/duplicate version/);
  });
});

describe("validateUpdaterSignature", () => {
  it("accepts a valid signature that binds the expected version", () => {
    const sig = makeSig({ version: "1.2.3" });
    expect(validateUpdaterSignature(sig, { expectedVersion: "1.2.3", filename: "a" })).toBe(sig);
  });

  it("returns the trimmed signature", () => {
    const sig = makeSig({ version: "1.2.3" });
    expect(validateUpdaterSignature(`  ${sig}\n`, { expectedVersion: "1.2.3" })).toBe(sig);
  });

  it("trims leading and trailing file newlines (LF and CRLF) cleanly", () => {
    const sig = makeSig({ version: "1.2.3" });
    for (const wrapped of [`${sig}\n`, `${sig}\r\n`, `\n${sig}\n\n`, `\r\n${sig}\r\n`]) {
      expect(validateUpdaterSignature(wrapped, { expectedVersion: "1.2.3" })).toBe(sig);
    }
  });

  it("rejects a valid signature with whitespace embedded in the base64", () => {
    const sig = makeSig({ version: "1.2.3" });
    const mid = Math.floor(sig.length / 2);
    for (const ws of ["\n", "\r\n", " ", "\t"]) {
      const broken = `${sig.slice(0, mid)}${ws}${sig.slice(mid)}`;
      expect(() =>
        validateUpdaterSignature(broken, { expectedVersion: "1.2.3", filename: "a.exe" }),
      ).toThrow("Invalid base64 encoding for signature for a.exe");
    }
  });

  it("rejects a valid signature whose global-signature line has trailing spaces or tabs", () => {
    const parts = signParts({ keys: KEYS, bytes: ARTIFACT, version: "1.2.3" });
    const padded = withPaddedGlobalSignature(parts, " \t");
    expect(() =>
      validateUpdaterSignature(padded, { expectedVersion: "1.2.3", filename: "a.exe" }),
    ).toThrow(/a\.exe/);
    expect(() =>
      validateUpdaterSignature(padded, {
        expectedVersion: "1.2.3",
        filename: "a.exe",
        publicKey: KEYS.publicKey,
        artifactBytes: ARTIFACT,
      }),
    ).toThrow(/a\.exe/);
  });

  it("does not require a version when none is expected", () => {
    const sig = makeSig();
    expect(validateUpdaterSignature(sig)).toBe(sig);
    expect(validateUpdaterSignature(sig, {})).toBe(sig);
  });

  it("rejects an empty signature", () => {
    expect(() => validateUpdaterSignature("  \n", { filename: "a.exe" })).toThrow(
      "Empty signature for a.exe",
    );
  });

  it("rejects invalid base64", () => {
    expect(() => validateUpdaterSignature("not base64!!", { filename: "a.exe" })).toThrow(
      "Invalid base64 encoding for signature for a.exe",
    );
  });

  it("rejects a payload that is not minisign shaped", () => {
    const sig = Buffer.from("just some text", "utf8").toString("base64");
    expect(() => validateUpdaterSignature(sig, { filename: "a" })).toThrow(
      "Invalid minisign signature format for a",
    );
  });

  it("rejects a signature with no signed version when one is required", () => {
    expect(() =>
      validateUpdaterSignature(makeSig(), { expectedVersion: "1.2.3", filename: "a.exe" }),
    ).toThrow(/missing a signed version.*requireSignedVersion/);
  });

  it("rejects a signature signed for a different version", () => {
    expect(() =>
      validateUpdaterSignature(makeSig({ version: "1.2.2" }), {
        expectedVersion: "1.2.3",
        filename: "a.exe",
      }),
    ).toThrow("Signature for a.exe was signed for version 1.2.2, expected 1.2.3");
  });

  it("does not accept a version: embedded in another field of the trusted comment", () => {
    for (const trusted of [
      "timestamp:1\tfile:app version:0.1.0\tother:x",
      "timestamp:1\tfile:app-version:0.1.0",
      "file:preversion:0.1.0",
    ]) {
      const sig = makeSig({ trusted });
      expect(() => validateUpdaterSignature(sig, { expectedVersion: "0.1.0" })).toThrow(
        /missing a signed version/,
      );
    }
  });

  it("rejects duplicate version fields even when one matches", () => {
    const sig = makeSig({ trusted: "timestamp:1\tversion:0.1.0\tfile:app\tversion:0.1.0" });
    expect(() => validateUpdaterSignature(sig, { expectedVersion: "0.1.0" })).toThrow(
      "Trusted comment contains duplicate version fields",
    );
  });

  describe("cryptographic verification", () => {
    it.each(["ED", "Ed"])("verifies a real %s signature over the artifact bytes", (alg) => {
      const sig = makeSig({ alg, version: "1.2.3" });
      const options = { expectedVersion: "1.2.3", artifactBytes: ARTIFACT, filename: "a" };
      expect(validateUpdaterSignature(sig, { ...options, publicKey: KEYS.publicKey })).toBe(sig);
      // A pre-parsed key and the raw .pub file form work as well.
      expect(
        validateUpdaterSignature(sig, {
          ...options,
          publicKey: parseMinisignPublicKey(KEYS.publicKey),
        }),
      ).toBe(sig);
      expect(validateUpdaterSignature(sig, { ...options, publicKey: KEYS.publicKeyFile })).toBe(
        sig,
      );
    });

    it("verifies without a version when none is expected", () => {
      const sig = makeSig();
      expect(
        validateUpdaterSignature(sig, { publicKey: KEYS.publicKey, artifactBytes: ARTIFACT }),
      ).toBe(sig);
    });

    it.each(["ED", "Ed"])("rejects tampered artifact bytes (%s)", (alg) => {
      const sig = makeSig({ alg, version: "1.2.3" });
      const tampered = Buffer.from(ARTIFACT);
      tampered[0] ^= 0xff;
      expect(() =>
        validateUpdaterSignature(sig, {
          publicKey: KEYS.publicKey,
          artifactBytes: tampered,
          filename: "a.exe",
        }),
      ).toThrow("Detached signature verification failed for a.exe");
    });

    it("rejects a signature whose algorithm label was swapped", () => {
      const parts = signParts({ keys: KEYS, bytes: ARTIFACT, alg: "Ed", version: "1.2.3" });
      const sig = assemble({ ...parts, alg: "ED" });
      expect(() =>
        validateUpdaterSignature(sig, { publicKey: KEYS.publicKey, artifactBytes: ARTIFACT }),
      ).toThrow(/Detached signature verification failed/);
    });

    it("rejects a tampered signature payload", () => {
      const parts = signParts({ keys: KEYS, bytes: ARTIFACT, version: "1.2.3" });
      const signature = Buffer.from(parts.signature);
      signature[10] ^= 0x01;
      const sig = assemble({ ...parts, signature });
      expect(() =>
        validateUpdaterSignature(sig, { publicKey: KEYS.publicKey, artifactBytes: ARTIFACT }),
      ).toThrow(/Detached signature verification failed/);
    });

    it("rejects a tampered trusted comment (global signature failure)", () => {
      const parts = signParts({ keys: KEYS, bytes: ARTIFACT, version: "1.2.3" });
      const sig = assemble({
        ...parts,
        trustedComment: parts.trustedComment.replace("1700000000", "1700000001"),
      });
      // The artifact signature is still valid, only the trusted comment binding is broken.
      expect(() =>
        validateUpdaterSignature(sig, {
          expectedVersion: "1.2.3",
          publicKey: KEYS.publicKey,
          artifactBytes: ARTIFACT,
          filename: "a.exe",
        }),
      ).toThrow("Trusted-comment global signature verification failed for a.exe");
    });

    it("rejects a trusted comment that was rewritten to claim another version", () => {
      const parts = signParts({ keys: KEYS, bytes: ARTIFACT, version: "1.2.2" });
      const sig = assemble({ ...parts, trustedComment: trustedCommentFor("1.2.3") });
      expect(() =>
        validateUpdaterSignature(sig, {
          expectedVersion: "1.2.3",
          publicKey: KEYS.publicKey,
          artifactBytes: ARTIFACT,
        }),
      ).toThrow(/Trusted-comment global signature verification failed/);
    });

    it("rejects a mismatched key ID", () => {
      const other = makeKeys();
      expect(() =>
        validateUpdaterSignature(makeSig({ version: "1.2.3" }), {
          publicKey: other.publicKey,
          artifactBytes: ARTIFACT,
          filename: "a.exe",
        }),
      ).toThrow("Signature key ID for a.exe does not match configured public key");
    });

    it("rejects a signature from a different key that claims the same key ID", () => {
      const impostor = makeKeys(KEYS.keyId);
      expect(() =>
        validateUpdaterSignature(makeSig({ version: "1.2.3" }), {
          publicKey: impostor.publicKey,
          artifactBytes: ARTIFACT,
          filename: "a.exe",
        }),
      ).toThrow("Detached signature verification failed for a.exe");
    });

    it("requires both a public key and artifact bytes", () => {
      const sig = makeSig({ version: "1.2.3" });
      expect(() => validateUpdaterSignature(sig, { publicKey: KEYS.publicKey })).toThrow(
        /Both publicKey and artifactBytes are required/,
      );
      expect(() => validateUpdaterSignature(sig, { artifactBytes: ARTIFACT })).toThrow(
        /Both publicKey and artifactBytes are required/,
      );
    });

    it("rejects an invalid public key", () => {
      expect(() =>
        validateUpdaterSignature(makeSig(), { publicKey: "not base64!!", artifactBytes: ARTIFACT }),
      ).toThrow(/Invalid base64 encoding/);
    });
  });
});

describe("buildLatestManifest", () => {
  const version = "1.2.3";
  const tag = "v1.2.3";
  const repo = "example/pasta";
  const pubDate = "2026-01-02T03:04:05.000Z";
  const sig = makeSig({ version });
  const fullArtifacts = [
    { filename: "Pasta.app.tar.gz", signature: sig },
    { filename: "Pasta_1.2.3_x64-setup.exe", signature: sig },
    { filename: "Pasta_1.2.3_amd64.AppImage", signature: sig },
  ];

  it("builds a full multi-OS manifest", () => {
    const manifest = buildLatestManifest({
      version,
      tag,
      repo,
      notes: "  ### Features\n\n- x\n\n",
      pubDate,
      artifacts: fullArtifacts,
    });
    expect(manifest.version).toBe(version);
    expect(manifest.notes).toBe("### Features\n\n- x");
    expect(manifest.pub_date).toBe(pubDate);
    expect(Object.keys(manifest.platforms).sort()).toEqual([
      "darwin-aarch64",
      "darwin-aarch64-app",
      "darwin-x86_64",
      "darwin-x86_64-app",
      "linux-x86_64-appimage",
      "windows-x86_64",
      "windows-x86_64-nsis",
    ]);
    const base = "https://github.com/example/pasta/releases/download/v1.2.3";
    expect(manifest.platforms["darwin-aarch64"]).toEqual({
      signature: sig,
      url: `${base}/Pasta.app.tar.gz`,
    });
    expect(manifest.platforms["windows-x86_64-nsis"].url).toBe(`${base}/Pasta_1.2.3_x64-setup.exe`);
    expect(manifest.platforms["linux-x86_64-appimage"].url).toBe(
      `${base}/Pasta_1.2.3_amd64.AppImage`,
    );
  });

  it("trims a trailing file newline from artifact signatures", () => {
    const manifest = buildLatestManifest({
      version,
      tag,
      repo,
      pubDate,
      artifacts: [{ filename: "Pasta_1.2.3_amd64.AppImage", signature: `${sig}\r\n` }],
    });
    expect(manifest.platforms["linux-x86_64-appimage"].signature).toBe(sig);
  });

  it("rejects an artifact signature with whitespace embedded in the base64", () => {
    const mid = Math.floor(sig.length / 2);
    for (const ws of ["\n", "\r\n", " "]) {
      expect(() =>
        buildLatestManifest({
          version,
          tag,
          repo,
          pubDate,
          artifacts: [
            {
              filename: "Pasta_1.2.3_amd64.AppImage",
              signature: `${sig.slice(0, mid)}${ws}${sig.slice(mid)}`,
            },
          ],
        }),
      ).toThrow(/Invalid base64 encoding for signature/);
    }
  });

  it("rejects an artifact signature whose global-signature line has trailing spaces or tabs", () => {
    const padded = withPaddedGlobalSignature(
      signParts({ keys: KEYS, bytes: ARTIFACT, version }),
      " \t",
    );
    expect(() =>
      buildLatestManifest({
        version,
        tag,
        repo,
        pubDate,
        artifacts: [{ filename: "Pasta_1.2.3_amd64.AppImage", signature: padded }],
      }),
    ).toThrow(/Pasta_1\.2\.3_amd64\.AppImage/);
  });

  it("has no plain linux-x86_64 platform", () => {
    const manifest = buildLatestManifest({ version, tag, repo, pubDate, artifacts: fullArtifacts });
    expect(manifest.platforms).not.toHaveProperty("linux-x86_64");
  });

  it("ignores unsigned-type artifacts like .deb and .dmg", () => {
    const manifest = buildLatestManifest({
      version,
      tag,
      repo,
      pubDate,
      artifacts: [
        ...fullArtifacts,
        { filename: "Pasta_1.2.3_amd64.deb", signature: "garbage!!" },
        { filename: "Pasta_1.2.3_aarch64.dmg", signature: "garbage!!" },
      ],
    });
    expect(Object.keys(manifest.platforms)).toHaveLength(7);
  });

  it("URL-encodes the filename and the tag", () => {
    const manifest = buildLatestManifest({
      version,
      tag: "v1.2.3+build 1",
      repo,
      pubDate,
      artifacts: [{ filename: "Pasta Clip #1.AppImage", signature: sig }],
    });
    expect(manifest.platforms["linux-x86_64-appimage"].url).toBe(
      "https://github.com/example/pasta/releases/download/v1.2.3%2Bbuild%201/Pasta%20Clip%20%231.AppImage",
    );
  });

  it("defaults notes to an empty string", () => {
    const manifest = buildLatestManifest({
      version,
      tag,
      repo,
      pubDate,
      artifacts: [fullArtifacts[2]],
    });
    expect(manifest.notes).toBe("");
    expect(manifest.pub_date).toBe(pubDate);
  });

  it("requires an explicit pubDate instead of reading the clock", () => {
    expect(() =>
      buildLatestManifest({ version, tag, repo, artifacts: [fullArtifacts[2]] }),
    ).toThrow("pubDate is required for deterministic manifest generation");
    expect(() =>
      buildLatestManifest({ version, tag, repo, pubDate: "", artifacts: [fullArtifacts[2]] }),
    ).toThrow(/pubDate is required/);
  });

  it("rejects two artifacts for the same platform", () => {
    expect(() =>
      buildLatestManifest({
        version,
        tag,
        repo,
        pubDate,
        artifacts: [
          { filename: "Pasta_1.2.3_x64-setup.exe", signature: sig },
          { filename: "Pasta_1.2.3_x64-setup.nsis.zip", signature: sig },
        ],
      }),
    ).toThrow(/Duplicate updater artifact for target "windows-x86_64"/);
  });

  it("rejects an empty artifact list", () => {
    expect(() => buildLatestManifest({ version, tag, repo, pubDate, artifacts: [] })).toThrow(
      "No signed updater artifacts found",
    );
  });

  it("rejects a list with only non-updater artifacts", () => {
    expect(() =>
      buildLatestManifest({
        version,
        tag,
        repo,
        pubDate,
        artifacts: [{ filename: "Pasta.deb", signature: sig }],
      }),
    ).toThrow("No signed updater artifacts found");
  });

  it("requires version, tag and repo", () => {
    for (const missing of ["version", "tag", "repo"]) {
      const args = { version, tag, repo, pubDate, artifacts: fullArtifacts, [missing]: undefined };
      expect(() => buildLatestManifest(args)).toThrow("version, tag, and repo are required");
    }
  });

  it("rejects a signature signed for another version", () => {
    expect(() =>
      buildLatestManifest({
        version,
        tag,
        repo,
        pubDate,
        artifacts: [{ filename: "a.AppImage", signature: makeSig({ version: "9.9.9" }) }],
      }),
    ).toThrow(/signed for version 9\.9\.9, expected 1\.2\.3/);
  });

  it("rejects a version: embedded in another trusted-comment field", () => {
    for (const trusted of [
      "timestamp:1\tfile:app version:1.2.3\tother:x",
      "timestamp:1\tfile:app-version:1.2.3",
    ]) {
      expect(() =>
        buildLatestManifest({
          version,
          tag,
          repo,
          pubDate,
          artifacts: [{ filename: "a.AppImage", signature: makeSig({ trusted }) }],
        }),
      ).toThrow(/missing a signed version/);
    }
  });

  it("accepts unversioned signatures only when requireSignedVersion is off", () => {
    const artifacts = [{ filename: "a.AppImage", signature: makeSig() }];
    expect(() => buildLatestManifest({ version, tag, repo, pubDate, artifacts })).toThrow(
      /missing a signed version/,
    );
    const manifest = buildLatestManifest({
      version,
      tag,
      repo,
      pubDate,
      artifacts,
      requireSignedVersion: false,
    });
    expect(Object.keys(manifest.platforms)).toEqual(["linux-x86_64-appimage"]);
  });

  describe("with a public key", () => {
    const bytesFor = (name) => Buffer.from(`artifact bytes for ${name}`, "utf8");
    const signed = (filename, alg) => ({
      filename,
      bytes: bytesFor(filename),
      signature: signArtifact({ keys: KEYS, bytes: bytesFor(filename), alg, version }),
    });
    const verified = [
      signed("Pasta.app.tar.gz", "ED"),
      signed("Pasta_1.2.3_x64-setup.exe", "Ed"),
      signed("Pasta_1.2.3_amd64.AppImage", "ED"),
    ];

    it("cryptographically verifies ED and Ed signatures over the artifact bytes", () => {
      const manifest = buildLatestManifest({
        version,
        tag,
        repo,
        notes: "notes",
        pubDate,
        artifacts: verified,
        publicKey: KEYS.publicKey,
      });
      expect(manifest.pub_date).toBe(pubDate);
      expect(manifest.platforms["darwin-aarch64"].signature).toBe(verified[0].signature);
      expect(manifest.platforms["windows-x86_64"].signature).toBe(verified[1].signature);
      expect(manifest.platforms["linux-x86_64-appimage"].signature).toBe(verified[2].signature);
    });

    it("rejects tampered artifact bytes", () => {
      const tampered = verified.map((artifact) => ({ ...artifact }));
      tampered[1].bytes = Buffer.from("not the signed bytes");
      expect(() =>
        buildLatestManifest({
          version,
          tag,
          repo,
          pubDate,
          artifacts: tampered,
          publicKey: KEYS.publicKey,
        }),
      ).toThrow("Detached signature verification failed for Pasta_1.2.3_x64-setup.exe");
    });

    it("rejects an artifact signed by a different key", () => {
      expect(() =>
        buildLatestManifest({
          version,
          tag,
          repo,
          pubDate,
          artifacts: verified,
          publicKey: makeKeys().publicKey,
        }),
      ).toThrow(/does not match configured public key/);
    });

    it("rejects a tampered trusted comment", () => {
      const parts = signParts({
        keys: KEYS,
        bytes: bytesFor("a.AppImage"),
        version,
        trusted: `${trustedCommentFor(version)}\tnote:signed`,
      });
      const signature = assemble({ ...parts, trustedComment: trustedCommentFor(version) });
      expect(() =>
        buildLatestManifest({
          version,
          tag,
          repo,
          pubDate,
          artifacts: [{ filename: "a.AppImage", bytes: bytesFor("a.AppImage"), signature }],
          publicKey: KEYS.publicKey,
        }),
      ).toThrow(/Trusted-comment global signature verification failed for a\.AppImage/);
    });

    it("rejects an invalid configured public key", () => {
      expect(() =>
        buildLatestManifest({
          version,
          tag,
          repo,
          pubDate,
          artifacts: verified,
          publicKey: "not base64!!",
        }),
      ).toThrow(/Invalid base64 encoding/);
    });

    it("produces byte-identical output for identical inputs and pubDate", () => {
      const build = () =>
        JSON.stringify(
          buildLatestManifest({
            version,
            tag,
            repo,
            notes: "notes",
            pubDate,
            artifacts: verified,
            publicKey: KEYS.publicKey,
          }),
          null,
          2,
        );
      expect(build()).toBe(build());
      const other = JSON.stringify(
        buildLatestManifest({
          version,
          tag,
          repo,
          notes: "notes",
          pubDate: "2026-02-03T04:05:06.000Z",
          artifacts: verified,
          publicKey: KEYS.publicKey,
        }),
        null,
        2,
      );
      expect(other).not.toBe(build());
    });
  });
});
