"use strict";
// A software "phone": makes passkeys and signs logins exactly like a real authenticator would, so the server side can
// be tested without a browser. Used by passkey_unit.js and passkey_e2e.js.
const crypto = require("crypto");
const b64u = (b) => Buffer.from(b).toString("base64url");
const sha256 = (b) => crypto.createHash("sha256").update(b).digest();

// --- tiny CBOR encoder (the mirror of the decoder in passkey.js)
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function cbor(v) {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === "string") { const s = Buffer.from(v); return Buffer.concat([head(3, s.length), s]); }
  if (typeof v === "boolean") return Buffer.from([v ? 0xf5 : 0xf4]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("cbor: unsupported " + typeof v);
}

class SoftAuth {
  // alg: -7 ES256, -257 RS256, -8 EdDSA. counter: true = counts up like a hardware key, false = always 0 like a synced passkey.
  constructor({ alg = -7, counter = true } = {}) {
    this.alg = alg;
    this.counter = counter;
    this.count = 0;
    this.credId = crypto.randomBytes(32);
    if (alg === -7) this.kp = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    else if (alg === -257) this.kp = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    else if (alg === -8) this.kp = crypto.generateKeyPairSync("ed25519");
    else this.kp = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }); // for unsupported-alg tests
  }
  cose(algOverride) {
    const j = this.kp.publicKey.export({ format: "jwk" });
    const alg = algOverride || this.alg;
    if (this.alg === -7 || algOverride) return new Map([[1, 2], [3, alg], [-1, 1], [-2, Buffer.from(j.x, "base64url")], [-3, Buffer.from(j.y, "base64url")]]);
    if (this.alg === -257) return new Map([[1, 3], [3, -257], [-1, Buffer.from(j.n, "base64url")], [-2, Buffer.from(j.e, "base64url")]]);
    return new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(j.x, "base64url")]]);
  }
  authData({ rpId, flags, count, attested, algOverride }) {
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(count);
    const parts = [sha256(Buffer.from(rpId)), Buffer.from([flags]), cnt];
    if (attested) {
      const idLen = Buffer.alloc(2); idLen.writeUInt16BE(this.credId.length);
      parts.push(Buffer.alloc(16), idLen, this.credId, cbor(this.cose(algOverride)));
    }
    return Buffer.concat(parts);
  }
  clientData(type, challenge, origin, extra) {
    return Buffer.from(JSON.stringify(Object.assign({ type, challenge, origin, crossOrigin: false }, extra || {})));
  }
  // What navigator.credentials.create() hands back (already base64url so it can be POSTed as JSON).
  register({ challenge, origin, rpId, uv = true, up = true, type = "webauthn.create", algOverride, cd }) {
    const flags = (up ? 1 : 0) | (uv ? 4 : 0) | 0x40;
    const ad = this.authData({ rpId, flags, count: 0, attested: true, algOverride });
    const att = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", ad]]));
    return {
      id: b64u(this.credId), rawId: b64u(this.credId), type: "public-key",
      response: { clientDataJSON: b64u(this.clientData(type, challenge, origin, cd)), attestationObject: b64u(att), transports: ["internal"] },
    };
  }
  // What navigator.credentials.get() hands back.
  assert({ challenge, origin, rpId, uv = true, up = true, type = "webauthn.get", count, userHandle, signWith, cd }) {
    const n = count !== undefined ? count : this.counter ? ++this.count : 0;
    const ad = this.authData({ rpId, flags: (up ? 1 : 0) | (uv ? 4 : 0), count: n });
    const clientDataJSON = this.clientData(type, challenge, origin, cd);
    const data = Buffer.concat([ad, sha256(clientDataJSON)]);
    const key = (signWith || this.kp).privateKey;
    const sig = this.alg === -7 ? crypto.sign("sha256", data, { key, dsaEncoding: "der" }) : this.alg === -257 ? crypto.sign("sha256", data, key) : crypto.sign(null, data, key);
    return {
      id: b64u(this.credId), rawId: b64u(this.credId), type: "public-key",
      response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(ad), signature: b64u(sig), userHandle: userHandle ? b64u(userHandle) : null },
    };
  }
}
module.exports = { SoftAuth, cbor, b64u, sha256 };
