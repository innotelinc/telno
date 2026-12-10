#!/usr/bin/env node
// ios-signing.mjs — mint the App Store signing material this repository has been
// shipping without, once, from the App Store Connect API key CI already holds.
//
// Why this exists
// ---------------
// The archive is built unsigned and the export has been signing with automatic
// style. Automatic export signs from the entitlements it finds in the archive;
// an unsigned archive has none, so build 26 shipped with no `aps-environment`,
// PushKit never issued the phone a token, and the console waited for one
// forever. Ad hoc is not a way out — Xcode refuses it for a device SDK.
//
// Manual export needs two things that cannot be downloaded from Apple: a
// distribution certificate with its private key, and an App Store profile that
// names that certificate. This creates both in one run and writes them where CI
// can store them as secrets: `dist.p12`, `profile.mobileprovision`, and the
// profile's name. The key never leaves the machine that runs this.
//
// Usage (on a macOS runner — it shells out to openssl):
//   KEY_ID=… ISSUER_ID=… TEAM_ID=… APP_BUNDLE_ID=us.innotel.scif \
//   KEY_PATH=/path/AuthKey.p8 OUT_DIR=./signing node scripts/ios-signing.mjs
//
// Output: OUT_DIR/dist.p12, OUT_DIR/dist.p12.password, OUT_DIR/profile.mobileprovision,
//         OUT_DIR/profile.name

import { execFileSync } from "node:child_process";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const API = "https://api.appstoreconnect.apple.com";
const KEY_ID = process.env.KEY_ID || "";
const ISSUER_ID = process.env.ISSUER_ID || "";
const KEY_PATH = process.env.KEY_PATH || "";
const TEAM_ID = process.env.TEAM_ID || "";
const BUNDLE_ID = process.env.APP_BUNDLE_ID || "";
const OUT_DIR = process.env.OUT_DIR || "signing";
const PROFILE_NAME = process.env.PROFILE_NAME || "Telno SCIF App Store CI";

for (const [name, value] of Object.entries({ KEY_ID, ISSUER_ID, KEY_PATH, TEAM_ID, BUNDLE_ID })) {
  if (!value) {
    console.error(`${name} is required`);
    process.exit(2);
  }
}

