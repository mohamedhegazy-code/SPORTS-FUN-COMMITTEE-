"use strict";
// Passkeys (WebAuthn) without any outside library: Face ID, Touch ID, Android fingerprint, Windows Hello and
// security keys all arrive here as the same thing - a public key the member's device signs a fresh challenge with.
// Only attestation "none" is used (we never need to know WHICH device it is), so registration is: check the
// client data + authenticator data, keep the credential id and public key. Login is: check the signature.
// Pure functions - no database, no request objects - so they can be unit tested with a software authenticator.
const crypto = require("crypto");

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const fromB64u = (s) => Buffer.from(String(s || ""), "base64url");
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest();

class PasskeyError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || "passkey_invalid";
  }
}
const fail = (msg, code) => { throw new PasskeyError(msg, code); };

// ----------------------------------------------------------------------------------------- CBOR (decode only)
// Enough of RFC 8949 for attestation objects and COSE keys: integers, byte/text strings, arrays, maps, booleans, null.
function cborDecode(buf) {
  const state = { b: Buffer.from(buf), i: 0 };
  const v = cborItem(state, 0);
  return { value: v, rest: state.b.length - state.i };
}
function cborItem(s, depth) {
  if (depth > 12) fail("CBOR nested too deeply");
  if (s.i >= s.b.length) fail("CBOR ended early");
  const first = s.b[s.i++];
  const major = first >> 5;
  const info = first & 31;
  const len = () => {
    if (info < 24) return info;
    const n = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : -1;
    if (n < 0) fail("CBOR length form not supported");
    if (s.i + n > s.b.length) fail("CBOR ended early");
    let v = 0;
    for (let k = 0; k < n; k++) v = v * 256 + s.b[s.i++];
    if (!Number.isSafeInteger(v)) fail("CBOR number too large");
    return v;
  };
  switch (major) {
    case 0: return len();
    case 1: return -1 - len();
    case 2: case 3: {
      const n = len();
      if (s.i + n > s.b.length) fail("CBOR ended early");
      const chunk = s.b.subarray(s.i, s.i + n);
      s.i += n;
      return major === 2 ? Buffer.from(chunk) : chunk.toString("utf8");
    }
    case 4: {
      const n = len();
      if (n > 1024) fail("CBOR array too long");
      const out = [];
      for (let k = 0; k < n; k++) out.push(cborItem(s, depth + 1));
      return out;
    }
    case 5: {
      const n = len();
      if (n > 1024) fail("CBOR map too long");
      const out = new Map();
      for (let k = 0; k < n; k++) {
        const key = cborItem(s, depth + 1);
        out.set(key, cborItem(s, depth + 1));
      }
      return out;
    }
    case 7:
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22 || info === 23) return null;
      fail("CBOR simple value not supported");
      break;
    default:
      fail("CBOR type not supported");
  }
  return null;
}

// ----------------------------------------------------------------------------------- authenticator data
const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_AT = 0x40;
function parseAuthData(buf) {
  buf = Buffer.from(buf);
  if (buf.length < 37) fail("Authenticator data too short");
  const out = { rpIdHash: buf.subarray(0, 32), flags: buf[32], signCount: buf.readUInt32BE(33), attested: null };
  if (out.flags & FLAG_AT) {
    if (buf.length < 55) fail("Authenticator data too short");
    const aaguid = buf.subarray(37, 53);
    const idLen = buf.readUInt16BE(53);
    if (idLen < 1 || idLen > 1023 || buf.length < 55 + idLen) fail("Credential id length is wrong");
    const credentialId = buf.subarray(55, 55 + idLen);
    const { value, rest } = cborDecode(buf.subarray(55 + idLen));
    void rest; // extension data may follow the key
    out.attested = { aaguid, credentialId, cose: value };
  }
  return out;
}

