"use strict";
// Passkey maths: CBOR, registration and login checks, with a software authenticator. No server needed.
// Usage: node loadtest/passkey_unit.js
const crypto = require("crypto");
const P = require("../passkey");
const { SoftAuth, cbor, b64u } = require("./passkey_softauth");
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 300)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const throwsCode = (fn, code) => { try { fn(); return false; } catch (e) { return e instanceof P.PasskeyError && (!code || e.code === code); } };
const buf = (s) => Buffer.from(s, "base64url");
const reg = (cred) => ({ clientDataJSON: buf(cred.response.clientDataJSON), attestationObject: buf(cred.response.attestationObject) });
const asr = (cred) => ({ clientDataJSON: buf(cred.response.clientDataJSON), authenticatorData: buf(cred.response.authenticatorData), signature: buf(cred.response.signature) });
const ORIGIN = "https://myahlawy.com", RP = "myahlawy.com";
const exp = (challenge) => ({ challenge, origin: ORIGIN, rpId: RP });

section("CBOR");
for (const v of [0, 1, 23, 24, 255, 256, 65535, 70000, -1, -7, -257, -8, "", "hello", "تجربة", true, false]) {
  ok(P.cborDecode(cbor(v)).value === v, "round trip " + JSON.stringify(v));
}
const b = crypto.randomBytes(300);
ok(P.cborDecode(cbor(b)).value.equals(b), "300-byte string");
const m = P.cborDecode(cbor(new Map([[1, 2], ["a", [1, 2, 3]], [-1, Buffer.from("xy")]]))).value;
ok(m instanceof Map && m.get(1) === 2 && m.get("a").length === 3 && m.get(-1).toString() === "xy", "map with mixed keys");
ok(throwsCode(() => P.cborDecode(Buffer.from([0x58, 0x20, 1, 2])), "passkey_invalid"), "truncated byte string refused");
ok(throwsCode(() => P.cborDecode(Buffer.from([0xf9, 0, 0])), "passkey_invalid"), "float refused");
ok(throwsCode(() => P.cborDecode(Buffer.alloc(0))), "empty input refused");
let deep = Buffer.alloc(0); for (let i = 0; i < 20; i++) deep = Buffer.concat([Buffer.from([0x81]), deep]);
ok(throwsCode(() => P.cborDecode(Buffer.concat([deep, Buffer.from([0])]))), "absurd nesting refused");

for (const alg of [-7, -257, -8]) {
  section("Registration and login, algorithm " + alg);
  const a = new SoftAuth({ alg });
  const ch = b64u(crypto.randomBytes(32));
  const r = P.verifyRegistration(reg(a.register({ challenge: ch, origin: ORIGIN, rpId: RP })), exp(ch));
  ok(r.credentialId === b64u(a.credId) && r.alg === alg && r.signCount === 0 && r.publicKeyJwk, "registration accepted", r);
  const stored = { publicKeyJwk: r.publicKeyJwk, alg: r.alg, signCount: r.signCount };
  const ch2 = b64u(crypto.randomBytes(32));
  const l1 = P.verifyAssertion(asr(a.assert({ challenge: ch2, origin: ORIGIN, rpId: RP })), exp(ch2), stored);
  ok(l1.signCount === 1, "login accepted, counter 1", l1);
  stored.signCount = 1;
  const l2 = P.verifyAssertion(asr(a.assert({ challenge: ch2, origin: ORIGIN, rpId: RP })), exp(ch2), stored);
  ok(l2.signCount === 2, "next login, counter 2", l2);
  const other = new SoftAuth({ alg });
  ok(throwsCode(() => P.verifyAssertion(asr(a.assert({ challenge: ch2, origin: ORIGIN, rpId: RP, signWith: other.kp })), exp(ch2), stored), "passkey_signature"), "signature from another key refused");
  const bad = a.assert({ challenge: ch2, origin: ORIGIN, rpId: RP });
  const sig = buf(bad.response.signature); sig[sig.length - 1] ^= 1; bad.response.signature = b64u(sig);
  ok(throwsCode(() => P.verifyAssertion(asr(bad), exp(ch2), { ...stored, signCount: 0 }), "passkey_signature"), "one flipped bit in the signature refused");
  const tamper = a.assert({ challenge: ch2, origin: ORIGIN, rpId: RP });
  tamper.response.clientDataJSON = b64u(Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: ch2, origin: ORIGIN, extra: 1 })));
  ok(throwsCode(() => P.verifyAssertion(asr(tamper), exp(ch2), { ...stored, signCount: 0 }), "passkey_signature"), "changed client data no longer matches the signature");
}