function token() {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = [
    encode({ alg: "ES256", kid: KEY_ID, typ: "JWT" }),
    encode({ iss: ISSUER_ID, iat: now, exp: now + 900, aud: "appstoreconnect-v1" }),
  ].join(".");
  const key = createPrivateKey(readFileSync(KEY_PATH));
  const signature = sign("sha256", Buffer.from(unsigned), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${unsigned}.${signature.toString("base64url")}`;
}

let bearer = token();

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    const detail = (body.errors || [])
      .map((e) => `${e.title}: ${e.detail}`)
      .join("; ");
    throw new Error(`${options.method || "GET"} ${path} → ${response.status} ${detail || text}`);
  }
  return body;
}

function openssl(args) {
  execFileSync("openssl", args, { stdio: ["ignore", "pipe", "pipe"] });
}

function opensslOut(args) {
  return execFileSync("openssl", args, { encoding: "utf8" });
}

async function findBundleId() {
  const result = await api(
    `/v1/bundleIds?filter[identifier]=${encodeURIComponent(BUNDLE_ID)}&limit=1`
  );
  const record = (result.data || [])[0];
  if (!record) throw new Error(`no App ID in App Store Connect for ${BUNDLE_ID}`);
  return record.id;
}

async function createCertificate(csrPath) {
  const csr = readFileSync(csrPath, "utf8");
  const result = await api("/v1/certificates", {
    method: "POST",
    body: JSON.stringify({
      data: {
        type: "certificates",
        // `IOS_DISTRIBUTION` is what this API still calls an Apple Distribution
        // certificate; `DISTRIBUTION_MANAGED` is rejected as not a valid type.
        attributes: { certificateType: "IOS_DISTRIBUTION", csrContent: csr },
      },
    }),
  });
  return {
    id: result.data.id,
    content: result.data.attributes.certificateContent,
  };
}

async function revokeOrphans() {
  // A certificate whose private key died with its runner is useless, and Apple
  // will not issue another while it is "current": "You already have a current
  // iOS Distribution certificate or a pending certificate request." Only the
  // ones this script names are touched — anything Xcode or a person created is
  // left alone, and the run still fails loudly if one of those is in the way.
  const listing = await api(
    `/v1/certificates?filter[certificateType]=IOS_DISTRIBUTION&limit=50` +
      `&fields[certificates]=displayName,expirationDate,serialNumber`
  );
  const ours = (listing.data || []).filter((c) =>
    String(c.attributes?.displayName || "").includes(PROFILE_NAME)
  );
  if (ours.length === 0) {
    console.log("no certificate matches this script's name; the account has:");
    for (const record of listing.data || []) {
      const a = record.attributes || {};
      console.log(
        `  ${record.id}  ${a.displayName || "?"}  serial=${a.serialNumber || "?"}  expires=${a.expirationDate || "?"}`
      );
    }
  }
  for (const record of ours) {
    await api(`/v1/certificates/${record.id}`, { method: "DELETE" });
    console.log(`revoked ${record.id} (${record.attributes.displayName})`);
  }
  return ours.length;
}

async function revokeById(certificateId) {
  // Apple allows one current distribution certificate per team, and a
  // certificate made by an export attempt on an ephemeral runner is useless:
  // the private key was in that runner's keychain and is gone. Revoking a
  // named id is deliberate — it never guesses.
  await api(`/v1/certificates/${certificateId}`, { method: "DELETE" });
  console.log(`revoked ${certificateId}`);
}

async function listCertificates() {
  const listing = await api(
    `/v1/certificates?filter[certificateType]=IOS_DISTRIBUTION&limit=50` +
      `&fields[certificates]=displayName,expirationDate,serialNumber`
  );
  for (const record of listing.data || []) {
    const a = record.attributes || {};
    console.log(
      `  ${record.id}  ${a.displayName || "?"}  serial=${a.serialNumber || "?"}  expires=${a.expirationDate || "?"}`
    );
  }
  return 0;
}

function writeCertificatePem(content, outPath) {
  // Apple returns the certificate base64-encoded; `openssl pkcs12` reads PEM.
  // Reading the base64 as if it were PEM is what made a successful certificate
  // creation fail at the bundling step ("Input structure: Certificate").
  const text = String(content || "").trim();
  if (text.includes("BEGIN CERTIFICATE")) {
    writeFileSync(outPath, `${text}\n`);
    return;
  }
  const derPath = `${outPath}.der`;
  writeFileSync(derPath, Buffer.from(text, "base64"));
  openssl(["x509", "-inform", "DER", "-in", derPath, "-out", outPath]);
}

async function createProfile(bundleResourceId, certificateId) {
  const result = await api("/v1/profiles", {
    method: "POST",
    body: JSON.stringify({
      data: {
        type: "profiles",
        attributes: {
          name: PROFILE_NAME,
          profileType: "IOS_APP_STORE",
        },
        // `bundleId` is a relationship, not an attribute: sending it as an
        // attribute answers "unknown attribute" and "missing required
        // relationship" for the same request.
        relationships: {
          bundleId: { data: { type: "bundleIds", id: bundleResourceId } },
          certificates: { data: [{ type: "certificates", id: certificateId }] },
        },
      },
    }),
  });
  return Buffer.from(result.data.attributes.profileContent, "base64");
}

function profileEntitlements(profileBuffer) {
  const text = profileBuffer.toString("latin1");
  const start = text.indexOf("<?xml");
  const end = text.indexOf("</plist>");
  return text.slice(start, end + 8);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const keyPath = join(OUT_DIR, "dist.key");
  const csrPath = join(OUT_DIR, "dist.csr");
  const certPath = join(OUT_DIR, "dist.pem");

  // RSA 2048, not P-256: the certificates endpoint answers a P-256 CSR with
  // "CSR algorithm/size incorrect. Expected: RSA(2048)".
  console.log("generating an RSA-2048 key and CSR");
  openssl(["genrsa", "-out", keyPath, "2048"]);
  openssl([
    "req", "-new", "-sha256", "-key", keyPath, "-subj",
    `/CN=${PROFILE_NAME}/O=Innotel/C=US`, "-out", csrPath,
  ]);

  if (process.env.REVOKE_CERT_ID) {
    console.log(`revoking ${process.env.REVOKE_CERT_ID} first`);
    await revokeById(process.env.REVOKE_CERT_ID);
  }

  // A workflow boolean arrives as the string "false" when it is off, which is
  // truthy in JavaScript; compare the text.
  if (String(process.env.LIST_ONLY).toLowerCase() === "true") {
    console.log("distribution certificates on this team:");
    return listCertificates();
  }

  console.log("creating a distribution certificate");
  let certificate;
  try {
    certificate = await createCertificate(csrPath);
  } catch (error) {
    if (!/already have a current/i.test(String(error.message))) throw error;
    console.log("a current certificate is in the way; clearing the ones this script made");
    const revoked = await revokeOrphans();
    if (revoked === 0) {
      throw new Error(
        "Apple will not issue a distribution certificate because one already exists, " +
          "and it is not one this script created (so its key is somewhere else). " +
          "Revoke it in the developer portal, or store it as IOS_DIST_P12."
      );
    }
    certificate = await createCertificate(csrPath);
  }
  // Printed before anything else can fail: a certificate whose key is lost is an
  // orphan the next run has to revoke by id, and the id is only visible here.
  console.log(`created certificate ${certificate.id}`);
  // If anything after this fails, the key dies with the runner and the
  // certificate becomes an orphan that blocks the next attempt. Undo it here
  // rather than leaving that for the next run to discover.
  try {
    writeCertificatePem(certificate.content, certPath);

  // randomBytes, not readFileSync("/dev/urandom"): that device has no EOF, so
  // reading it as a file consumes memory until the runner kills the step.
  const password = randomBytes(24).toString("base64url");
  console.log("bundling the certificate and key as a .p12");
  // `-legacy` is not cosmetic: Homebrew's OpenSSL 3 writes a p12 with modern
  // PBES2/AES, and macOS `security import` rejects it with the misleading
  // "MAC verification failed during PKCS12 import (wrong password?)". The
  // legacy format (SHA1/3DES) is what the keychain reads.
  const bundleArgs = [
    "pkcs12", "-export", "-inkey", keyPath, "-in", certPath,
    "-out", join(OUT_DIR, "dist.p12"),
    "-passout", `pass:${password}`,
    "-name", PROFILE_NAME,
  ];
  try {
    openssl([...bundleArgs, "-legacy"]);
  } catch {
    openssl(bundleArgs);
  }
  writeFileSync(join(OUT_DIR, "dist.p12.password"), `${password}\n`);

  console.log(`looking up the App ID for ${BUNDLE_ID}`);
  const bundleResourceId = await findBundleId();

  console.log(`creating the App Store profile "${PROFILE_NAME}"`);
  const profile = await createProfile(bundleResourceId, certificate.id);
  writeFileSync(join(OUT_DIR, "profile.mobileprovision"), profile);

  const xml = profileEntitlements(profile);
  const name = (xml.match(/<key>Name<\/key>\s*<string>([^<]*)<\/string>/) || [])[1] || PROFILE_NAME;
  const aps = (xml.match(/<key>aps-environment<\/key>\s*<string>([^<]*)<\/string>/) || [])[1] || "ABSENT";
  writeFileSync(join(OUT_DIR, "profile.name"), `${name}\n`);
  writeFileSync(join(OUT_DIR, "team.txt"), `${TEAM_ID}\n`);

  console.log(`profile name: ${name}`);
  console.log(`profile aps-environment: ${aps}`);
  if (aps === "ABSENT") {
    throw new Error(
      "the created profile has no aps-environment: the App ID has Push Notifications " +
        `disabled in the developer portal. Enable it for ${BUNDLE_ID} and re-run.`
    );
  }
  if (!existsSync(join(OUT_DIR, "dist.p12"))) {
    throw new Error("dist.p12 was not written");
  }
    console.log("wrote dist.p12, dist.p12.password, profile.mobileprovision, profile.name");
  } catch (error) {
    console.error(`failed after creating ${certificate.id}: ${error.message || error}`);
    console.error("revoking it, so the next run is not blocked by an orphan nobody can sign with");
    try {
      await revokeById(certificate.id);
    } catch (revokeError) {
      console.error(`could not revoke ${certificate.id}: ${revokeError.message || revokeError}`);
      console.error(`revoke certificate ${certificate.id} by hand before re-running`);
    }
    throw error;
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