// COSE key -> JWK + algorithm. ES256 (-7), RS256 (-257) and EdDSA (-8) cover every authenticator in common use.
function coseToKey(cose) {
  if (!(cose instanceof Map)) fail("Public key is not a COSE map");
  const kty = cose.get(1), alg = cose.get(3);
  if (kty === 2 && alg === -7) {
    const crv = cose.get(-1), x = cose.get(-2), y = cose.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) fail("Unsupported EC key");
    return { alg: -7, jwk: { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) } };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1), e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) fail("Unsupported RSA key");
    return { alg: -257, jwk: { kty: "RSA", n: b64u(n), e: b64u(e) } };
  }
  if (kty === 1 && alg === -8) {
    const crv = cose.get(-1), x = cose.get(-2);
    if (crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) fail("Unsupported OKP key");
    return { alg: -8, jwk: { kty: "OKP", crv: "Ed25519", x: b64u(x) } };
  }
  return fail("This kind of passkey is not supported (algorithm " + alg + ")", "passkey_alg");
}

function parseClientData(clientDataJSON, type, expected) {
  let cd;
  try { cd = JSON.parse(Buffer.from(clientDataJSON).toString("utf8")); } catch (e) { fail("Client data is not valid"); }
  if (!cd || cd.type !== type) fail("Wrong kind of passkey request");
  if (typeof cd.challenge !== "string" || cd.challenge !== expected.challenge) fail("The passkey request has expired or does not match", "passkey_challenge");
  const origins = Array.isArray(expected.origin) ? expected.origin : [expected.origin];
  if (!origins.includes(cd.origin)) fail("The passkey was made for a different website", "passkey_origin");
  if (cd.crossOrigin === true) fail("Cross-origin passkey requests are not allowed", "passkey_origin");
  return cd;
}
function checkRp(authData, rpId, { needUV }) {
  if (!authData.rpIdHash.equals(sha256(Buffer.from(rpId)))) fail("The passkey belongs to a different website", "passkey_origin");
  if (!(authData.flags & FLAG_UP)) fail("The passkey was not confirmed by the person");
  if (needUV && !(authData.flags & FLAG_UV)) fail("The passkey was not unlocked with Face ID, fingerprint or screen lock", "passkey_uv");
}

// ------------------------------------------------------------------------------------------- registration
// response = { clientDataJSON, attestationObject } as Buffers. expected = { challenge (base64url), origin, rpId }.
function verifyRegistration(response, expected) {
  parseClientData(response.clientDataJSON, "webauthn.create", expected);
  const { value: att } = cborDecode(response.attestationObject);
  if (!(att instanceof Map)) fail("Attestation is not valid");
  const authDataBuf = att.get("authData");
  if (!Buffer.isBuffer(authDataBuf)) fail("Attestation has no authenticator data");
  const ad = parseAuthData(authDataBuf);
  checkRp(ad, expected.rpId, { needUV: true });
  if (!ad.attested) fail("The passkey did not include a public key");
  const key = coseToKey(ad.attested.cose);
  return { credentialId: b64u(ad.attested.credentialId), alg: key.alg, publicKeyJwk: key.jwk, signCount: ad.signCount };
}

// ------------------------------------------------------------------------------------------------- login
// response = { clientDataJSON, authenticatorData, signature } as Buffers. stored = { publicKeyJwk, alg, signCount }.
function verifyAssertion(response, expected, stored) {
  parseClientData(response.clientDataJSON, "webauthn.get", expected);
  const ad = parseAuthData(response.authenticatorData);
  checkRp(ad, expected.rpId, { needUV: true });
  const signed = Buffer.concat([Buffer.from(response.authenticatorData), sha256(Buffer.from(response.clientDataJSON))]);
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: stored.publicKeyJwk, format: "jwk" });
    if (stored.alg === -7) ok = crypto.verify("sha256", signed, { key, dsaEncoding: "der" }, Buffer.from(response.signature));
    else if (stored.alg === -257) ok = crypto.verify("sha256", signed, key, Buffer.from(response.signature));
    else if (stored.alg === -8) ok = crypto.verify(null, signed, key, Buffer.from(response.signature));
  } catch (e) {
    ok = false;
  }
  if (!ok) fail("The passkey signature is not valid", "passkey_signature");
  // Many synced passkeys always report 0. Otherwise the counter must go up, or the credential may have been copied.
  const prev = stored.signCount || 0;
  if ((ad.signCount !== 0 || prev !== 0) && ad.signCount <= prev) fail("This passkey looks like a copy and was refused", "passkey_clone");
  return { signCount: ad.signCount };
}

module.exports = { b64u, fromB64u, cborDecode, parseAuthData, coseToKey, verifyRegistration, verifyAssertion, PasskeyError, FLAG_UP, FLAG_UV, FLAG_AT };