section("Registration refusals");
{
  const a = new SoftAuth();
  const ch = b64u(crypto.randomBytes(32));
  const go = (over, e = {}) => () => P.verifyRegistration(reg(a.register(Object.assign({ challenge: ch, origin: ORIGIN, rpId: RP }, over))), Object.assign(exp(ch), e));
  ok(!throwsCode(go({})), "baseline passes");
  ok(throwsCode(go({}, { challenge: "other" }), "passkey_challenge"), "wrong challenge");
  ok(throwsCode(go({ origin: "https://evil.example" }), "passkey_origin"), "wrong origin");
  ok(throwsCode(go({}, { origin: "https://www.myahlawy.com" }), "passkey_origin"), "origin must match exactly");
  ok(!throwsCode(go({}, { origin: ["https://www.myahlawy.com", ORIGIN] })), "any listed origin may match");
  ok(throwsCode(go({ rpId: "evil.example" }), "passkey_origin"), "made for another website (rp id hash)");
  ok(throwsCode(go({ uv: false }), "passkey_uv"), "no user verification refused");
  ok(throwsCode(go({ up: false })), "no user presence refused");
  ok(throwsCode(go({ type: "webauthn.get" })), "login-type data cannot register");
  ok(throwsCode(go({ cd: { crossOrigin: true } }), "passkey_origin"), "cross-origin refused");
  ok(throwsCode(go({ algOverride: -35 }), "passkey_alg"), "unsupported algorithm refused");
  const c = a.register({ challenge: ch, origin: ORIGIN, rpId: RP });
  ok(throwsCode(() => P.verifyRegistration({ clientDataJSON: buf(c.response.clientDataJSON), attestationObject: buf(c.response.attestationObject).subarray(0, 40) }, exp(ch))), "truncated attestation refused");
  ok(throwsCode(() => P.verifyRegistration({ clientDataJSON: Buffer.from("not json"), attestationObject: buf(c.response.attestationObject) }, exp(ch))), "garbage client data refused");
  const noAt = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", Buffer.concat([crypto.createHash("sha256").update(RP).digest(), Buffer.from([5]), Buffer.alloc(4)])]]));
  ok(throwsCode(() => P.verifyRegistration({ clientDataJSON: buf(c.response.clientDataJSON), attestationObject: noAt }, exp(ch))), "no public key included refused");
}

section("Login refusals");
{
  const a = new SoftAuth();
  const ch = b64u(crypto.randomBytes(32));
  const r = P.verifyRegistration(reg(a.register({ challenge: ch, origin: ORIGIN, rpId: RP })), exp(ch));
  const st = (n) => ({ publicKeyJwk: r.publicKeyJwk, alg: r.alg, signCount: n });
  const go = (over, e = {}, n = 0) => () => P.verifyAssertion(asr(a.assert(Object.assign({ challenge: ch, origin: ORIGIN, rpId: RP }, over))), Object.assign(exp(ch), e), st(n));
  ok(!throwsCode(go({})), "baseline passes");
  ok(throwsCode(go({}, { challenge: "x" }), "passkey_challenge"), "wrong challenge");
  ok(throwsCode(go({ origin: "https://evil.example" }), "passkey_origin"), "wrong origin");
  ok(throwsCode(go({ rpId: "evil.example" }), "passkey_origin"), "wrong relying party");
  ok(throwsCode(go({ uv: false }), "passkey_uv"), "not unlocked with Face ID / fingerprint refused");
  ok(throwsCode(go({ up: false })), "no presence refused");
  ok(throwsCode(go({ type: "webauthn.create" })), "wrong type");
  ok(throwsCode(go({ count: 5 }, {}, 5), "passkey_clone"), "counter that did not increase refused");
  ok(throwsCode(go({ count: 3 }, {}, 5), "passkey_clone"), "counter that went back refused");
  ok(!throwsCode(go({ count: 6 }, {}, 5)), "counter that went up is fine");
  ok(!throwsCode(go({ count: 0 }, {}, 0)), "0 and 0 (synced passkeys) is fine");
  ok(throwsCode(go({ count: 0 }, {}, 4), "passkey_clone"), "0 after a real counter refused");
  ok(throwsCode(() => P.verifyAssertion({ clientDataJSON: Buffer.alloc(0), authenticatorData: Buffer.alloc(10), signature: Buffer.alloc(8) }, exp(ch), st(0))), "garbage refused");
}

console.log(`\nPASSED ${pass}  FAILED ${fail}`);
process.exit(fail ? 1 : 0);
