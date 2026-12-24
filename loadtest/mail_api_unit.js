"use strict";
// Unit test of the HTTPS email driver in alerts.js against a local mock "email service".
const http = require("http");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("FAIL:", m); } };
const reqs = [];
let mode = "ok";
const srv = http.createServer((req, res) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", () => {
    reqs.push({ url: req.url, headers: req.headers, body: b ? JSON.parse(b) : null });
    if (mode === "hang") return; // never answer
    if (mode === "401") { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ code: "unauthorized", message: "Key not found" })); }
    if (mode === "400") { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ message: "Sender not valid: please verify it" })); }
    if (mode === "leak") { res.writeHead(403, { "content-type": "application/json" }); return res.end(JSON.stringify({ message: "bad key SECRETKEY123" })); }
    res.writeHead(201, { "content-type": "application/json" }); res.end("{}");
  });
});
(async () => {
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  for (const k of ["ALERT_MAIL_DRIVER", "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "MAIL_API_KEY", "MAIL_API_PROVIDER", "MAIL_FROM", "MAIL_API_URL"]) delete process.env[k];
  const A = require("../alerts.js");

  // parseFrom
  let f = A.parseFrom("MyAhlawy <club@gmail.com>");
  ok(f && f.name === "MyAhlawy" && f.email === "club@gmail.com", "parse name+address");
  f = A.parseFrom('"Al Ahly Sports" <club@gmail.com>');
  ok(f && f.name === "Al Ahly Sports", "parse quoted name");
  f = A.parseFrom("club@gmail.com");
  ok(f && f.email === "club@gmail.com" && f.name === "MyAhlawy", "bare address");
  ok(A.parseFrom("not an email") === null && A.parseFrom("") === null && A.parseFrom(undefined) === null, "bad from rejected");

  // modes
  ok(A.emailMode() === "none", "none by default");
  process.env.SMTP_HOST = "h"; process.env.SMTP_USER = "u@x.com"; process.env.SMTP_PASS = "p";
  ok(A.emailMode() === "smtp", "smtp when SMTP vars");
  process.env.MAIL_API_KEY = "SECRETKEY123";
  ok(A.emailMode() === "api", "api wins over smtp");

  // brevo
  process.env.MAIL_API_URL = base + "/v3/smtp/email";
  process.env.MAIL_FROM = "MyAhlawy <club@gmail.com>";
  let r = await A.sendEmail({ to: "a@b.com", subject: "Hi", text: "T", html: "<p>H</p>" });
  ok(r.ok === true, "brevo ok");
  let q = reqs[reqs.length - 1];
  ok(q.url === "/v3/smtp/email", "brevo path");
  ok(q.headers["api-key"] === "SECRETKEY123", "brevo key header");
  ok(q.body.sender.email === "club@gmail.com" && q.body.sender.name === "MyAhlawy", "brevo sender");
  ok(q.body.to[0].email === "a@b.com" && q.body.subject === "Hi" && q.body.textContent === "T" && q.body.htmlContent === "<p>H</p>", "brevo body");

  // resend
  process.env.MAIL_API_PROVIDER = "Resend";
  process.env.MAIL_API_URL = base + "/emails";
  r = await A.sendEmail({ to: "a@b.com", subject: "Hi", text: "T", html: "<p>H</p>" });
  q = reqs[reqs.length - 1];
  ok(r.ok === true && q.url === "/emails", "resend ok");
  ok(q.headers.authorization === "Bearer SECRETKEY123", "resend bearer");
  ok(q.body.from === "MyAhlawy <club@gmail.com>" && q.body.to[0] === "a@b.com", "resend body");

  // errors
  process.env.MAIL_API_PROVIDER = "brevo";
  mode = "401";
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === false && /HTTP 401/.test(r.error) && /Key not found/.test(r.error), "401 reported: " + r.error);
  mode = "400";
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === false && /Sender not valid/.test(r.error), "400 reason shown: " + r.error);
  mode = "leak";
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === false && !/SECRETKEY123/.test(r.error), "key never echoed: " + r.error);
  const tmp = http.createServer();
  await new Promise((r) => tmp.listen(0, "127.0.0.1", r));
  const deadPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  process.env.MAIL_API_URL = "http://127.0.0.1:" + deadPort + "/x"; // nothing listens
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === false && /ECONNREFUSED/.test(r.error), "refused reported: " + r.error);
  process.env.MAIL_API_PROVIDER = "nope";
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === false && /Unknown MAIL_API_PROVIDER/.test(r.error), "unknown provider");
  process.env.MAIL_API_PROVIDER = "brevo"; process.env.MAIL_API_URL = base + "/v3/smtp/email";
  process.env.MAIL_FROM = "garbage";
  const before = reqs.length;
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === false && /MAIL_FROM/.test(r.error) && reqs.length === before, "bad MAIL_FROM blocked before any request");
  process.env.MAIL_FROM = "MyAhlawy <club@gmail.com>"; mode = "ok";
  r = await A.sendEmail({ to: "bad address", subject: "S", text: "T" });
  ok(r.ok === false && /Invalid email/.test(r.error) && reqs.length === before, "bad recipient blocked");

  // no MAIL_FROM falls back to SMTP_USER address
  delete process.env.MAIL_FROM;
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === true && reqs[reqs.length - 1].body.sender.email === "u@x.com", "falls back to SMTP_USER as sender");

  // timeout (patch the limit by hanging; uses the real 15 s limit, so run it last)
  mode = "hang";
  const t0 = Date.now();
  r = await A.sendEmail({ to: "a@b.com", subject: "S", text: "T" });
  ok(r.ok === false && r.error === "ETIMEDOUT" && Date.now() - t0 < 20000, "hang -> ETIMEDOUT within 20 s: " + r.error);

  console.log(`mail_api_unit: ${pass} passed, ${fail} failed`);
  srv.closeAllConnections && srv.closeAllConnections();
  srv.close();
  process.exit(fail ? 1 : 0);
})();
