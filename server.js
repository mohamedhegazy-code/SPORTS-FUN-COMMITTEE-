// MyAhlawy Online Registration & Points System
// Al Ahly Club - Recreational Sports Committee, Fifth Settlement
// build: 2026-09-25T07:02:00Z (deploy-staleness test)
//
// Simple, self-contained Node/Express app. Data persists to data/db.json
// (a real database can replace this file's read/write functions later,
// per Phase Three of the source document, without changing the API).

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const cookieParser = require("cookie-parser");
const bcrypt = require("bcryptjs");
const QRCode = require("qrcode");
const { PNG } = require("pngjs"); // already installed as a dependency of qrcode - used to print the event number above the QR
const multer = require("multer");
const XLSX = require("xlsx");
const helmet = require("helmet");
const Swiss = require("./swiss");
const NoShow = require("./noshow");
const Rating = require("./rating");
const Passkey = require("./passkey");
const { renderSwissPrint } = require("./swiss_print");
const { renderSchedulePrint } = require("./schedule_print");
const backupLib = require("./backup");
const cloudBackup = require("./cloud_backup");
const os = require("os");
const { renderEventSheet, renderAgeReport, renderCustomReport, AGE_KEYS: REPORT_AGE_KEYS } = require("./report_print");
const AgeUtils = require("./age_utils");
const CustomReport = require("./custom_report");
const Sec = require("./security");
const Alerts = require("./alerts");
const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  Table,
  TableRow,
  TableCell,
  WidthType,
  ShadingType,
  AlignmentType,
  BorderStyle,
} = require("docx");

const DB_PATH = path.join(__dirname, "data", "db.json");
// Used to sign each registration's QR code so it can't be forged or edited.
// Change this (set QR_SECRET env var) before any real event.
const QR_SECRET = process.env.QR_SECRET || "ahlawy-qr-secret-change-me";
if (!process.env.QR_SECRET) {
  // Loud, impossible-to-miss warning rather than a silent insecure default -
  // this fallback value is public (it's right here in the source), so any
  // QR code issued while it's in effect could be forged. This deliberately
  // does NOT crash the process: QR_SECRET is read on every check-in, and a
  // hard failure here would take the whole app down if this ever ran
  // somewhere the env var genuinely isn't set yet (e.g. mid-setup), which is
  // worse than a visible warning for a value that's easy to fix in place.
  console.error("!".repeat(70));
  console.error("WARNING: QR_SECRET environment variable is not set.");
  console.error("Using a public, insecure fallback value - QR codes issued while");
  console.error("this is in effect can be forged. Set QR_SECRET before real use.");
  console.error("!".repeat(70));
}
// Only used once, the very first time the app runs, to create the first
// admin account (see bootstrapAdmin below). Change these before first run
// in any real deployment, or just change the password immediately after
// logging in for the first time.
const BOOTSTRAP_ADMIN_USERNAME = process.env.ADMIN_BOOTSTRAP_USERNAME || "admin";
const BOOTSTRAP_ADMIN_PASSWORD = process.env.ADMIN_BOOTSTRAP_PASSWORD || "change-me-now";
const SESSION_COOKIE = "ahlawy_sid";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const PORT = process.env.PORT || 3000;

// Slows down brute-force password guessing against the login endpoints.
// Keyed by IP (the real visitor's, not Railway's - see "trust proxy"
// below). 15 attempts per 10 minutes is generous enough that a real person
// mistyping their password a few times in a row never notices it, while
// still shutting down a scripted guessing attempt.
//
// This is a custom Map-based counter (same shape as the recovery-PIN
// lockout further down), not express-rate-limit's `skipSuccessfulRequests`
// option - that option increments its counter the instant a request
// ARRIVES and only backs it out once the response is known to have
// succeeded. Under a genuine burst of concurrent logins (many members
// signing in at once, e.g. right as gates open, or several sharing one
// venue WiFi's public IP), a pile of legitimate, still-in-flight requests
// can exceed `max` before any of them have had a chance to succeed and
// decrement - confirmed directly under load-test conditions, where 300
// concurrent logins from one IP tripped 429s almost immediately and
// blocked real logins, not attackers. Counting explicitly, only on a
// confirmed wrong-password/PIN response, makes that impossible regardless
// of how many correct logins are in flight at once.
const loginFailuresByIp = new Map();
const LOGIN_LOCKOUT_MAX_ATTEMPTS = 15;
const LOGIN_LOCKOUT_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCKOUT_MESSAGE = { error: "Too many login attempts. Please wait a few minutes and try again." };
function checkLoginLockout(ip) {
  const rec = loginFailuresByIp.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > LOGIN_LOCKOUT_WINDOW_MS) {
    loginFailuresByIp.delete(ip);
    return false;
  }
  return rec.count >= LOGIN_LOCKOUT_MAX_ATTEMPTS;
}
function recordLoginFailure(ip) {
  const rec = loginFailuresByIp.get(ip);
  if (!rec || Date.now() - rec.first > LOGIN_LOCKOUT_WINDOW_MS) {
    loginFailuresByIp.set(ip, { count: 1, first: Date.now() });
  } else {
    rec.count++;
  }
}
// Called as the first line of each guarded endpoint below (login,
// staff-login, forgot-password, staff-forgot-password) rather than wired
// in as Express middleware, since it needs no request-body parsing and
// this keeps the 429 response identical to what express-rate-limit sent
// before. Returns true (having already sent the 429) if this IP is
// currently locked out.
function loginRateLimitCheck(req, res) {
  if (checkLoginLockout(req.ip)) {
    res.status(429).json(LOGIN_LOCKOUT_MESSAGE);
    return true;
  }
  return false;
}

const app = express();
// Railway (and most hosts) put the app behind a reverse proxy that
// terminates HTTPS and forwards plain HTTP internally, setting
// X-Forwarded-* headers. Trusting the first proxy hop makes req.ip reflect
// the real visitor (not the proxy) - needed for the login rate limiter
// below to actually apply per-visitor - and makes req.secure correctly
// report "true" for a visitor on HTTPS, which is what the session cookie's
// secure flag relies on. Safe here because there is exactly one proxy
// layer in front of this app (Railway's), never more.
app.set("trust proxy", 1);
// The event code is admin-only: never let it ride along in a response by
// accident (e.g. an event embedded in "my registrations"). Admins get it as
// `eventCode` where it is meant to be shown.
app.set("json replacer", (key, value) => (key === "exclusiveCode" ? undefined : value));
// Sets standard security-related response headers (clickjacking, MIME-
// sniffing, etc.). The default Content-Security-Policy is replaced with one
// that still fits this app: inline style="..." attributes are used
// throughout the existing HTML/JS (style-src unsafe-inline), and QR codes
// render as data: URI images (img-src data:) - the stock strict defaults
// would silently break both. fonts.googleapis.com/fonts.gstatic.com are
// allowed narrowly (nothing else third-party) for the hero banner's
// display typeface - the CSS file itself comes from googleapis, the actual
// font file it points to from gstatic.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'self'"],
      },
    },
  })
);
// The dashboard-card Excel export posts the table the browser is showing (up to
// 20,000 rows), which is larger than express.json()'s 100 KB default. Only that
// one path gets the bigger limit, and only for a signed-in staff session, so an
// anonymous visitor can never make the server parse a multi-megabyte body.
app.use("/api/admin/export-table", cookieParser(), (req, res, next) => {
  const session = getSession(req);
  if (!session || session.type !== "staff") return res.status(401).json({ error: "Please sign in" });
  next();
}, express.json({ limit: "8mb" }));
app.use(express.json());
app.use(cookieParser());

// -------------------------------------------------------------- CSRF -----
// Double-submit-cookie CSRF protection, layered on top of (not instead of)
// the session cookie's existing sameSite:"lax" mitigation. Every response
// makes sure a random, non-httpOnly "csrfToken" cookie is set - readable by
// this site's own JS (unlike the httpOnly session cookie), but NOT readable
// by a different-origin page's JS. Every state-changing request must echo
// that same value back in an X-CSRF-Token header (see api() in app.js). A
// malicious cross-site page can make the browser send the session cookie
// automatically, but it cannot read the csrfToken cookie to also set the
// matching header, so a forged cross-site POST/PUT/DELETE fails this check
// even though the session cookie rode along. No native <form> submissions
// exist anywhere in this app (confirmed by grep) - every mutation already
// goes through fetch, so there is nothing else that needs to carry this
// header.
const CSRF_COOKIE = "csrfToken";
const CSRF_HEADER = "x-csrf-token";
const CSRF_SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
app.use((req, res, next) => {
  let token = req.cookies[CSRF_COOKIE];
  if (!token) {
    token = crypto.randomBytes(24).toString("hex");
    res.cookie(CSRF_COOKIE, token, {
      httpOnly: false,
      sameSite: "lax",
      secure: req.secure,
      maxAge: SESSION_TTL_MS,
    });
  }
  req.csrfToken = token;
  next();
});
app.use((req, res, next) => {
  if (CSRF_SAFE_METHODS.has(req.method)) return next();
  const headerToken = req.get(CSRF_HEADER);
  if (!headerToken || headerToken !== req.csrfToken) {
    return res.status(403).json({ error: "Your session could not be verified. Please refresh the page and try again." });
  }
  next();
});

// Nothing under the account, admin or staff APIs is ever worth keeping in a browser or proxy cache.
app.use(["/api/admin", "/api/auth", "/api/staff"], (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// no-store (not just no-cache) so a redeployed app.js/index.html/etc. is
// never served stale from the browser's disk cache after an update -
// Express's default static headers (ETag only, no explicit Cache-Control)
// leave browsers free to use heuristic caching, which has caused "I
// updated the app but my browser is still running the old version"
// confusion after past updates. no-cache alone still permits the browser
// to reuse a cached copy after revalidating with the server (normally via
// a conditional If-None-Match/ETag request) - fine in theory, but a stray
// proxy, an aggressive mobile browser, or a revalidation request that
// never actually reaches this server can all still serve the old file
// under "no-cache". no-store forbids caching the response at all, so
// there's nothing left to revalidate or serve stale.
// Server-side source files must never be downloadable, even if one is
// uploaded into public/ by mistake (it happened once with server.js).
app.use((req, res, next) => {
  if (/^\/(server|swiss|swiss_print|schedule_print|backup|cloud_backup|report_print|age_utils|custom_report|security)\.js$/i.test(req.path) || /^\/(package(-lock)?\.json|\.env)$/i.test(req.path)) {
    return res.status(404).end();
  }
  next();
});

// Simulation requests reuse the real tournament handlers: /api/sim/:simId/admin/tournaments/:eventId/...
// is rewritten to /api/admin/tournaments/:eventId/... and flagged, so requireStaffRole can swap in
// the simulation's private data. Only the listed tournament sub-routes can be reached this way.
const SIM_REWRITE_RE = /^\/api\/sim\/(\d+)\/admin\/tournaments\/(\d+)((?:\/(?:teams|seed-order|seeding|seed-by-rating|schedule|generate|reseed|casual-status|group-result|attendance|generate-knockout|knockout-result|match-scorers|awards|award-points|import-teams|categories|swiss\/(?:next-round|undo-round|result|swap|withdraw|info|settings)))?)(\?.*)?$/;
app.use((req, res, next) => {
  if (req.url.startsWith("/api/sim/")) {
    const m = SIM_REWRITE_RE.exec(req.url);
    if (m) {
      req.simId = Number(m[1]);
      req.simEventId = Number(m[2]);
      req.url = "/api/admin/tournaments/" + m[2] + (m[3] || "") + (m[4] || "");
    }
  }
  next();
});
app.use(
  express.static(path.join(__dirname, "public"), {
    // Everything is no-store so a deploy shows up immediately - except video:
    // Safari (and some Chrome builds) refuse to play, or show a black 0:00
    // player for, media served with no-store because they need to cache the
    // stream to range-request / seek it. "no-cache" still re-validates with
    // the ETag on every use (so a replaced video is picked up) but lets the
    // browser keep the bytes it needs.
    setHeaders: (res, filePath) =>
      res.setHeader("Cache-Control", /\.(mp4|webm|m4v|mov|mp3|m4a|ogg)$/i.test(filePath) ? "no-cache" : "no-store"),
  })
);
// Uploaded photos (event covers/recaps/gallery, branding logo) live on the
// persistent data/ volume, not under public/ - see the comment above
// EVENT_UPLOADS_DIR below for why. This mount keeps their public URLs at
// the same "/uploads/..." prefix clients already have stored, just backed
// by data/uploads/ instead of public/uploads/.
// Uploaded Videos-page files are only reachable through /api/videos/:id/file (it checks who may watch).
app.use("/uploads/videos", (req, res) => res.status(404).end());
app.use(
  "/uploads",
  express.static(path.join(__dirname, "data", "uploads"), {
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
  })
);

// ------------------------------------------------------ event photo uploads --
// Event cover photos, after-event recap photos, and gallery photos are
// stored as plain files on disk (not base64 in db.json, to keep the JSON
// store small).
//
// IMPORTANT: these live under data/uploads/, NOT public/uploads/, and are
// served via the dedicated /uploads static route below instead of the
// public/ static mount. That's deliberate: data/ is the directory Railway's
// persistent volume is mounted at (same place db.json and its backups live
// - see DB_PATH/DB_BACKUP_DIR above/below), which survives redeploys.
// public/ is rebuilt from git on every deploy and does NOT survive - files
// written there (as this used to do) get silently wiped the next time the
// app redeploys, leaving old photo URLs 404ing. The URL path handed out to
// clients is still "/uploads/events/..." / "/uploads/branding/..." (see the
// static mount below), so nothing elsewhere in the app or in already-stored
// URLs needed to change - only where the bytes physically live.
const EVENT_UPLOADS_DIR = path.join(__dirname, "data", "uploads", "events");
fs.mkdirSync(EVENT_UPLOADS_DIR, { recursive: true });

const eventPhotoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, EVENT_UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const safeExt = [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext) ? ext : ".jpg";
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
  },
});
const uploadEventPhoto = multer({
  storage: eventPhotoStorage,
  limits: { fileSize: 8 * 1024 * 1024, files: 10 }, // 8MB/file, up to 10 files at once
  fileFilter: (req, file, cb) => {
    if (!/^image\//.test(file.mimetype)) return cb(new Error("Only image files are allowed"));
    cb(null, true);
  },
});

// ---------------------------------------------------- hero banner video ---
// The hero banner can optionally have a background video alongside its
// existing photo - two different file fields ("photo" and "video") in one
// multipart form, so this needs its own multer instance whose fileFilter
// branches on which field a given file arrived in; uploadEventPhoto above
// can't be reused since it only ever expects a single image field. Lives
// under data/uploads/ (the persistent-volume directory - see the comment
// above EVENT_UPLOADS_DIR) via its own "hero" subfolder, same reasoning.
const HERO_VIDEO_UPLOADS_DIR = path.join(__dirname, "data", "uploads", "hero");
fs.mkdirSync(HERO_VIDEO_UPLOADS_DIR, { recursive: true });
const heroMediaStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, file.fieldname === "video" ? HERO_VIDEO_UPLOADS_DIR : EVENT_UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (file.fieldname === "video") {
      const safeExt = [".mp4", ".webm", ".mov"].includes(ext) ? ext : ".mp4";
      return cb(null, `hero-video-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
    }
    const safeExt = [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext) ? ext : ".jpg";
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
  },
});
const uploadHeroMedia = multer({
  storage: heroMediaStorage,
  // 60MB covers a short, reasonably-compressed hero clip without letting a
  // single upload eat a large slice of the 500MB persistent volume - the
  // handler below also deletes the previous video file whenever it's
  // replaced or removed, so re-uploads don't pile up as orphaned files the
  // way small photo replacements elsewhere in this app harmlessly do.
  limits: { fileSize: 60 * 1024 * 1024, files: 2 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === "video") {
      if (!/^video\//.test(file.mimetype)) return cb(new Error("Only video files (MP4, WebM, or MOV) are allowed"));
      return cb(null, true);
    }
    if (!/^image\//.test(file.mimetype)) return cb(new Error("Only image files are allowed"));
    cb(null, true);
  },
});

// -------------------------------------------------- event cover/recap video --
// Same idea as the hero banner's video above: an event's cover (shown while
// it's upcoming) and its after-event recap can each optionally carry a short
// video alongside their existing photo(s). These reuse EVENT_UPLOADS_DIR
// rather than a separate folder - cover/recap photos already share that one
// persistent-volume directory, and the video files here are just
// differently-prefixed random filenames living alongside them.
const eventMediaStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, EVENT_UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (file.fieldname === "coverVideo" || file.fieldname === "recapVideo") {
      const safeExt = [".mp4", ".webm", ".mov"].includes(ext) ? ext : ".mp4";
      return cb(null, `event-video-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
    }
    const safeExt = [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext) ? ext : ".jpg";
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
  },
});
const eventMediaFileFilter = (req, file, cb) => {
  if (file.fieldname === "coverVideo" || file.fieldname === "recapVideo") {
    if (!/^video\//.test(file.mimetype)) return cb(new Error("Only video files (MP4, WebM, or MOV) are allowed"));
    return cb(null, true);
  }
  if (!/^image\//.test(file.mimetype)) return cb(new Error("Only image files are allowed"));
  cb(null, true);
};
// Cover: one photo + one video per request. Recap: up to 10 photos + one
// video. Same 60MB/file ceiling as the hero video, for the same reason (see
// uploadHeroMedia above) - the handlers below also delete the previous video
// on disk whenever a new one replaces it, so re-uploads don't pile up.
const uploadEventCoverMedia = multer({
  storage: eventMediaStorage,
  // Cover photo + cover video + the event's own WhatsApp group QR image.
  limits: { fileSize: 60 * 1024 * 1024, files: 3 },
  fileFilter: eventMediaFileFilter,
});
const uploadEventRecapMedia = multer({
  storage: eventMediaStorage,
  limits: { fileSize: 60 * 1024 * 1024, files: 11 },
  fileFilter: eventMediaFileFilter,
});

// ------------------------------------------------------------- branding ---
// Admin-set logo, stored on disk the same way event photos are - see the
// data/ vs public/ note above the event-uploads block.
const BRANDING_UPLOADS_DIR = path.join(__dirname, "data", "uploads", "branding");
fs.mkdirSync(BRANDING_UPLOADS_DIR, { recursive: true });
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// ---------------------------------------------------------- landing page ---
// Every section the Events landing page can show, all reorderable and
// toggleable the same way (see PUT /api/admin/landing/sections below). This
// used to force "events" permanently on - members still have the Register
// tab's own card grid (see startRegisterFlow()/renderRegisterEventsGrid()
// in app.js) as an always-available way to sign up even with this section
// hidden from the landing page, so there's no dead end if an admin does.
const LANDING_SECTION_KEYS = ["hero", "events", "annual", "about", "news", "community", "spotlight", "gallery", "sponsors", "whatsapp", "contact"];

const brandingLogoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, BRANDING_UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    // Deliberately no .svg here: an SVG can carry an embedded <script>/event
    // handler, and this file is served back same-origin at /uploads/... - a
    // raster-only allowlist means there's nothing in the file format itself
    // that could execute, on top of (not instead of) the CSP already in
    // place. Anything not on this list is coerced to .png rather than
    // rejected outright, matching the pre-existing image/* mimetype check
    // below (a non-image with a spoofed image/* Content-Type still can't
    // end up with a script-capable extension).
    const safeExt = [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext) ? ext : ".png";
    cb(null, `logo-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
  },
});
const uploadLogo = multer({
  storage: brandingLogoStorage,
  limits: { fileSize: 3 * 1024 * 1024 }, // 3MB is plenty for a logo
  fileFilter: (req, file, cb) => {
    if (!/^image\//.test(file.mimetype) || file.mimetype === "image/svg+xml") {
      return cb(new Error("Only JPG, PNG, WEBP, or GIF image files are allowed"));
    }
    cb(null, true);
  },
});
// Derives the darker shade used for gradients/hover states from a single
// admin-picked primary color, so the admin only ever has to choose one
// "primary" swatch instead of two - mirrors how --red/--red-dark were two
// hand-picked shades of the same color in the original stylesheet.
function darkenHex(hex, factor = 0.72) {
  const m = HEX_COLOR_RE.exec(hex);
  if (!m) return hex;
  const num = parseInt(hex.slice(1), 16);
  const channel = (shift) => Math.round(((num >> shift) & 255) * factor);
  const toHex = (n) => n.toString(16).padStart(2, "0");
  return `#${toHex(channel(16))}${toHex(channel(8))}${toHex(channel(0))}`;
}

// -------------------------------------------------------- member import ---
// Members are imported/exported as .xlsx (not saved to disk - parsed straight
// from memory, since the file itself doesn't need to persist anywhere).
const uploadMembersFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB is plenty for a member roster
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (![".xlsx", ".xls"].includes(ext)) return cb(new Error("Please upload an .xlsx file"));
    cb(null, true);
  },
});

// ---------------------------------------------------------------- storage --
// On a brand-new deploy (e.g. a fresh Railway volume with nothing on it
// yet), data/db.json won't exist at all - readDb() below has no fallback
// and would crash the whole app on boot. This creates a clean starter file
// (same shape as a freshly-reset local install: default points rules and
// redemption ladder, everything else empty) the very first time, and is a
// complete no-op if the file is already there - so it's always safe to run,
// local Mac installs included.
function ensureDbFile() {
  if (fs.existsSync(DB_PATH)) return;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const starterDb = {
    rules: {
      participation: 100,
      earlyBonus: 10,
      positionBonus: { 1: 1000, 2: 750, 3: 500, 4: 350, 5: 250, 6: 150 },
    },
    ladder: [
      {
        tier: 1,
        pointsRequired: 1500,
        rewardEn: "Starter reward",
        rewardAr: "مكافأة بداية بسيطة",
        descEn: "A small product or a match ticket at the stadium",
        descAr: "منتج صغير أو تذكرة حضور مباراة في الاستاد",
        approverEn: "Committee Secretary (direct)",
        approverAr: "مقرر اللجنة (مباشرة)",
      },
      {
        tier: 2,
        pointsRequired: 4000,
        rewardEn: "Club product / discount",
        rewardAr: "منتج نادي أو خصم",
        descEn: "A club product, or a discount from sponsors/restaurants inside the club",
        descAr: "منتج النادي، أو خصم من الرعاة أو المطاعم داخل النادي",
        approverEn: "Committee Secretary (direct)",
        approverAr: "مقرر اللجنة (مباشرة)",
      },
      {
        tier: 3,
        pointsRequired: 7000,
        rewardEn: "Academy discount",
        rewardAr: "خصم أكاديمية",
        descEn: "A discount on the favorite sport's academy program (duration TBD)",
        descAr: "خصم على برنامج أكاديمية الرياضة المفضلة (مدة تُحدَّد لاحقاً)",
        approverEn: "Head of Recreational Sports Committee",
        approverAr: "رئيس لجنة الرياضة الترفيهية",
      },
      {
        tier: 4,
        pointsRequired: 10000,
        rewardEn: "4-day family match package",
        rewardAr: "باقة 4 أيام حضور مباريات",
        descEn: "4 tickets x 4 official local matches",
        descAr: "4 تذاكر × 4 مباريات محلية رسمية",
        approverEn: "Head of Recreational Sports Committee",
        approverAr: "رئيس لجنة الرياضة الترفيهية",
      },
      {
        tier: 5,
        pointsRequired: 20000,
        rewardEn: "7-day family match package",
        rewardAr: "باقة 7 أيام حضور مباريات",
        descEn: "4 tickets x 7 matches: 3 local + 4 non-local, box/premium seating",
        descAr: "4 تذاكر × 7 مباريات: 3 محلية و4 غير محلية، مقصورة أو درجة متقدمة",
        approverEn: "Head of Recreational Sports Committee",
        approverAr: "رئيس لجنة الرياضة الترفيهية",
      },
      {
        tier: 6,
        pointsRequired: 25000,
        rewardEn: "Player meeting or official jersey",
        rewardAr: "لقاء لاعب أو قميص رسمي",
        descEn: "A meeting with a first-team player of the favorite sport, or the official Al Ahly jersey",
        descAr: "لقاء أحد لاعبي الفريق الأول للرياضة المفضلة، أو قميص الأهلي الرسمي",
        approverEn: "First-team management + Committee Head + Higher Committee",
        approverAr: "إدارة الفريق الأول + رئيس اللجنة + اللجنة العليا",
      },
      {
        tier: 7,
        pointsRequired: 40000,
        rewardEn: "Photo session with first team",
        rewardAr: "جلسة تصوير مع الفريق الأول",
        descEn: "A photo session with the first team for the favorite sport",
        descAr: "جلسة تصوير مع الفريق الأول للرياضة المفضلة",
        approverEn: "First-team management + Committee Head + Higher Committee (prior approval)",
        approverAr: "إدارة الفريق الأول + رئيس اللجنة + اللجنة العليا (موافقة مسبقة)",
      },
    ],
    events: [],
    members: {},
    staffAccounts: {},
    registrations: [],
    redemptions: [],
    nextIds: { event: 1, registration: 1, redemption: 1, dependent: 1, chatMessage: 1, newsPost: 1, spotlight: 1, publicInquiry: 1, pointAdjustment: 1 },
    chatMessages: [],
    pointAdjustments: [],
    newsPosts: [],
    spotlights: [],
    publicInquiries: [],
    settings: { pointsVisibleToMembers: true },
    sessions: {},
  };
  fs.writeFileSync(DB_PATH, JSON.stringify(starterDb, null, 2));
  console.log(`No data file found at ${DB_PATH} - created a fresh starter database.`);
}
ensureDbFile();

// Default Terms & Conditions text (bilingual) - see the termsAndConditions
// block inside readDb() below. Editable afterward by an admin from
// Settings -> Terms & Conditions (PUT /api/admin/terms); this is only the
// starting text for a deploy that has never touched it. Drafted to cover
// the two things the committee asked for: the member is responsible for
// the accuracy of their own data, and agrees it may be shared with the
// committee (the platform's admins/staff) for running the club's
// activities - not a substitute for the committee's own legal review.
const DEFAULT_TERMS_AR = `الشروط والأحكام - منصة ماي أهلاوي

مرحبًا بك في منصة "ماي أهلاوي"، المنصة الإلكترونية للتسجيل في فعاليات لجنة الرياضة الترفيهية بالنادي الأهلي - التجمع الخامس. باستخدامك لهذه المنصة أو إنشائك لحساب عضوية عليها، فإنك توافق على الشروط والأحكام التالية:

1. دقة البيانات ومسؤولية العضو
يلتزم العضو بإدخال بيانات صحيحة ودقيقة ومحدّثة عند التسجيل (رقم العضوية، الاسم، رقم الهاتف، البريد الإلكتروني، وأي بيانات أخرى يُطلب إدخالها)، ويتحمل وحده كامل المسؤولية عن أي معلومات غير صحيحة أو غير مكتملة أو قديمة يقوم بإدخالها أو الإبقاء عليها، بما في ذلك أي أثر يترتب على ذلك في التسجيل بالفعاليات أو احتساب النقاط أو التواصل معه.

2. مشاركة البيانات مع اللجنة
يوافق العضو على أن بيانات حسابه (بياناته الشخصية، سجل تسجيله وحضوره في الفعاليات، رصيد ومسيرة نقاطه، وأي بيانات أخرى ذات صلة) قد تُعرض وتُشارَك مع أعضاء لجنة الرياضة الترفيهية (الإداريين والمشرفين المخوَّلين على المنصة) وذلك حصرًا للأغراض الإدارية والتنظيمية المرتبطة بتشغيل الفعاليات والبطولات وإدارة نظام النقاط والتواصل مع الأعضاء، ولن تُستخدم بياناته لأي غرض تجاري أو تُشارَك مع أي جهة خارج نطاق عمل اللجنة.

3. حماية بيانات الدخول
يلتزم العضو بالحفاظ على سرية كلمة المرور الخاصة بحسابه وعدم مشاركتها مع أي شخص آخر، ويتحمل مسؤولية أي نشاط يتم من خلال حسابه.

4. استخدام المنصة
يلتزم العضو باستخدام المنصة للأغراض المخصصة لها فقط، وعدم إدخال بيانات لأشخاص آخرين دون علمهم أو موافقتهم (باستثناء أفراد الأسرة الذين يقوم بتسجيلهم كتابعين على حسابه الخاص).

5. تحديث الشروط والأحكام
يجوز للجنة تحديث هذه الشروط والأحكام من وقت لآخر بما يتناسب مع تطوّر المنصة وخدماتها. عند إجراء أي تحديث جوهري، سيُطلب من جميع الأعضاء - الحاليين والجدد - مراجعة النص المُحدَّث والموافقة عليه مجددًا قبل متابعة استخدام المنصة.

6. الإقرار بالموافقة
بإنشاء حساب على المنصة، أو بالضغط على "أوافق" عند ظهور نص مُحدَّث، يُقر العضو بأنه قرأ هذه الشروط والأحكام وفهمها ووافق عليها بالكامل.`;

const DEFAULT_TERMS_EN = `Terms & Conditions - MyAhlawy Platform

Welcome to MyAhlawy, the online registration platform for the Recreational Sports Committee at Al Ahly Club - Fifth Settlement. By using this platform or creating a membership account on it, you agree to the following terms:

1. Data accuracy and member responsibility
The member is responsible for entering accurate, correct, and up-to-date information when registering (membership number, name, phone number, email, and any other requested details), and bears sole responsibility for any incorrect, incomplete, or outdated information they enter or leave on file, including any effect this has on event registration, points calculation, or being contacted.

2. Sharing data with the committee
The member agrees that their account data (personal details, event registration and attendance history, points balance and history, and any other related data) may be viewed and shared with members of the Recreational Sports Committee (the platform's authorized admins and staff), strictly for administrative purposes related to running events and tournaments, managing the points system, and communicating with members. This data will not be used for any commercial purpose or shared with any party outside the committee's work.

3. Protecting login details
The member must keep their account password confidential and must not share it with anyone else, and is responsible for any activity carried out through their account.

4. Using the platform
The member agrees to use the platform only for its intended purposes, and not to enter data for other people without their knowledge or consent (except for family members they register as dependents on their own account).

5. Updating these terms
The committee may update these Terms & Conditions from time to time as the platform and its services evolve. Following any material update, every member - existing and new - will be asked to review and re-accept the updated text before continuing to use the platform.

6. Acknowledgment of agreement
By creating an account on the platform, or by clicking "I Agree" when an updated version is shown, the member acknowledges that they have read, understood, and fully agree to these Terms & Conditions.`;

// Date of birth: stored as YYYY-MM-DD on a member or a family member
// (dependent). When one is on file the age group is DERIVED from it - so it
// rolls over by itself when someone has a birthday - and the stored ageGroup
// is simply refreshed on every read. People without a date of birth keep the
// age group they (or an admin) chose.
function syncBirthAndAgeGroup(person) {
  const birth = AgeUtils.parseBirthDate(person.birthDate);
  person.birthDate = birth;
  if (birth) person.ageGroup = AgeUtils.ageInfo(person).ageGroup;
}

// Gender: "male" | "female" | "" (not set). Used to limit an event to one gender
// (e.g. the girls-only Red Rose Cup); optional everywhere else.
function sanitizeGender(v) {
  const g = String(v == null ? "" : v).trim().toLowerCase();
  return g === "male" || g === "female" ? g : "";
}

// { birthDate, birthYear, age } for API output (age as of today, Cairo).
function ageFields(person) {
  const i = AgeUtils.ageInfo(person);
  return { birthDate: i.birthDate, birthYear: i.birthYear, age: i.age };
}

function readDb() {
  const db = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
  db.staffAccounts = db.staffAccounts || {};
  // Backward-compatible defaults for events created before photos/descriptions/
  // recap existed, so older data never crashes the newer frontend.
  db.events = (db.events || []).map((ev) => ({
    descriptionEn: "",
    descriptionAr: "",
    coverPhoto: "",
    coverVideo: "",
    // The WhatsApp group QR code for this specific event/activity - an
    // uploaded image (the club exports these from WhatsApp itself), shown to
    // anyone viewing the event so they can scan it to join that event's
    // group. Independent of coverPhoto/coverVideo.
    whatsappQr: "",
    minCapacity: null,
    maxCapacity: null,
    startTime: null,
    endTime: null,
    endDate: null,
    // Sub-activities: an event day (e.g. "Sports Entertainment Day - New
    // Cairo") can have any number of activities nested under it
    // (parentEventId points at the parent). allowMultipleActivities is set
    // on the PARENT and controls whether one person can register for more
    // than one of its sibling activities.
    parentEventId: null,
    allowMultipleActivities: false,
    ...ev,
    recap: { descriptionEn: "", descriptionAr: "", photos: [], video: "", ...(ev.recap || {}) },
  }));
  // Backward-compatible default for registrations created before the
  // waiting-list feature existed - they were all "confirmed" spots.
  db.registrations = (db.registrations || []).map((r) => ({ waitlisted: false, ...r }));
  // Backward-compatible defaults for members created before family members
  // (dependents) existed.
  for (const key of Object.keys(db.members || {})) {
    if (!Array.isArray(db.members[key].dependents)) db.members[key].dependents = [];
    // Backward-compatible default for dependents created before the
    // "identify the family member" relationship label existed.
    for (const dep of db.members[key].dependents) {
      if (typeof dep.relationship !== "string") dep.relationship = "";
      // Backward-compatible defaults for dependents created before their own
      // optional phone/email existed - a plain contact record (shown to
      // staff/admin, e.g. on the Member Directory) rather than a login of
      // their own; there's no notification system in this app yet (for
      // members OR dependents) that sends to either, so for now these are
      // just stored for reference.
      if (typeof dep.phone !== "string") dep.phone = "";
      if (typeof dep.email !== "string") dep.email = "";
      // Age group is mandatory for new family members; ones added earlier
      // simply have none yet ("") and get a non-blocking reminder.
      if (typeof dep.ageGroup !== "string") dep.ageGroup = "";
      syncBirthAndAgeGroup(dep);
    }
    syncBirthAndAgeGroup(db.members[key]);
    // Terms & Conditions acceptance: a member who signed up before this
    // feature existed has never accepted anything, so they default to
    // version 0 - always behind the real db.termsAndConditions.version
    // (which starts at 1), so the login gate below correctly asks them to
    // review and accept once, the same as any existing member would after
    // the committee updates the text.
    if (typeof db.members[key].termsAcceptedVersion !== "number") db.members[key].termsAcceptedVersion = 0;
    // Nickname: optional, unique-across-the-platform display name a member
    // can set for themselves (see POST/DELETE /api/me/nickname below) -
    // shown instead of their real name on public-facing surfaces only
    // (community leaderboard, public tournament pages/big-screen/live-
    // matches); admin-facing views always show the real name. Defaults to
    // unset for every member created before this feature existed.
    if (typeof db.members[key].nickname !== "string") db.members[key].nickname = "";
    // Club ID: the number printed on the physical membership card, which the
    // club issues ONE OF PER FAMILY (not per person) - so it's distinct from
    // membershipNumber, which is this app's unique per-ACCOUNT key. Defaults
    // to the member's own membershipNumber for every account created before
    // this existed, which is exactly correct: they were (and remain) the
    // only account under that card number, so nothing changes for them. See
    // POST /api/auth/signup below for how a second family member gets their
    // own account under the same clubId, and poolingKey() for how accounts
    // sharing a clubId automatically pool points with no extra setup.
    if (typeof db.members[key].clubId !== "string" || !db.members[key].clubId.trim()) {
      db.members[key].clubId = key;
    }
    // Member type: a self-declared social role - "main" (عضو اساسي, the
    // family's actual card holder) or "follower" (عضو تابع, another family
    // member signing up under the same clubId) - independent of which of
    // them technically ended up with the bare clubId as their own
    // membershipNumber (see nextFamilyAccountId() and POST /api/auth/signup
    // below). Defaults to "main" for every account created before this
    // existed, which is harmless either way since it's purely descriptive
    // and never affects pooling (that's still driven by clubId itself).
    if (db.members[key].memberType !== "main" && db.members[key].memberType !== "follower") {
      db.members[key].memberType = "main";
    }
    // Only meaningful for a "follower" member - who they are relative to
    // the family's main member (Father/Son/Other free text, same list as
    // the dependents relationship field). Always empty for "main".
    if (typeof db.members[key].relationshipToMain !== "string") {
      db.members[key].relationshipToMain = "";
    }
  }
  db.nextIds = db.nextIds || {};
  db.nextIds.dependent = db.nextIds.dependent || 1;
  db.nextIds.chatMessage = db.nextIds.chatMessage || 1;
  db.chatMessages = db.chatMessages || [];
  // Public contact-form submissions - see the PUBLIC CONTACT FORM section
  // further down for why this is separate from chatMessages above (no
  // account/login needed to send one).
  db.nextIds.publicInquiry = db.nextIds.publicInquiry || 1;
  db.publicInquiries = db.publicInquiries || [];
  db.nextIds.newsPost = db.nextIds.newsPost || 1;
  db.newsPosts = db.newsPosts || [];
  db.nextIds.spotlight = db.nextIds.spotlight || 1;
  db.spotlights = db.spotlights || [];
  // Committee page: public, no-login roster of committee members (photo,
  // bilingual name + personal title) grouped into three fixed tiers - "top",
  // "higher", "committee" - see COMMITTEE_TIERS below for their display
  // labels. `order` controls position within a tier (lower first); assigned
  // sequentially on creation, adjustable via the move-up/down admin
  // endpoints - see POST/PUT/DELETE /api/admin/committee below.
  db.nextIds.committeeMember = db.nextIds.committeeMember || 1;
  // Videos page (public, no login): see the VIDEOS section further down.
  db.nextIds.video = db.nextIds.video || 1;
  db.videos = db.videos || [];
  if (!db.videosSeeded) {
    // The how-to clips that already ship with the site get a card on first run so the page is not empty.
    const seed = [
      ["كيف تسجّل في منصة أهلاوي", "How to register on MyAhlawy", "start", "/videos/how-to-register-ar.mp4", ""],
      ["كيف تضيف فردًا من عائلتك", "How to add a family member", "start", "/videos/how-to-add-family-ar.mp4", "/videos/how-to-add-family-poster.jpg"],
      ["كيف تسجّل فردًا من عائلتك في فعالية", "How to register a family member for an event", "activities", "/videos/how-to-register-family-ar.mp4", "/videos/how-to-register-family-poster.jpg"],
      ["رمز الدخول QR: أين تجده وكيف تستخدمه (عربي)", "Entry QR code: where to find it and how to use it (Arabic)", "activities", "/videos/how-to-qr-entry-ar.mp4", "/videos/how-to-qr-entry-ar-poster.jpg"],
      ["رمز الدخول QR: أين تجده وكيف تستخدمه (إنجليزي)", "Entry QR code: where to find it and how to use it (English)", "activities", "/videos/how-to-qr-entry-en.mp4", "/videos/how-to-qr-entry-en-poster.jpg"],
    ];
    seed.forEach(([titleAr, titleEn, category, file, poster], i) =>
      db.videos.push({ id: db.nextIds.video++, titleEn, titleAr, descEn: "", descAr: "", category, visibility: "public", file, poster, order: i, sizeBytes: 0, createdAt: new Date().toISOString() })
    );
    db.videosSeeded = true;
  }
  db.committee = db.committee || [];
  // Admin-editable section titles for the three tiers above - not baked
  // into i18n like most static UI text, since these are the club's own
  // organizational naming (e.g. is the base one "Committee" or "Recreational
  // Sports Committee"?) and the admin should be able to fix them
  // directly rather than asking for a code change every time. Starter
  // defaults below are placeholders the admin can edit any time from the
  // Committee admin card - see PUT /api/admin/committee/tier-labels.
  db.committeeTierLabels = db.committeeTierLabels || {};
  const COMMITTEE_TIER_LABEL_DEFAULTS = {
    supreme: { nameEn: "Supreme Committee for Committees", nameAr: "اللجنة العليا للجان" },
    top: { nameEn: "Top Committee", nameAr: "اللجنة العليا" },
    higher: { nameEn: "Higher Committee", nameAr: "اللجنة الأعلى" },
    committee: { nameEn: "Committee", nameAr: "اللجنة" },
  };
  for (const tier of Object.keys(COMMITTEE_TIER_LABEL_DEFAULTS)) {
    const existingLabel = db.committeeTierLabels[tier] || {};
    db.committeeTierLabels[tier] = {
      nameEn: typeof existingLabel.nameEn === "string" && existingLabel.nameEn ? existingLabel.nameEn : COMMITTEE_TIER_LABEL_DEFAULTS[tier].nameEn,
      nameAr: typeof existingLabel.nameAr === "string" && existingLabel.nameAr ? existingLabel.nameAr : COMMITTEE_TIER_LABEL_DEFAULTS[tier].nameAr,
    };
  }
  // One-time: Eng. Waleed Mabrouk (Head of the Supreme Committee for Committees) moves up into the new "supreme" section,
  // above the committee president. Runs once; after that the admin controls the tier from the Committee admin card.
  if (!db.committeeSupremeMigrated) {
    for (const m of db.committee) {
      if (m.tier === "supreme") continue;
      if (/waleed\s+mabrouk/i.test(m.nameEn || "") || /وليد\s+مبروك/.test(m.nameAr || "")) { m.tier = "supreme"; m.order = -1; }
    }
    db.committeeSupremeMigrated = true;
  }
  // Tournaments: at most one per event, generates a group stage and/or
  // knockout bracket from that event's confirmed registrations (or from
  // teams the admin groups them into). See the "TOURNAMENTS" section below
  // for the full data model and bracket-math helpers.
  db.nextIds.tournament = db.nextIds.tournament || 1;
  db.tournaments = db.tournaments || [];
  // Tournament simulations (practice runs) - fully isolated copies, see the SIMULATION block.
  db.simulations = db.simulations || [];
  db.nextIds.simulation = db.nextIds.simulation || 1;
  // Teams that players register as (events with team registration switched on).
  db.nextIds.eventTeam = db.nextIds.eventTeam || 1;
  db.eventTeams = db.eventTeams || [];
  // Global feature toggles the admin controls - currently just whether the
  // points system is surfaced to members at all. Points still accumulate
  // server-side either way; this only controls what members see.
  db.settings = db.settings || {};
  if (typeof db.settings.pointsVisibleToMembers !== "boolean") db.settings.pointsVisibleToMembers = true;
  // Points start date (admin-controlled): events dated before it earn no
  // points and redemptions requested before it are ignored. "" = no cutoff.
  if (typeof db.settings.pointsStartDate !== "string") db.settings.pointsStartDate = "";
  if (db.settings.pointsStartEventId === undefined) db.settings.pointsStartEventId = null;
  // Manual point corrections made by the admin (+/- with a reason).
  db.pointAdjustments = db.pointAdjustments || [];
  // Custom reports the admin saved from the report builder.
  if (!Array.isArray(db.savedReports)) db.savedReports = [];
  db.nextIds.savedReport = db.nextIds.savedReport || 1;
  db.nextIds.pointAdjustment = db.nextIds.pointAdjustment || 1;
  // Members who asked the committee for a new password by mobile number.
  if (!Array.isArray(db.resetRequests)) db.resetRequests = [];
  db.nextIds.resetRequest = db.nextIds.resetRequest || 1;
  // "Alert from members": channel switches, the time of the last email/SMS alert, and a short delivery log.
  db.alertSettings = Object.assign({ emailEnabled: true, smsEnabled: true, lastSentAt: null, siteUrl: "" }, db.alertSettings || {});
  if (!Array.isArray(db.alertLog)) db.alertLog = [];
  db.nextIds.alertLog = db.nextIds.alertLog || 1;
  // Member notifications (portal inbox + email queue), committee announcements, one-time password-reset links.
  if (!Array.isArray(db.notifications)) db.notifications = [];
  if (!Array.isArray(db.announcements)) db.announcements = [];
  if (!Array.isArray(db.resetTokens)) db.resetTokens = [];
  if (!db.mailStats || typeof db.mailStats !== "object") db.mailStats = { day: "", sent: 0 };
  db.nextIds.notification = db.nextIds.notification || (db.notifications.reduce((a, n) => Math.max(a, n.id || 0), 0) + 1);
  db.nextIds.announcement = db.nextIds.announcement || (db.announcements.reduce((a, n) => Math.max(a, n.id || 0), 0) + 1);
  // Branding: admin-set primary/accent colors and an optional logo, applied
  // across every page (they're just CSS custom properties overridden at
  // runtime). Defaults match the original hardcoded styles.css values, so a
  // deploy that's never touched this setting looks identical to before.
  db.settings.theme = db.settings.theme || {};
  if (!HEX_COLOR_RE.test(db.settings.theme.primaryColor || "")) db.settings.theme.primaryColor = "#8B0000";
  if (!HEX_COLOR_RE.test(db.settings.theme.accentColor || "")) db.settings.theme.accentColor = "#C9A227";
  if (typeof db.settings.theme.logoUrl !== "string") db.settings.theme.logoUrl = "";
  // Landing page customization: an editable hero banner, an optional About
  // block, a sponsors/partners strip, a photo gallery, and the order/
  // visibility of every section on the Events landing page. Defaults here
  // reproduce the page exactly as it looked before this existed (hero,
  // events, news, community, spotlight all on; about/gallery/sponsors off
  // until the admin fills them in and switches them on), so a deploy that's
  // never touched this setting looks identical to before.
  db.landingPage = db.landingPage || {};
  db.landingPage.hero = db.landingPage.hero || {};
  if (typeof db.landingPage.hero.headlineEn !== "string") db.landingPage.hero.headlineEn = "Welcome to MyAhlawy";
  if (typeof db.landingPage.hero.headlineAr !== "string") db.landingPage.hero.headlineAr = "أهلاً بكم في ماي أهلاوي";
  if (typeof db.landingPage.hero.taglineEn !== "string") {
    db.landingPage.hero.taglineEn = "Register for club sports activities, earn points, and stay connected with the community.";
  }
  if (typeof db.landingPage.hero.taglineAr !== "string") {
    db.landingPage.hero.taglineAr = "سجّل في الأنشطة الرياضية بالنادي، اجمع النقاط، وابقَ على تواصل مع المجتمع.";
  }
  // Optional full-bleed background photo behind the hero banner text - off
  // (empty string) by default, same "self-healing" pattern as every other
  // optional landing-page photo field, so an existing deploy that's never
  // set one just keeps showing the plain color gradient it already had.
  if (typeof db.landingPage.hero.photo !== "string") db.landingPage.hero.photo = "";
  // Optional background video, same on/off-by-empty-string pattern as the
  // photo above. When both are set, the video takes priority and the photo
  // is used as its <video poster> (shown while the video loads, and as the
  // fallback for a browser that can't play it) - see applyHeroMedia() in
  // app.js and the public landing-page rendering there.
  if (typeof db.landingPage.hero.video !== "string") db.landingPage.hero.video = "";
  db.landingPage.about = db.landingPage.about || {};
  if (typeof db.landingPage.about.titleEn !== "string") db.landingPage.about.titleEn = "About us";
  if (typeof db.landingPage.about.titleAr !== "string") db.landingPage.about.titleAr = "من نحن";
  if (typeof db.landingPage.about.bodyEn !== "string") db.landingPage.about.bodyEn = "";
  if (typeof db.landingPage.about.bodyAr !== "string") db.landingPage.about.bodyAr = "";
  if (typeof db.landingPage.about.photo !== "string") db.landingPage.about.photo = "";
  // WhatsApp Community block: the club's existing WhatsApp Community already
  // has its own native invite QR code / join link - this just displays it
  // (an uploaded image, since that's what the admin actually has) alongside
  // a short bilingual title/instructions. Same shape and upload pattern as
  // "about" above. `link` is kept for future-proofing (an admin who later
  // gets the real invite URL can fill it in as a tappable "Join" button
  // alongside the QR image) even though only the QR image is used today.
  db.landingPage.whatsapp = db.landingPage.whatsapp || {};
  if (typeof db.landingPage.whatsapp.titleEn !== "string") db.landingPage.whatsapp.titleEn = "Join our WhatsApp Community";
  if (typeof db.landingPage.whatsapp.titleAr !== "string") db.landingPage.whatsapp.titleAr = "انضم إلى مجتمعنا على واتساب";
  if (typeof db.landingPage.whatsapp.bodyEn !== "string") db.landingPage.whatsapp.bodyEn = "";
  if (typeof db.landingPage.whatsapp.bodyAr !== "string") db.landingPage.whatsapp.bodyAr = "";
  if (typeof db.landingPage.whatsapp.qrImage !== "string") db.landingPage.whatsapp.qrImage = "";
  if (typeof db.landingPage.whatsapp.link !== "string") db.landingPage.whatsapp.link = "";
  // One-time seed of the club's WhatsApp Community invite link (used by the landing page button and by the
  // confirmation / reminder / event-day WhatsApp messages). Seeded once, so an admin can still change or clear it.
  if (!db.landingPage.whatsapp.linkSeeded) {
    if (!db.landingPage.whatsapp.link) db.landingPage.whatsapp.link = "https://chat.whatsapp.com/IiF2wsmyiwuEUKMga84dnN";
    db.landingPage.whatsapp.linkSeeded = true;
  }
  // Links that are added to the WhatsApp confirmation / reminder / event-day messages (admin tab "Message links").
  // Seeded once with the site and the community invite; after that the admin owns the list.
  if (!Array.isArray(db.messageLinks)) {
    db.messageLinks = [
      { id: 1, titleEn: "For more information visit MyAhlawy", titleAr: "لمزيد من المعلومات زر موقع MyAhlawy", url: "https://myahlawy.com", enabled: true },
      { id: 2, titleEn: "Join our WhatsApp community", titleAr: "انضم إلى مجتمعنا على واتساب", url: db.landingPage.whatsapp.link || "https://chat.whatsapp.com/IiF2wsmyiwuEUKMga84dnN", enabled: true },
    ];
  }
  // The committee's shared WhatsApp number (members tap a button to start a chat with it).
  if (typeof db.landingPage.whatsapp.committeePhone !== "string") db.landingPage.whatsapp.committeePhone = "";
  // Public contact form block: title/intro shown above the form on the
  // landing page - same bilingual title/body pattern as "about" and
  // "whatsapp" above. The form itself needs no admin-curated content
  // beyond this text, so (unlike about/gallery/sponsors) it's on by
  // default - see defaultLandingSections below.
  db.landingPage.contact = db.landingPage.contact || {};
  if (typeof db.landingPage.contact.titleEn !== "string") db.landingPage.contact.titleEn = "Contact the Committee";
  if (typeof db.landingPage.contact.titleAr !== "string") db.landingPage.contact.titleAr = "تواصل مع اللجنة";
  if (typeof db.landingPage.contact.bodyEn !== "string") {
    db.landingPage.contact.bodyEn = "Have a question before you register? Send us a message and we'll get back to you.";
  }
  if (typeof db.landingPage.contact.bodyAr !== "string") {
    db.landingPage.contact.bodyAr = "عندك سؤال قبل التسجيل؟ ابعتلنا رسالة وهنرد عليك.";
  }
  db.landingPage.gallery = db.landingPage.gallery || [];
  db.landingPage.sponsors = db.landingPage.sponsors || [];
  db.nextIds.galleryPhoto = db.nextIds.galleryPhoto || 1;
  db.nextIds.sponsor = db.nextIds.sponsor || 1;
  // Section order/visibility - stored as an array, so array order IS render
  // order. Repairs itself if a key is missing (new deploy picking up a
  // section that didn't exist yet) or unknown (stale data) rather than
  // trusting old data blindly.
  const defaultLandingSections = [
    { key: "hero", enabled: true },
    { key: "events", enabled: true },
    // A preview (most recent few) of the same past-events data the Annual
    // Activities tab shows in full - see /api/events and isPastEvent() -
    // not admin-curated content, so it's on by default like news/community/
    // spotlight rather than off like about/gallery/sponsors.
    { key: "annual", enabled: true },
    { key: "about", enabled: false },
    { key: "news", enabled: true },
    { key: "community", enabled: true },
    { key: "spotlight", enabled: true },
    { key: "gallery", enabled: false },
    { key: "sponsors", enabled: false },
    { key: "whatsapp", enabled: false },
    // On by default, unlike whatsapp/about/gallery/sponsors above - it's a
    // functional form rather than admin-curated content, so there's
    // nothing to "fill in" first the way there is for those.
    { key: "contact", enabled: true },
  ];
  if (!Array.isArray(db.landingPage.sections)) {
    db.landingPage.sections = defaultLandingSections;
  } else {
    const known = db.landingPage.sections.filter((s) => s && LANDING_SECTION_KEYS.includes(s.key));
    const seenKeys = new Set(known.map((s) => s.key));
    for (const def of defaultLandingSections) {
      if (!seenKeys.has(def.key)) known.push(def);
    }
    db.landingPage.sections = known.map((s) => ({ key: s.key, enabled: !!s.enabled }));
  }
  db.sessions = db.sessions || {};
  // Terms & Conditions: bilingual text every member must accept - once at
  // sign-up, and again whenever the committee edits it (see PUT
  // /api/admin/terms, which bumps `version`). A member's own
  // termsAcceptedVersion (see above) is compared against this version to
  // decide whether the app should show them a blocking re-accept gate.
  // Starts at version 1 with sensible default text covering data accuracy
  // and sharing with the committee, so a deploy that's never touched this
  // still has real, effective terms rather than a blank version 0.
  db.termsAndConditions = db.termsAndConditions || {};
  if (typeof db.termsAndConditions.version !== "number") db.termsAndConditions.version = 1;
  if (typeof db.termsAndConditions.textEn !== "string") {
    db.termsAndConditions.textEn = DEFAULT_TERMS_EN;
  }
  if (typeof db.termsAndConditions.textAr !== "string") {
    db.termsAndConditions.textAr = DEFAULT_TERMS_AR;
  }
  if (typeof db.termsAndConditions.updatedAt !== "string") {
    db.termsAndConditions.updatedAt = new Date().toISOString();
  }
  db.activityLog = db.activityLog || [];
  db.securityLog = db.securityLog || [];
  db.auditHeads = db.auditHeads || {};
  db.staffInvites = db.staffInvites || {};
  db.security = db.security || {};
  return db;
}
// Platform-wide activity log, admin-only report (see GET /api/admin/activity-log
// below) - every entry is {id, at, actorType, actorId, actorName, action, details}.
// actorType is "member" | "staff"; actorId is the membership number or staff
// username; actorName is a display name captured at log time (so the report
// still reads sensibly even if that member/staff account is later renamed or
// removed). action is a short machine-readable tag (e.g. "member_login",
// "event_created"); details is a short human-readable string with the
// specifics (event name, redemption tier, etc.) - kept intentionally light
// (no full before/after diffs) since this is an activity feed, not a formal
// audit trail. Capped to the most recent ACTIVITY_LOG_MAX entries so
// db.json can't grow unbounded on a long-lived deploy - oldest entries drop
// off silently, same tradeoff already accepted for the rolling db.json
// backups above. Call sites pass the already-open `db` object and do NOT
// call writeDb() themselves - logActivity() only mutates db.activityLog in
// memory, so every call site's own writeDb() (already happening right after
// the action it's logging) persists the new entry as part of that same
// write, with no extra disk I/O per log line.
const ACTIVITY_LOG_MAX = 5000;
// Audit trail and security log are tamper-evident: every entry carries seq/prev/hash (an HMAC chain keyed
// by the server secret), so an edited, inserted or removed row shows up in Security centre > Audit trail.
const AUDIT_KEY = crypto.createHash("sha256").update("audit-chain|" + QR_SECRET).digest();
function logActivity(db, { actorType, actorId, actorName, action, details }) {
  try {
    db.auditHeads = db.auditHeads || {};
    const entry = {
      id: db.activityLog.length ? db.activityLog[db.activityLog.length - 1].id + 1 : 1,
      at: new Date().toISOString(),
      actorType,
      actorId: actorId || "",
      actorName: actorName || "",
      action,
      details: details || "",
    };
    Sec.chainAppend(db.activityLog, db.auditHeads, "activity", AUDIT_KEY, entry);
    if (db.activityLog.length > ACTIVITY_LOG_MAX) {
      db.activityLog.splice(0, db.activityLog.length - ACTIVITY_LOG_MAX);
    }
  } catch (e) {
    // Never let logging itself break the real action it's attached to.
    console.error("logActivity failed:", e.message);
  }
}
// Sign-in and security events (successful/failed logins, lockouts, 2-step codes, permission changes...).
// Same chain, separate list, with the network details the plain activity feed does not carry.
const SECURITY_LOG_MAX = 10000;
function clientInfo(req) {
  return { ip: String((req && req.ip) || "").slice(0, 60), ua: String((req && req.get && req.get("user-agent")) || "").slice(0, 200) };
}
function secLog(db, req, { type, username, severity, details }) {
  try {
    db.securityLog = db.securityLog || [];
    db.auditHeads = db.auditHeads || {};
    const last = db.securityLog[db.securityLog.length - 1];
    const ci = clientInfo(req);
    const entry = {
      id: last ? last.id + 1 : 1,
      at: new Date().toISOString(),
      type,
      username: username || "",
      severity: severity || "info",
      ip: ci.ip,
      ua: ci.ua,
      details: details || "",
    };
    Sec.chainAppend(db.securityLog, db.auditHeads, "security", AUDIT_KEY, entry);
    if (db.securityLog.length > SECURITY_LOG_MAX) db.securityLog.splice(0, db.securityLog.length - SECURITY_LOG_MAX);
  } catch (e) {
    console.error("secLog failed:", e.message);
  }
}
// Platform security settings (Security centre). Cached in memory so getSession() can apply the idle
// sign-out without reading the database; refreshed on every staff request and every save.
const SECURITY_DEFAULTS = { require2fa: "off", idleMinutes: 120, lockoutThreshold: 5, lockoutMinutes: 15 };
function normalizeSecurity(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const num = (v, min, max, d) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.min(max, Math.max(min, Math.round(Number(v)))) : d);
  return {
    require2fa: ["off", "admin", "all"].includes(r.require2fa) ? r.require2fa : SECURITY_DEFAULTS.require2fa,
    idleMinutes: num(r.idleMinutes, 0, 1440, SECURITY_DEFAULTS.idleMinutes),
    lockoutThreshold: num(r.lockoutThreshold, 3, 20, SECURITY_DEFAULTS.lockoutThreshold),
    lockoutMinutes: num(r.lockoutMinutes, 1, 1440, SECURITY_DEFAULTS.lockoutMinutes),
  };
}
let SECURITY_CFG = normalizeSecurity(null);
// Where rolling safety-net snapshots of db.json are kept - see backupDbFile()
// below. Same volume as db.json itself (data/), so it survives redeploys.
const DB_BACKUP_DIR = path.join(__dirname, "data", "backups");
// Snapshots are spaced out by time rather than taken on every single write,
// so the kept history actually spans real hours rather than being 40
// near-identical copies from one busy five-minute stretch of check-ins.
const DB_BACKUP_MIN_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const DB_BACKUP_KEEP = 48; // ~24 hours of rolling history at that spacing
let lastDbBackupAt = 0;

// Copies the CURRENT on-disk db.json into data/backups/ before it gets
// overwritten, throttled to once per DB_BACKUP_MIN_INTERVAL_MS. This is a
// separate safety net from the atomic write below: the atomic write only
// protects against a truncated/corrupt file from a crash mid-write, not
// against a write that completes fine but contains wrong data (a bug, a
// mistaken admin action) - a rolling backup lets that be rolled back to a
// recent known-good snapshot instead. Best-effort: a failure here is logged
// but never blocks the real write, since the backup is a nice-to-have, not
// the source of truth.
function backupDbFile() {
  try {
    if (!fs.existsSync(DB_PATH)) return; // nothing on disk yet to snapshot
    const now = Date.now();
    if (now - lastDbBackupAt < DB_BACKUP_MIN_INTERVAL_MS) return;
    fs.mkdirSync(DB_BACKUP_DIR, { recursive: true });
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    fs.copyFileSync(DB_PATH, path.join(DB_BACKUP_DIR, `db-${stamp}.json`));
    lastDbBackupAt = now;
    const files = fs
      .readdirSync(DB_BACKUP_DIR)
      .filter((f) => f.startsWith("db-") && f.endsWith(".json"))
      .sort(); // ISO timestamps in the filename sort chronologically
    for (let i = 0; i < files.length - DB_BACKUP_KEEP; i++) {
      fs.unlinkSync(path.join(DB_BACKUP_DIR, files[i]));
    }
  } catch (err) {
    console.error("Failed to back up data/db.json before write:", err.message);
  }
}

// Writes db.json atomically: write the new content to a temp file in the
// same directory, then rename it over the real file. A rename on the same
// filesystem is atomic, so a process kill/crash/OOM mid-write (a redeploy,
// a Railway resource limit, anything) can never leave db.json truncated or
// invalid - the file on disk is always either the old complete version or
// the new complete version, never a half-written one. Previously this was
// a plain writeFileSync straight to db.json, which had no such guarantee.
// ---- Short numbers ----------------------------------------------------------
// Member ID ("uid"): one permanent 6-digit, non-sequential number per person (every member account and
// every family member/dependent), unique across the platform. Event number ("eventNo"): a short number
// per registration, unique inside its event (1, 2, 3 ... in registration order, never reused), printed
// above the QR code and used to look someone up quickly. Both are filled in for anything that lacks one
// every time the database is saved, so old data is back-filled once and every creation path is covered.
function assignMissingIds(db) {
  if (!db || db.__sim) return false;
  let changed = false;
  const used = new Set();
  const people = [];
  for (const m of Object.values(db.members || {})) {
    people.push(m);
    for (const d of m.dependents || []) people.push(d);
  }
  for (const p of people) if (p.uid) { if (used.has(p.uid)) p.uid = ""; else used.add(p.uid); }
  for (const p of people) {
    if (p.uid) continue;
    let id;
    do { id = String(crypto.randomInt(100000, 1000000)); } while (used.has(id));
    used.add(id); p.uid = id; changed = true;
  }
  const byEvent = new Map();
  for (const r of db.registrations || []) {
    if (!byEvent.has(r.eventId)) byEvent.set(r.eventId, []);
    byEvent.get(r.eventId).push(r);
  }
  for (const [eventId, regs] of byEvent) {
    const ev = (db.events || []).find((e) => e.id === eventId);
    regs.sort((a, b) => a.id - b.id);
    const taken = new Set();
    let max = 0;
    for (const r of regs) { if (r.eventNo && !taken.has(r.eventNo)) { taken.add(r.eventNo); max = Math.max(max, r.eventNo); } else r.eventNo = 0; }
    let next = Math.max(max + 1, (ev && ev.nextRegNo) || 1);
    for (const r of regs) if (!r.eventNo) { r.eventNo = next++; changed = true; }
    if (ev && ev.nextRegNo !== next) { ev.nextRegNo = next; changed = true; }
  }
  return changed;
}
function writeDb(db) {
  // A simulation's virtual db never touches the real collections - only its own sandbox is saved.
  if (db && db.__sim) return writeSimDb(db);
  assignMissingIds(db);
  const json = JSON.stringify(db, null, 2);
  backupDbFile();
  const tmpPath = `${DB_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, json);
  fs.renameSync(tmpPath, DB_PATH);
}
// Never send a password hash back to a client.
function publicMember(m) {
  if (!m) return m;
  const { passwordHash, recoveryPinHash, claimCodeHash, passkeys, passkeyUserId, ...rest } = m;
  return { ...rest, hasRecoveryPin: !!recoveryPinHash, hasClaimCode: !!claimCodeHash, hasPasskey: Array.isArray(passkeys) && passkeys.length > 0 };
}
function publicStaff(s, db) {
  if (!s) return s;
  const { passwordHash, recoveryPinHash, totp, totpPending, backupCodes, failedLogins, ...rest } = s;
  const out = {
    ...rest,
    hasRecoveryPin: !!recoveryPinHash,
    hasPassword: !!passwordHash,
    effectiveModules: Sec.effectiveModules(s),
    twoFactorEnabled: !!(totp && totp.enabled),
    backupCodesLeft: Array.isArray(backupCodes) ? backupCodes.filter((c) => !c.used).length : 0,
  };
  if (db) out.mustSetup2fa = needs2faSetup(s, normalizeSecurity(db.security));
  return out;
}
// True when the platform requires 2-step login for this account and it has not set it up yet.
function needs2faSetup(staff, cfg) {
  if (!staff) return false;
  if (staff.totp && staff.totp.enabled) return false;
  if (cfg.require2fa === "all") return true;
  if (cfg.require2fa === "admin") return staff.role === "admin";
  return false;
}

// ------------------------------------------------------------- sessions ---
// Kept in memory for fast per-request lookups, and mirrored into db.json
// (db.sessions) so a server restart - which happens on every deploy - does
// not silently sign everyone out mid-task. Loaded back into memory once at
// startup (below); persisted again on every login/logout (rare events, so a
// full db read+write each time is cheap). Expired sessions are pruned from
// memory on the next request that touches them, same as before; a stale
// expired entry left behind in db.json is harmless since the startup loader
// filters by expiresAt.
const sessions = new Map(); // token -> { type: 'member'|'staff', id, role, expiresAt }

function persistSessions() {
  try {
    const db = readDb();
    db.sessions = {};
    for (const [token, session] of sessions.entries()) {
      db.sessions[token] = session;
    }
    writeDb(db);
  } catch (e) {
    console.error("Failed to persist sessions:", e);
  }
}
(function loadPersistedSessions() {
  try {
    const db = readDb();
    const now = Date.now();
    let restored = 0;
    for (const [token, session] of Object.entries(db.sessions || {})) {
      if (session && session.expiresAt > now) {
        session.lastSeen = now; // a restart must not count as idle time
        sessions.set(token, session);
        restored++;
      }
    }
    if (restored) console.log(`Restored ${restored} session(s) from the last run.`);
  } catch (e) {
    console.error("Failed to load persisted sessions:", e);
  }
})();

function createSession(type, id, role, req) {
  const token = crypto.randomBytes(24).toString("hex");
  const ci = clientInfo(req);
  const now = Date.now();
  sessions.set(token, { type, id, role, expiresAt: now + SESSION_TTL_MS, createdAt: now, lastSeen: now, ip: ci.ip, ua: ci.ua });
  persistSessions();
  return token;
}
function getSession(req) {
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  const now = Date.now();
  if (session.expiresAt < now) {
    sessions.delete(token);
    return null;
  }
  if (session.type === "staff") {
    // Idle sign-out (Security centre setting): a staff session nobody has touched for N minutes is closed.
    const idleMs = SECURITY_CFG.idleMinutes * 60 * 1000;
    if (idleMs > 0 && now - (session.lastSeen || session.createdAt || now) > idleMs) {
      sessions.delete(token);
      return null;
    }
    session.lastSeen = now;
  }
  return session;
}
// secure: req.secure (rather than a hardcoded true) means the cookie is
// HTTPS-only on the real deployment - where every request is HTTPS and
// req.secure is correctly reported via the trusted proxy's
// X-Forwarded-Proto header - while still working over plain http://
// during local development, where req.secure is false and a hardcoded
// `secure: true` would silently stop the browser from ever sending the
// cookie back, breaking login.
function setSessionCookie(req, res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure,
    maxAge: SESSION_TTL_MS,
  });
}

// Attaches req.member (the logged-in member's full record) or rejects.
function requireMember(req, res, next) {
  const session = getSession(req);
  if (!session || session.type !== "member") return res.status(401).json({ error: "Please log in" });
  const db = readDb();
  const member = db.members[session.id];
  if (!member || member.archivedAt) return res.status(401).json({ error: "Please log in" });
  req.db = db;
  req.member = member;
  next();
}
// Attaches req.staff (the logged-in staff/admin record). Two call shapes:
//   requireStaffRole("admin") - only role='admin' passes (unchanged from before).
//   requireStaffRole("staff") - any staff-type session passes, whatever its
//     role (unchanged from before - this was always "any staff account",
//     not literally role==='staff', which is how the original two-role
//     "staff OR admin" behavior worked without ever checking session.role).
//   requireStaffRole([...roles]) - a granular role (e.g. "tournament") named
//     in the array passes; 'admin' always passes every gate regardless of
//     what's listed, since admin can do everything every other role can.
// This lets a narrower role (tournament-only management, say) be opted into
// per-endpoint without touching the two original roles' behavior at all.
function requireStaffRole(role) {
  const allowList = Array.isArray(role) ? role : null;
  return (req, res, next) => {
    const session = getSession(req);
    if (!session || session.type !== "staff") return res.status(401).json({ error: "Please sign in" });
    const db = readDb();
    const staff = db.staffAccounts[session.id];
    if (!staff) return res.status(401).json({ error: "Please sign in" });
    // The account on file is the authority (not the role remembered in the session cookie's record), so
    // a role/permission change or a disabled account takes effect on the very next request.
    if (staff.disabled) {
      if (sessions.delete(getSessionToken(req))) persistSessions();
      return res.status(401).json({ error: "This account is disabled", code: "disabled" });
    }
    SECURITY_CFG = normalizeSecurity(db.security);
    const acctRole = staff.role;
    if (acctRole !== "admin") {
      if (allowList) {
        if (!allowList.includes(acctRole)) return res.status(403).json({ error: "Admin access required" });
      } else if (role === "admin") {
        return res.status(403).json({ error: "Admin access required" });
      } else if (acctRole === "partner") {
        // A Partner account is a read-only view of who attended the events
        // it was assigned; it must never reach the gate / roster endpoints
        // (those carry phone numbers and can change data).
        return res.status(403).json({ error: "Not allowed for this account" });
      }
    }
    // Per-module switches (Users & permissions). Only consulted for accounts that have them or a role
    // base that does not cover the module; an untouched full admin passes straight through.
    const pathname = String(req.originalUrl || req.url || "").split("?")[0];
    let mod = Sec.moduleForPath(pathname);
    if (!mod && role === "admin") mod = "settings"; // an admin-only route nobody mapped = Settings
    if (mod) {
      const eff = Sec.effectiveModules(staff);
      if (!eff[mod]) {
        return res.status(403).json({ error: "You do not have access to this part of the platform", code: "module_denied", module: mod });
      }
    }
    if (needs2faSetup(staff, SECURITY_CFG)) {
      return res.status(403).json({ error: "Two-step login must be set up before you can continue", code: "2fa_setup_required" });
    }
    session.role = acctRole;
    req.staff = staff;
    if (req.simId) {
      // Simulation request (rewritten from /api/sim/:id/admin/tournaments/...): run the very same
      // tournament handlers against the simulation's private copy of the data.
      const found = simAccess(db, staff, req.simId, req.simEventId);
      if (found.error) return res.status(found.status).json({ error: found.error });
      req.sim = found.sim;
      req.db = buildSimDb(db, found.sim);
    } else {
      req.db = db;
    }
    next();
  };
}
function getSessionToken(req) {
  return req.cookies && req.cookies[SESSION_COOKIE];
}

// The very first time the app runs with no staff accounts at all, seed one
// admin account so there's a way in. Prints the credentials to the console;
// change the password immediately after the first login (see the
// change-password endpoint below).
function bootstrapAdmin() {
  const db = readDb();
  if (Object.keys(db.staffAccounts).length > 0) return;
  // If no real password was configured via ADMIN_BOOTSTRAP_PASSWORD, don't
  // fall back to the well-known "change-me-now" default (a public string
  // sitting right in this source file, guessable by anyone) - generate a
  // random one-time password instead and print it once. An operator-
  // provided password (env var set) is never printed at all, so a real
  // secret never ends up sitting in log history.
  const usingGeneratedPassword = !process.env.ADMIN_BOOTSTRAP_PASSWORD;
  const password = usingGeneratedPassword ? crypto.randomBytes(12).toString("base64url") : BOOTSTRAP_ADMIN_PASSWORD;
  db.staffAccounts[BOOTSTRAP_ADMIN_USERNAME] = {
    username: BOOTSTRAP_ADMIN_USERNAME,
    name: "Committee Admin",
    role: "admin",
    passwordHash: bcrypt.hashSync(password, 10),
  };
  writeDb(db);
  console.log("No staff accounts existed yet - created a first admin account:");
  console.log(`  username: ${BOOTSTRAP_ADMIN_USERNAME}`);
  if (usingGeneratedPassword) {
    console.log("  ADMIN_BOOTSTRAP_PASSWORD was not set, so a random one-time password was generated:");
    console.log(`  password: ${password}`);
    console.log("  Copy this now - it will not be shown again.");
  } else {
    console.log("  password: (set via ADMIN_BOOTSTRAP_PASSWORD env var - not shown in logs)");
  }
  console.log("  Log in on the Admin tab, then change this password right away.");
}

// --------------------------------------------------------- QR check-in ----
// Stateless signed token: no need to store it, it's recomputed from the
// registration's own fields + the server secret, so a copied/altered QR
// image won't verify against a different registration.
function signRegistration(reg) {
  return crypto
    .createHmac("sha256", QR_SECRET)
    .update(`${reg.id}.${reg.membershipNumber}.${reg.eventId}`)
    .digest("hex")
    .slice(0, 16);
}
function qrPayload(reg) {
  return `AHLAWY:${reg.id}:${signRegistration(reg)}`;
}
// The QR image carries the registration's short event number printed ABOVE the code (same image is
// shown on screen, downloaded and sent over WhatsApp), so a player can read it out and staff can type it.
const QR_DIGIT_GLYPHS = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
};
const qrImageCache = new Map();
function qrPngWithNumber(qrBuf, text) {
  const src = PNG.sync.read(qrBuf);
  const chars = String(text).split("").filter((c) => QR_DIGIT_GLYPHS[c]);
  if (!chars.length) return qrBuf;
  const scale = Math.max(2, Math.min(6, Math.floor((src.width - 20) / (6 * chars.length - 1))));
  const textW = scale * (6 * chars.length - 1);
  const strip = scale * 7 + 22;
  const out = new PNG({ width: src.width, height: src.height + strip });
  out.data.fill(255); // white, opaque
  PNG.bitblt(src, out, 0, 0, src.width, src.height, 0, strip);
  const x0 = Math.floor((src.width - textW) / 2), y0 = 10;
  chars.forEach((c, ci) => {
    QR_DIGIT_GLYPHS[c].forEach((row, ry) => {
      for (let rx = 0; rx < 5; rx++) {
        if (row[rx] !== "1") continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = x0 + ci * 6 * scale + rx * scale + dx, py = y0 + ry * scale + dy;
            const i = (py * out.width + px) * 4;
            out.data[i] = 0; out.data[i + 1] = 0; out.data[i + 2] = 0; out.data[i + 3] = 255;
          }
        }
      }
    });
  });
  return PNG.sync.write(out);
}
async function qrDataUrl(reg) {
  const payload = qrPayload(reg);
  if (!reg.eventNo) return QRCode.toDataURL(payload, { margin: 1, width: 260 });
  const key = `${payload}|${reg.eventNo}`;
  if (qrImageCache.has(key)) return qrImageCache.get(key);
  const buf = await QRCode.toBuffer(payload, { margin: 1, width: 260 });
  const url = "data:image/png;base64," + qrPngWithNumber(buf, "#" + reg.eventNo).toString("base64");
  if (qrImageCache.size > 3000) qrImageCache.clear();
  qrImageCache.set(key, url);
  return url;
}
function parseAndVerify(db, code) {
  const parts = String(code || "").trim().split(":");
  if (parts.length !== 3 || parts[0] !== "AHLAWY") return { error: "Not a recognized Ahlawy QR code" };
  const regId = Number(parts[1]);
  const reg = db.registrations.find((r) => r.id === regId);
  if (!reg) return { error: "Registration not found" };
  if (signRegistration(reg) !== parts[2]) return { error: "Invalid or tampered code" };
  return { reg };
}

// A member's own chosen nickname (see POST /api/me/nickname), falling back
// to their real name when they haven't set one. Only ever used on
// public-facing surfaces (community leaderboard, public tournament pages,
// the big-screen display, the live matches board) - admin/staff-facing code
// always reads member.name directly instead, so staff can always identify
// who someone actually is.
function publicDisplayName(db, membershipNumber) {
  const m = db.members[membershipNumber];
  if (!m) return "Member";
  return (m.nickname && m.nickname.trim()) || m.name;
}

// -------------------------------------------------------- points helpers --
function ladderTier(db, tier) {
  return db.ladder.find((t) => t.tier === Number(tier));
}

// Every registration's points, computed the same way as the Points Ledger
// sheet in the spreadsheet toolkit: participation + early bonus + position bonus.
// Points only count once the member is actually checked in at the event (QR
// scan) - registering alone does not earn points, so no-shows earn nothing.
function pointsStartDate(db) {
  return (db.settings && typeof db.settings.pointsStartDate === "string" && db.settings.pointsStartDate) || "";
}
// Redemptions requested before the points start date belong to the old
// scheme and no longer count (neither as spent nor as pending).
function redemptionCounts(db, r) {
  const start = pointsStartDate(db);
  return !start || String(r.requestedAt || "").slice(0, 10) >= start;
}
function registrationPoints(db, reg) {
  if (!reg.checkedIn) return 0;
  const start = pointsStartDate(db);
  if (start) {
    const ev = db.events.find((e) => e.id === reg.eventId);
    if (!ev || String(ev.date) < start) return 0;
  }
  const participation = db.rules.participation;
  const earlyBonus = reg.earlyRegistration ? db.rules.earlyBonus : 0;
  const positionBonus = reg.position ? (db.rules.positionBonus[String(reg.position)] || 0) : 0;
  return participation + earlyBonus + positionBonus;
}
// Points a registration WOULD earn if checked in - used to show a preview
// on the registration confirmation screen ("you'll earn up to X pts").
function potentialPoints(db, reg) {
  return registrationPoints(db, { ...reg, checkedIn: true });
}

// Pooling key: an explicit familyGroup (set by a member linking accounts
// themselves, or by admin - see linkFamilyGroups() below) always wins, since
// that's a deliberate choice to merge two otherwise-unrelated club IDs. Short
// of that, accounts pool automatically by clubId - the club issues one
// membership card per FAMILY, not per person, so every account created under
// that same card number (see POST /api/auth/signup) shares one points pool
// with zero extra setup. A member with no other account on their clubId
// simply pools with themselves, which is exactly today's behavior - this is
// what lets both pooling schemes activate with zero migration for existing
// single-account members (their clubId defaults to their own
// membershipNumber - see readDb() above).
function poolingKey(db, membershipNumber) {
  const m = db.members[membershipNumber];
  if (!m) return membershipNumber;
  if (m.familyGroup && m.familyGroup.trim()) return `FAM:${m.familyGroup.trim()}`;
  return `CLUB:${(m.clubId && m.clubId.trim()) || membershipNumber}`;
}

function membersInPool(db, key) {
  return Object.values(db.members).filter((m) => !m.archivedAt && poolingKey(db, m.membershipNumber) === key);
}

// Sum of the admin's manual +/- corrections for everyone in the pool.
function adjustmentsTotal(db, memberNumbers) {
  return (db.pointAdjustments || []).filter((a) => memberNumbers.has(a.membershipNumber)).reduce((sum, a) => sum + a.delta, 0);
}
function totalEarned(db, key) {
  const memberNumbers = new Set(membersInPool(db, key).map((m) => m.membershipNumber));
  return (
    db.registrations
      .filter((r) => memberNumbers.has(r.membershipNumber))
      .reduce((sum, r) => sum + registrationPoints(db, r), 0) + adjustmentsTotal(db, memberNumbers)
  );
}

function totalRedeemed(db, key) {
  const memberNumbers = new Set(membersInPool(db, key).map((m) => m.membershipNumber));
  return db.redemptions
    .filter((r) => memberNumbers.has(r.membershipNumber) && (r.status === "Approved" || r.status === "Fulfilled") && redemptionCounts(db, r))
    .reduce((sum, r) => {
      const tier = ladderTier(db, r.tier);
      return sum + (tier ? tier.pointsRequired : 0);
    }, 0);
}

function nextReachableTier(db, balance) {
  const reachable = db.ladder.filter((t) => t.pointsRequired <= balance);
  if (!reachable.length) return null;
  return reachable[reachable.length - 1]; // ladder is defined ascending
}

function noShowDeps() {
  return {
    todayStr, eventEndDate, eventHasChildren, registrationPoints, redemptionCounts, ladderTier,
    poolNumbers: (db, mn) => membersInPool(db, poolingKey(db, mn)).map((m) => m.membershipNumber),
  };
}
function balanceSnapshot(db, membershipNumber) {
  const member = db.members[membershipNumber];
  if (!member) return null;
  const key = poolingKey(db, membershipNumber);
  const earned = totalEarned(db, key);
  const redeemed = totalRedeemed(db, key);
  const poolMembers = membersInPool(db, key);
  // Attendance rules: a no-show penalty comes off the balance (or waits, if there is nothing to take yet) - see noshow.js
  const penalty = NoShow.penaltyFor(db, poolMembers.map((m) => m.membershipNumber), noShowDeps());
  const balance = earned - redeemed - penalty.taken;
  return {
    membershipNumber,
    member: publicMember(member),
    poolingKey: key,
    // Pooled with someone else - whether via an explicit family-group link
    // or automatically via a shared clubId - rather than pooling alone.
    familyPooled: poolMembers.length > 1,
    poolMembers: poolMembers.map((m) => ({ membershipNumber: m.membershipNumber, name: m.name })),
    totalEarned: earned,
    totalRedeemed: redeemed,
    penalty,
    balance,
    nextReachableTier: nextReachableTier(db, balance),
  };
}

// -------------------------------------------------------------------------
// AUTH
// -------------------------------------------------------------------------

// Member sign-up: creates the member's account (and profile) in one step.
//
// IMPORTANT - lost-update race: readDb()/writeDb() are synchronous
// (whole-file JSON read/replace, no per-record locking), so a handler is
// only safe from concurrent writes for the code that runs between its
// readDb() and writeDb() with NO `await` in between - Node's single
// threaded event loop can never interleave two requests' synchronous code,
// but an `await` (e.g. bcrypt, which is deliberately async so hashing
// doesn't block the event loop) hands control back to the loop, and a
// second concurrent request can run its own full read-modify-write cycle
// in that window. Whichever writeDb() lands last wins, silently discarding
// the other request's change. This was confirmed empirically under load
// (concurrent signups losing ~90% of new accounts) and is fixed throughout
// this file the same way: do any `await` (bcrypt hashing/comparing) BEFORE
// the readDb() that starts the real critical section, so the final
// read -> mutate -> write always runs as one synchronous, uninterruptible
// block. Endpoints that need to read something first (e.g. login needs the
// account to bcrypt.compare against) instead re-read fresh, synchronously,
// immediately before their final write - see the comment in
// POST /api/auth/login below.
// Finds the next free account id for a second (third, fourth, ...) family
// member signing up under the same clubId - see POST /api/auth/signup below.
// clubId-2, clubId-3, ... - first gap wins, so a family that signs up,
// unlinks, and re-signs-up doesn't accumulate ever-growing suffixes.
function nextFamilyAccountId(db, clubId) {
  for (let i = 2; ; i++) {
    const candidate = `${clubId}-${i}`;
    if (!db.members[candidate]) return candidate;
  }
}

// The four self-reported age bands (Kids/Teens/Adults/Seniors) a member may
// optionally pick for themselves, or an admin may set on their behalf - used
// wherever an incoming ageGroup value needs a defense-in-depth check against
// anything unexpected reaching the server directly (the dropdown already
// constrains it client-side).
const VALID_AGE_GROUPS = ["under12", "12to17", "18to45", "46plus"];
function sanitizeAgeGroup(value) {
  const trimmed = String(value || "").trim();
  return VALID_AGE_GROUPS.includes(trimmed) ? trimmed : "";
}

// Shared by the two readDb() calls in /api/auth/signup below (an early
// "peek" read used only to decide things, and a fresh read taken right
// before the actual mutate+write - see the comment inside the handler) so
// the accountId/claiming logic is identical on both reads instead of
// duplicated by hand.
function resolveSignupAccount(db, clubId) {
  const existing = db.members[clubId];
  let accountId = clubId;
  let joiningExistingFamily = false;
  if (existing && existing.passwordHash) {
    accountId = nextFamilyAccountId(db, clubId);
    joiningExistingFamily = true;
  }
  const claiming = accountId === clubId ? existing : null;
  return { accountId, existing, claiming, joiningExistingFamily };
}

app.post("/api/auth/signup", async (req, res) => {
  // Same IP-based lockout used by login/forgot-password - without it, an
  // attacker with just a membership number (printed on every family's club
  // card, not a secret) could script repeated signup/claim attempts trying
  // phone-number guesses against the check below with no rate limit at all.
  if (loginRateLimitCheck(req, res)) return;
  const { membershipNumber, name, password, familyGroup, phone, ageGroup, email, agreeTerms, memberType, relationshipToMain } = req.body;
  const birthDateIn = String(req.body.birthDate == null ? "" : req.body.birthDate).trim();
  if (!membershipNumber || !name || !password) {
    return res.status(400).json({ error: "membershipNumber, name, and password are required" });
  }
  // Mirrors the required mobile-number field on the sign-up form - re-checked
  // here too so a direct API call can't skip it.
  const trimmedPhone = String(phone || "").trim();
  if (!trimmedPhone) {
    return res.status(400).json({ error: "Please enter your mobile phone number" });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters" });
  }
  // The secret code is mandatory for every new account: it is what the member uses to recover their own password
  // later. (For a profile the committee pre-loaded WITH a claim code, the same box carries that code, and the member
  // then sets a personal secret code of their own at first login - see the claim check below.)
  const secretCode = String(req.body.recoveryPin == null ? "" : req.body.recoveryPin).trim();
  if (secretCode.length < MIN_PIN_LENGTH) {
    return res.status(400).json({ code: "secret_code_required", error: `Please choose a secret code of at least ${MIN_PIN_LENGTH} characters. You will need it to recover your password if you forget it.` });
  }
  if (secretCode === String(password)) {
    return res.status(400).json({ code: "secret_code_same_as_password", error: "Your secret code must be different from your password." });
  }
  // Mirrors the required checkbox on the sign-up form - re-checked here too
  // so a direct API call can't skip agreeing to the Terms & Conditions.
  if (agreeTerms !== true) {
    return res.status(400).json({ error: "You must agree to the Terms & Conditions to create an account" });
  }
  // Member type (Main Member/Follower Member - عضو اساسي/عضو تابع) is
  // required from everyone, mirroring the required radio choice on the
  // sign-up form - see the memberType/relationshipToMain comment in
  // readDb()'s migration loop above for what these mean and why they're
  // independent of accountId assignment below.
  if (memberType !== "main" && memberType !== "follower") {
    return res.status(400).json({ error: "Please choose your member type" });
  }
  const trimmedRelationship = (relationshipToMain || "").trim();
  if (memberType === "follower" && !trimmedRelationship) {
    return res.status(400).json({ error: "Please choose your relationship to the main member" });
  }
  // Age group is mandatory for every new registration (also drives the
  // age-group breakdown on the printable event/tournament reports). Existing
  // accounts created before this rule are NOT blocked - they just get a
  // reminder in the app until they (or an admin) fill it in.
  // Now driven by the date of birth (the age group and age are calculated
  // from it automatically). A bad date is rejected right away; whether one is
  // REQUIRED is decided after the claim check below, because an admin may
  // already have loaded a verified date of birth onto a pre-imported profile.
  if (birthDateIn && !AgeUtils.parseBirthDate(birthDateIn)) {
    return res.status(400).json({ error: "Please enter a valid date of birth" });
  }
  // Optional - only a light shape check (not full RFC validation) so a
  // genuine typo like "ahmed@gmail" is caught without rejecting anything
  // unusual that's still a real address.
  const trimmedEmail = (email || "").trim();
  if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
    return res.status(400).json({ error: "That doesn't look like a valid email address" });
  }
  // Hashing first (before reading db) means it doesn't depend on db state,
  // so the read -> mutate -> write below has no await in it at all - see
  // the comment above this handler.
  const passwordHash = await bcrypt.hash(password, 10);
  const secretCodeHash = await bcrypt.hash(secretCode, 10);
  // What the member typed here is the CLUB ID printed on the family's
  // membership card - the club issues one per household, not one per
  // person, so more than one person may legitimately "sign up with" the
  // same number. `existing` is whoever (if anyone) already holds the plain,
  // un-suffixed account for that card. `accountId` becomes clubId-2,
  // clubId-3, etc. instead when someone else already claimed the bare
  // clubId - see resolveSignupAccount() above and the response's
  // assignedLoginId note below.
  const clubId = String(membershipNumber).trim();
  // A "peek" read, used only to decide whether this signup should be
  // allowed - NOT the read the eventual mutate+write uses (see the fresh
  // readDb() further down). `existing`/`claiming` below both come from this
  // peek.
  const peekDb = readDb();
  if (peekDb.members[clubId] && peekDb.members[clubId].archivedAt) {
    return res.status(403).json({ error: "This membership is no longer active. Please contact the committee." });
  }
  const peek = resolveSignupAccount(peekDb, clubId);
  // Stop a second account for someone who already has one. A household (one
  // club ID) legitimately holds several accounts - the main member and
  // followers - so the rules are:
  //  - the same person (same name, any word order / Arabic spelling variant)
  //    already on that club ID: always refused ("already_registered");
  //  - a different name but a second MAIN account on the same club ID using
  //    the same mobile number: probably the same person with a typo, or a
  //    relative who should be a follower - refused once with
  //    "possible_duplicate", and allowed when the person confirms they are
  //    someone else (confirmDifferentPerson).
  // Either way the person is pointed to log in / recover access instead of
  // splitting their points and registrations across two accounts.
  {
    const wantName = nameKey(name);
    const wantPhone = phoneKey(trimmedPhone);
    const live = Object.values(peekDb.members).filter((m) => !m.archivedAt && m.passwordHash && householdOf(m) === clubId);
    const sameName = live.filter((m) => wantName && nameKey(m.name) === wantName);
    if (sameName.length) {
      return res.status(409).json({
        code: "already_registered",
        error: "This club ID already has an account for you. Please log in, or use \"Forgot your password?\" - do not create a second account.",
        accounts: sameName.map(accountHint),
      });
    }
    const samePhoneMain = memberType === "main" && wantPhone ? live.filter((m) => m.memberType !== "follower" && phoneKey(m.phone) === wantPhone) : [];
    if (samePhoneMain.length && req.body.confirmDifferentPerson !== true) {
      return res.status(409).json({
        code: "possible_duplicate",
        error: "A main member with this mobile number is already registered on this club ID. If that is you, please log in. If you are a different person, confirm to continue.",
        accounts: samePhoneMain.map(accountHint),
      });
    }
  }
  // `claiming` with no passwordHash (only possible when accountId === clubId
  // above) means an admin imported this member ahead of time (see
  // /api/admin/members/import) - this is them claiming that profile rather
  // than starting from scratch, so keep whatever was already on file (family
  // group, phone, email, dependents) unless they're explicitly overriding it
  // here.
  //
  // An admin-imported profile being claimed for the first time may already
  // have a phone number and/or a claim code on file (the committee can set
  // either when importing/adding the member - see POST /api/admin/members
  // and the import endpoint). If a phone is on file, it must match what's
  // typed here. If a claim code is on file, the correct code must be typed
  // here too, on top of the phone match. Without at least one of these,
  // membershipNumber alone (printed on every family's club card, not a
  // secret) would let anyone claim someone else's pre-loaded profile -
  // including their name, family group, and dependents - just by
  // guessing/knowing the card number and picking any password.
  if (peek.claiming && peek.claiming.phone && peek.claiming.phone !== trimmedPhone) {
    recordLoginFailure(req.ip);
    return res.status(403).json({
      error: "That membership number already has a profile on file whose phone number doesn't match what you entered. If this is your account, contact the committee to verify your details.",
    });
  }
  if (peek.claiming && peek.claiming.claimCodeHash) {
    const trimmedClaimCode = String(req.body.claimCode || "").trim();
    const claimCodeOk = trimmedClaimCode && (await bcrypt.compare(trimmedClaimCode, peek.claiming.claimCodeHash));
    if (!claimCodeOk) {
      recordLoginFailure(req.ip);
      return res.status(403).json({
        error: "That membership number already has a profile on file that requires a claim code to activate. Please enter the code the committee gave you, or contact them if you don't have it.",
      });
    }
  }
  // Re-read right before the write (see the comment in POST /api/auth/login)
  // - the bcrypt.compare() above is the only await since peekDb was read, so
  // accountId/claiming are recomputed from a fresh copy rather than reusing
  // peek's, in case another signup changed something about this exact
  // clubId in the meantime.
  const db = readDb();
  const { accountId, claiming, joiningExistingFamily } = resolveSignupAccount(db, clubId);
  // A date of birth the committee already loaded for this profile wins over
  // what is typed here (it was verified against the club's own records).
  const finalBirthDate = (claiming && AgeUtils.parseBirthDate(claiming.birthDate)) || AgeUtils.parseBirthDate(birthDateIn);
  if (!finalBirthDate) {
    return res.status(400).json({ error: "Please enter your date of birth" });
  }
  db.members[accountId] = {
    membershipNumber: accountId,
    clubId,
    name,
    memberType,
    relationshipToMain: memberType === "follower" ? trimmedRelationship : "",
    familyGroup: familyGroup || (claiming ? claiming.familyGroup : "") || "",
    phone: trimmedPhone,
    birthDate: finalBirthDate,
    gender: sanitizeGender(claiming && claiming.gender) || sanitizeGender(req.body.gender),
    // The member typed their own date at sign-up, so it counts as confirmed -
    // unless the committee's pre-loaded date was used instead; then they are
    // asked to confirm it at first login.
    birthConfirmedAt: claiming && AgeUtils.parseBirthDate(claiming.birthDate) ? "" : new Date().toISOString(),
    ageGroup: AgeUtils.ageInfo({ birthDate: finalBirthDate }).ageGroup,
    email: trimmedEmail || (claiming ? claiming.email : "") || "",
    passwordHash,
    // Self-chosen secret code (recovery PIN). When the box carried a committee-issued claim code instead, the
    // member has none yet and is asked to set one right after logging in.
    recoveryPinHash: claiming && claiming.claimCodeHash ? null : secretCodeHash,
    dependents: (claiming && claiming.dependents) || [],
    nickname: (claiming && claiming.nickname) || "",
    createdAt: (claiming && claiming.createdAt) || new Date().toISOString(),
    // This call is always the actual account-creation moment (a pre-existing
    // passwordHash on this exact accountId would have been impossible to
    // reach above), whether it's a brand-new member, someone claiming a
    // profile the committee pre-loaded for them, or a second family member
    // joining an already-registered clubId.
    accountCreatedAt: new Date().toISOString(),
    // Agreeing to the required checkbox above (validated) counts as
    // accepting whichever Terms & Conditions version is current right now.
    termsAcceptedVersion: db.termsAndConditions.version,
    termsAcceptedAt: new Date().toISOString(),
  };
  logActivity(db, {
    actorType: "member",
    actorId: accountId,
    actorName: name,
    action: "member_signup",
    details: joiningExistingFamily
      ? `Joined family club ID ${clubId} as an additional member`
      : claiming
      ? "Claimed an admin-created profile"
      : "Created a new account",
  });
  writeDb(db);

  const token = createSession("member", accountId, undefined, req);
  setSessionCookie(req, res, token);
  res.status(201).json({
    member: publicMember(db.members[accountId]),
    // Only present when this account's login id differs from the club card
    // number the person typed in, i.e. they're joining a family that
    // already has an account - the frontend uses this to make sure they
    // save/see their own id before continuing, since that (not the shared
    // clubId) is what they'll log in with from now on.
    assignedLoginId: joiningExistingFamily ? accountId : null,
  });
});

// Members log in with EITHER their login / membership number OR the mobile number on their account.
// A number can belong to several accounts (a main member and followers share a household), so the password decides:
// every account on that number is checked, and only if two or more accept the same password does the member
// pick who they are (a short list of masked names, shown only AFTER the password was right, so it reveals nothing
// to someone guessing numbers). A second call with the chosen `loginId` finishes the login.
const LOGIN_DUMMY_HASH = bcrypt.hashSync("no-such-account-placeholder", 10);
const LOGIN_FAIL = "Incorrect mobile number, membership number or password";
app.post("/api/auth/login", async (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const body = req.body || {};
  const typed = String(body.membershipNumber || "").trim();
  const password = typeof body.password === "string" ? body.password : "";
  const chosen = body.loginId ? String(body.loginId) : "";
  const db = readDb();
  let candidates = [];
  if (typed && db.members[typed]) {
    candidates = [db.members[typed]];
  } else {
    const key = typed.replace(/\D/g, "").length >= 8 ? phoneKey(typed) : "";
    if (key) candidates = Object.values(db.members).filter((m) => m && phoneKey(m.phone) === key).slice(0, 8);
  }
  const accepted = [];
  if (!candidates.length) await bcrypt.compare(password, LOGIN_DUMMY_HASH); // keep timing alike
  for (const m of candidates) {
    if (m.passwordHash && (await bcrypt.compare(password, m.passwordHash))) accepted.push(m);
  }
  if (!accepted.length) {
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: LOGIN_FAIL });
  }
  let member = accepted[0];
  if (accepted.length > 1) {
    member = chosen ? accepted.find((m) => m.membershipNumber === chosen) : null;
    if (!member) {
      if (chosen) {
        recordLoginFailure(req.ip);
        return res.status(401).json({ error: LOGIN_FAIL });
      }
      return res.json({ choose: accepted.map(accountHint) });
    }
  }
  if (member.archivedAt) {
    return res.status(403).json({ error: "This account is no longer active. Please contact the committee." });
  }
  const num = member.membershipNumber;
  // Re-read right before the write: nothing above this line has mutated anything, so re-reading here -
  // synchronously, with no further await before writeDb() - picks up whatever any other request wrote to
  // db.json while this one was waiting on bcrypt.compare() above, instead of the stale copy from before the
  // await silently overwriting it. See the longer comment above POST /api/auth/signup for the full race.
  const freshDb = readDb();
  const freshMember = freshDb.members[num];
  if (!freshMember) {
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: LOGIN_FAIL });
  }
  logActivity(freshDb, {
    actorType: "member",
    actorId: num,
    actorName: freshMember.name,
    action: "member_login",
    details: num === typed ? undefined : "mobile number",
  });
  writeDb(freshDb);
  const token = createSession("member", num, undefined, req);
  setSessionCookie(req, res, token);
  res.json({ member: publicMember(freshMember) });
});


// ---------------------------------------------------------------------------
// PASSKEYS - Face ID / Touch ID / fingerprint / Windows Hello sign-in for members
// ---------------------------------------------------------------------------
// The member turns it on once while signed in (their phone asks for Face ID and makes a key pair); the phone keeps
// the private key, we keep only the public key. Later the phone proves it holds the key by signing a one-time
// challenge, after the same Face ID / fingerprint check. We never see a face or a fingerprint. The password stays
// as the fallback. The maths lives in passkey.js; this section is routes, one-time challenges and storage.
const passkeyChallenges = new Map(); // challengeId -> { challenge, kind, memberId, expires }
const PASSKEY_CHALLENGE_MS = 5 * 60 * 1000;
const MAX_PASSKEYS_PER_MEMBER = 10;
function newPasskeyChallenge(kind, memberId) {
  const now = Date.now();
  if (passkeyChallenges.size > 5000) {
    for (const [k, v] of passkeyChallenges) if (v.expires < now) passkeyChallenges.delete(k);
    while (passkeyChallenges.size > 5000) passkeyChallenges.delete(passkeyChallenges.keys().next().value);
  }
  const id = crypto.randomBytes(16).toString("base64url");
  const challenge = crypto.randomBytes(32).toString("base64url");
  passkeyChallenges.set(id, { challenge, kind, memberId: memberId || null, expires: now + PASSKEY_CHALLENGE_MS });
  return { id, challenge };
}
// One use only, and only for the purpose (and member) it was issued for.
function takePasskeyChallenge(id, kind, memberId) {
  const rec = passkeyChallenges.get(String(id || ""));
  if (!rec) return null;
  passkeyChallenges.delete(String(id));
  if (rec.expires < Date.now() || rec.kind !== kind || (rec.memberId || null) !== (memberId || null)) return null;
  return rec;
}
// Passkeys are tied to the site's domain. "www." is dropped so myahlawy.com and www.myahlawy.com share them.
function passkeyContext(req) {
  const host = req.hostname || "localhost";
  return {
    rpId: process.env.WEBAUTHN_RP_ID || host.replace(/^www\./, ""),
    origin: process.env.WEBAUTHN_ORIGIN ? process.env.WEBAUTHN_ORIGIN.split(",").map((x) => x.trim()) : `${req.protocol}://${req.get("host")}`,
  };
}
const passkeyBuf = (v) => (typeof v === "string" && v.length < 20000 ? Buffer.from(v, "base64url") : null);
function passkeyErr(res, e) {
  if (e instanceof Passkey.PasskeyError) return res.status(400).json({ error: e.message, code: e.code });
  throw e;
}
function findPasskey(db, credentialId) {
  for (const m of Object.values(db.members)) {
    const hit = (m.passkeys || []).find((k) => k.id === credentialId);
    if (hit) return { member: m, key: hit };
  }
  return null;
}
const publicPasskey = (k) => ({ id: k.id, name: k.name, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null });

// Step 1 of turning it on: the details the phone needs to make a new key.
app.post("/api/me/passkeys/options", requireMember, (req, res) => {
  const m = req.member;
  if ((m.passkeys || []).length >= MAX_PASSKEYS_PER_MEMBER) {
    return res.status(409).json({ error: `You already have ${MAX_PASSKEYS_PER_MEMBER} passkeys. Remove one first.` });
  }
  const ctx = passkeyContext(req);
  const { id, challenge } = newPasskeyChallenge("register", m.membershipNumber);
  // A stable random id for this member (never the membership number itself) so a device can tell accounts apart.
  let userId = m.passkeyUserId;
  if (!userId) {
    const db = readDb();
    const fresh = db.members[m.membershipNumber];
    if (fresh) {
      fresh.passkeyUserId = fresh.passkeyUserId || crypto.randomBytes(32).toString("base64url");
      userId = fresh.passkeyUserId;
      writeDb(db);
    }
  }
  res.set("Cache-Control", "no-store");
  res.json({
    challengeId: id,
    publicKey: {
      rp: { id: ctx.rpId, name: "MyAhlawy" },
      user: { id: userId, name: m.membershipNumber, displayName: m.name },
      challenge,
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      excludeCredentials: (m.passkeys || []).map((k) => ({ type: "public-key", id: k.id })),
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      attestation: "none",
      timeout: 120000,
    },
  });
});
// Step 2: the phone's answer. Checked, then the public key is kept.
app.post("/api/me/passkeys", requireMember, (req, res) => {
  const { challengeId, credential, name } = req.body || {};
  const rec = takePasskeyChallenge(challengeId, "register", req.member.membershipNumber);
  if (!rec) return res.status(400).json({ error: "This request expired. Please try again.", code: "passkey_challenge" });
  const r = credential && credential.response;
  const clientDataJSON = r && passkeyBuf(r.clientDataJSON);
  const attestationObject = r && passkeyBuf(r.attestationObject);
  if (!clientDataJSON || !attestationObject) return res.status(400).json({ error: "The passkey answer is incomplete" });
  let out;
  try {
    out = Passkey.verifyRegistration({ clientDataJSON, attestationObject }, { challenge: rec.challenge, ...passkeyContext(req) });
  } catch (e) {
    return passkeyErr(res, e);
  }
  const db = readDb();
  const member = db.members[req.member.membershipNumber];
  if (!member || member.archivedAt) return res.status(401).json({ error: "Please log in" });
  if (findPasskey(db, out.credentialId)) return res.status(409).json({ error: "This passkey is already registered", code: "passkey_exists" });
  member.passkeys = member.passkeys || [];
  if (member.passkeys.length >= MAX_PASSKEYS_PER_MEMBER) return res.status(409).json({ error: `You already have ${MAX_PASSKEYS_PER_MEMBER} passkeys. Remove one first.` });
  const label = String(name || "").trim().slice(0, 40) || `Passkey ${member.passkeys.length + 1}`;
  member.passkeys.push({
    id: out.credentialId,
    publicKeyJwk: out.publicKeyJwk,
    alg: out.alg,
    signCount: out.signCount,
    name: label,
    transports: Array.isArray(r.transports) ? r.transports.filter((t) => typeof t === "string").slice(0, 6) : [],
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  });
  logActivity(db, { actorType: "member", actorId: member.membershipNumber, actorName: member.name, action: "member.passkey_added", details: `${member.name} (#${member.membershipNumber}) turned on passkey sign-in` });
  notifyMember(db, member.membershipNumber, "passkey_added", {});
  writeDb(db);
  res.status(201).json({ ok: true, passkeys: member.passkeys.map(publicPasskey) });
});
app.get("/api/me/passkeys", requireMember, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ passkeys: (req.member.passkeys || []).map(publicPasskey) });
});
app.delete("/api/me/passkeys/:id", requireMember, (req, res) => {
  const db = readDb();
  const member = db.members[req.member.membershipNumber];
  const before = (member.passkeys || []).length;
  member.passkeys = (member.passkeys || []).filter((k) => k.id !== req.params.id);
  if (member.passkeys.length === before) return res.status(404).json({ error: "Passkey not found" });
  logActivity(db, { actorType: "member", actorId: member.membershipNumber, actorName: member.name, action: "member.passkey_removed", details: `${member.name} (#${member.membershipNumber}) removed a passkey` });
  writeDb(db);
  res.json({ ok: true, passkeys: member.passkeys.map(publicPasskey) });
});

// Sign in. Step 1: a one-time challenge. No account is named - the phone offers the passkeys it holds for this site.
app.post("/api/auth/passkey-options", (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const ctx = passkeyContext(req);
  const { id, challenge } = newPasskeyChallenge("login", null);
  res.set("Cache-Control", "no-store");
  res.json({ challengeId: id, publicKey: { challenge, rpId: ctx.rpId, userVerification: "required", timeout: 120000 } });
});
// Step 2: the signed answer. Nothing awaits between reading and writing the db, so there is no race to guard.
app.post("/api/auth/passkey-login", (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const { challengeId, credential } = req.body || {};
  const rec = takePasskeyChallenge(challengeId, "login", null);
  const r = credential && credential.response;
  const credId = credential && typeof credential.id === "string" ? credential.id : "";
  const clientDataJSON = r && passkeyBuf(r.clientDataJSON);
  const authenticatorData = r && passkeyBuf(r.authenticatorData);
  const signature = r && passkeyBuf(r.signature);
  if (!rec || !credId || !clientDataJSON || !authenticatorData || !signature) {
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: "Passkey sign-in did not work. Please try again or use your password.", code: "passkey_failed" });
  }
  const db = readDb();
  const hit = findPasskey(db, credId);
  const refuse = (msg, code) => {
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: msg || "Passkey sign-in did not work. Please try again or use your password.", code: code || "passkey_failed" });
  };
  if (!hit) return refuse("This passkey is not registered here. Use your password, or turn passkey sign-in on again.", "passkey_unknown");
  const { member, key } = hit;
  // The device may also say which account it thinks it is signing in to; it must be this one.
  const handle = r.userHandle ? passkeyBuf(r.userHandle) : null;
  if (handle && member.passkeyUserId && handle.toString("base64url") !== member.passkeyUserId) return refuse();
  let out;
  try {
    out = Passkey.verifyAssertion({ clientDataJSON, authenticatorData, signature }, { challenge: rec.challenge, ...passkeyContext(req) }, { publicKeyJwk: key.publicKeyJwk, alg: key.alg, signCount: key.signCount });
  } catch (e) {
    if (e instanceof Passkey.PasskeyError) return refuse(e.message, e.code);
    throw e;
  }
  if (member.archivedAt) return res.status(403).json({ error: "This account is no longer active. Please contact the committee." });
  key.signCount = out.signCount;
  key.lastUsedAt = new Date().toISOString();
  logActivity(db, { actorType: "member", actorId: member.membershipNumber, actorName: member.name, action: "member_login", details: "passkey" });
  writeDb(db);
  const token = createSession("member", member.membershipNumber, undefined, req);
  { const ps = sessions.get(token); if (ps) { ps.via = "passkey"; persistSessions(); } }
  setSessionCookie(req, res, token);
  res.json({ member: { ...publicMember(member), signedInWithPasskey: true } });
});

// ---------------------------------------------------------- staff sign-in ----
// Wrong passwords are counted per ACCOUNT as well as per IP: after the Security-centre threshold (default 5)
// the account is locked for a while, whoever is trying. A correct password for an account with 2-step
// login on only yields a short-lived challenge; the session starts when the authenticator (or a backup)
// code is accepted. Unknown usernames are counted per IP only and kept in memory (no disk write per guess).
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password-just-for-timing", 10);
const twoFaChallenges = new Map(); // token -> { username, expiresAt, attempts }
const unknownLoginFailures = []; // timestamps of failed logins for usernames that do not exist (alerts only)
function staffLockedMinutes(staff) {
  const f = staff && staff.failedLogins;
  if (!f || !f.lockedUntil || f.lockedUntil <= Date.now()) return 0;
  return Math.max(1, Math.ceil((f.lockedUntil - Date.now()) / 60000));
}
function registerStaffFailure(db, staff, req, type, details) {
  const now = Date.now();
  const f = (staff.failedLogins = staff.failedLogins || { count: 0, last: 0, lockedUntil: 0 });
  if (f.lockedUntil && f.lockedUntil <= now) { f.count = 0; f.lockedUntil = 0; }
  if (now - (f.last || 0) > 30 * 60 * 1000) f.count = 0;
  f.count++;
  f.last = now;
  if (f.count >= SECURITY_CFG.lockoutThreshold) {
    f.lockedUntil = now + SECURITY_CFG.lockoutMinutes * 60 * 1000;
    secLog(db, req, { type: "account_locked", username: staff.username, severity: "high", details: `${f.count} failed attempts - locked for ${SECURITY_CFG.lockoutMinutes} min` });
    return true;
  }
  secLog(db, req, { type, username: staff.username, severity: "warn", details: details || `attempt ${f.count} of ${SECURITY_CFG.lockoutThreshold}` });
  return false;
}
function lockedResponse(res, staff) {
  const m = staffLockedMinutes(staff);
  return res.status(429).json({
    error: `This account is temporarily locked after too many wrong attempts. Try again in about ${m} minute(s), or ask an admin to unlock it.`,
    code: "account_locked",
    minutes: m,
  });
}
// Completes a sign-in: resets the failure counter, notes where it came from, opens the session.
function finishStaffLogin(req, res, db, staff) {
  const ci = clientInfo(req);
  staff.failedLogins = { count: 0, last: 0, lockedUntil: 0 };
  staff.lastLoginAt = new Date().toISOString();
  staff.lastLoginIp = ci.ip;
  const known = Array.isArray(staff.knownIps) ? staff.knownIps : [];
  if (known.length && !known.includes(ci.ip)) {
    secLog(db, req, { type: "login_new_ip", username: staff.username, severity: "warn", details: `first sign-in from ${ci.ip}` });
  }
  staff.knownIps = [ci.ip, ...known.filter((x) => x !== ci.ip)].slice(0, 10);
  secLog(db, req, { type: "login_success", username: staff.username, severity: "info", details: staff.totp && staff.totp.enabled ? "with 2-step code" : "" });
  logActivity(db, { actorType: "staff", actorId: staff.username, actorName: staff.name, action: "staff_login", details: staff.role });
  writeDb(db);
  const token = createSession("staff", staff.username, staff.role, req);
  setSessionCookie(req, res, token);
  res.json({ staff: publicStaff(staff, db) });
}
app.post("/api/auth/staff-login", async (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const body = req.body || {};
  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  const db = readDb();
  SECURITY_CFG = normalizeSecurity(db.security);
  const staff = username && Object.prototype.hasOwnProperty.call(db.staffAccounts, username) ? db.staffAccounts[username] : null;
  if (staff && staffLockedMinutes(staff)) return lockedResponse(res, staff);
  const passwordOk = (await bcrypt.compare(password, staff && staff.passwordHash ? staff.passwordHash : DUMMY_HASH)) && !!(staff && staff.passwordHash);
  if (!passwordOk) {
    recordLoginFailure(req.ip);
    if (staff) {
      const fresh = readDb();
      const f = fresh.staffAccounts[username];
      if (f) {
        const locked = registerStaffFailure(fresh, f, req, "login_failed");
        writeDb(fresh);
        if (locked) return lockedResponse(res, f);
      }
    } else {
      unknownLoginFailures.push(Date.now());
      if (unknownLoginFailures.length > 500) unknownLoginFailures.splice(0, unknownLoginFailures.length - 500);
    }
    return res.status(401).json({ error: "Incorrect username or password" });
  }
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const freshDb = readDb();
  const freshStaff = freshDb.staffAccounts[username];
  if (!freshStaff) {
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: "Incorrect username or password" });
  }
  if (freshStaff.disabled) {
    secLog(freshDb, req, { type: "login_blocked_disabled", username, severity: "warn", details: "correct password, account disabled" });
    writeDb(freshDb);
    return res.status(403).json({ error: "This account has been disabled. Please contact the committee.", code: "disabled" });
  }
  if (freshStaff.totp && freshStaff.totp.enabled) {
    const challenge = Sec.randomToken(24);
    twoFaChallenges.set(challenge, { username, expiresAt: Date.now() + 5 * 60 * 1000, attempts: 0 });
    for (const [k, v] of twoFaChallenges) if (v.expiresAt < Date.now()) twoFaChallenges.delete(k);
    return res.json({ twoFactor: true, challenge, name: freshStaff.name });
  }
  finishStaffLogin(req, res, freshDb, freshStaff);
});

// Step two: the 6-digit authenticator code (or one of the one-time backup codes).
function checkSecondFactor(staff, code) {
  const secret = Sec.decryptSecret(staff.totp && staff.totp.secretEnc, QR_SECRET);
  const raw = String(code || "").trim();
  if (secret && /^\d{3}\s?\d{3}$/.test(raw)) {
    const step = Sec.verifyTotp(secret, raw, { lastStep: staff.totp.lastStep == null ? -1 : staff.totp.lastStep });
    if (step !== null) return { ok: true, kind: "totp", step };
    return { ok: false };
  }
  const h = Sec.hashBackupCode(raw, QR_SECRET);
  const entry = (staff.backupCodes || []).find((c) => !c.used && c.h === h);
  if (entry && Sec.normalizeBackupCode(raw).length === 10) return { ok: true, kind: "backup", entry };
  return { ok: false };
}
app.post("/api/auth/staff-login/2fa", (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const body = req.body || {};
  const ch = twoFaChallenges.get(String(body.challenge || ""));
  if (!ch || ch.expiresAt < Date.now()) {
    return res.status(401).json({ error: "This sign-in expired. Please enter your password again.", code: "challenge_expired" });
  }
  const db = readDb();
  SECURITY_CFG = normalizeSecurity(db.security);
  const staff = db.staffAccounts[ch.username];
  if (!staff || staff.disabled || !(staff.totp && staff.totp.enabled)) {
    twoFaChallenges.delete(String(body.challenge));
    return res.status(401).json({ error: "Please sign in again", code: "challenge_expired" });
  }
  if (staffLockedMinutes(staff)) return lockedResponse(res, staff);
  const r = checkSecondFactor(staff, body.code);
  if (!r.ok) {
    ch.attempts++;
    recordLoginFailure(req.ip);
    const locked = registerStaffFailure(db, staff, req, "login_2fa_failed", "wrong 2-step code");
    writeDb(db);
    if (ch.attempts >= 5 || locked) twoFaChallenges.delete(String(body.challenge));
    if (locked) return lockedResponse(res, staff);
    return res.status(401).json({ error: "That code is not correct", code: "bad_code" });
  }
  twoFaChallenges.delete(String(body.challenge));
  if (r.kind === "totp") staff.totp.lastStep = r.step;
  else {
    r.entry.used = true;
    r.entry.usedAt = new Date().toISOString();
    secLog(db, req, { type: "backup_code_used", username: staff.username, severity: "warn", details: `${staff.backupCodes.filter((c) => !c.used).length} backup code(s) left` });
  }
  finishStaffLogin(req, res, db, staff);
});

app.post("/api/auth/logout", (req, res) => {
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  const session = token ? sessions.get(token) : null;
  if (token && sessions.delete(token)) persistSessions();
  if (session) {
    const db = readDb();
    const actorName =
      session.type === "member"
        ? (db.members[session.id] || {}).name
        : (db.staffAccounts[session.id] || {}).name;
    logActivity(db, {
      actorType: session.type,
      actorId: session.id,
      actorName,
      action: session.type === "member" ? "member_logout" : "staff_logout",
    });
    writeDb(db);
  }
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: "Not signed in" });
  const db = readDb();
  if (session.type === "member") {
    const member = db.members[session.id];
    if (!member) return res.status(401).json({ error: "Not signed in" });
    return res.json({ type: "member", member: { ...publicMember(member), ...(session.via === "passkey" ? { signedInWithPasskey: true } : {}) } });
  }
  const staff = db.staffAccounts[session.id];
  if (!staff || staff.disabled) return res.status(401).json({ error: "Not signed in" });
  SECURITY_CFG = normalizeSecurity(db.security);
  res.json({ type: "staff", staff: publicStaff(staff, db) });
});

app.post("/api/auth/change-password", async (req, res) => {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: "Please sign in" });
  const { oldPassword, newPassword } = req.body;
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ error: "New password must be at least 6 characters" });
  }
  const db = readDb();
  const account = session.type === "member" ? db.members[session.id] : db.staffAccounts[session.id];
  if (!account || !(await bcrypt.compare(oldPassword || "", account.passwordHash))) {
    return res.status(401).json({ error: "Current password is incorrect" });
  }
  if (session.type === "staff") {
    const pol = Sec.checkPasswordPolicy(newPassword, { username: session.id });
    if (!pol.ok) return res.status(400).json({ error: Sec.policyMessage(pol.problems), problems: pol.problems });
    if (await bcrypt.compare(String(newPassword), account.passwordHash)) {
      return res.status(400).json({ error: "Choose a password you have not used just now" });
    }
  }
  const newPasswordHash = await bcrypt.hash(newPassword, 10);
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const freshDb = readDb();
  const freshAccount = session.type === "member" ? freshDb.members[session.id] : freshDb.staffAccounts[session.id];
  if (!freshAccount) return res.status(401).json({ error: "Please sign in" });
  freshAccount.passwordHash = newPasswordHash;
  if (session.type === "staff") {
    freshAccount.passwordChangedAt = new Date().toISOString();
    secLog(freshDb, req, { type: "password_changed", username: session.id, severity: "info", details: "by the account owner" });
    // every OTHER open session of this account is closed
    const keep = getSessionToken(req);
    let dropped = false;
    for (const [tok, sess] of sessions) if (sess.type === "staff" && sess.id === session.id && tok !== keep) { sessions.delete(tok); dropped = true; }
    if (dropped) setImmediate(persistSessions);
  }
  // A staff account created with a committee-chosen starting password (see
  // POST /api/staff/accounts) is required to set its own before it can do
  // anything else - this is the moment that requirement is satisfied.
  // Members issued a temporary password by the admin (see send-credentials)
  // are held at the same gate until they set their own.
  freshAccount.mustChangePassword = false;
  if (session.type === "member") notifyMember(freshDb, session.id, "password_changed", {});
  writeDb(freshDb);
  res.json({
    ok: true,
    staff: session.type === "staff" ? publicStaff(freshAccount, freshDb) : undefined,
    member: session.type === "member" ? publicMember(freshAccount) : undefined,
  });
});

// Admin-only: onboard more staff/admin accounts (replaces the old shared-key model).
// The admin picks this account's initial password themselves (there's no
// email/SMS to send a generated one through), so it's shared with the new
// staff member directly - mustChangePassword flags it as a stand-in they
// need to replace with one only they know. The frontend enforces this as a
// non-dismissible gate right after that account's first login (see
// applyMaybeShowMustChangePasswordGate() in app.js); it's cleared below the
// moment /api/auth/change-password succeeds for that account.
// Optional phone number on a staff account, used only to open WhatsApp chats
// from the admin panel. Keeps digits, +, spaces, dashes and brackets.
function sanitizeStaffPhone(raw) {
  return String(raw || "").replace(/[^\d+\s()-]/g, "").trim().slice(0, 30);
}
app.post("/api/staff/accounts", requireStaffRole("admin"), async (req, res) => {
  const { username, password, name, role } = req.body;
  const phone = sanitizeStaffPhone(req.body.phone);
  if (!username || !password || !name || !["admin", "staff", "tournament", "management", "partner"].includes(role)) {
    return res.status(400).json({ error: "username, password, name, and a valid role are required" });
  }
  if (role === "admin" && !Sec.isFullAdmin(req.staff)) return res.status(403).json({ error: "Only a full administrator can create another administrator", code: "beyond_actor" });
  if (!withinActor(req.staff, Sec.effectiveModules({ role }))) return res.status(403).json({ error: "You can only give access that you have yourself", code: "beyond_actor" });
  const pol = Sec.checkPasswordPolicy(password, { username });
  if (!pol.ok) return res.status(400).json({ error: Sec.policyMessage(pol.problems), problems: pol.problems });
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(String(username))) return res.status(400).json({ error: "Username: 3-32 letters, numbers, dot, dash or underscore" });
  // Hash before reading db - see the comment above POST /api/auth/signup.
  const passwordHash = await bcrypt.hash(password, 10);
  const db = readDb();
  if (Object.prototype.hasOwnProperty.call(db.staffAccounts, username)) return res.status(409).json({ error: "That username is already taken" });
  db.staffAccounts[username] = {
    username,
    name,
    role,
    phone,
    passwordHash,
    mustChangePassword: true,
    createdAt: new Date().toISOString(),
    createdBy: req.staff.username,
    // Event heads: a Tournament Manager may create new events only when the
    // admin ticks this (otherwise they only run the events assigned to them).
    ...(role === "tournament" ? { canCreateEvents: req.body.canCreateEvents === true } : {}),
  };
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "staff_account_created",
    details: `${username} (${role})`,
  });
  writeDb(db);
  res.status(201).json({ staff: publicStaff(db.staffAccounts[username]) });
});

// Admin: allow / forbid a Tournament Manager (event head) from creating events.
app.put("/api/staff/accounts/:username/can-create-events", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const account = db.staffAccounts[req.params.username];
  if (!account) return res.status(404).json({ error: "Account not found" });
  if (account.role !== "tournament") return res.status(400).json({ error: "Only Tournament Manager (event head) accounts have this setting" });
  account.canCreateEvents = req.body && req.body.value === true;
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "staff.can_create_events_set",
    details: `${account.username}: ${account.canCreateEvents ? "allowed" : "not allowed"}`,
  });
  writeDb(db);
  res.json({ ok: true, username: account.username, canCreateEvents: account.canCreateEvents });
});
// Gate for POST /api/events: the admin, or a Tournament Manager the admin
// marked as an event head. Runs before the upload middleware so a refused
// request never writes files to disk.
function requireEventCreator(req, res, next) {
  const staff = req.staff;
  if (staff && staff.role === "tournament" && staff.canCreateEvents !== true) {
    return res.status(403).json({ error: "Only the admin or a designated event head can create events" });
  }
  next();
}

// ------------------------------------------------------------ partners ----
// A "partner" staff account is read-only. It sees, for the events an admin
// assigned to it (staff.partnerEventIds), only the people who were actually
// checked in: name, age, date of birth and check-in time. No phone number,
// membership number, points or anything else, and no way to change data.
// Access closes PARTNER_ACCESS_DAYS after the event ended (like managers).
const PARTNER_ACCESS_DAYS = 7;
function partnerCanSeeEvent(db, staff, ev) {
  if (!ev) return false;
  if (staff.role === "admin") return true; // admin can preview what a partner sees
  const ids = Array.isArray(staff.partnerEventIds) ? staff.partnerEventIds : [];
  if (!ids.includes(ev.id) && !(ev.parentEventId && ids.includes(ev.parentEventId))) return false;
  return todayStr() <= dateStrPlusDays(eventEndDate(ev), PARTNER_ACCESS_DAYS);
}
function partnerEventSummary(db, ev) {
  const childIds = db.events.filter((e) => e.parentEventId === ev.id).map((e) => e.id);
  const ids = new Set([ev.id, ...childIds]);
  return {
    id: ev.id,
    nameEn: ev.nameEn,
    nameAr: ev.nameAr || "",
    date: ev.date,
    endDate: ev.endDate || "",
    startTime: ev.startTime || "",
    endTime: ev.endTime || "",
    checkedInCount: db.registrations.filter((r) => ids.has(r.eventId) && !r.waitlisted && r.checkedIn).length,
  };
}
app.get("/api/partner/events", requireStaffRole(["partner"]), (req, res) => {
  const db = req.db;
  const list = db.events
    .filter((ev) => partnerCanSeeEvent(db, req.staff, ev) && (req.staff.role === "admin" || !ev.parentEventId))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .map((ev) => partnerEventSummary(db, ev));
  res.json({ events: list });
});
app.get("/api/partner/events/:eventId/attendees", requireStaffRole(["partner"]), (req, res) => {
  const db = req.db;
  const ev = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!ev) return res.status(404).json({ error: "Event not found" });
  if (!partnerCanSeeEvent(db, req.staff, ev)) return res.status(403).json({ error: "This event is not available to your account" });
  const childById = new Map(db.events.filter((e) => e.parentEventId === ev.id).map((e) => [e.id, e]));
  const attendees = [];
  for (const r of db.registrations) {
    if (r.waitlisted || !r.checkedIn) continue;
    const regEvent = r.eventId === ev.id ? ev : childById.get(r.eventId);
    if (!regEvent) continue;
    const m = db.members[r.membershipNumber];
    const person = m ? (r.dependentName ? (m.dependents || []).find((d) => d.id === r.dependentId) || {} : m) : {};
    const ai = AgeUtils.ageInfo(person, String(regEvent.date || ""));
    attendees.push({
      name: r.dependentName || (m ? m.name : ""),
      age: ai.age,
      birthDate: ai.birthDate || "",
      checkedInAt: r.checkInAt || "",
      activityEn: regEvent.id === ev.id ? "" : regEvent.nameEn,
      activityAr: regEvent.id === ev.id ? "" : regEvent.nameAr || "",
    });
  }
  attendees.sort((a, b) => String(a.checkedInAt).localeCompare(String(b.checkedInAt)) || a.name.localeCompare(b.name));
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "partner.viewed_attendees",
    details: `${ev.nameEn} (#${ev.id}) - ${attendees.length} people`,
  });
  writeDb(db);
  res.json({ event: partnerEventSummary(db, ev), attendees });
});
// Admin: choose which events a partner account may see.
app.put("/api/staff/accounts/:username/partner-events", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const account = db.staffAccounts[req.params.username];
  if (!account) return res.status(404).json({ error: "Account not found" });
  if (account.role !== "partner") return res.status(400).json({ error: "Only Partner accounts have assigned events" });
  const raw = Array.isArray(req.body && req.body.eventIds) ? req.body.eventIds : [];
  const valid = new Set(db.events.map((e) => e.id));
  const ids = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && valid.has(n)))];
  account.partnerEventIds = ids;
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "staff.partner_events_set",
    details: `${account.username}: ${ids.length ? ids.join(", ") : "none"}`,
  });
  writeDb(db);
  res.json({ ok: true, username: account.username, partnerEventIds: ids });
});

app.put("/api/staff/accounts/:username/phone", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const account = db.staffAccounts[req.params.username];
  if (!account) return res.status(404).json({ error: "Account not found" });
  account.phone = sanitizeStaffPhone(req.body.phone);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "staff.phone_updated",
    details: account.username,
  });
  writeDb(db);
  res.json({ ok: true, username: account.username, phone: account.phone });
});

// Issues a NEW temporary password for a staff account so the admin can send
// it over WhatsApp. The account must change it at its next sign-in; its
// existing sessions are dropped. The admin cannot reset their own account here.
app.post("/api/staff/accounts/:username/send-credentials", requireStaffRole("admin"), async (req, res) => {
  const username = req.params.username;
  const peek = req.db.staffAccounts[username];
  if (!peek) return res.status(404).json({ error: "Account not found" });
  if (username === req.staff.username) return res.status(400).json({ error: "You can't reset your own account this way" });
  if (!canManageAccount(req.staff, peek)) return res.status(403).json({ error: "This account has more access than you do", code: "beyond_actor" });
  if (!String(peek.phone || "").replace(/\D/g, "")) return res.status(400).json({ error: "This account has no phone number on file" });
  if (req.body && req.body.replaceExisting !== true) {
    return res.status(409).json({
      error: "Issuing new login details will replace this account's current password.",
      needsConfirm: true,
    });
  }
  const tempPassword = Sec.generateStrongPassword();
  // Hash before re-reading the db - see the comment above POST /api/auth/signup.
  const passwordHash = await bcrypt.hash(tempPassword, 10);
  const db = readDb();
  const account = db.staffAccounts[username];
  if (!account) return res.status(404).json({ error: "Account not found" });
  account.passwordHash = passwordHash;
  account.failedLogins = { count: 0, last: 0, lockedUntil: 0 };
  account.mustChangePassword = true;
  account.credentialsIssuedAt = new Date().toISOString();
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "staff.credentials_issued",
    details: `${account.name} (${username})`,
  });
  writeDb(db);
  let dropped = false;
  for (const [token, sess] of sessions) {
    if (sess.type === "staff" && sess.id === username) {
      sessions.delete(token);
      dropped = true;
    }
  }
  if (dropped) persistSessions();
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    username,
    name: account.name,
    phone: account.phone || "",
    tempPassword,
    loginUrl: `${req.protocol}://${req.get("host")}/`,
  });
});

app.get("/api/staff/accounts", requireStaffRole("admin"), (req, res) => {
  res.json(Object.values(req.db.staffAccounts).map(publicStaff));
});

app.delete("/api/staff/accounts/:username", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const { username } = req.params;
  if (username === req.staff.username) return res.status(400).json({ error: "You can't remove your own account" });
  if (!db.staffAccounts[username]) return res.status(404).json({ error: "Account not found" });
  if (!canManageAccount(req.staff, db.staffAccounts[username])) return res.status(403).json({ error: "This account has more access than you do", code: "beyond_actor" });
  if (lastFullAdminGuard(db, username)) return res.status(400).json({ error: "This is the last full administrator - the platform must always have one", code: "last_admin" });
  const removedRole = db.staffAccounts[username].role;
  delete db.staffAccounts[username];
  dropStaffSessions(username);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "staff_account_removed",
    details: `${username} (${removedRole})`,
  });
  writeDb(db);
  res.json({ ok: true });
});

// =========================================================================
// USERS & PERMISSIONS  +  SECURITY CENTRE
// =========================================================================
// Roles stay the base (what a kind of account may ever do); per-module switches on an account can only take
// access away. A committee member with their own mix of modules is an "admin" role account with switches.
// Anything that grants access is limited to what the person granting already has, so nobody can use the
// Users module to promote themselves or someone else past their own level.
function dropStaffSessions(username, exceptToken) {
  let dropped = false;
  for (const [tok, sess] of sessions) {
    if (sess.type === "staff" && sess.id === username && tok !== exceptToken) {
      sessions.delete(tok);
      dropped = true;
    }
  }
  if (dropped) setImmediate(persistSessions);
  return dropped;
}
const isActiveFullAdmin = (a) => !!a && Sec.isFullAdmin(a) && !!a.passwordHash;
// True when removing / limiting / disabling `username` would leave the platform with no active full admin.
function lastFullAdminGuard(db, username) {
  const target = db.staffAccounts[username];
  if (!isActiveFullAdmin(target)) return false;
  return !Object.values(db.staffAccounts).some((a) => a.username !== username && isActiveFullAdmin(a));
}
// The grantor may only hand out (or touch an account that holds) what they hold themselves.
function withinActor(actor, targetEff) {
  const mine = Sec.effectiveModules(actor);
  return Sec.MODULE_KEYS.every((k) => !targetEff[k] || mine[k]);
}
function canManageAccount(actor, target) {
  if (Sec.isFullAdmin(actor)) return true;
  return withinActor(actor, Sec.effectiveModules(target));
}
function userSummary(a, db) {
  const now = Date.now();
  const inv = Object.values(db.staffInvites || {}).find((i) => i.username === a.username && i.expiresAt > now && !i.usedAt);
  const lockedMin = staffLockedMinutes(a);
  let sessionCount = 0;
  for (const s of sessions.values()) if (s.type === "staff" && s.id === a.username) sessionCount++;
  const status = a.disabled ? "disabled" : lockedMin ? "locked" : !a.passwordHash ? "invited" : a.mustChangePassword ? "pending" : "active";
  return {
    username: a.username,
    name: a.name,
    title: a.title || "",
    role: a.role,
    phone: a.phone || "",
    status,
    disabled: !!a.disabled,
    locked: lockedMin > 0,
    lockedMinutes: lockedMin,
    fullAdmin: Sec.isFullAdmin(a),
    modules: a.modules || null,
    effectiveModules: Sec.effectiveModules(a),
    twoFactor: !!(a.totp && a.totp.enabled),
    mustChangePassword: !!a.mustChangePassword,
    lastLoginAt: a.lastLoginAt || null,
    lastLoginIp: a.lastLoginIp || "",
    createdAt: a.createdAt || null,
    createdBy: a.createdBy || "",
    canCreateEvents: a.role === "tournament" ? a.canCreateEvents === true : undefined,
    invitePending: inv ? { expiresAt: new Date(inv.expiresAt).toISOString() } : null,
    activeSessions: sessionCount,
  };
}
const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
function issueInvite(db, req, username) {
  for (const [k, v] of Object.entries(db.staffInvites)) if (v.username === username || v.expiresAt < Date.now() - 7 * 86400000) delete db.staffInvites[k];
  const token = Sec.randomToken(32);
  const expiresAt = Date.now() + INVITE_TTL_MS;
  db.staffInvites[Sec.sha256(token)] = { username, createdAt: new Date().toISOString(), createdBy: req.staff.username, expiresAt };
  return { token, inviteUrl: `${req.protocol}://${req.get("host")}/invite.html?t=${token}`, expiresAt: new Date(expiresAt).toISOString() };
}
function accessInfo(req, account) {
  return { loginUrl: `${req.protocol}://${req.get("host")}/`, username: account.username, name: account.name, phone: account.phone || "" };
}
function parseModulesInput(body, role) {
  if (role === "admin") {
    if (body.fullAdmin === true) return { modules: undefined };
    return { modules: Sec.cleanModules(body.modules) };
  }
  if (body.modules && typeof body.modules === "object") return { modules: Sec.cleanModules(body.modules) };
  return { modules: undefined };
}

app.get("/api/admin/users/meta", requireStaffRole("admin"), (req, res) => {
  res.json({
    modules: Sec.MODULES,
    roles: Sec.ROLES.map((r) => ({ role: r, base: Sec.effectiveModules({ role: r }) })),
    actorModules: Sec.effectiveModules(req.staff),
    actorFull: Sec.isFullAdmin(req.staff),
  });
});
app.get("/api/admin/users", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  res.set("Cache-Control", "no-store");
  res.json({
    users: Object.values(db.staffAccounts).map((a) => userSummary(a, db)),
    settings: normalizeSecurity(db.security),
  });
});
app.post("/api/admin/users", requireStaffRole("admin"), async (req, res) => {
  const body = req.body || {};
  const username = String(body.username || "").trim();
  const name = String(body.name || "").trim().slice(0, 80);
  const role = body.role;
  const share = body.share === "temp" ? "temp" : "invite";
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: "Username: 3-32 letters, numbers, dot, dash or underscore" });
  if (!name) return res.status(400).json({ error: "Name is required" });
  if (!Sec.ROLES.includes(role)) return res.status(400).json({ error: "Choose a valid access level" });
  const { modules } = parseModulesInput(body, role);
  const draft = { role, modules };
  if (!withinActor(req.staff, Sec.effectiveModules(draft))) {
    return res.status(403).json({ error: "You can only give access that you have yourself", code: "beyond_actor" });
  }
  let tempPassword = null;
  let passwordHash = null;
  if (share === "temp") {
    tempPassword = Sec.generateStrongPassword();
    passwordHash = await bcrypt.hash(tempPassword, 10);
  }
  const db = readDb();
  if (Object.prototype.hasOwnProperty.call(db.staffAccounts, username)) return res.status(409).json({ error: "That username is already taken" });
  const account = {
    username,
    name,
    title: String(body.title || "").trim().slice(0, 80),
    role,
    phone: sanitizeStaffPhone(body.phone),
    createdAt: new Date().toISOString(),
    createdBy: req.staff.username,
    ...(passwordHash ? { passwordHash, mustChangePassword: true } : {}),
    ...(role === "tournament" ? { canCreateEvents: body.canCreateEvents === true } : {}),
    ...(modules ? { modules } : {}),
  };
  db.staffAccounts[username] = account;
  let invite = null;
  if (share === "invite") invite = issueInvite(db, req, username);
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "staff_account_created", details: `${username} (${role}${modules ? ", custom access" : ""}) via ${share === "invite" ? "invite link" : "temporary password"}` });
  secLog(db, req, { type: "user_created", username: req.staff.username, severity: "info", details: `created ${username} (${role})` });
  writeDb(db);
  res.set("Cache-Control", "no-store");
  res.status(201).json({ user: userSummary(account, db), share, tempPassword, ...(invite || {}), ...accessInfo(req, account) });
});
app.put("/api/admin/users/:username", requireStaffRole("admin"), (req, res) => {
  const db = readDb();
  const target = db.staffAccounts[req.params.username];
  if (!target) return res.status(404).json({ error: "Account not found" });
  const actor = db.staffAccounts[req.staff.username];
  const body = req.body || {};
  const self = target.username === actor.username;
  if (!canManageAccount(actor, target)) return res.status(403).json({ error: "This account has more access than you do", code: "beyond_actor" });
  const before = { role: target.role, modules: target.modules ? { ...target.modules } : null };
  if (typeof body.name === "string" && body.name.trim()) target.name = body.name.trim().slice(0, 80);
  if (typeof body.title === "string") target.title = body.title.trim().slice(0, 80);
  if (typeof body.phone === "string") target.phone = sanitizeStaffPhone(body.phone);
  const accessTouched = body.role !== undefined || body.modules !== undefined || body.fullAdmin !== undefined;
  if (accessTouched) {
    if (self) return res.status(400).json({ error: "You can't change your own access - ask another administrator", code: "self_access" });
    const role = body.role !== undefined ? body.role : target.role;
    if (!Sec.ROLES.includes(role)) return res.status(400).json({ error: "Choose a valid access level" });
    const draft = { ...target, role };
    if (role === "admin") {
      if (body.fullAdmin === true) delete draft.modules;
      else if (body.modules) draft.modules = Sec.cleanModules(body.modules);
      else if (!draft.modules) draft.modules = Sec.cleanModules(Sec.effectiveModules(target));
    } else if (body.modules && typeof body.modules === "object") draft.modules = Sec.cleanModules(body.modules);
    else if (body.modules === null) delete draft.modules;
    if (!withinActor(actor, Sec.effectiveModules(draft))) return res.status(403).json({ error: "You can only give access that you have yourself", code: "beyond_actor" });
    const stillFull = Sec.isFullAdmin(draft);
    if (!stillFull && lastFullAdminGuard(db, target.username)) {
      return res.status(400).json({ error: "This is the last full administrator - the platform must always have one", code: "last_admin" });
    }
    target.role = draft.role;
    if (draft.modules) target.modules = draft.modules; else delete target.modules;
    if (role === "tournament") target.canCreateEvents = body.canCreateEvents === true ? true : body.canCreateEvents === false ? false : target.canCreateEvents === true;
    else delete target.canCreateEvents;
    for (const sess of sessions.values()) if (sess.type === "staff" && sess.id === target.username) sess.role = target.role;
    setImmediate(persistSessions);
    secLog(db, req, { type: "permissions_changed", username: req.staff.username, severity: "warn", details: `${target.username}: ${before.role}${before.modules ? " (custom)" : ""} -> ${target.role}${target.modules ? " (custom)" : ""}` });
  } else if (target.role === "tournament" && typeof body.canCreateEvents === "boolean") {
    target.canCreateEvents = body.canCreateEvents;
  }
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "staff_account_updated", details: `${target.username}${accessTouched ? " (access changed)" : ""}` });
  writeDb(db);
  res.json({ user: userSummary(target, db) });
});
function userAction(handler) {
  return (req, res) => {
    const db = readDb();
    const target = db.staffAccounts[req.params.username];
    if (!target) return res.status(404).json({ error: "Account not found" });
    const actor = db.staffAccounts[req.staff.username];
    if (!canManageAccount(actor, target)) return res.status(403).json({ error: "This account has more access than you do", code: "beyond_actor" });
    return handler(req, res, db, target, actor);
  };
}
app.post("/api/admin/users/:username/status", requireStaffRole("admin"), userAction((req, res, db, target, actor) => {
  const disable = !!(req.body && req.body.disabled);
  if (target.username === actor.username) return res.status(400).json({ error: "You can't disable your own account" });
  if (disable && lastFullAdminGuard(db, target.username)) return res.status(400).json({ error: "This is the last full administrator - the platform must always have one", code: "last_admin" });
  target.disabled = disable;
  if (disable) target.disabledAt = new Date().toISOString(); else delete target.disabledAt;
  logActivity(db, { actorType: "staff", actorId: actor.username, actorName: actor.name, action: disable ? "staff_account_disabled" : "staff_account_enabled", details: target.username });
  secLog(db, req, { type: disable ? "user_disabled" : "user_enabled", username: actor.username, severity: "warn", details: target.username });
  writeDb(db);
  if (disable) dropStaffSessions(target.username);
  res.json({ user: userSummary(target, db) });
}));
app.post("/api/admin/users/:username/unlock", requireStaffRole("admin"), userAction((req, res, db, target, actor) => {
  target.failedLogins = { count: 0, last: 0, lockedUntil: 0 };
  secLog(db, req, { type: "account_unlocked", username: actor.username, severity: "info", details: target.username });
  writeDb(db);
  res.json({ user: userSummary(target, db) });
}));
app.post("/api/admin/users/:username/reset-2fa", requireStaffRole("admin"), userAction((req, res, db, target, actor) => {
  if (target.username === actor.username) return res.status(400).json({ error: "Use your own 2-step setup to change your own codes" });
  delete target.totp;
  delete target.totpPending;
  delete target.backupCodes;
  logActivity(db, { actorType: "staff", actorId: actor.username, actorName: actor.name, action: "staff_2fa_reset", details: target.username });
  secLog(db, req, { type: "2fa_reset", username: actor.username, severity: "warn", details: `2-step login removed for ${target.username}` });
  writeDb(db);
  dropStaffSessions(target.username);
  res.json({ user: userSummary(target, db) });
}));
app.post("/api/admin/users/:username/revoke-sessions", requireStaffRole("admin"), userAction((req, res, db, target, actor) => {
  const n = dropStaffSessions(target.username, target.username === actor.username ? getSessionToken(req) : undefined);
  secLog(db, req, { type: "sessions_revoked", username: actor.username, severity: "info", details: target.username });
  writeDb(db);
  res.json({ ok: true, dropped: !!n, user: userSummary(target, db) });
}));
// Re-issue access: a fresh one-time invite link (they choose their own password) or a new temporary password.
app.post("/api/admin/users/:username/access", requireStaffRole("admin"), async (req, res) => {
  const peek = req.db.staffAccounts[req.params.username];
  if (!peek) return res.status(404).json({ error: "Account not found" });
  if (peek.username === req.staff.username) return res.status(400).json({ error: "You can't reset your own access this way" });
  if (!canManageAccount(req.staff, peek)) return res.status(403).json({ error: "This account has more access than you do", code: "beyond_actor" });
  const share = req.body && req.body.share === "temp" ? "temp" : "invite";
  let tempPassword = null, passwordHash = null;
  if (share === "temp") {
    tempPassword = Sec.generateStrongPassword();
    passwordHash = await bcrypt.hash(tempPassword, 10);
  }
  const db = readDb();
  const target = db.staffAccounts[req.params.username];
  if (!target) return res.status(404).json({ error: "Account not found" });
  if (lastFullAdminGuard(db, target.username) && share === "invite") {
    return res.status(400).json({ error: "This is the last full administrator - give them a temporary password instead", code: "last_admin" });
  }
  let invite = null;
  if (share === "invite") {
    delete target.passwordHash;
    delete target.mustChangePassword;
    invite = issueInvite(db, req, target.username);
  } else {
    target.passwordHash = passwordHash;
    target.mustChangePassword = true;
    for (const [k, v] of Object.entries(db.staffInvites)) if (v.username === target.username) delete db.staffInvites[k];
  }
  target.failedLogins = { count: 0, last: 0, lockedUntil: 0 };
  target.credentialsIssuedAt = new Date().toISOString();
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "staff.credentials_issued", details: `${target.name} (${target.username}) via ${share === "invite" ? "invite link" : "temporary password"}` });
  secLog(db, req, { type: "access_reissued", username: req.staff.username, severity: "warn", details: `${target.username} (${share})` });
  writeDb(db);
  dropStaffSessions(target.username);
  res.set("Cache-Control", "no-store");
  res.json({ user: userSummary(target, db), share, tempPassword, ...(invite || {}), ...accessInfo(req, target) });
});

// ---- invite links (public) ----
function findInvite(db, token) {
  const inv = db.staffInvites[Sec.sha256(String(token || ""))];
  if (!inv || inv.usedAt || inv.expiresAt < Date.now()) return null;
  const acct = db.staffAccounts[inv.username];
  if (!acct || acct.disabled) return null;
  return { inv, acct };
}
app.get("/api/auth/invite/:token", (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const found = findInvite(readDb(), req.params.token);
  if (!found) {
    recordLoginFailure(req.ip);
    return res.status(404).json({ error: "This invitation link is no longer valid. Ask the administrator for a new one." });
  }
  res.set("Cache-Control", "no-store");
  res.json({ name: found.acct.name, username: found.acct.username, title: found.acct.title || "", role: found.acct.role, expiresAt: new Date(found.inv.expiresAt).toISOString() });
});
app.post("/api/auth/invite/:token", async (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const peek = findInvite(readDb(), req.params.token);
  if (!peek) {
    recordLoginFailure(req.ip);
    return res.status(404).json({ error: "This invitation link is no longer valid. Ask the administrator for a new one." });
  }
  const password = String((req.body && req.body.password) || "");
  const pol = Sec.checkPasswordPolicy(password, { username: peek.acct.username });
  if (!pol.ok) return res.status(400).json({ error: Sec.policyMessage(pol.problems), problems: pol.problems });
  const passwordHash = await bcrypt.hash(password, 10);
  const db = readDb();
  const found = findInvite(db, req.params.token);
  if (!found) return res.status(404).json({ error: "This invitation link is no longer valid. Ask the administrator for a new one." });
  const acct = found.acct;
  acct.passwordHash = passwordHash;
  acct.mustChangePassword = false;
  acct.passwordChangedAt = new Date().toISOString();
  acct.failedLogins = { count: 0, last: 0, lockedUntil: 0 };
  delete db.staffInvites[Sec.sha256(req.params.token)];
  secLog(db, req, { type: "invite_redeemed", username: acct.username, severity: "info", details: "chose their own password" });
  logActivity(db, { actorType: "staff", actorId: acct.username, actorName: acct.name, action: "staff_invite_redeemed", details: acct.role });
  SECURITY_CFG = normalizeSecurity(db.security);
  finishStaffLogin(req, res, db, acct);
});

// ---- two-step login: each person's own set-up ----
function requireStaffSession(req, res, next) {
  const session = getSession(req);
  if (!session || session.type !== "staff") return res.status(401).json({ error: "Please sign in" });
  const db = readDb();
  const staff = db.staffAccounts[session.id];
  if (!staff || staff.disabled) return res.status(401).json({ error: "Please sign in" });
  SECURITY_CFG = normalizeSecurity(db.security);
  req.staff = staff;
  req.db = db;
  next();
}
async function reauth(req, res) {
  if (loginRateLimitCheck(req, res)) return false;
  if (!(await bcrypt.compare(String((req.body && req.body.password) || ""), req.staff.passwordHash || DUMMY_HASH))) {
    recordLoginFailure(req.ip);
    res.status(401).json({ error: "Current password is incorrect" });
    return false;
  }
  return true;
}
app.post("/api/auth/2fa/setup", requireStaffSession, async (req, res) => {
  if (!(await reauth(req, res))) return;
  const db = readDb();
  const staff = db.staffAccounts[req.staff.username];
  if (staff.totp && staff.totp.enabled) return res.status(409).json({ error: "2-step login is already on. Turn it off first to set it up again." });
  const secret = Sec.generateTotpSecret();
  staff.totpPending = { secretEnc: Sec.encryptSecret(secret, QR_SECRET), at: Date.now() };
  writeDb(db);
  const url = Sec.otpauthUrl(staff.username, "MyAhlawy", secret);
  res.set("Cache-Control", "no-store");
  res.json({ secret: secret.match(/.{1,4}/g).join(" "), otpauthUrl: url, qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }) });
});
app.post("/api/auth/2fa/enable", requireStaffSession, (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const db = readDb();
  const staff = db.staffAccounts[req.staff.username];
  const pending = staff.totpPending;
  if (!pending || Date.now() - pending.at > 30 * 60 * 1000) return res.status(400).json({ error: "Start the set-up again to get a new code", code: "no_pending" });
  const secret = Sec.decryptSecret(pending.secretEnc, QR_SECRET);
  const step = secret ? Sec.verifyTotp(secret, req.body && req.body.code) : null;
  if (step === null) {
    recordLoginFailure(req.ip);
    return res.status(400).json({ error: "That code is not correct - check the time on your phone and try the next code", code: "bad_code" });
  }
  const codes = Sec.generateBackupCodes(8);
  staff.totp = { enabled: true, secretEnc: pending.secretEnc, lastStep: step, enabledAt: new Date().toISOString() };
  staff.backupCodes = codes.map((c) => ({ h: Sec.hashBackupCode(c, QR_SECRET), used: false }));
  delete staff.totpPending;
  logActivity(db, { actorType: "staff", actorId: staff.username, actorName: staff.name, action: "staff_2fa_enabled", details: "" });
  secLog(db, req, { type: "2fa_enabled", username: staff.username, severity: "info", details: "" });
  writeDb(db);
  dropStaffSessions(staff.username, getSessionToken(req));
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, backupCodes: codes, staff: publicStaff(staff, db) });
});
app.post("/api/auth/2fa/disable", requireStaffSession, async (req, res) => {
  if (!(await reauth(req, res))) return;
  const db = readDb();
  const staff = db.staffAccounts[req.staff.username];
  if (!(staff.totp && staff.totp.enabled)) return res.status(400).json({ error: "2-step login is not on" });
  if (needs2faSetup({ ...staff, totp: null }, normalizeSecurity(db.security))) {
    return res.status(403).json({ error: "The platform requires 2-step login for your account, so it can't be turned off", code: "2fa_required" });
  }
  const r = checkSecondFactor(staff, req.body && req.body.code);
  if (!r.ok) {
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: "That code is not correct", code: "bad_code" });
  }
  delete staff.totp;
  delete staff.backupCodes;
  logActivity(db, { actorType: "staff", actorId: staff.username, actorName: staff.name, action: "staff_2fa_disabled", details: "" });
  secLog(db, req, { type: "2fa_disabled", username: staff.username, severity: "warn", details: "turned off by the account owner" });
  writeDb(db);
  res.json({ ok: true, staff: publicStaff(staff, db) });
});
app.post("/api/auth/2fa/backup-codes", requireStaffSession, async (req, res) => {
  if (!(await reauth(req, res))) return;
  const db = readDb();
  const staff = db.staffAccounts[req.staff.username];
  if (!(staff.totp && staff.totp.enabled)) return res.status(400).json({ error: "Turn on 2-step login first" });
  const r = checkSecondFactor(staff, req.body && req.body.code);
  if (!r.ok) {
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: "That code is not correct", code: "bad_code" });
  }
  if (r.kind === "totp") staff.totp.lastStep = r.step;
  else r.entry.used = true;
  const codes = Sec.generateBackupCodes(8);
  staff.backupCodes = codes.map((c) => ({ h: Sec.hashBackupCode(c, QR_SECRET), used: false }));
  secLog(db, req, { type: "backup_codes_regenerated", username: staff.username, severity: "info", details: "" });
  writeDb(db);
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, backupCodes: codes, staff: publicStaff(staff, db) });
});

// ---- Security centre ----
function securityAlerts(db) {
  const now = Date.now();
  const since = new Date(now - 24 * 3600 * 1000).toISOString();
  const recent = (db.securityLog || []).filter((e) => e.at >= since);
  const alerts = [];
  const locked = Object.values(db.staffAccounts).filter((a) => staffLockedMinutes(a) > 0);
  if (locked.length) alerts.push({ type: "locked_now", severity: "high", count: locked.length, detail: locked.map((a) => a.username).join(", ") });
  const failByIp = {};
  for (const e of recent) if (e.type === "login_failed" || e.type === "login_2fa_failed") failByIp[e.ip] = (failByIp[e.ip] || 0) + 1;
  const hot = Object.entries(failByIp).filter(([, n]) => n >= 5).sort((a, b) => b[1] - a[1]);
  if (hot.length) alerts.push({ type: "failed_burst", severity: "high", count: hot[0][1], detail: hot.slice(0, 3).map(([ip, n]) => `${ip} (${n})`).join(", ") });
  const unknownHour = unknownLoginFailures.filter((t) => t > now - 3600 * 1000).length;
  if (unknownHour >= 10) alerts.push({ type: "unknown_user_guessing", severity: "warn", count: unknownHour, detail: "" });
  for (const [type, severity] of [["login_new_ip", "warn"], ["backup_code_used", "warn"], ["2fa_disabled", "warn"], ["2fa_reset", "warn"], ["login_blocked_disabled", "warn"], ["password_reset_by_pin", "warn"]]) {
    const hits = recent.filter((e) => e.type === type);
    if (hits.length) alerts.push({ type, severity, count: hits.length, detail: Array.from(new Set(hits.map((h) => h.username))).slice(0, 4).join(", "), at: hits[hits.length - 1].at });
  }
  return alerts;
}
function verifyChains(db) {
  return {
    activity: Sec.chainVerify(db.activityLog, db.auditHeads, "activity", AUDIT_KEY),
    security: Sec.chainVerify(db.securityLog || [], db.auditHeads, "security", AUDIT_KEY),
  };
}
app.get("/api/admin/security/overview", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const cfg = normalizeSecurity(db.security);
  const accounts = Object.values(db.staffAccounts);
  const active = accounts.filter((a) => !a.disabled && a.passwordHash);
  const admins = active.filter((a) => a.role === "admin");
  const with2fa = active.filter((a) => a.totp && a.totp.enabled);
  const admins2fa = admins.filter((a) => a.totp && a.totp.enabled);
  const chains = verifyChains(db);
  const cloud = cloudBackup.publicConfig(cloudBackup.readConfig());
  const checks = [
    { id: "secret", ok: !!process.env.QR_SECRET, weight: 3, hint: "Set the QR_SECRET environment variable on the server" },
    { id: "https", ok: !!req.secure, weight: 2 },
    { id: "require2fa", ok: cfg.require2fa !== "off", weight: 3 },
    { id: "admins2fa", ok: admins.length > 0 && admins2fa.length === admins.length, weight: 3, value: `${admins2fa.length}/${admins.length}` },
    { id: "idle", ok: cfg.idleMinutes > 0 && cfg.idleMinutes <= 240, weight: 1, value: cfg.idleMinutes },
    { id: "defaultAdmin", ok: !db.staffAccounts.admin, weight: 1 },
    { id: "chain", ok: chains.activity.ok && chains.security.ok, weight: 3 },
    { id: "cloudBackup", ok: !!(cloud && cloud.configured && !cloud.disabled), weight: 2 },
    { id: "fullAdmins", ok: accounts.filter((a) => Sec.isFullAdmin(a)).length <= 3, weight: 1, value: accounts.filter((a) => Sec.isFullAdmin(a)).length },
  ];
  const total = checks.reduce((n, c) => n + c.weight, 0);
  const got = checks.reduce((n, c) => n + (c.ok ? c.weight : 0), 0);
  const now = Date.now();
  const day = new Date(now - 24 * 3600 * 1000).toISOString();
  const recent = (db.securityLog || []).filter((e) => e.at >= day);
  let sess = 0;
  for (const s of sessions.values()) if (s.type === "staff") sess++;
  res.set("Cache-Control", "no-store");
  res.json({
    settings: cfg,
    score: Math.round((got / total) * 100),
    checks,
    alerts: securityAlerts(db),
    counts: {
      accounts: accounts.length,
      active: active.length,
      with2fa: with2fa.length,
      locked: accounts.filter((a) => staffLockedMinutes(a) > 0).length,
      disabled: accounts.filter((a) => a.disabled).length,
      sessions: sess,
      failed24h: recent.filter((e) => e.type === "login_failed" || e.type === "login_2fa_failed").length,
      success24h: recent.filter((e) => e.type === "login_success").length,
    },
    chain: { activity: chains.activity, security: chains.security },
  });
});
app.put("/api/admin/security/settings", requireStaffRole("admin"), (req, res) => {
  const db = readDb();
  const body = req.body || {};
  const next = normalizeSecurity({ ...normalizeSecurity(db.security), ...Object.fromEntries(Object.entries(body).filter(([k]) => k in SECURITY_DEFAULTS)) });
  const actor = db.staffAccounts[req.staff.username];
  if (next.require2fa !== "off" && next.require2fa !== normalizeSecurity(db.security).require2fa && !(actor.totp && actor.totp.enabled)) {
    return res.status(400).json({ error: "Turn on 2-step login for your own account first, then require it for everyone", code: "own_2fa_first" });
  }
  const old = normalizeSecurity(db.security);
  db.security = next;
  SECURITY_CFG = next;
  const changed = Object.keys(next).filter((k) => next[k] !== old[k]).map((k) => `${k}: ${old[k]} -> ${next[k]}`);
  logActivity(db, { actorType: "staff", actorId: actor.username, actorName: actor.name, action: "security_settings_changed", details: changed.join("; ") || "no change" });
  secLog(db, req, { type: "settings_changed", username: actor.username, severity: "warn", details: changed.join("; ") });
  writeDb(db);
  res.json({ settings: next });
});
app.get("/api/admin/security/sessions", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const mine = getSessionToken(req);
  const rows = [];
  for (const [tok, s] of sessions) {
    if (s.type !== "staff") continue;
    const a = db.staffAccounts[s.id];
    rows.push({ id: Sec.sha256(tok).slice(0, 16), username: s.id, name: a ? a.name : s.id, role: a ? a.role : s.role, ip: s.ip || "", ua: s.ua || "", createdAt: s.createdAt ? new Date(s.createdAt).toISOString() : null, lastSeen: s.lastSeen ? new Date(s.lastSeen).toISOString() : null, current: tok === mine });
  }
  rows.sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
  res.set("Cache-Control", "no-store");
  res.json({ sessions: rows });
});
app.delete("/api/admin/security/sessions/:id", requireStaffRole("admin"), (req, res) => {
  for (const [tok] of sessions) {
    if (Sec.sha256(tok).slice(0, 16) === req.params.id) {
      const s = sessions.get(tok);
      const target = req.db.staffAccounts[s.id];
      if (s.type === "staff" && target && !canManageAccount(req.staff, target)) return res.status(403).json({ error: "This account has more access than you do" });
      sessions.delete(tok);
      persistSessions();
      const db = readDb();
      secLog(db, req, { type: "session_revoked", username: req.staff.username, severity: "info", details: s.id });
      writeDb(db);
      return res.json({ ok: true });
    }
  }
  res.status(404).json({ error: "That session has already ended" });
});
function filterSecurityLog(db, q) {
  let rows = (db.securityLog || []).slice().reverse();
  if (q.type) rows = rows.filter((r) => r.type === q.type);
  if (q.severity) rows = rows.filter((r) => r.severity === q.severity);
  if (q.q) {
    const n = String(q.q).trim().toLowerCase();
    if (n) rows = rows.filter((r) => `${r.username} ${r.ip} ${r.details}`.toLowerCase().includes(n));
  }
  if (q.from) rows = rows.filter((r) => r.at.slice(0, 10) >= q.from);
  if (q.to) rows = rows.filter((r) => r.at.slice(0, 10) <= q.to);
  return rows;
}
app.get("/api/admin/security/log", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const rows = filterSecurityLog(db, req.query);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  res.json({ entries: rows.slice(offset, offset + limit), total: rows.length, types: Array.from(new Set((db.securityLog || []).map((r) => r.type))).sort() });
});
app.get("/api/admin/security/log/export.xlsx", requireStaffRole("admin"), (req, res) => {
  const rows = filterSecurityLog(req.db, req.query).map((r) => ({ Time: r.at, Event: r.type, Severity: r.severity, User: r.username, IP: r.ip, Device: r.ua, Details: r.details }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), "Security log");
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="ahlawy-security-log.xlsx"');
  res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
});
app.get("/api/admin/security/verify", requireStaffRole("admin"), (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(verifyChains(req.db));
});

// "Forgot password" for members, without any email/SMS infrastructure: the
// member contacts the committee directly, and an admin resets their
// password here from the Admin tab, then tells them the new one in person
// or by phone/WhatsApp. No token or identity check beyond "you're a logged
// in admin" - same trust model as an admin creating staff accounts above.
app.post("/api/staff/members/:membershipNumber/reset-password", requireStaffRole("admin"), async (req, res) => {
  const { membershipNumber } = req.params;
  const { newPassword } = req.body;
  if (!req.db.members[membershipNumber]) {
    return res.status(404).json({ error: "No member found with that membership number" });
  }
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ error: "New password must be at least 6 characters" });
  }
  // Hash before re-reading db - see the comment above POST /api/auth/signup.
  const passwordHash = await bcrypt.hash(newPassword, 10);
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const db = readDb();
  const member = db.members[membershipNumber];
  if (!member) return res.status(404).json({ error: "No member found with that membership number" });
  member.passwordHash = passwordHash;
  // The admin chose (and knows) this password, so the member must replace it
  // with their own at the next sign-in, and any open session is closed.
  member.mustChangePassword = true;
  member.credentialsIssuedAt = new Date().toISOString();
  closeResetRequests(db, membershipNumber, req.staff, "password_reset");
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "member.password_reset", details: `${member.name} (#${membershipNumber})` });
  writeDb(db);
  dropMemberSessions(membershipNumber);
  res.json({ ok: true, member: publicMember(member) });
});

// -------------------------------------------------------------------------
// SELF-SERVICE PASSWORD RECOVERY (recovery PIN, no email/SMS infra needed)
// -------------------------------------------------------------------------
// A member or staff/admin account can optionally set a short "recovery PIN"
// for itself while logged in (below). Anyone who later forgets their
// password can reset it themselves at /api/auth/forgot-password (member) or
// /api/auth/staff-forgot-password (staff/admin) by proving they know both
// the account id AND that PIN - no admin involved. An account that never
// set a PIN still falls back to the existing admin-mediated reset above.
const MIN_PIN_LENGTH = 6;
// Per-account lockout for recovery-PIN guessing, on top of the existing
// per-IP loginRateLimitCheck() above - an attacker rotating IPs could
// otherwise still grind through a short PIN's keyspace against one
// specific known membership number/username.
// Keyed by "member:<id>"/"staff:<username>" so both share one Map safely.
// In-memory only, matching the login-failure Map above - a restart clears
// lockouts, an acceptable tradeoff for a club-scale app with no other
// datastore.
const pinAttempts = new Map();
const PIN_LOCKOUT_MAX_ATTEMPTS = 5;
const PIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
function checkPinLockout(key) {
  const rec = pinAttempts.get(key);
  if (!rec) return null;
  if (Date.now() - rec.first > PIN_LOCKOUT_WINDOW_MS) {
    pinAttempts.delete(key);
    return null;
  }
  if (rec.count >= PIN_LOCKOUT_MAX_ATTEMPTS) {
    return Math.ceil((PIN_LOCKOUT_WINDOW_MS - (Date.now() - rec.first)) / 60000);
  }
  return null;
}
function recordPinFailure(key) {
  const rec = pinAttempts.get(key);
  if (!rec || Date.now() - rec.first > PIN_LOCKOUT_WINDOW_MS) {
    pinAttempts.set(key, { count: 1, first: Date.now() });
  } else {
    rec.count++;
  }
}
function clearPinFailures(key) {
  pinAttempts.delete(key);
}

app.post("/api/me/recovery-pin", requireMember, async (req, res) => {
  const { password, pin } = req.body;
  if (!(await bcrypt.compare(password || "", req.member.passwordHash))) {
    return res.status(401).json({ error: "Current password is incorrect" });
  }
  const trimmedPin = String(pin || "").trim();
  // Members must always keep a secret code, so it can be changed but no longer removed.
  if (!trimmedPin) return res.status(400).json({ error: "A secret code is required - you can change it but not remove it" });
  if (trimmedPin.length < MIN_PIN_LENGTH) {
    return res.status(400).json({ error: `Secret code must be at least ${MIN_PIN_LENGTH} characters` });
  }
  const recoveryPinHash = await bcrypt.hash(trimmedPin, 10);
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const db = readDb();
  const member = db.members[req.member.membershipNumber];
  if (!member) return res.status(401).json({ error: "Please log in" });
  member.recoveryPinHash = recoveryPinHash;
  notifyMember(db, member.membershipNumber, "secret_code_changed", {});
  writeDb(db);
  res.json({ ok: true, hasRecoveryPin: !!member.recoveryPinHash });
});

// First-time secret code for a member who has none (older accounts, or a claimed pre-loaded profile). Used by the
// non-skippable screen shown right after login. Needs the current password, except for a session that was just
// opened with Face ID / fingerprint (the phone already proved who it is), so a passkey user who forgot the password
// is never stuck. Once a code exists it can only be changed through /api/me/recovery-pin.
app.post("/api/me/secret-code", requireMember, async (req, res) => {
  const session = getSession(req);
  const { password, pin } = req.body || {};
  if (req.member.recoveryPinHash) return res.status(409).json({ error: "You already have a secret code. You can change it from Member Profile." });
  const viaPasskey = !!(session && session.via === "passkey");
  if (!viaPasskey) {
    if (!(await bcrypt.compare(String(password || ""), req.member.passwordHash))) {
      recordLoginFailure(req.ip);
      return res.status(401).json({ error: "Current password is incorrect" });
    }
  }
  const trimmedPin = String(pin || "").trim();
  if (trimmedPin.length < MIN_PIN_LENGTH) return res.status(400).json({ error: `Secret code must be at least ${MIN_PIN_LENGTH} characters` });
  if (password && trimmedPin === String(password)) return res.status(400).json({ error: "Your secret code must be different from your password." });
  const recoveryPinHash = await bcrypt.hash(trimmedPin, 10);
  const db = readDb();
  const member = db.members[req.member.membershipNumber];
  if (!member) return res.status(401).json({ error: "Please log in" });
  if (member.recoveryPinHash) return res.status(409).json({ error: "You already have a secret code." });
  member.recoveryPinHash = recoveryPinHash;
  logActivity(db, { actorType: "member", actorId: member.membershipNumber, actorName: member.name, action: "member.secret_code_set", details: viaPasskey ? "set at login (Face ID session)" : "set at login" });
  writeDb(db);
  res.json({ ok: true, member: publicMember(member) });
});

// Records the logged-in member's acceptance of whatever Terms & Conditions
// version is current right now - called both right after sign-up (the
// required checkbox there already implies this, see /api/auth/signup) and
// from the blocking "Terms have been updated" gate an existing member sees
// when their own termsAcceptedVersion is behind db.termsAndConditions.version
// (e.g. after an admin edits the text - see PUT /api/admin/terms below).
app.post("/api/me/accept-terms", requireMember, (req, res) => {
  const db = req.db;
  const member = req.member;
  member.termsAcceptedVersion = db.termsAndConditions.version;
  member.termsAcceptedAt = new Date().toISOString();
  writeDb(db);
  res.json({ member: publicMember(member) });
});

// Any staff role (not just admin) can protect their own account this way.
app.post("/api/staff/recovery-pin", requireStaffRole("staff"), async (req, res) => {
  const { password, pin } = req.body;
  if (!(await bcrypt.compare(password || "", req.staff.passwordHash))) {
    return res.status(401).json({ error: "Current password is incorrect" });
  }
  const trimmedPin = String(pin || "").trim();
  let recoveryPinHash = null;
  if (trimmedPin) {
    if (trimmedPin.length < MIN_PIN_LENGTH) {
      return res.status(400).json({ error: `Recovery PIN must be at least ${MIN_PIN_LENGTH} characters` });
    }
    recoveryPinHash = await bcrypt.hash(trimmedPin, 10);
  }
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const db = readDb();
  const staff = db.staffAccounts[req.staff.username];
  if (!staff) return res.status(401).json({ error: "Please sign in" });
  staff.recoveryPinHash = recoveryPinHash;
  writeDb(db);
  res.json({ ok: true, hasRecoveryPin: !!staff.recoveryPinHash });
});

// Public (logged-out) recovery endpoints. Shares the same rate limiter as
// login - a wrong PIN counts against the same per-IP throttle as a wrong
// password, so brute-forcing a short PIN this way is no easier than
// brute-forcing a password.
app.post("/api/auth/forgot-password", async (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const db = readDb();
  const { membershipNumber, pin, newPassword } = req.body;
  const lockKey = `member:${membershipNumber}`;
  const lockedForMinutes = checkPinLockout(lockKey);
  if (lockedForMinutes) {
    return res.status(429).json({
      error: `Too many incorrect PIN attempts for this account. Please try again in about ${lockedForMinutes} minute(s), or contact the committee.`,
    });
  }
  const member = db.members[membershipNumber];
  if (!member || !member.recoveryPinHash) {
    return res.status(400).json({
      error: "No recovery PIN is set for this membership number. Please contact the committee to reset your password.",
    });
  }
  if (!(await bcrypt.compare(pin || "", member.recoveryPinHash))) {
    recordPinFailure(lockKey);
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: "Incorrect club member ID or recovery PIN" });
  }
  clearPinFailures(lockKey);
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ error: "New password must be at least 6 characters" });
  }
  const newPasswordHash = await bcrypt.hash(newPassword, 10);
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const freshDb = readDb();
  const freshMember = freshDb.members[membershipNumber];
  if (!freshMember) {
    return res.status(400).json({
      error: "No recovery PIN is set for this membership number. Please contact the committee to reset your password.",
    });
  }
  freshMember.passwordHash = newPasswordHash;
  freshMember.mustChangePassword = false;
  writeDb(freshDb);
  const token = createSession("member", membershipNumber, undefined, req);
  setSessionCookie(req, res, token);
  res.json({ ok: true, member: publicMember(freshMember) });
});

// -------------------------------------------------------------------------
// "FORGOT PASSWORD" BY MOBILE NUMBER (no SMS/email service needed)
// -------------------------------------------------------------------------
// The member types the mobile number they registered with. Everyone on that
// number is listed - the main member and any follower/sub accounts that
// share it - and they pick their own. That files a request for the
// committee, who see it in Admin > Members, tap once and send a temporary
// password from their own WhatsApp (the existing send-credentials flow). No
// code is sent from here and nothing is revealed that grants access: only a
// masked name, the account type and the login ID (which the member forgot).
// Compare by the last 10 digits, so 01012345678 / +201012345678 /
// 00201012345678 are all the same number.
function phoneKey(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  return d.length >= 8 ? d.slice(-10) : "";
}
// "Ahmed Hassan Ali" -> "Ahmed H*** A***"
function maskName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  return parts.map((p, i) => (i === 0 ? p : Array.from(p)[0] + "***")).join(" ");
}
// Loose name comparison for duplicate detection: case, spacing, Arabic
// alef/yaa/taa-marbuta variants and word order are ignored.
function nameKey(name) {
  const s = String(name || "")
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[^\p{L}\p{N}\s]/gu, " ");
  return s.split(/\s+/).filter(Boolean).sort().join(" ");
}
function householdOf(m) {
  return String(m.clubId || m.membershipNumber);
}
function accountHint(m) {
  return {
    loginId: m.membershipNumber,
    name: maskName(m.name),
    memberType: m.memberType === "follower" ? "follower" : "main",
    relationshipToMain: m.memberType === "follower" ? m.relationshipToMain || "" : "",
  };
}
// Any request still waiting for the committee.
function openResetRequestFor(db, num) {
  return (db.resetRequests || []).find((r) => r.membershipNumber === num && r.status === "open");
}
// Called whenever the committee issues a new password by any route.
function closeResetRequests(db, num, staff, resolution) {
  for (const r of db.resetRequests || []) {
    if (r.membershipNumber === num && r.status === "open") {
      r.status = "done";
      r.resolution = resolution;
      r.resolvedAt = new Date().toISOString();
      r.resolvedBy = staff ? staff.username : "";
    }
  }
}
const forgotAskByIp = new Map(); // ip -> { count, first }
const FORGOT_ASK_MAX = 6;
const FORGOT_ASK_WINDOW_MS = 60 * 60 * 1000;
function forgotAskLimited(ip) {
  const rec = forgotAskByIp.get(ip);
  if (!rec || Date.now() - rec.first > FORGOT_ASK_WINDOW_MS) return false;
  return rec.count >= FORGOT_ASK_MAX;
}
function forgotAskRecord(ip) {
  const rec = forgotAskByIp.get(ip);
  if (!rec || Date.now() - rec.first > FORGOT_ASK_WINDOW_MS) forgotAskByIp.set(ip, { count: 1, first: Date.now() });
  else rec.count++;
}

app.post("/api/auth/forgot-find", (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const key = phoneKey(req.body && req.body.phone);
  if (!key) return res.status(400).json({ error: "Please enter the mobile number you registered with" });
  // The member says whether they are a main member or a sub (follower) member,
  // and only accounts of that type on the number are shown.
  const type = req.body && req.body.memberType;
  if (type !== "main" && type !== "follower") {
    return res.status(400).json({ error: "Please choose whether you are a main member or a sub member" });
  }
  const db = readDb();
  const onNumber = Object.values(db.members).filter((m) => !m.archivedAt && phoneKey(m.phone) === key);
  const activated = onNumber.filter((m) => m.passwordHash);
  const accounts = activated
    .filter((m) => (m.memberType === "follower" ? "follower" : "main") === type)
    .map((m) => ({ ...accountHint(m), requested: !!openResetRequestFor(db, m.membershipNumber), emailHint: validMemberEmail(m) && Alerts.emailMode() !== "none" ? Alerts.maskEmail(m.email) : "" }));
  if (!accounts.length) {
    // Throttles guessing numbers one by one - same budget as wrong passwords.
    recordLoginFailure(req.ip);
    return res.json({ accounts: [], notActivated: !activated.length && onNumber.length > 0, wrongType: activated.length > 0 });
  }
  accounts.sort((a, b) => (a.memberType === b.memberType ? a.loginId.localeCompare(b.loginId) : a.memberType === "main" ? -1 : 1));
  res.json({ accounts, notActivated: false });
});

app.post("/api/auth/forgot-request", (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  if (forgotAskLimited(req.ip)) {
    return res.status(429).json({ error: "Too many requests from this device. Please try again later or contact the committee." });
  }
  const { phone, membershipNumber, memberType } = req.body || {};
  const key = phoneKey(phone);
  const num = String(membershipNumber || "").trim();
  const db = readDb();
  const member = key && num ? db.members[num] : null;
  if (!member || member.archivedAt || !member.passwordHash || phoneKey(member.phone) !== key || (member.memberType === "follower" ? "follower" : "main") !== memberType) {
    recordLoginFailure(req.ip);
    return res.status(404).json({ error: "We could not match that account to this mobile number. Please contact the committee." });
  }
  forgotAskRecord(req.ip);
  const existing = openResetRequestFor(db, num);
  if (existing) return res.json({ ok: true, already: true, loginId: num });
  db.nextIds.resetRequest = db.nextIds.resetRequest || 1;
  db.resetRequests.push({
    id: db.nextIds.resetRequest++,
    membershipNumber: num,
    name: member.name,
    memberType: member.memberType === "follower" ? "follower" : "main",
    relationshipToMain: member.memberType === "follower" ? member.relationshipToMain || "" : "",
    phone: member.phone || "",
    status: "open",
    createdAt: new Date().toISOString(),
    resolution: "",
    resolvedAt: null,
    resolvedBy: "",
  });
  // Keep the list from growing without bound: drop closed ones past 500.
  if (db.resetRequests.length > 500) {
    const open = db.resetRequests.filter((r) => r.status === "open");
    const closed = db.resetRequests.filter((r) => r.status !== "open").slice(-300);
    db.resetRequests = [...closed, ...open].sort((a, b) => a.id - b.id);
  }
  logActivity(db, { actorType: "member", actorId: num, actorName: member.name, action: "member.password_reset_requested", details: `${member.name} (#${num}) asked for a new password by mobile number` });
  db.alertSettings.siteUrl = `${req.protocol}://${req.get("host")}`;
  writeDb(db);
  res.json({ ok: true, already: false, loginId: num });
  scheduleAlerts();
});

// Committee side (Admin > Members). Issuing the password itself reuses
// POST /api/admin/members/:n/send-credentials, which also closes the request.
app.get("/api/admin/reset-requests", requireStaffRole("admin"), (req, res) => {
  const list = (req.db.resetRequests || []).slice().sort((a, b) => b.id - a.id);
  const shape = (r) => {
    const m = req.db.members[r.membershipNumber];
    return { ...r, name: m ? m.name : r.name, phone: m ? m.phone || "" : r.phone, archived: !!(m && m.archivedAt) };
  };
  res.set("Cache-Control", "no-store");
  res.json({
    open: list.filter((r) => r.status === "open").reverse().map(shape),
    recent: list.filter((r) => r.status !== "open").slice(0, 15).map(shape),
  });
});
app.post("/api/admin/reset-requests/:id/dismiss", requireStaffRole("admin"), (req, res) => {
  const db = readDb();
  const r = (db.resetRequests || []).find((x) => String(x.id) === String(req.params.id));
  if (!r) return res.status(404).json({ error: "Request not found" });
  if (r.status !== "open") return res.status(409).json({ error: "This request is already closed" });
  r.status = "dismissed";
  r.resolution = "dismissed";
  r.resolvedAt = new Date().toISOString();
  r.resolvedBy = req.staff.username;
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "member.password_request_dismissed", details: `${r.name} (#${r.membershipNumber})` });
  writeDb(db);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// MEMBER NOTIFICATIONS - portal inbox + email, password reset by email, announcements
// ---------------------------------------------------------------------------
// Every message a member should hear about (registration, waiting list, reminders, event changes, security notices,
// committee announcements) is written ONCE as a notification in db.notifications. It always shows in the member's
// portal inbox (the bell). If the member has an email address and has not switched that kind off, it is also queued
// for email (emailStatus "pending"); a background worker sends the queue, one small batch at a time, within a daily
// limit (MAIL_DAILY_LIMIT, default 250 - Brevo's free plan allows 300 a day), so a big announcement can never
// overrun the plan or block the site. Security notices ignore the member's switches. Texts live in member_notify.js.
const MemberNotify = require("./member_notify");
const MAIL_DAILY_LIMIT = Math.max(1, Number(process.env.MAIL_DAILY_LIMIT) || 250);
const MAIL_BATCH = 10;
const MAIL_MAX_ATTEMPTS = 3;
const MAIL_RETRY_MS = 10 * 60 * 1000;
const MAIL_EXPIRE_MS = 3 * 24 * 60 * 60 * 1000; // a queued message older than this is no longer worth sending
const NOTES_PER_MEMBER = 60;
const NOTES_MAX_AGE_MS = 120 * 24 * 60 * 60 * 1000;
const REMINDER_MIN_AGE_MS = process.env.REMINDER_MIN_AGE_MS !== undefined ? Number(process.env.REMINDER_MIN_AGE_MS) : 12 * 3600 * 1000;
const RESET_TOKEN_MINUTES = 30;
const RESET_PER_MEMBER_PER_HOUR = 3;

function evCtx(event, extra) {
  return Object.assign(
    { eventId: event ? event.id : null, eventNameEn: event ? event.nameEn : "", eventNameAr: event ? event.nameAr || "" : "", date: event ? event.date : "", startTime: event ? event.startTime || "" : "", locationEn: event ? event.locationEn || "" : "", locationAr: event ? event.locationAr || "" : "" },
    extra || {}
  );
}
function validMemberEmail(m) {
  return !!(m && typeof m.email === "string" && Alerts.isEmail(m.email));
}
// The text of a notification (announcements keep their text once, in db.announcements).
function noteText(db, n) {
  if (n.annId) {
    const a = (db.announcements || []).find((x) => x.id === n.annId);
    if (a) return { titleEn: a.titleEn, titleAr: a.titleAr, bodyEn: a.bodyEn, bodyAr: a.bodyAr, view: "events" };
  }
  return { titleEn: n.titleEn || "", titleAr: n.titleAr || "", bodyEn: n.bodyEn || "", bodyAr: n.bodyAr || "", view: n.view || "events" };
}
// Adds a notification for one member. Call it inside a handler BEFORE its writeDb(db).
// opts: { annId, emailTo (override address, e.g. the OLD email after a change) }
function notifyMember(db, num, type, ctx, opts) {
  const member = db.members[num];
  if (!member || member.archivedAt) return null;
  opts = opts || {};
  const cat = MemberNotify.categoryOf(type);
  const note = { id: db.nextIds.notification++, to: num, type, cat, eventId: (ctx && ctx.eventId) || null, createdAt: new Date().toISOString(), readAt: null, emailStatus: "none", attempts: 0 };
  if (opts.annId) note.annId = opts.annId;
  else Object.assign(note, MemberNotify.build(type, ctx || {}));
  const optOut = member.mailOptOut || {};
  const to = opts.emailTo ? String(opts.emailTo) : validMemberEmail(member) ? member.email.trim() : "";
  if (to && Alerts.isEmail(to) && !(cat !== "security" && optOut[cat])) {
    note.emailStatus = "pending";
    if (opts.emailTo) note.emailTo = to;
  }
  db.notifications.push(note);
  // keep the list bounded: newest NOTES_PER_MEMBER per member, nothing older than NOTES_MAX_AGE_MS
  const mine = db.notifications.filter((x) => x.to === num);
  if (mine.length > NOTES_PER_MEMBER + 20) {
    const drop = new Set(mine.slice(0, mine.length - NOTES_PER_MEMBER).map((x) => x.id));
    db.notifications = db.notifications.filter((x) => !drop.has(x.id) || x.emailStatus === "pending");
  }
  if (note.emailStatus === "pending") scheduleMemberMail(1500);
  return note;
}
function pruneNotifications(db) {
  const cutoff = Date.now() - NOTES_MAX_AGE_MS;
  const before = db.notifications.length;
  db.notifications = db.notifications.filter((n) => Date.parse(n.createdAt) > cutoff);
  return before - db.notifications.length;
}

let memberMailTimer = null;
let memberMailDue = 0;
let memberMailBusy = false;
// One pending timer at most; asking for an EARLIER run replaces a later one (so a long "try again tomorrow" wait
// never delays a message that can go out now).
function scheduleMemberMail(delayMs) {
  const wait = delayMs == null ? 1500 : delayMs;
  const due = Date.now() + wait;
  if (memberMailTimer) {
    if (memberMailDue <= due) return;
    clearTimeout(memberMailTimer);
  }
  memberMailDue = due;
  memberMailTimer = setTimeout(() => {
    memberMailTimer = null;
    flushMemberMail().catch((e) => console.error("member mail failed:", e.message));
  }, wait);
  if (memberMailTimer.unref) memberMailTimer.unref();
}
const mailDay = () => new Date().toISOString().slice(0, 10);
function mailRoom(db) {
  if (!db.mailStats || db.mailStats.day !== mailDay()) db.mailStats = { day: mailDay(), sent: 0 };
  return Math.max(0, MAIL_DAILY_LIMIT - db.mailStats.sent);
}
let memberMailRerun = false;
async function flushMemberMail() {
  if (memberMailBusy) { memberMailRerun = true; return; } // something was queued while a batch was being sent
  memberMailBusy = true;
  memberMailRerun = false;
  let again = 0;
  try {
    for (let loop = 0; loop < 2000; loop++) {
      if (Alerts.emailMode() === "none") return; // nothing can be sent yet; the queue waits
      const db = readDb();
      const nowMs = Date.now();
      let dirty = false;
      for (const n of db.notifications) {
        if (n.emailStatus === "pending" && nowMs - Date.parse(n.createdAt) > MAIL_EXPIRE_MS) { n.emailStatus = "expired"; dirty = true; }
        if (n.emailStatus === "sending" && nowMs - Date.parse(n.sendingAt || n.createdAt) > 10 * 60 * 1000) { n.emailStatus = "pending"; dirty = true; } // a crash mid-send
      }
      const room = mailRoom(db);
      const due = db.notifications.filter((n) => n.emailStatus === "pending" && (!n.retryAt || Date.parse(n.retryAt) <= nowMs));
      const waiting = db.notifications.filter((n) => n.emailStatus === "pending").length;
      if (!due.length || !room) {
        if (dirty) writeDb(db);
        if (waiting) again = !room ? 30 * 60 * 1000 : MAIL_RETRY_MS;
        return;
      }
      const batch = due.slice(0, Math.min(MAIL_BATCH, room));
      const stamp = new Date().toISOString();
      for (const n of batch) { n.emailStatus = "sending"; n.sendingAt = stamp; }
      db.mailStats.sent += batch.length;
      writeDb(db);
      const siteUrl = process.env.PUBLIC_URL || (db.alertSettings && db.alertSettings.siteUrl) || "";
      const results = [];
      for (const n of batch) {
        const member = db.members[n.to];
        const to = n.emailTo || (member && validMemberEmail(member) ? member.email.trim() : "");
        const text = noteText(db, n);
        const msg = MemberNotify.emailFor({ type: n.type, ...text }, siteUrl);
        const r = to ? await Alerts.sendEmail({ to, subject: msg.subject, text: msg.text, html: msg.html }) : { ok: false, error: "No email address" };
        results.push({ id: n.id, r });
      }
      const db2 = readDb();
      const byId = new Map(db2.notifications.map((x) => [x.id, x]));
      for (const { id, r } of results) {
        const n = byId.get(id);
        if (!n) continue;
        if (r.ok) { n.emailStatus = "sent"; n.emailedAt = new Date().toISOString(); delete n.sendingAt; delete n.error; }
        else {
          n.attempts = (n.attempts || 0) + 1;
          n.error = String(r.error || "failed").slice(0, 120);
          delete n.sendingAt;
          if (n.attempts >= MAIL_MAX_ATTEMPTS || r.error === "No email address" || r.error === "Invalid email address") n.emailStatus = "failed";
          else { n.emailStatus = "pending"; n.retryAt = new Date(Date.now() + MAIL_RETRY_MS).toISOString(); }
        }
      }
      writeDb(db2);
    }
  } finally {
    memberMailBusy = false;
    if (memberMailRerun) scheduleMemberMail(500);
    if (again) scheduleMemberMail(again);
  }
}

// ---- reminders: once per registration, 1-2 days before the event (club time) ----
function runEventReminders() {
  const db = readDb();
  const today = cairoToday();
  const perMember = new Map(); // "num|eventId" -> { event, num, names:[], regs:[], days }
  for (const r of db.registrations) {
    if (r.waitlisted || r.checkedIn || r.emailReminderAt) continue;
    const ev = db.events.find((e) => e.id === r.eventId);
    if (!ev || !ev.date) continue;
    const days = MemberNotify.daysAway(ev.date, today);
    if (days == null || days < 1 || days > 2) continue;
    if (Date.now() - Date.parse(r.registeredAt || 0) < REMINDER_MIN_AGE_MS) continue; // just registered: the confirmation is enough
    const key = r.membershipNumber + "|" + ev.id;
    if (!perMember.has(key)) perMember.set(key, { ev, num: r.membershipNumber, names: [], regs: [], days });
    const g = perMember.get(key);
    g.regs.push(r);
    if (r.dependentName) g.names.push(r.dependentName);
  }
  if (!perMember.size) return 0;
  let n = 0;
  for (const g of perMember.values()) {
    for (const r of g.regs) r.emailReminderAt = new Date().toISOString();
    if (!db.members[g.num]) continue;
    notifyMember(db, g.num, "reminder", evCtx(g.ev, { days: g.days, attendee: g.names.join("، ") }));
    n++;
  }
  writeDb(db);
  return n;
}
function startMemberNotifyJobs() {
  const tick = () => { try { runEventReminders(); } catch (e) { console.error("reminders failed:", e.message); } scheduleMemberMail(0); };
  setTimeout(tick, 20000).unref();
  setInterval(tick, 30 * 60 * 1000).unref();
  setInterval(() => { try { const db = readDb(); if (pruneNotifications(db)) writeDb(db); } catch (_) {} }, 24 * 3600 * 1000).unref();
}

// ---- tell members about changes to events they are registered for ----
function eventPeople(db, eventId) {
  const by = new Map(); // membershipNumber -> names
  for (const r of db.registrations) {
    if (r.eventId !== eventId) continue;
    if (!by.has(r.membershipNumber)) by.set(r.membershipNumber, []);
    if (r.dependentName) by.get(r.membershipNumber).push(r.dependentName);
  }
  return by;
}
function notifyEventChanged(db, event, before) {
  const bits = [];
  const bitsAr = [];
  if (before.date !== event.date) { bits.push("date"); bitsAr.push("التاريخ"); }
  if ((before.startTime || "") !== (event.startTime || "") || (before.endTime || "") !== (event.endTime || "")) { bits.push("time"); bitsAr.push("الوقت"); }
  if ((before.locationEn || "") !== (event.locationEn || "") || (before.locationAr || "") !== (event.locationAr || "")) { bits.push("location"); bitsAr.push("المكان"); }
  if (!bits.length) return 0;
  if (event.date && event.date < cairoToday()) return 0; // an event that already happened: nothing to announce
  const changes = { en: bits.join(", "), ar: bitsAr.join("، ") };
  let n = 0;
  for (const [num] of eventPeople(db, event.id)) {
    if (notifyMember(db, num, "event_changed", evCtx(event, { changes }))) n++;
  }
  return n;
}

// ---- inbox (member) ----
function shapeNote(db, n) {
  const t = noteText(db, n);
  return { id: n.id, type: n.type, cat: n.cat, titleEn: t.titleEn, titleAr: t.titleAr, bodyEn: t.bodyEn, bodyAr: t.bodyAr, view: t.view, createdAt: n.createdAt, read: !!n.readAt };
}
app.get("/api/me/notifications", requireMember, (req, res) => {
  const num = req.member.membershipNumber;
  const mine = req.db.notifications.filter((n) => n.to === num);
  const unread = mine.filter((n) => !n.readAt).length;
  res.set("Cache-Control", "no-store");
  if (req.query.count) return res.json({ unread });
  const items = mine.slice(-50).reverse().map((n) => shapeNote(req.db, n));
  res.json({ unread, items });
});
app.post("/api/me/notifications/read", requireMember, (req, res) => {
  const db = readDb();
  const num = req.member.membershipNumber;
  const ids = Array.isArray(req.body && req.body.ids) ? new Set(req.body.ids.map(Number)) : null;
  const all = !!(req.body && req.body.all);
  if (!all && !ids) return res.status(400).json({ error: "Nothing to mark" });
  const now = new Date().toISOString();
  let changed = 0;
  for (const n of db.notifications) {
    if (n.to === num && !n.readAt && (all || ids.has(n.id))) { n.readAt = now; changed++; }
  }
  if (changed) writeDb(db);
  res.json({ ok: true, marked: changed, unread: db.notifications.filter((n) => n.to === num && !n.readAt).length });
});

// ---- email address + notification switches (member) ----
function mailSettingsOf(m) {
  const opt = m.mailOptOut || {};
  return { hasEmail: validMemberEmail(m), emailMasked: validMemberEmail(m) ? Alerts.maskEmail(m.email) : "", events: !opt.events, announcements: !opt.announcements, canSend: Alerts.emailMode() !== "none" };
}
app.get("/api/me/mail-settings", requireMember, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(mailSettingsOf(req.db.members[req.member.membershipNumber]));
});
app.put("/api/me/mail-settings", requireMember, (req, res) => {
  const db = readDb();
  const m = db.members[req.member.membershipNumber];
  if (!m) return res.status(401).json({ error: "Please sign in" });
  const b = req.body || {};
  m.mailOptOut = { events: b.events === false, announcements: b.announcements === false };
  writeDb(db);
  res.json({ ok: true, ...mailSettingsOf(m) });
});
// Adding or changing the email needs the current password (a stolen session alone must not be able to redirect
// password-reset links); a member signed in with Face ID has no password to type, so that session is trusted.
app.put("/api/me/email", requireMember, async (req, res) => {
  const num = req.member.membershipNumber;
  const email = String((req.body && req.body.email) || "").trim().slice(0, 120);
  if (!Alerts.isEmail(email)) return res.status(400).json({ error: "Please enter a valid email address", code: "bad_email" });
  const sessNow = getSession(req);
  const viaPasskey = !!(sessNow && sessNow.via === "passkey");
  if (!viaPasskey) {
    if (loginRateLimitCheck(req, res)) return;
    const cur = req.db.members[num];
    if (!(await bcrypt.compare(String((req.body && req.body.password) || ""), (cur && cur.passwordHash) || ""))) {
      recordLoginFailure(req.ip);
      return res.status(401).json({ error: "Current password is incorrect", code: "bad_password" });
    }
  }
  const db = readDb();
  const m = db.members[num];
  if (!m) return res.status(401).json({ error: "Please sign in" });
  const old = validMemberEmail(m) ? m.email.trim() : "";
  if (old.toLowerCase() === email.toLowerCase()) return res.json({ ok: true, unchanged: true, ...mailSettingsOf(m) });
  m.email = email;
  logActivity(db, { actorType: "member", actorId: num, actorName: m.name, action: old ? "member.email_changed" : "member.email_added", details: `${old ? "changed" : "added"} email ${Alerts.maskEmail(email)}` });
  if (old) {
    notifyMember(db, num, "email_changed", { newMasked: Alerts.maskEmail(email) }, { emailTo: old }); // warns the OLD address
    notifyMember(db, num, "email_added", {}, {}); // welcomes the new one
  } else {
    notifyMember(db, num, "email_added", {}, {});
  }
  writeDb(db);
  res.json({ ok: true, ...mailSettingsOf(m) });
});

// ---- password reset by email link ----
const resetTokenHash = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
function dropMemberSessions(num) {
  let dropped = false;
  for (const [tok, sess] of sessions) if (sess.type === "member" && sess.id === num) { sessions.delete(tok); dropped = true; }
  if (dropped) setImmediate(persistSessions);
}
app.post("/api/auth/forgot-email", async (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  if (forgotAskLimited(req.ip)) return res.status(429).json({ error: "Too many requests from this device. Please try again later or contact the committee." });
  const { phone, membershipNumber, memberType } = req.body || {};
  const key = phoneKey(phone);
  const num = String(membershipNumber || "").trim();
  const db = readDb();
  const member = key && num ? db.members[num] : null;
  if (!member || member.archivedAt || !member.passwordHash || phoneKey(member.phone) !== key || (member.memberType === "follower" ? "follower" : "main") !== memberType) {
    recordLoginFailure(req.ip);
    return res.status(404).json({ error: "We could not match that account to this mobile number. Please contact the committee." });
  }
  if (!validMemberEmail(member)) return res.status(400).json({ error: "No email address is saved for this account. Ask the committee for a new password instead.", code: "no_email" });
  if (Alerts.emailMode() === "none") return res.status(503).json({ error: "Email is not available right now. Ask the committee for a new password instead.", code: "email_off" });
  forgotAskRecord(req.ip);
  const nowMs = Date.now();
  db.resetTokens = (db.resetTokens || []).filter((t) => Date.parse(t.expiresAt) > nowMs - 24 * 3600 * 1000);
  const recent = db.resetTokens.filter((t) => t.membershipNumber === num && nowMs - Date.parse(t.createdAt) < 3600 * 1000).length;
  if (recent >= RESET_PER_MEMBER_PER_HOUR) return res.status(429).json({ error: "A reset link was already sent a few times. Please check your inbox (and spam), or ask the committee.", code: "too_many" });
  const token = crypto.randomBytes(32).toString("base64url");
  const rec = { hash: resetTokenHash(token), membershipNumber: num, createdAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + RESET_TOKEN_MINUTES * 60000).toISOString(), usedAt: null };
  for (const t of db.resetTokens) if (t.membershipNumber === num && !t.usedAt) t.usedAt = "superseded"; // only the newest link works
  db.resetTokens.push(rec);
  const base = String(process.env.PUBLIC_URL || (db.alertSettings && db.alertSettings.siteUrl) || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  const msg = MemberNotify.resetEmail({ link: `${base}/?reset=${token}`, minutes: RESET_TOKEN_MINUTES });
  if (!db.mailStats || db.mailStats.day !== mailDay()) db.mailStats = { day: mailDay(), sent: 0 };
  db.mailStats.sent++;
  writeDb(db);
  const r = await Alerts.sendEmail({ to: member.email.trim(), subject: msg.subject, text: msg.text, html: msg.html });
  const db2 = readDb();
  if (!r.ok) {
    db2.resetTokens = (db2.resetTokens || []).filter((t) => t.hash !== rec.hash);
    logActivity(db2, { actorType: "member", actorId: num, actorName: member.name, action: "member.password_reset_email_failed", details: `reset email to ${Alerts.maskEmail(member.email)} failed: ${r.error}` });
    writeDb(db2);
    return res.status(502).json({ error: "We could not send the email right now. Ask the committee for a new password instead.", code: "send_failed" });
  }
  logActivity(db2, { actorType: "member", actorId: num, actorName: member.name, action: "member.password_reset_emailed", details: `reset link sent to ${Alerts.maskEmail(member.email)}` });
  writeDb(db2);
  res.json({ ok: true, sentTo: Alerts.maskEmail(member.email), minutes: RESET_TOKEN_MINUTES });
});
function findResetToken(db, token) {
  if (!token || typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const h = resetTokenHash(token);
  const t = (db.resetTokens || []).find((x) => x.hash === h);
  if (!t || t.usedAt || Date.parse(t.expiresAt) < Date.now()) return null;
  const m = db.members[t.membershipNumber];
  return m && !m.archivedAt && m.passwordHash ? { t, m } : null;
}
app.post("/api/auth/reset-check", (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const found = findResetToken(readDb(), req.body && req.body.token);
  if (!found) { recordLoginFailure(req.ip); return res.status(400).json({ error: "This link has expired or was already used. Ask for a new one.", code: "bad_token" }); }
  res.json({ ok: true, loginId: found.m.membershipNumber, name: maskName(found.m.name) });
});
app.post("/api/auth/reset-with-token", async (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const { token, newPassword } = req.body || {};
  if (!findResetToken(readDb(), token)) { recordLoginFailure(req.ip); return res.status(400).json({ error: "This link has expired or was already used. Ask for a new one.", code: "bad_token" }); }
  if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: "New password must be at least 6 characters" });
  const hash = await bcrypt.hash(String(newPassword), 10);
  const db = readDb();
  const found = findResetToken(db, token); // re-check after the slow hash: a second tab may have used it
  if (!found) return res.status(400).json({ error: "This link has expired or was already used. Ask for a new one.", code: "bad_token" });
  const { t, m } = found;
  t.usedAt = new Date().toISOString();
  m.passwordHash = hash;
  m.mustChangePassword = false;
  closeResetRequests(db, m.membershipNumber, null, "email_link");
  logActivity(db, { actorType: "member", actorId: m.membershipNumber, actorName: m.name, action: "member.password_reset_by_email", details: "New password chosen from the emailed reset link" });
  notifyMember(db, m.membershipNumber, "password_changed", {});
  writeDb(db);
  dropMemberSessions(m.membershipNumber);
  res.json({ ok: true, loginId: m.membershipNumber });
});

// ---- committee announcements (admin) ----
function announcementAudience(db, body) {
  const members = Object.values(db.members).filter((m) => !m.archivedAt && m.passwordHash);
  if (body.audience === "event") {
    const ev = db.events.find((e) => e.id === Number(body.eventId));
    if (!ev) return { error: "Choose an event" };
    const nums = new Set(db.registrations.filter((r) => r.eventId === ev.id).map((r) => r.membershipNumber));
    return { event: ev, list: members.filter((m) => nums.has(m.membershipNumber)) };
  }
  return { list: members };
}
let lastAnnouncementAt = 0;
app.post("/api/admin/announcements", requireStaffRole("admin"), (req, res) => {
  const b = req.body || {};
  const clean = (v, max) => String(v || "").trim().slice(0, max);
  const titleEn = clean(b.titleEn, 120), titleAr = clean(b.titleAr, 120), bodyEn = clean(b.bodyEn, 2000), bodyAr = clean(b.bodyAr, 2000);
  if (!(titleEn || titleAr) || !(bodyEn || bodyAr)) return res.status(400).json({ error: "Please write a title and a message (Arabic, English or both)" });
  const db = readDb();
  const aud = announcementAudience(db, b);
  if (aud.error) return res.status(400).json({ error: aud.error });
  const optOut = (m) => (m.mailOptOut || {}).announcements;
  const withEmail = aud.list.filter((m) => validMemberEmail(m) && !optOut(m)).length;
  const preview = { members: aud.list.length, emails: withEmail, dailyLimit: MAIL_DAILY_LIMIT, emailOn: Alerts.emailMode() !== "none" };
  if (b.dryRun) return res.json({ ok: true, preview });
  if (b.confirm !== true) return res.status(400).json({ error: "Please confirm before sending" });
  if (!aud.list.length) return res.status(400).json({ error: "Nobody matches this audience" });
  if (Date.now() - lastAnnouncementAt < 20000) return res.status(429).json({ error: "An announcement was just sent. Wait a moment before sending another." });
  lastAnnouncementAt = Date.now();
  db.nextIds.announcement = db.nextIds.announcement || 1;
  const ann = { id: db.nextIds.announcement++, createdAt: new Date().toISOString(), by: req.staff.username, byName: req.staff.name, titleEn, titleAr, bodyEn, bodyAr, audience: aud.event ? "event" : "all", eventId: aud.event ? aud.event.id : null, eventName: aud.event ? aud.event.nameEn : "", recipients: aud.list.length, emailsQueued: withEmail };
  db.announcements.push(ann);
  if (db.announcements.length > 200) db.announcements = db.announcements.slice(-200);
  for (const m of aud.list) notifyMember(db, m.membershipNumber, "announcement", {}, { annId: ann.id });
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "announcement_sent", details: `"${titleEn || titleAr}" to ${aud.list.length} member(s)${aud.event ? " of " + aud.event.nameEn : ""}; ${withEmail} email(s) queued` });
  writeDb(db);
  res.status(201).json({ ok: true, announcement: ann, preview });
});
app.get("/api/admin/announcements", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const list = db.announcements.slice(-20).reverse().map((a) => {
    const notes = db.notifications.filter((n) => n.annId === a.id);
    const c = (s) => notes.filter((n) => n.emailStatus === s).length;
    return { ...a, sent: c("sent"), waiting: c("pending") + c("sending"), failed: c("failed"), expired: c("expired"), read: notes.filter((n) => n.readAt).length };
  });
  const today = db.mailStats && db.mailStats.day === mailDay() ? db.mailStats.sent : 0;
  res.set("Cache-Control", "no-store");
  res.json({ list, emailOn: Alerts.emailMode() !== "none", dailyLimit: MAIL_DAILY_LIMIT, sentToday: today, queued: db.notifications.filter((n) => n.emailStatus === "pending").length });
});

// Test-only helpers (exist only when the mail driver is the in-memory test driver).
if (process.env.ALERT_MAIL_DRIVER === "test") {
  app.post("/api/admin/notify-test/run-reminders", requireStaffRole("admin"), (req, res) => {
    const n = runEventReminders();
    scheduleMemberMail(0);
    res.json({ ok: true, reminded: n });
  });
  app.post("/api/admin/notify-test/set-sent", requireStaffRole("admin"), (req, res) => {
    const db = readDb();
    db.mailStats = { day: mailDay(), sent: Number(req.body && req.body.sent) || 0 };
    writeDb(db);
    scheduleMemberMail(0);
    res.json({ ok: true, limit: MAIL_DAILY_LIMIT });
  });
  app.post("/api/admin/notify-test/age-notifications", requireStaffRole("admin"), (req, res) => {
    const db = readDb();
    const ms = Number(req.body && req.body.ms) || 0;
    for (const n of db.notifications) if (n.emailStatus === "pending") n.createdAt = new Date(Date.parse(n.createdAt) - ms).toISOString();
    writeDb(db);
    scheduleMemberMail(0);
    res.json({ ok: true });
  });
}

// ---- committee reminders (bell in the Admin area) ----
app.get("/api/admin/reminders", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const today = cairoToday();
  const isAdmin = req.staff.role === "admin";
  const items = [];
  for (const ev of db.events) {
    if (!ev.date) continue;
    const days = MemberNotify.daysAway(ev.date, today);
    if (days == null || days < 0 || days > 3) continue;
    if (!isAdmin && !isEventManager(db, ev, req.staff.username)) continue;
    const regs = db.registrations.filter((r) => r.eventId === ev.id);
    items.push({ kind: "event", eventId: ev.id, nameEn: ev.nameEn, nameAr: ev.nameAr || ev.nameEn, date: ev.date, startTime: ev.startTime || "", days, confirmed: regs.filter((r) => !r.waitlisted).length, waiting: regs.filter((r) => r.waitlisted).length, max: ev.maxCapacity == null ? null : ev.maxCapacity });
  }
  items.sort((a, b) => a.days - b.days || String(a.startTime).localeCompare(String(b.startTime)));
  const out = { events: items };
  if (isAdmin) {
    out.passwordRequests = (db.resetRequests || []).filter((r) => r.status === "open").length;
    out.mailFailed = db.notifications.filter((n) => n.emailStatus === "failed" && Date.now() - Date.parse(n.createdAt) < 7 * 86400000).length;
    out.mailQueued = db.notifications.filter((n) => n.emailStatus === "pending").length;
    out.emailOn = Alerts.emailMode() !== "none";
  }
  res.set("Cache-Control", "no-store");
  res.json(out);
});

// ---------------------------------------------------------------------------
// ALERT FROM MEMBERS - committee notifications by email and SMS
// ---------------------------------------------------------------------------
// The Admin "Alert from members" tab always shows every open request. On top of that, each committee member can
// opt in to an email and/or SMS whenever something new arrives. To avoid floods the first alert goes out at once
// and anything arriving in the next ALERT_GROUP_MS (15 minutes) is grouped into one follow-up. Messages never carry
// passwords or personal details, only a count and where to look. A failed email/SMS never loses the request:
// it is on the page either way. Sending lives in alerts.js; secrets come from Railway variables.
let alertTimer = null;
let alertFlushing = false;
function alertWindowMs() {
  const v = process.env.ALERT_GROUP_MS;
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 15 * 60 * 1000;
}
const pendingAlertItems = (db) => (db.resetRequests || []).filter((r) => r.status === "open" && !r.notifiedAt);
function scheduleAlerts() {
  if (alertTimer) return;
  let db;
  try { db = readDb(); } catch (e) { return; }
  if (!pendingAlertItems(db).length) return;
  const last = db.alertSettings && db.alertSettings.lastSentAt ? Date.parse(db.alertSettings.lastSentAt) : 0;
  const wait = Math.max(0, (last || 0) + alertWindowMs() - Date.now());
  alertTimer = setTimeout(() => {
    alertTimer = null;
    flushAlerts().catch((e) => console.error("alert flush failed:", e.message));
  }, wait);
  if (alertTimer.unref) alertTimer.unref();
}
// Committee members who can see member requests and have opted in, per channel.
function alertRecipients(db) {
  const out = [];
  const st = db.alertSettings || {};
  const emailOn = st.emailEnabled !== false && Alerts.emailMode() !== "none";
  const smsOn = st.smsEnabled !== false && Alerts.smsMode() !== "none";
  for (const a of Object.values(db.staffAccounts || {})) {
    if (!a || a.disabled || !Sec.effectiveModules(a).members) continue;
    if (emailOn && a.alertEmailOn && Alerts.isEmail(a.alertEmail)) out.push({ staff: a.username, channel: "email", to: a.alertEmail.trim() });
    if (smsOn && a.alertSmsOn && Alerts.cleanSmsNumber(a.alertPhone)) out.push({ staff: a.username, channel: "sms", to: Alerts.cleanSmsNumber(a.alertPhone) });
  }
  return out;
}
function pushAlertLog(db, entry) {
  db.alertLog.push({ id: db.nextIds.alertLog++, at: new Date().toISOString(), ...entry });
  if (db.alertLog.length > 200) db.alertLog = db.alertLog.slice(-200);
}
async function deliverAlert(recipient, msgs) {
  return recipient.channel === "email"
    ? Alerts.sendEmail({ to: recipient.to, subject: msgs.subject, text: msgs.text, html: msgs.html })
    : Alerts.sendSms({ to: recipient.to, text: msgs.sms });
}
async function flushAlerts() {
  if (alertFlushing) return;
  alertFlushing = true;
  try {
    const db = readDb();
    const items = pendingAlertItems(db);
    if (!items.length) return;
    const recips = alertRecipients(db);
    const now = new Date().toISOString();
    // Mark first and save, so a slow mail server can never cause the same alert to be sent twice.
    for (const r of items) r.notifiedAt = now;
    db.alertSettings.lastSentAt = now;
    writeDb(db);
    if (!recips.length) return;
    const msgs = Alerts.alertMessages({ count: items.length, siteUrl: process.env.PUBLIC_URL || db.alertSettings.siteUrl });
    const results = [];
    for (const rc of recips) {
      const r = await deliverAlert(rc, msgs);
      results.push({ rc, r });
    }
    const db2 = readDb();
    for (const { rc, r } of results) {
      pushAlertLog(db2, { channel: rc.channel, staff: rc.staff, to: rc.channel === "email" ? Alerts.maskEmail(rc.to) : Alerts.maskPhone(rc.to), kind: "password_request", count: items.length, status: r.ok ? "sent" : "failed", error: r.ok ? "" : r.error });
    }
    writeDb(db2);
  } finally {
    alertFlushing = false;
    scheduleAlerts();
  }
}
const alertMine = (a) => ({ alertEmail: a.alertEmail || "", alertPhone: a.alertPhone || "", alertEmailOn: !!a.alertEmailOn, alertSmsOn: !!a.alertSmsOn });
const alertTestLast = new Map();

app.get("/api/admin/alerts", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const st = db.alertSettings || {};
  const chan = (mode, enabled) => ({ configured: mode !== "none", mode, enabled: enabled !== false });
  const rcs = alertRecipients(db);
  res.set("Cache-Control", "no-store");
  res.json({
    channels: { email: chan(Alerts.emailMode(), st.emailEnabled), sms: chan(Alerts.smsMode(), st.smsEnabled) },
    mine: alertMine(req.staff),
    canConfigure: Sec.isFullAdmin(req.staff),
    groupMinutes: Math.round((alertWindowMs() / 60000) * 100) / 100,
    waiting: pendingAlertItems(db).length,
    recipients: { email: rcs.filter((x) => x.channel === "email").length, sms: rcs.filter((x) => x.channel === "sms").length },
    open: (db.resetRequests || []).filter((r) => r.status === "open").length,
    log: (db.alertLog || []).slice(-30).reverse(),
  });
});
app.put("/api/admin/alerts/me", requireStaffRole("admin"), (req, res) => {
  const b = req.body || {};
  const email = String(b.alertEmail || "").trim();
  const phone = String(b.alertPhone || "").trim();
  if (email && !Alerts.isEmail(email)) return res.status(400).json({ error: "That email address does not look right" });
  if (phone && !Alerts.cleanSmsNumber(phone)) return res.status(400).json({ error: "That mobile number does not look right (8-15 digits, optional +)" });
  const emailOn = b.alertEmailOn === true;
  const smsOn = b.alertSmsOn === true;
  if (emailOn && !email) return res.status(400).json({ error: "Enter your email address to receive email alerts" });
  if (smsOn && !phone) return res.status(400).json({ error: "Enter your mobile number to receive SMS alerts" });
  const db = readDb();
  const a = db.staffAccounts[req.staff.username];
  if (!a) return res.status(404).json({ error: "Account not found" });
  a.alertEmail = email;
  a.alertPhone = phone ? Alerts.cleanSmsNumber(phone) : "";
  a.alertEmailOn = emailOn;
  a.alertSmsOn = smsOn;
  logActivity(db, { actorType: "staff", actorId: a.username, actorName: a.name, action: "staff.alert_settings", details: `email ${emailOn ? "on" : "off"}, SMS ${smsOn ? "on" : "off"}` });
  writeDb(db);
  res.json({ ok: true, mine: alertMine(a) });
});
app.put("/api/admin/alerts/settings", requireStaffRole("admin"), (req, res) => {
  if (!Sec.isFullAdmin(req.staff)) return res.status(403).json({ error: "Only a full administrator can change this", code: "beyond_actor" });
  const b = req.body || {};
  const db = readDb();
  if (typeof b.emailEnabled === "boolean") db.alertSettings.emailEnabled = b.emailEnabled;
  if (typeof b.smsEnabled === "boolean") db.alertSettings.smsEnabled = b.smsEnabled;
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "settings.alert_channels", details: `email ${db.alertSettings.emailEnabled ? "on" : "off"}, SMS ${db.alertSettings.smsEnabled ? "on" : "off"}` });
  writeDb(db);
  res.json({ ok: true, emailEnabled: db.alertSettings.emailEnabled, smsEnabled: db.alertSettings.smsEnabled });
});
// Sends a test to the caller's own saved address / number, whichever channels are set up on the server.
app.post("/api/admin/alerts/test", requireStaffRole("admin"), async (req, res) => {
  const me = req.staff;
  const last = alertTestLast.get(me.username) || 0;
  const gap = process.env.ALERT_GROUP_MS !== undefined ? 0 : 15000; // tests set ALERT_GROUP_MS; real servers wait 15 s
  if (Date.now() - last < gap) return res.status(429).json({ error: "Please wait a few seconds before sending another test" });
  alertTestLast.set(me.username, Date.now());
  const msgs = Alerts.testMessages();
  const out = {};
  const todo = [];
  if (Alerts.isEmail(me.alertEmail)) todo.push({ channel: "email", to: me.alertEmail.trim() });
  if (Alerts.cleanSmsNumber(me.alertPhone)) todo.push({ channel: "sms", to: Alerts.cleanSmsNumber(me.alertPhone) });
  if (!todo.length) return res.status(400).json({ error: "Save your email address or mobile number first" });
  for (const rc of todo) {
    const r = await deliverAlert(rc, { subject: msgs.subject, text: msgs.text, html: msgs.html, sms: msgs.sms });
    out[rc.channel] = r.ok ? { ok: true } : { ok: false, error: r.error };
  }
  const db = readDb();
  for (const rc of todo) {
    pushAlertLog(db, { channel: rc.channel, staff: me.username, to: rc.channel === "email" ? Alerts.maskEmail(rc.to) : Alerts.maskPhone(rc.to), kind: "test", count: 0, status: out[rc.channel].ok ? "sent" : "failed", error: out[rc.channel].error || "" });
  }
  writeDb(db);
  res.json({ results: out });
});
// Automated tests only: what the test drivers would have sent.
if (process.env.ALERT_MAIL_DRIVER === "test" || process.env.ALERT_SMS_DRIVER === "test") {
  app.get("/api/admin/alerts/test-outbox", requireStaffRole("admin"), (req, res) => res.json({ outbox: Alerts.outbox }));
}

app.post("/api/auth/staff-forgot-password", async (req, res) => {
  if (loginRateLimitCheck(req, res)) return;
  const db = readDb();
  const { username, pin, newPassword } = req.body;
  const lockKey = `staff:${username}`;
  const lockedForMinutes = checkPinLockout(lockKey);
  if (lockedForMinutes) {
    return res.status(429).json({
      error: `Too many incorrect PIN attempts for this account. Please try again in about ${lockedForMinutes} minute(s), or ask an admin to reset your password.`,
    });
  }
  const staff = db.staffAccounts[username];
  if (!staff || !staff.recoveryPinHash || staff.disabled) {
    return res.status(400).json({
      error: "No recovery PIN is set for this account. Please ask an admin to reset your password.",
    });
  }
  if (!(await bcrypt.compare(pin || "", staff.recoveryPinHash))) {
    recordPinFailure(lockKey);
    recordLoginFailure(req.ip);
    return res.status(401).json({ error: "Incorrect username or recovery PIN" });
  }
  clearPinFailures(lockKey);
  const pol = Sec.checkPasswordPolicy(newPassword, { username });
  if (!pol.ok) return res.status(400).json({ error: Sec.policyMessage(pol.problems), problems: pol.problems });
  const newPasswordHash = await bcrypt.hash(newPassword, 10);
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const freshDb = readDb();
  const freshStaff = freshDb.staffAccounts[username];
  if (!freshStaff) {
    return res.status(400).json({
      error: "No recovery PIN is set for this account. Please ask an admin to reset your password.",
    });
  }
  freshStaff.passwordHash = newPasswordHash;
  freshStaff.passwordChangedAt = new Date().toISOString();
  freshStaff.failedLogins = { count: 0, last: 0, lockedUntil: 0 };
  secLog(freshDb, req, { type: "password_reset_by_pin", username, severity: "warn", details: "password changed with the recovery PIN" });
  writeDb(freshDb);
  dropStaffSessions(username);
  if (freshStaff.totp && freshStaff.totp.enabled) {
    // 2-step login stays in force: the PIN reset changes the password only, they sign in normally afterwards.
    return res.json({ ok: true, needsLogin: true });
  }
  const token = createSession("staff", username, freshStaff.role, req);
  setSessionCookie(req, res, token);
  res.json({ ok: true, staff: publicStaff(freshStaff, freshDb) });
});

// -------------------------------------------------------------------------
// SUPPORT CHAT (member <-> committee)
// -------------------------------------------------------------------------
// One private thread per member, with the whole committee (any admin) on
// the other side - not a broadcast/group chat. Plain polling instead of
// websockets, consistent with how the rest of this prototype favors
// "fetch again on a timer" over a persistent connection.
function chatThread(db, membershipNumber) {
  return db.chatMessages
    .filter((m) => m.membershipNumber === membershipNumber)
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt));
}

app.get("/api/me/chat/messages", requireMember, (req, res) => {
  const db = req.db;
  const membershipNumber = req.member.membershipNumber;
  // Opening the thread counts as having seen whatever the committee sent so far.
  let changed = false;
  db.chatMessages.forEach((m) => {
    if (m.membershipNumber === membershipNumber && m.sender === "staff" && !m.readByMember) {
      m.readByMember = true;
      changed = true;
    }
  });
  if (changed) writeDb(db);
  res.json(chatThread(db, membershipNumber));
});

// Lightweight - does NOT mark messages read, so the unread badge (polled
// from anywhere in the app) stays accurate until the member actually opens
// the chat card.
app.get("/api/me/chat/unread-count", requireMember, (req, res) => {
  const db = req.db;
  const count = db.chatMessages.filter(
    (m) => m.membershipNumber === req.member.membershipNumber && m.sender === "staff" && !m.readByMember
  ).length;
  res.json({ count });
});

app.post("/api/me/chat/messages", requireMember, (req, res) => {
  const db = req.db;
  const { text } = req.body;
  if (!text || !String(text).trim()) return res.status(400).json({ error: "Message can't be empty" });
  const member = db.members[req.member.membershipNumber];
  const message = {
    id: db.nextIds.chatMessage++,
    membershipNumber: req.member.membershipNumber,
    sender: "member",
    senderName: member.name,
    text: String(text).trim().slice(0, 2000),
    sentAt: new Date().toISOString(),
    readByMember: true,
    readByStaff: false,
  };
  db.chatMessages.push(message);
  writeDb(db);
  res.status(201).json(message);
});

// Admin side: an inbox listing every member with an active thread, plus
// per-thread read/reply. Gated to admins (not plain staff) to match the
// existing role split, where "Staff" is scoped to the Gate Scanner only.
app.get("/api/staff/chats", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const latestByMember = new Map();
  for (const m of db.chatMessages) {
    const existing = latestByMember.get(m.membershipNumber);
    if (!existing || existing.sentAt < m.sentAt) latestByMember.set(m.membershipNumber, m);
  }
  const threads = Array.from(latestByMember.entries()).map(([membershipNumber, lastMessage]) => {
    const member = db.members[membershipNumber];
    const unreadCount = db.chatMessages.filter(
      (m) => m.membershipNumber === membershipNumber && m.sender === "member" && !m.readByStaff
    ).length;
    return {
      membershipNumber,
      memberName: member ? member.name : membershipNumber,
      lastMessage: lastMessage.text,
      lastMessageAt: lastMessage.sentAt,
      lastMessageSender: lastMessage.sender,
      unreadCount,
    };
  });
  threads.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  res.json(threads);
});

app.get("/api/staff/chats/unread-count", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const count = db.chatMessages.filter((m) => m.sender === "member" && !m.readByStaff).length;
  res.json({ count });
});

app.get("/api/staff/chats/:membershipNumber", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const { membershipNumber } = req.params;
  if (!db.members[membershipNumber]) {
    return res.status(404).json({ error: "No member found with that membership number" });
  }
  let changed = false;
  db.chatMessages.forEach((m) => {
    if (m.membershipNumber === membershipNumber && m.sender === "member" && !m.readByStaff) {
      m.readByStaff = true;
      changed = true;
    }
  });
  if (changed) writeDb(db);
  res.json(chatThread(db, membershipNumber));
});

app.post("/api/staff/chats/:membershipNumber", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const { membershipNumber } = req.params;
  const { text } = req.body;
  if (!db.members[membershipNumber]) {
    return res.status(404).json({ error: "No member found with that membership number" });
  }
  if (!text || !String(text).trim()) return res.status(400).json({ error: "Message can't be empty" });
  const message = {
    id: db.nextIds.chatMessage++,
    membershipNumber,
    sender: "staff",
    senderName: req.staff.name,
    text: String(text).trim().slice(0, 2000),
    sentAt: new Date().toISOString(),
    readByMember: false,
    readByStaff: true,
  };
  db.chatMessages.push(message);
  writeDb(db);
  res.status(201).json(message);
});

// Edit a reply a staff member already sent in a member's chat. Only staff
// messages can be edited (never the member's own); the bubble then shows an
// "edited" tag on both sides and counts as unread again for the member.
app.put("/api/staff/chats/:membershipNumber/messages/:messageId", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const message = db.chatMessages.find(
    (m) => m.id === Number(req.params.messageId) && m.membershipNumber === req.params.membershipNumber
  );
  if (!message) return res.status(404).json({ error: "No such message" });
  if (message.sender !== "staff") return res.status(403).json({ error: "Only staff replies can be edited" });
  const text = typeof req.body.text === "string" ? req.body.text.trim().slice(0, 2000) : "";
  if (!text) return res.status(400).json({ error: "Message can't be empty" });
  if (text !== message.text) {
    message.text = text;
    message.editedAt = new Date().toISOString();
    message.editedBy = req.staff.name;
    message.readByMember = false;
    logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "chat_reply_edit", details: `Edited chat reply #${message.id} to member ${message.membershipNumber}` });
    writeDb(db);
  }
  res.json(message);
});

// -------------------------------------------------------------------------
// PUBLIC CONTACT FORM (anonymous visitor -> committee)
// -------------------------------------------------------------------------
// Unlike the support chat above, this needs no member account - it's for
// someone on the public landing page who isn't registered yet (or just
// hasn't logged in). One-way and anonymous, so there's no in-app "reply":
// staff see the message plus whatever phone/email the visitor gave, and
// follow up directly (call, WhatsApp, email) outside the platform. Kept as
// its own collection rather than folded into chatMessages, since it has no
// membershipNumber to key a thread on.
const inquirySubmitsByIp = new Map();
const INQUIRY_LIMIT_MAX_SUBMITS = 5;
const INQUIRY_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
// Simple per-IP throttle against spam/abuse of an unauthenticated POST
// endpoint - same Map-based shape as loginFailuresByIp above, sized for a
// genuine visitor (who'd never send more than one or two messages an hour)
// rather than a scripted flood.
function inquiryRateLimited(ip) {
  const rec = inquirySubmitsByIp.get(ip);
  if (!rec || Date.now() - rec.first > INQUIRY_LIMIT_WINDOW_MS) {
    inquirySubmitsByIp.set(ip, { count: 1, first: Date.now() });
    return false;
  }
  rec.count++;
  return rec.count > INQUIRY_LIMIT_MAX_SUBMITS;
}

app.post("/api/public/inquiries", (req, res) => {
  if (inquiryRateLimited(req.ip)) {
    return res.status(429).json({ error: "Too many messages sent from here recently. Please try again later." });
  }
  const db = readDb();
  const name = (req.body.name || "").trim().slice(0, 200);
  const phone = (req.body.phone || "").trim().slice(0, 40);
  const email = (req.body.email || "").trim().slice(0, 200);
  const message = (req.body.message || "").trim().slice(0, 2000);
  if (!name || !message) return res.status(400).json({ error: "Name and message are required" });
  if (!phone && !email) {
    return res.status(400).json({ error: "Please provide a phone number or an email address so we can reply" });
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "That doesn't look like a valid email address" });
  }
  const inquiry = {
    id: db.nextIds.publicInquiry++,
    name,
    phone,
    email,
    message,
    submittedAt: new Date().toISOString(),
    read: false,
    resolved: false,
    staffNote: "",
  };
  db.publicInquiries.push(inquiry);
  writeDb(db);
  res.status(201).json({ ok: true });
});

app.get("/api/staff/inquiries", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const list = db.publicInquiries.slice().sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
  res.json(list);
});

app.get("/api/staff/inquiries/unread-count", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const count = db.publicInquiries.filter((i) => !i.read).length;
  res.json({ count });
});

app.post("/api/staff/inquiries/:id/read", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const inquiry = db.publicInquiries.find((i) => i.id === id);
  if (!inquiry) return res.status(404).json({ error: "No such inquiry" });
  if (!inquiry.read) {
    inquiry.read = true;
    writeDb(db);
  }
  res.json(inquiry);
});

app.post("/api/staff/inquiries/:id/resolve", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const inquiry = db.publicInquiries.find((i) => i.id === id);
  if (!inquiry) return res.status(404).json({ error: "No such inquiry" });
  inquiry.resolved = typeof req.body.resolved === "boolean" ? req.body.resolved : !inquiry.resolved;
  if (typeof req.body.staffNote === "string") inquiry.staffNote = req.body.staffNote.trim().slice(0, 500);
  inquiry.read = true;
  writeDb(db);
  res.json(inquiry);
});

// Replies to a public inquiry. The inquirer has no account, so a reply goes out
// through the channel the staff member picks (WhatsApp click-to-chat or the
// email app); the server records the reply text, channel, who sent it and when,
// and keeps it editable (editedAt/editedBy) so a wrong or outdated reply can be
// corrected and sent again.
const INQUIRY_REPLY_CHANNELS = ["whatsapp", "email", "note"];
function cleanReplyText(v) {
  return typeof v === "string" ? v.trim().slice(0, 2000) : "";
}
app.post("/api/staff/inquiries/:id/replies", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const inquiry = db.publicInquiries.find((i) => i.id === Number(req.params.id));
  if (!inquiry) return res.status(404).json({ error: "No such inquiry" });
  const text = cleanReplyText(req.body.text);
  if (!text) return res.status(400).json({ error: "Reply can't be empty" });
  const channel = req.body.channel === undefined ? "note" : req.body.channel;
  if (!INQUIRY_REPLY_CHANNELS.includes(channel)) return res.status(400).json({ error: "Unknown reply channel" });
  if (channel === "whatsapp" && !inquiry.phone) return res.status(400).json({ error: "This inquiry has no phone number" });
  if (channel === "email" && !inquiry.email) return res.status(400).json({ error: "This inquiry has no email address" });
  inquiry.replies = inquiry.replies || [];
  db.nextIds.inquiryReply = db.nextIds.inquiryReply || 1;
  const reply = {
    id: db.nextIds.inquiryReply++,
    text,
    channel,
    sentAt: new Date().toISOString(),
    sentBy: req.staff.name,
    editedAt: null,
    editedBy: null,
  };
  inquiry.replies.push(reply);
  inquiry.read = true;
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "inquiry_reply", details: `Replied to inquiry #${inquiry.id} (${channel})` });
  writeDb(db);
  res.status(201).json(inquiry);
});

app.put("/api/staff/inquiries/:id/replies/:replyId", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const inquiry = db.publicInquiries.find((i) => i.id === Number(req.params.id));
  if (!inquiry) return res.status(404).json({ error: "No such inquiry" });
  const reply = (inquiry.replies || []).find((r) => r.id === Number(req.params.replyId));
  if (!reply) return res.status(404).json({ error: "No such reply" });
  const text = cleanReplyText(req.body.text);
  if (!text) return res.status(400).json({ error: "Reply can't be empty" });
  if (text !== reply.text) {
    reply.text = text;
    reply.editedAt = new Date().toISOString();
    reply.editedBy = req.staff.name;
    logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "inquiry_reply_edit", details: `Edited reply #${reply.id} on inquiry #${inquiry.id}` });
  }
  // Re-sending an edited reply through WhatsApp/email is recorded as a new send time.
  if (req.body.resent === true) reply.lastResentAt = new Date().toISOString();
  writeDb(db);
  res.json(inquiry);
});

// -------------------------------------------------------------------------
// EVENTS
// -------------------------------------------------------------------------
// Used to gate event edits: an event's details can be changed any time up
// until its date has passed, matching the same "upcoming vs past" cutoff
// the frontend already uses to move a card to Annual Activities.
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

// A "confirmed" registration counts against capacity; a waitlisted one
// doesn't - it's a request for a spot, not a spot itself.
function confirmedRegistrationCount(db, eventId) {
  return db.registrations.filter((r) => r.eventId === eventId && !r.waitlisted).length;
}
function waitlistedRegistrationCount(db, eventId) {
  return db.registrations.filter((r) => r.eventId === eventId && r.waitlisted).length;
}
// Parses a capacity field from a form body: "" / undefined -> null (no
// limit set), otherwise a non-negative integer. Returns undefined on a
// genuinely invalid (non-numeric) value so the caller can reject the request.
function parseCapacity(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.floor(n);
}
// Parses a time-of-day field (from an <input type="time">, start or end) -
// "" / undefined -> null (no time set), otherwise a "HH:MM" 24-hour string.
// Returns undefined on a genuinely invalid value so the caller can reject
// the request.
const TIME_FIELD_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function parseTimeField(value) {
  if (value === undefined || value === null || value === "") return null;
  return TIME_FIELD_RE.test(value) ? value : undefined;
}
// Parses an "end date" field (from an <input type="date">) - "" / undefined
// -> null (single-day event, same as the start date), otherwise a
// "YYYY-MM-DD" string that must be on or after the start date. Returns
// undefined on a genuinely invalid value so the caller can reject the request.
const DATE_FIELD_RE = /^\d{4}-\d{2}-\d{2}$/;
function parseEndDate(value, startDate) {
  if (value === undefined || value === null || value === "") return null;
  if (!DATE_FIELD_RE.test(value)) return undefined;
  if (startDate && value < startDate) return undefined;
  return value;
}
// The date an event is actually over - a multi-day event (endDate set)
// isn't done until its end date passes, not its start date. Used for the
// upcoming/past bucketing and the edit-lock check.
function eventEndDate(ev) {
  return ev.endDate || ev.date;
}

// ---- Registration open / "opens soon" -------------------------------------
// An event can be announced on the portal before its registration is ready:
// registrationStatus "soon" shows a "registration opens soon" notice instead of
// the Register button. An optional registrationOpensAt (ISO time) opens it by
// itself at that moment - nothing runs on a timer, the answer is simply worked
// out from the clock whenever it is asked for. Events with no status are open
// (everything created before this feature). An activity also stays closed while
// its parent event day is closed, so closing the parent closes every activity.
function parseRegistrationOpensAt(value) {
  if (value === undefined || value === null || value === "") return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}
function eventSelfRegistrationOpen(ev, nowIso) {
  if (!ev || ev.registrationStatus !== "soon") return true;
  return !!(ev.registrationOpensAt && (nowIso || new Date().toISOString()) >= ev.registrationOpensAt);
}
function eventRegistrationOpen(db, ev, nowIso) {
  if (!eventSelfRegistrationOpen(ev, nowIso)) return false;
  const parent = ev.parentEventId ? db.events.find((e) => e.id === ev.parentEventId) : null;
  return parent ? eventSelfRegistrationOpen(parent, nowIso) : true;
}
// Reads a status + optional auto-open time from a request. "open" always clears
// the time; "soon" may carry a time, which must be in the future (a time that
// has already passed would just mean "open", so it is refused instead of being
// silently ignored).
function parseRegistrationSettings(status, opensAt) {
  const st = status === undefined || status === null || status === "" ? "open" : String(status);
  if (st !== "open" && st !== "soon") return { error: "Registration status must be open or soon" };
  if (st === "open") return { status: "open", opensAt: null };
  const at = parseRegistrationOpensAt(opensAt);
  if (at === undefined) return { error: "The opening time is not a valid date and time" };
  if (at && at <= new Date().toISOString()) return { error: "The opening time must be in the future" };
  return { status: "soon", opensAt: at };
}
// ---- Event code (admin only) ---------------------------------------------------
// Events that carry the SAME code (e.g. "TENNIS-CUP") are mutually exclusive:
// one person (a member, or one specific family member) can be registered for
// only one of them - for example an Amateurs and a Professionals tournament.
// Only an admin sets or sees the code; players just get a clear message when
// they try the second event. Only a CONFIRMED registration blocks the other
// event: a waiting-list place is not a place, so that person may still join
// the other event - and simply stays on the waiting list here. Promotion off
// the waiting list skips (or refuses) anyone who is by then confirmed in
// another event with the same code.
function parseExclusiveCode(raw) {
  if (raw === undefined) return { unchanged: true };
  const code = String(raw === null ? "" : raw).trim().replace(/\s+/g, " ").toUpperCase();
  if (code.length > 30) return { error: "The event code can be at most 30 characters" };
  return { code: code || null };
}
// How many people are ALREADY registered in two or more events sharing this
// code (the rule only stops new registrations; admin sorts old ones out).
function exclusiveOverlapCount(db, code) {
  if (!code) return 0;
  const ids = new Set(db.events.filter((e) => e.exclusiveCode === code).map((e) => e.id));
  const seen = new Map();
  for (const r of db.registrations) {
    if (!ids.has(r.eventId) || r.waitlisted) continue;
    const key = `${r.membershipNumber}|${r.dependentId == null ? "" : r.dependentId}`;
    if (!seen.has(key)) seen.set(key, new Set());
    seen.get(key).add(r.eventId);
  }
  return [...seen.values()].filter((v) => v.size > 1).length;
}
function exclusiveConflict(db, event, membershipNumber, dependentId, ignoreEventIds) {
  const code = event && event.exclusiveCode;
  if (!code) return null;
  const skip = new Set([event.id, ...(ignoreEventIds || [])]);
  const ids = new Set(db.events.filter((e) => !skip.has(e.id) && e.exclusiveCode === code).map((e) => e.id));
  if (!ids.size) return null;
  const dep = dependentId == null ? null : dependentId;
  const reg = db.registrations.find((r) => !r.waitlisted && ids.has(r.eventId) && r.membershipNumber === membershipNumber && (r.dependentId == null ? null : r.dependentId) === dep);
  if (!reg) return null;
  const other = db.events.find((e) => e.id === reg.eventId);
  return { registration: reg, event: other };
}
// The fields every event list/response carries so the page can show the right
// button without asking again.
function registrationFields(db, ev) {
  return {
    registrationStatus: ev.registrationStatus === "soon" ? "soon" : "open",
    registrationOpensAt: ev.registrationOpensAt || null,
    registrationOpen: eventRegistrationOpen(db, ev),
  };
}

// ---- Eligibility by birth year + team registration settings -----------------
// An event (typically one age category of a league) can be limited to a range
// of birth years, e.g. 2014-2017. Either end may be left empty. The check runs
// on the server at registration time; members without a birth date on file are
// asked to add one first. Admin invites are not affected.
function parseBirthYearValue(v) {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  const n = Number(AgeUtils.toLatinDigits ? AgeUtils.toLatinDigits(v) : v);
  if (!Number.isInteger(n) || n < 1900 || n > 2100) return undefined;
  return n;
}
function parseEligibilityFields(body, current) {
  const out = { birthYearFrom: current.birthYearFrom == null ? null : current.birthYearFrom, birthYearTo: current.birthYearTo == null ? null : current.birthYearTo, genderRestriction: sanitizeGender(current.genderRestriction) };
  if (body.genderRestriction !== undefined) {
    const raw = String(body.genderRestriction || "").trim().toLowerCase();
    if (raw && raw !== "male" && raw !== "female") return { error: "Gender restriction must be empty, male or female" };
    out.genderRestriction = raw;
  }
  for (const key of ["birthYearFrom", "birthYearTo"]) {
    if (body[key] === undefined) continue;
    const n = parseBirthYearValue(body[key]);
    if (n === undefined) return { error: "Birth years must be empty or a year between 1900 and 2100" };
    out[key] = n;
  }
  if (out.birthYearFrom !== null && out.birthYearTo !== null && out.birthYearFrom > out.birthYearTo) {
    return { error: "The first birth year can't be later than the last birth year" };
  }
  return out;
}
function eligibilityProblem(ev, person) {
  const from = ev.birthYearFrom == null ? null : ev.birthYearFrom;
  const to = ev.birthYearTo == null ? null : ev.birthYearTo;
  const gr = sanitizeGender(ev.genderRestriction);
  if (gr) {
    const pg = sanitizeGender(person && person.gender);
    if (!pg) {
      return { code: "gender_required", gender: gr, from, to, error: "Please add the gender on the profile first - this event is limited by gender." };
    }
    if (pg !== gr) {
      return { code: "not_eligible_gender", gender: gr, from, to, error: gr === "female" ? "This event is for girls and women only." : "This event is for boys and men only." };
    }
  }
  if (from === null && to === null) return null;
  const bd = AgeUtils.parseBirthDate(person && person.birthDate);
  if (!bd) {
    return { code: "birthdate_required", from, to, error: "Please add the birth date on the profile first - this event is limited by birth year." };
  }
  const y = Number(bd.slice(0, 4));
  if ((from !== null && y < from) || (to !== null && y > to)) {
    return { code: "not_eligible", from, to, birthYear: y, error: `This event is for players born ${from !== null && to !== null ? `${from}-${to}` : from !== null ? `${from} or later` : `${to} or earlier`}.` };
  }
  return null;
}
// Team registration: players sign up as part of a team (a captain creates the
// team, teammates join it). Capacity is counted in teams, and a team has a
// minimum and maximum squad size. teamRegistration = null means ordinary
// individual registration.
function parseTeamSettings(body, current) {
  if (body.teamRegistration === undefined) return { value: current || null };
  if (String(body.teamRegistration) !== "true") return { value: null };
  const num = (v, def, label, min) => {
    if (v === undefined || v === null || String(v).trim() === "") return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > 200) return { error: `${label} must be a whole number of ${min} or more` };
    return n;
  };
  const minPlayers = num(body.teamMinPlayers, 5, "Minimum players per team", 1);
  if (minPlayers && minPlayers.error) return minPlayers;
  const maxPlayers = num(body.teamMaxPlayers, 8, "Maximum players per team", 1);
  if (maxPlayers && maxPlayers.error) return maxPlayers;
  const maxTeams = num(body.teamMaxTeams, null, "Maximum teams", 1);
  if (maxTeams && maxTeams.error) return maxTeams;
  const minTeams = num(body.teamMinTeams, null, "Minimum teams", 1);
  if (minTeams && minTeams.error) return minTeams;
  if (minPlayers > maxPlayers) return { error: "Minimum players per team can't be more than the maximum" };
  if (minTeams !== null && maxTeams !== null && minTeams > maxTeams) return { error: "Minimum teams can't be more than the maximum" };
  return { value: { minPlayers, maxPlayers, maxTeams, minTeams } };
}

// Team helpers. A team belongs to one event; its players are ordinary
// registrations carrying the team's id. A team is either confirmed or on the
// waiting list as a whole (its players' registrations follow the team).
function eventTeamsOf(db, eventId) {
  return (db.eventTeams || []).filter((t) => t.eventId === eventId);
}
function teamRegistrations(db, teamId) {
  return db.registrations.filter((r) => r.teamId === teamId);
}
function confirmedTeamCount(db, eventId) {
  return eventTeamsOf(db, eventId).filter((t) => !t.waitlisted).length;
}
function waitlistedTeamCount(db, eventId) {
  return eventTeamsOf(db, eventId).filter((t) => t.waitlisted).length;
}
function promoteTeam(db, team) {
  team.waitlisted = false;
  const ev = db.events.find((e) => e.id === team.eventId);
  const told = new Set();
  for (const r of teamRegistrations(db, team.id)) {
    r.waitlisted = false;
    r.whatsappConfirmedAt = null; r.whatsappReminderAt = null; r.whatsappDayOfAt = null;
    if (ev && !told.has(r.membershipNumber)) { told.add(r.membershipNumber); notifyMember(db, r.membershipNumber, "promoted", evCtx(ev, { attendee: r.dependentName || "" })); }
  }
}
// After a registration left a team event: hand the captaincy on if the captain
// left, drop an empty team, and (when a confirmed team disappeared) bring in the
// team that has waited longest. Returns the promoted team or null.
function handleTeamRegistrationRemoved(db, event, reg) {
  if (!reg.teamId) return null;
  const team = (db.eventTeams || []).find((t) => t.id === reg.teamId);
  if (!team) return null;
  const rest = teamRegistrations(db, team.id).sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)));
  if (rest.length) {
    if (team.captainMembership === reg.membershipNumber && (team.captainDependentId || null) === (reg.dependentId || null)) {
      team.captainMembership = rest[0].membershipNumber;
      team.captainDependentId = rest[0].dependentId || null;
    }
    return null;
  }
  db.eventTeams = db.eventTeams.filter((t) => t.id !== team.id);
  if (team.waitlisted) return null;
  const max = event.teamRegistration && event.teamRegistration.maxTeams;
  if (max !== null && max !== undefined && confirmedTeamCount(db, event.id) >= max) return null;
  const next = eventTeamsOf(db, event.id).filter((t) => t.waitlisted).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
  if (!next) return null;
  promoteTeam(db, next);
  return next;
}

// Brings people in from the waiting list while there is room, longest waiting first. Runs when an
// admin raises or removes an event's capacity (the waiting list used to stay as it was). Someone who
// is already confirmed in another event with the same event code is skipped, like the manual promote.
// In a team event whole teams are moved, against the maximum number of teams.
function autoPromoteWaitlist(db, event) {
  const out = { people: [], teams: [] };
  if (!event.teamRegistration) {
    const max = event.maxCapacity;
    const waiting = db.registrations
      .filter((r) => r.eventId === event.id && r.waitlisted && !r.teamId)
      .sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)));
    for (const r of waiting) {
      if (max !== null && max !== undefined && confirmedRegistrationCount(db, event.id) >= max) break;
      if (exclusiveConflict(db, event, r.membershipNumber, r.dependentId)) continue;
      r.waitlisted = false;
      r.whatsappConfirmedAt = null; r.whatsappReminderAt = null; r.whatsappDayOfAt = null; // only confirmed from now on
      notifyMember(db, r.membershipNumber, "promoted", evCtx(event, { attendee: r.dependentName || "" }));
      out.people.push(r);
    }
  } else {
    const maxTeams = event.teamRegistration.maxTeams;
    const waitingTeams = eventTeamsOf(db, event.id).filter((t) => t.waitlisted).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    for (const team of waitingTeams) {
      if (maxTeams !== null && maxTeams !== undefined && confirmedTeamCount(db, event.id) >= maxTeams) break;
      promoteTeam(db, team);
      out.teams.push(team);
    }
  }
  return out;
}

// ---- Event managers --------------------------------------------------------
// A Tournament Manager (role "tournament") only works with the events an admin
// assigned to them (event.managerUsernames, one or several managers per event;
// a manager of a parent "event day" also covers its activities). The access
// closes automatically MANAGER_ACCESS_DAYS after the event ended: the roster,
// WhatsApp, check-in, reports and tournament screens for that event all go
// away for the manager, while admins keep everything. Other staff roles
// (gate staff, management) are not event-scoped.
const MANAGER_ACCESS_DAYS = 7;
function dateStrPlusDays(dateStr, days) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function isEventManager(db, ev, username) {
  if (!ev) return false;
  const direct = (e) => Array.isArray(e.managerUsernames) && e.managerUsernames.includes(username);
  if (direct(ev)) return true;
  const parent = ev.parentEventId ? db.events.find((e) => e.id === ev.parentEventId) : null;
  return !!(parent && direct(parent));
}
function managerAccessOpen(ev) {
  return todayStr() <= dateStrPlusDays(eventEndDate(ev), MANAGER_ACCESS_DAYS);
}
function eventAccessCheck(db, staff, eventId) {
  if (!staff || staff.role !== "tournament") return { ok: true };
  const ev = db.events.find((e) => e.id === Number(eventId));
  if (!ev) return { ok: true }; // let the handler answer 404 as before
  if (!isEventManager(db, ev, staff.username)) return { ok: false, error: "You are not assigned as a manager of this event" };
  if (!managerAccessOpen(ev)) return { ok: false, error: "Manager access to this event ended 7 days after it finished" };
  return { ok: true };
}
// Today's date in Cairo (the club's time zone), so "event day" starts at local midnight.
function cairoToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
}
// The REAL tournament screens open for a Tournament Manager on the event day (admins are never
// held back). Before that the manager practises with a simulation, which can run any time.
function requireTournamentDayAccess(req, res, next) {
  const access = eventAccessCheck(req.db, req.staff, req.params.eventId);
  if (!access.ok) return res.status(403).json({ error: access.error });
  if (!req.db.__sim && req.staff && req.staff.role === "tournament") {
    const ev = req.db.events.find((e) => e.id === Number(req.params.eventId));
    if (ev && ev.date && cairoToday() < ev.date) {
      return res.status(403).json({ error: `The real tournament opens for managers on the event day (${ev.date}). Until then, practise with a simulation.`, code: "tournament_not_open_yet", opensOn: ev.date });
    }
  }
  next();
}
function requireEventAccess(req, res, next) {
  const access = eventAccessCheck(req.db, req.staff, req.params.eventId);
  if (!access.ok) return res.status(403).json({ error: access.error });
  next();
}
function requireRegistrationAccess(req, res, next) {
  const regId = Number(req.params.id !== undefined ? req.params.id : req.body && req.body.registrationId);
  const reg = req.db.registrations.find((r) => r.id === regId);
  if (!reg) return next(); // handler answers 404
  const access = eventAccessCheck(req.db, req.staff, reg.eventId);
  if (!access.ok) return res.status(403).json({ error: access.error });
  next();
}
// Accepts the manager list from a form field (JSON array or comma list) and
// keeps only usernames that are real Tournament Manager accounts.
function parseManagerUsernames(db, raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      list = raw.split(",");
    }
  }
  const out = [];
  for (const u of list.map((x) => String(x).trim()).filter(Boolean)) {
    const acct = db.staffAccounts[u];
    if (acct && acct.role === "tournament" && !out.includes(u)) out.push(u);
  }
  return out;
}
// Does this event currently have any "sub-activities" nested under it? A
// parent event day (e.g. "Sports Entertainment Day - New Cairo") is just a
// poster/wrapper once it has children - members register for one of the
// individual activities instead, never for the parent itself.
function eventHasChildren(db, eventId) {
  return db.events.some((e) => e.parentEventId === eventId);
}
// Validates a "parentEventId" field submitted from the Add/Edit event forms.
// Keeps the hierarchy exactly 2 levels deep: a child activity can't itself
// become a parent, and an event that already has activities under it can't
// be turned into someone else's child. Returns { ok, parentEventId } or
// { ok: false, error }.
function validateParentEventId(db, existingEvent, parentEventIdRaw) {
  if (parentEventIdRaw === undefined || parentEventIdRaw === null || parentEventIdRaw === "") {
    return { ok: true, parentEventId: null };
  }
  const parentEventId = Number(parentEventIdRaw);
  if (!Number.isFinite(parentEventId)) return { ok: false, error: "Invalid parent event" };
  if (existingEvent && parentEventId === existingEvent.id) {
    return { ok: false, error: "An event can't be its own parent" };
  }
  const parent = db.events.find((e) => e.id === parentEventId);
  if (!parent) return { ok: false, error: "Parent event not found" };
  if (parent.parentEventId) {
    return {
      ok: false,
      error: "That event is itself an activity under another event and can't be used as a parent",
    };
  }
  if (existingEvent && eventHasChildren(db, existingEvent.id)) {
    return {
      ok: false,
      error: "This event already has activities under it, so it can't itself be made an activity of another event",
    };
  }
  return { ok: true, parentEventId };
}

// Who created each event (admins only). Events made after this was added carry
// it on the record; for older ones it is recovered from the activity log by
// matching the "event_created" entry (name + date). When two events share the
// same name and date, the entries are matched in order: the earliest entry
// belongs to the lowest event id.
function eventCreators(db) {
  const out = new Map();
  const entries = (db.activityLog || []).filter((r) => r.action === "event_created");
  const used = new Set();
  const sorted = db.events.slice().sort((a, b) => a.id - b.id);
  for (const ev of sorted) {
    if (ev.createdBy) { out.set(ev.id, { name: ev.createdBy.name, username: ev.createdBy.username, at: ev.createdAt || "" }); continue; }
    const want = `${ev.nameEn} (${ev.date})`;
    const hit = entries.find((r) => !used.has(r.id) && r.details === want);
    if (hit) {
      used.add(hit.id);
      out.set(ev.id, { name: hit.actorName, username: hit.actorId, at: hit.at });
    }
  }
  return out;
}
app.get("/api/events", (req, res) => {
  const db = readDb();
  const session = getSession(req);
  const viewer = session && session.type === "staff" ? db.staffAccounts[session.id] : null;
  const creators = viewer && viewer.role === "admin" ? eventCreators(db) : null;
  const events = db.events.map((ev) => ({
    ...ev,
    // Who created the event: admins only (never exposed on the public list).
    createdBy: undefined,
    createdAt: undefined,
    createdByName: creators && creators.get(ev.id) ? creators.get(ev.id).name : undefined,
    createdByUsername: creators && creators.get(ev.id) ? creators.get(ev.id).username : undefined,
    createdAtIso: creators && creators.get(ev.id) ? creators.get(ev.id).at : undefined,
    // The event code is admin-only; everyone else just sees the rule applied.
    eventCode: viewer && viewer.role === "admin" ? ev.exclusiveCode || "" : undefined,
    // Manager assignments are only shown to admins; a Tournament Manager just
    // learns whether this event is currently theirs.
    managerUsernames: viewer && viewer.role === "admin" ? ev.managerUsernames || [] : undefined,
    managedByMe: viewer && viewer.role === "tournament" ? eventAccessCheck(db, viewer, ev.id).ok : undefined,
    confirmedCount: confirmedRegistrationCount(db, ev.id),
    waitlistCount: waitlistedRegistrationCount(db, ev.id),
    teamCount: ev.teamRegistration ? confirmedTeamCount(db, ev.id) : undefined,
    waitlistTeamCount: ev.teamRegistration ? waitlistedTeamCount(db, ev.id) : undefined,
    ...registrationFields(db, ev),
    // Lets the Register tab show the Women / Juniors ranking tick-boxes for
    // events that run a Swiss (chess) tournament.
    rankingCategories: (() => {
      const tn = findTournament(db, ev.id);
      return !!(tn && tn.format === "swiss");
    })(),
  }));
  res.json(events);
});

app.post(
  "/api/events",
  requireStaffRole(["tournament"]),
  requireEventCreator,
  uploadEventCoverMedia.fields([
    { name: "coverPhoto", maxCount: 1 },
    { name: "coverVideo", maxCount: 1 },
    { name: "whatsappQr", maxCount: 1 },
  ]),
  (req, res) => {
    const db = req.db;
    const {
      nameEn,
      nameAr,
      sport,
      date,
      endDate,
      startTime,
      endTime,
      locationAr,
      locationEn,
      earlyDeadline,
      descriptionEn,
      descriptionAr,
      minCapacity,
      maxCapacity,
      parentEventId,
      allowMultipleActivities,
      registrationStatus,
      registrationOpensAt,
    } = req.body;
    if (!nameEn || !date) return res.status(400).json({ error: "nameEn and date are required" });
    const min = parseCapacity(minCapacity);
    const max = parseCapacity(maxCapacity);
    if (min === undefined || max === undefined) {
      return res.status(400).json({ error: "Min and max capacity must be empty or a non-negative number" });
    }
    if (min !== null && max !== null && min > max) {
      return res.status(400).json({ error: "Minimum capacity can't be greater than maximum capacity" });
    }
    const parsedStartTime = parseTimeField(startTime);
    const parsedEndTime = parseTimeField(endTime);
    if (parsedStartTime === undefined || parsedEndTime === undefined) {
      return res.status(400).json({ error: "Start/end time must be empty or a valid HH:MM time" });
    }
    const parsedEndDate = parseEndDate(endDate, date);
    if (parsedEndDate === undefined) {
      return res.status(400).json({ error: "End date must be empty or on/after the event date" });
    }
    // Only an admin decides whether registration is open; an event a Tournament
    // Manager creates is open as usual.
    const regSettings = parseRegistrationSettings(req.staff.role === "admin" ? registrationStatus : "open", registrationOpensAt);
    if (regSettings.error) return res.status(400).json({ error: regSettings.error });
    const eligibility = parseEligibilityFields(req.body, {});
    if (eligibility.error) return res.status(400).json({ error: eligibility.error });
    const exclusive = req.staff.role === "admin" ? parseExclusiveCode(req.body.exclusiveCode) : { unchanged: true };
    if (exclusive.error) return res.status(400).json({ error: exclusive.error });
    const teamSettings = parseTeamSettings(req.body, null);
    if (teamSettings.error) return res.status(400).json({ error: teamSettings.error });
    const parentCheck = validateParentEventId(db, null, parentEventId);
    if (!parentCheck.ok) return res.status(400).json({ error: parentCheck.error });
    if (parentCheck.parentEventId && req.staff.role === "tournament") {
      const parentEv = db.events.find((e) => e.id === parentCheck.parentEventId);
      if (!isEventManager(db, parentEv, req.staff.username)) {
        return res.status(403).json({ error: "You can only add activities under an event you manage" });
      }
    }
    // Guard against creating the same event twice (a double click, or someone
    // re-entering an event that already exists): same date, same parent and the
    // same English (or Arabic) name. The admin can still confirm "create anyway".
    if (String(req.body.allowDuplicate) !== "true") {
      const dup = findDuplicateEvent(db, { nameEn, nameAr, date, parentEventId: parentCheck.parentEventId });
      if (dup) {
        return res.status(409).json({
          code: "duplicate_event",
          error: `An event with the same name and date already exists (${dup.nameEn}, ${dup.date}${dup.startTime ? " " + dup.startTime : ""}). Create it anyway?`,
          duplicate: { id: dup.id, nameEn: dup.nameEn, nameAr: dup.nameAr || "", date: dup.date, startTime: dup.startTime || "", endTime: dup.endTime || "" },
        });
      }
    }
    const coverPhotoFile = req.files && req.files.coverPhoto && req.files.coverPhoto[0];
    const coverVideoFile = req.files && req.files.coverVideo && req.files.coverVideo[0];
    const whatsappQrFile = req.files && req.files.whatsappQr && req.files.whatsappQr[0];
    const event = {
      id: db.nextIds.event++,
      nameEn,
      nameAr: nameAr || "",
      sport: sport || "",
      date,
      endDate: parsedEndDate,
      startTime: parsedStartTime,
      endTime: parsedEndTime,
      // Where inside the club the event takes place - used in the WhatsApp confirmation / reminder messages.
      locationAr: String(locationAr || "").trim().slice(0, 120),
      locationEn: String(locationEn || "").trim().slice(0, 120),
      earlyDeadline: earlyDeadline || null,
      descriptionEn: descriptionEn || "",
      descriptionAr: descriptionAr || "",
      minCapacity: min,
      maxCapacity: max,
      parentEventId: parentCheck.parentEventId,
      allowMultipleActivities: String(allowMultipleActivities) === "true",
      exclusiveCode: exclusive.code || null,
      registrationStatus: regSettings.status,
      registrationOpensAt: regSettings.opensAt,
      birthYearFrom: eligibility.birthYearFrom,
      birthYearTo: eligibility.birthYearTo,
      genderRestriction: eligibility.genderRestriction,
      teamRegistration: teamSettings.value,
      // Admin picks the managers; a Tournament Manager who creates an event
      // is automatically its manager.
      managerUsernames:
        req.staff.role === "tournament"
          ? [req.staff.username]
          : parseManagerUsernames(db, req.body.managerUsernames),
      coverPhoto: coverPhotoFile ? `/uploads/events/${coverPhotoFile.filename}` : "",
      coverVideo: coverVideoFile ? `/uploads/events/${coverVideoFile.filename}` : "",
      whatsappQr: whatsappQrFile ? `/uploads/events/${whatsappQrFile.filename}` : "",
      recap: { descriptionEn: "", descriptionAr: "", photos: [], video: "" },
    };
    event.createdBy = { username: req.staff.username, name: req.staff.name };
    event.createdAt = new Date().toISOString();
    db.events.push(event);
    logActivity(db, {
      actorType: "staff",
      actorId: req.staff.username,
      actorName: req.staff.name,
      action: "event_created",
      details: `${nameEn} (${date})`,
    });
    writeDb(db);
    res.status(201).json({ ...event, ...registrationFields(db, event), eventCode: req.staff.role === "admin" ? event.exclusiveCode || "" : undefined });
  }
);

// Editing is only allowed up until the event's date - once it's passed (and
// the card has moved to Annual Activities), the details lock; only the
// after-event recap (see /api/events/:eventId/results below) can still be
// added at that point.
app.put(
  "/api/events/:eventId",
  requireStaffRole(["tournament"]), requireEventAccess,
  uploadEventCoverMedia.fields([
    { name: "coverPhoto", maxCount: 1 },
    { name: "coverVideo", maxCount: 1 },
    { name: "whatsappQr", maxCount: 1 },
  ]),
  (req, res) => {
    const db = req.db;
    const eventId = Number(req.params.eventId);
    const event = db.events.find((e) => e.id === eventId);
    if (!event) return res.status(404).json({ error: "No such event" });
    if (eventEndDate(event) < todayStr()) {
      return res.status(400).json({ error: "This event has already finished and can no longer be edited" });
    }
    const {
      nameEn,
      nameAr,
      sport,
      date,
      endDate,
      startTime,
      endTime,
      locationAr,
      locationEn,
      earlyDeadline,
      descriptionEn,
      descriptionAr,
      minCapacity,
      maxCapacity,
      parentEventId,
      allowMultipleActivities,
      registrationStatus,
      registrationOpensAt,
    } = req.body;
    if (!nameEn || !date) return res.status(400).json({ error: "nameEn and date are required" });
    const min = parseCapacity(minCapacity);
    const max = parseCapacity(maxCapacity);
    if (min === undefined || max === undefined) {
      return res.status(400).json({ error: "Min and max capacity must be empty or a non-negative number" });
    }
    if (min !== null && max !== null && min > max) {
      return res.status(400).json({ error: "Minimum capacity can't be greater than maximum capacity" });
    }
    const parsedStartTime = parseTimeField(startTime);
    const parsedEndTime = parseTimeField(endTime);
    if (parsedStartTime === undefined || parsedEndTime === undefined) {
      return res.status(400).json({ error: "Start/end time must be empty or a valid HH:MM time" });
    }
    const parsedEndDate = parseEndDate(endDate, date);
    if (parsedEndDate === undefined) {
      return res.status(400).json({ error: "End date must be empty or on/after the event date" });
    }
    // Sending no status at all leaves the registration setting untouched.
    // Admin only; a Tournament Manager's edit never changes it.
    const regSettings = registrationStatus === undefined || req.staff.role !== "admin" ? null : parseRegistrationSettings(registrationStatus, registrationOpensAt);
    if (regSettings && regSettings.error) return res.status(400).json({ error: regSettings.error });
    const eligibility = parseEligibilityFields(req.body, event);
    if (eligibility.error) return res.status(400).json({ error: eligibility.error });
    const exclusive = req.staff.role === "admin" ? parseExclusiveCode(req.body.exclusiveCode) : { unchanged: true };
    if (exclusive.error) return res.status(400).json({ error: exclusive.error });
    const teamSettings = parseTeamSettings(req.body, event.teamRegistration);
    if (teamSettings.error) return res.status(400).json({ error: teamSettings.error });
    const parentCheck = validateParentEventId(db, event, parentEventId);
    if (!parentCheck.ok) return res.status(400).json({ error: parentCheck.error });
    const evBefore = { date: event.date, startTime: event.startTime, endTime: event.endTime, locationEn: event.locationEn, locationAr: event.locationAr };
    event.nameEn = nameEn;
    event.nameAr = nameAr || "";
    event.sport = sport || "";
    event.date = date;
    event.endDate = parsedEndDate;
    event.startTime = parsedStartTime;
    event.endTime = parsedEndTime;
    event.locationAr = String(locationAr || "").trim().slice(0, 120);
    event.locationEn = String(locationEn || "").trim().slice(0, 120);
    event.earlyDeadline = earlyDeadline || null;
    event.descriptionEn = descriptionEn || "";
    event.descriptionAr = descriptionAr || "";
    event.minCapacity = min;
    event.maxCapacity = max;
    event.parentEventId = parentCheck.parentEventId;
    event.allowMultipleActivities = String(allowMultipleActivities) === "true";
    if (!exclusive.unchanged) event.exclusiveCode = exclusive.code || null;
    if (regSettings) {
      event.registrationStatus = regSettings.status;
      event.registrationOpensAt = regSettings.opensAt;
    }
    event.birthYearFrom = eligibility.birthYearFrom;
    event.birthYearTo = eligibility.birthYearTo;
    event.genderRestriction = eligibility.genderRestriction;
    event.teamRegistration = teamSettings.value;
    // Only an admin changes who manages the event; sending nothing leaves it as is.
    if (req.staff.role === "admin" && req.body.managerUsernames !== undefined) {
      event.managerUsernames = parseManagerUsernames(db, req.body.managerUsernames);
    }
    const coverPhotoFile = req.files && req.files.coverPhoto && req.files.coverPhoto[0];
    const coverVideoFile = req.files && req.files.coverVideo && req.files.coverVideo[0];
    const whatsappQrFile = req.files && req.files.whatsappQr && req.files.whatsappQr[0];
    if (coverPhotoFile) event.coverPhoto = `/uploads/events/${coverPhotoFile.filename}`;
    if (coverVideoFile) {
      // A video is much bigger than any photo this app handles - delete the
      // previous one on disk when it's replaced, so re-uploads (an admin
      // trying a different clip) don't silently pile up on the persistent
      // volume (same reasoning as the hero banner's video, see above).
      const oldVideo = event.coverVideo;
      event.coverVideo = `/uploads/events/${coverVideoFile.filename}`;
      if (oldVideo) fs.unlink(path.join(EVENT_UPLOADS_DIR, path.basename(oldVideo)), () => {});
    }
    if (whatsappQrFile) {
      const oldQr = event.whatsappQr;
      event.whatsappQr = `/uploads/events/${whatsappQrFile.filename}`;
      if (oldQr) fs.unlink(path.join(EVENT_UPLOADS_DIR, path.basename(oldQr)), () => {});
    }
    logActivity(db, {
      actorType: "staff",
      actorId: req.staff.username,
      actorName: req.staff.name,
      action: "event_edited",
      details: `${nameEn} (${date})`,
    });
    notifyEventChanged(db, event, evBefore);
    // More room now? Move the people waiting the longest into the free places.
    const moved = autoPromoteWaitlist(db, event);
    if (moved.people.length || moved.teams.length) {
      logActivity(db, {
        actorType: "staff",
        actorId: req.staff.username,
        actorName: req.staff.name,
        action: "waitlist_auto_promoted",
        details: `${nameEn} - ${moved.people.length ? moved.people.length + " from the waiting list" : ""}${moved.teams.length ? moved.teams.length + " team(s) from the waiting list" : ""} after the capacity changed`,
      });
    }
    writeDb(db);
    res.json({
      ...event,
      promotedFromWaitlist: { people: moved.people.length, teams: moved.teams.length },
      confirmedCount: confirmedRegistrationCount(db, event.id),
      waitlistCount: waitlistedRegistrationCount(db, event.id),
      ...registrationFields(db, event),
      eventCode: req.staff.role === "admin" ? event.exclusiveCode || "" : undefined,
      exclusiveOverlap: exclusiveOverlapCount(db, event.exclusiveCode),
    });
  }
);

// One-click open / close of an event's registration (the button on the event
// dashboard). Body: { status: "open" | "soon", opensAt?: ISO time }. "open"
// opens it now; "soon" closes it, optionally with a time at which it opens by
// itself. Admin only (a Tournament Manager cannot open or close registration);
// not tied to the edit lock, so it also works after the event day.
app.post("/api/events/:eventId/registration", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const event = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!event) return res.status(404).json({ error: "No such event" });
  const settings = parseRegistrationSettings(req.body.status, req.body.opensAt);
  if (settings.error) return res.status(400).json({ error: settings.error });
  event.registrationStatus = settings.status;
  event.registrationOpensAt = settings.opensAt;
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "event_registration_toggled",
    details: `${event.nameEn} (${event.date}): ${settings.status === "soon" ? "closed" + (settings.opensAt ? " until " + settings.opensAt : "") : "opened"}`,
  });
  writeDb(db);
  res.json({ eventId: event.id, ...registrationFields(db, event) });
});

// Admin-only: change who manages an event at any time (also for an event that
// just finished, which can no longer be edited, so its report can still be
// handed to a manager within the 7-day window).
app.put("/api/admin/events/:eventId/managers", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const event = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!event) return res.status(404).json({ error: "No such event" });
  event.managerUsernames = parseManagerUsernames(db, req.body.managerUsernames);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "event_managers_set",
    details: `${event.nameEn}: ${event.managerUsernames.join(", ") || "(none)"}`,
  });
  writeDb(db);
  res.json({ eventId: event.id, managerUsernames: event.managerUsernames });
});

// Deletes an event outright - unlike editing, this is allowed for both
// upcoming AND already-finished events (an admin cleaning up a mistaken or
// duplicate entry shouldn't be blocked just because its date has passed).
// A parent event with activities still nested under it can't be deleted
// directly - the activities would be left pointing at a parent that no
// longer exists, so they (or their own reassignment) need to be handled
// first. Deleting an event also removes every registration tied to it
// (cascade) - keeping an orphaned registration around that points at a
// deleted event would break the dashboard, directory, and My Registrations
// for whoever was signed up. The response reports how many registrations
// were removed so the admin UI can show what actually happened.
// ---- Duplicate events + merging --------------------------------------------
function normEventName(x) {
  return String(x == null ? "" : x).trim().toLowerCase().replace(/\s+/g, " ");
}
function findDuplicateEvent(db, { nameEn, nameAr, date, parentEventId }) {
  const en = normEventName(nameEn);
  const ar = normEventName(nameAr);
  return db.events.find(
    (e) =>
      e.date === date &&
      String(e.parentEventId || "") === String(parentEventId || "") &&
      ((en && normEventName(e.nameEn) === en) || (ar && normEventName(e.nameAr) === ar))
  );
}
// Works out what moving every registration of `from` into `to` would do,
// without changing anything. A person already registered in `to` stays behind
// (reported as a conflict). Checked-in people and confirmed spots keep their
// status while `to` has room; once it is full the rest join `to`'s waiting list,
// keeping their original registration time so the queue order is fair.
function planEventMerge(db, from, to) {
  if (!from || !to) return { error: "Event not found", status: 404 };
  if (from.id === to.id) return { error: "Pick two different events", status: 400 };
  if (eventHasChildren(db, from.id) || eventHasChildren(db, to.id)) {
    return { error: "An event day that has activities nested under it can't be merged - merge the individual activities instead.", status: 400 };
  }
  if (from.teamRegistration || to.teamRegistration) {
    return { error: "Events that register players in teams can't be merged.", status: 400 };
  }
  for (const ev of [from, to]) {
    if (tournamentIsGenerated(findTournament(db, ev.id))) {
      return { error: `The tournament bracket of "${ev.nameEn}" has already been generated, so its registrations can't be moved.`, status: 400 };
    }
  }
  const samePerson = (a, b) => a.membershipNumber === b.membershipNumber && String(a.dependentId == null ? "" : a.dependentId) === String(b.dependentId == null ? "" : b.dependentId);
  const parent = to.parentEventId ? db.events.find((e) => e.id === to.parentEventId) : null;
  const oneActivityOnly = !!(parent && !parent.allowMultipleActivities);
  const siblingIds = new Set(oneActivityOnly ? db.events.filter((e) => e.parentEventId === parent.id && e.id !== to.id && e.id !== from.id).map((e) => e.id) : []);
  const inTo = db.registrations.filter((r) => r.eventId === to.id);
  let confirmedInTo = inTo.filter((r) => !r.waitlisted).length;
  const cap = to.maxCapacity;
  const src = db.registrations
    .filter((r) => r.eventId === from.id)
    .sort((a, b) => (b.checkedIn ? 1 : 0) - (a.checkedIn ? 1 : 0) || (a.waitlisted ? 1 : 0) - (b.waitlisted ? 1 : 0) || String(a.registeredAt).localeCompare(String(b.registeredAt)));
  const plan = { moves: [], conflicts: [] };
  for (const r of src) {
    const label = r.dependentName || (db.members[r.membershipNumber] ? db.members[r.membershipNumber].name : r.membershipNumber);
    const dup = inTo.some((x) => samePerson(x, r));
    const sibling = (siblingIds.size && db.registrations.some((x) => siblingIds.has(x.eventId) && samePerson(x, r))) || !!exclusiveConflict(db, to, r.membershipNumber, r.dependentId, [from.id]);
    if (dup || sibling) {
      plan.conflicts.push({ registrationId: r.id, name: label, membershipNumber: r.membershipNumber, reason: dup ? "already_in_target" : "other_activity" });
      continue;
    }
    let waitlisted = !!r.waitlisted;
    if (!waitlisted && !r.checkedIn && cap !== null && cap !== undefined && confirmedInTo >= cap) waitlisted = true; // no room left
    if (!waitlisted) confirmedInTo++;
    plan.moves.push({ registrationId: r.id, name: label, wasWaitlisted: !!r.waitlisted, waitlisted, demoted: !r.waitlisted && waitlisted });
  }
  const sum = (f) => plan.moves.filter(f).length;
  return {
    ok: true,
    plan,
    summary: {
      total: src.length,
      moved: plan.moves.length,
      movedConfirmed: sum((m) => !m.waitlisted),
      movedWaitlisted: sum((m) => m.waitlisted),
      demotedToWaitlist: sum((m) => m.demoted),
      conflicts: plan.conflicts.length,
      conflictList: plan.conflicts.slice(0, 50),
    },
  };
}
// Admin: move the registrations of one event into another (to merge two copies
// of the same event). Body: { toEventId, dryRun?, deleteSourceWhenEmpty? }.
app.post("/api/admin/events/:eventId/move-registrations", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const from = db.events.find((e) => e.id === Number(req.params.eventId));
  const to = db.events.find((e) => e.id === Number(req.body && req.body.toEventId));
  const result = planEventMerge(db, from, to);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  if (req.body && req.body.dryRun) return res.json({ ok: true, dryRun: true, from: { id: from.id, nameEn: from.nameEn, date: from.date }, to: { id: to.id, nameEn: to.nameEn, date: to.date }, ...result.summary });
  const byId = new Map(db.registrations.map((r) => [r.id, r]));
  for (const m of result.plan.moves) {
    const reg = byId.get(m.registrationId);
    reg.eventId = to.id;
    if (m.demoted) {
      reg.waitlisted = true;
      reg.whatsappConfirmedAt = null;
      reg.whatsappReminderAt = null;
      reg.whatsappDayOfAt = null;
    }
  }
  const remaining = db.registrations.filter((r) => r.eventId === from.id).length;
  let sourceDeleted = false;
  if (req.body && req.body.deleteSourceWhenEmpty && remaining === 0) {
    db.events = db.events.filter((e) => e.id !== from.id);
    db.tournaments = (db.tournaments || []).filter((t) => t.eventId !== from.id);
    sourceDeleted = true;
  }
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "events_merged",
    details: `${from.nameEn} (#${from.id}) -> ${to.nameEn} (#${to.id}): ${result.summary.moved} moved, ${result.summary.demotedToWaitlist} to waiting list, ${result.summary.conflicts} left behind${sourceDeleted ? ", source event deleted" : ""}`,
  });
  writeDb(db);
  res.json({ ok: true, ...result.summary, remainingInSource: remaining, sourceDeleted });
});

app.delete("/api/events/:eventId", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const event = db.events.find((e) => e.id === eventId);
  if (!event) return res.status(404).json({ error: "No such event" });
  if (eventHasChildren(db, eventId)) {
    return res.status(400).json({
      error: "This event has activities nested under it - delete those first (or reassign them) before deleting it.",
    });
  }
  const removedRegistrations = db.registrations.filter((r) => r.eventId === eventId).length;
  if (!event.date || event.date >= cairoToday()) {
    for (const [num, names] of eventPeople(db, eventId)) notifyMember(db, num, "event_cancelled", evCtx(event, { attendee: names.join("، ") }));
  }
  db.registrations = db.registrations.filter((r) => r.eventId !== eventId);
  db.eventTeams = (db.eventTeams || []).filter((t) => t.eventId !== eventId);
  db.events = db.events.filter((e) => e.id !== eventId);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "event_deleted",
    details: `${event.nameEn} (${removedRegistrations} registration(s) removed)`,
  });
  writeDb(db);
  res.json({ ok: true, eventId, removedRegistrations });
});

// -------------------------------------------------------------------------
// COMMUNITY (committee news + member spotlights on the landing page)
// -------------------------------------------------------------------------
// Both reuse uploadEventPhoto for their optional photo - it's a generic
// image-upload helper despite the name, and there's no reason to duplicate
// the multer setup for what's still just "one image file, stored on disk."
app.get("/api/news", (req, res) => {
  const db = readDb();
  res.json(db.newsPosts.slice().sort((a, b) => b.postedAt.localeCompare(a.postedAt)));
});

app.post("/api/news", requireStaffRole("admin"), uploadEventPhoto.single("photo"), (req, res) => {
  const db = req.db;
  const { titleEn, titleAr, bodyEn, bodyAr } = req.body;
  if (!titleEn || !bodyEn) return res.status(400).json({ error: "titleEn and bodyEn are required" });
  const post = {
    id: db.nextIds.newsPost++,
    titleEn,
    titleAr: titleAr || "",
    bodyEn,
    bodyAr: bodyAr || "",
    photo: req.file ? `/uploads/events/${req.file.filename}` : "",
    postedAt: new Date().toISOString(),
  };
  db.newsPosts.push(post);
  writeDb(db);
  res.status(201).json(post);
});

app.delete("/api/news/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const before = db.newsPosts.length;
  db.newsPosts = db.newsPosts.filter((p) => p.id !== id);
  if (db.newsPosts.length === before) return res.status(404).json({ error: "No such news post" });
  writeDb(db);
  res.json({ ok: true });
});

app.get("/api/spotlights", (req, res) => {
  const db = readDb();
  res.json(db.spotlights.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
});

app.post("/api/spotlights", requireStaffRole("admin"), uploadEventPhoto.single("photo"), (req, res) => {
  const db = req.db;
  const { name, blurbEn, blurbAr } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });
  const spotlight = {
    id: db.nextIds.spotlight++,
    name,
    blurbEn: blurbEn || "",
    blurbAr: blurbAr || "",
    photo: req.file ? `/uploads/events/${req.file.filename}` : "",
    createdAt: new Date().toISOString(),
  };
  db.spotlights.push(spotlight);
  writeDb(db);
  res.status(201).json(spotlight);
});

app.delete("/api/spotlights/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const before = db.spotlights.length;
  db.spotlights = db.spotlights.filter((s) => s.id !== id);
  if (db.spotlights.length === before) return res.status(404).json({ error: "No such spotlight" });
  writeDb(db);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------
// COMMITTEE PAGE: a public, no-login roster of the club's committee
// members, grouped into three fixed tiers (see COMMITTEE_TIERS) - each
// member has a photo, a bilingual name, and a bilingual personal title
// (e.g. "Chairman"/"رئيس اللجنة") distinct from which tier they belong to.
// Tier display labels live in the frontend's i18n dictionary (same pattern
// as tournament status/format labels) - this backend only ever stores and
// validates the fixed tier slug, never any tier text.
// ---------------------------------------------------------------------
const COMMITTEE_TIERS = ["supreme", "top", "higher", "committee"];

app.get("/api/committee", (req, res) => {
  const db = readDb();
  res.json(
    db.committee.slice().sort((a, b) => COMMITTEE_TIERS.indexOf(a.tier) - COMMITTEE_TIERS.indexOf(b.tier) || a.order - b.order)
  );
});

// Lets the admin set the three section titles themselves (bilingual) rather
// than asking for a code change - e.g. whether the base tier is called
// "Committee" or "Recreational Sports Committee". Also returned publicly
// via GET /api/settings (committeeTierLabels) so the public Committee page
// can render the right titles with no login required.
app.put("/api/admin/committee/tier-labels", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const labels = req.body.labels;
  if (!labels || typeof labels !== "object") return res.status(400).json({ error: "labels is required" });
  for (const tier of COMMITTEE_TIERS) {
    const entry = labels[tier];
    if (entry === undefined) continue; // an older page that does not know this section yet: keep its current title
    const nameEn = (entry && entry.nameEn ? String(entry.nameEn) : "").trim();
    const nameAr = (entry && entry.nameAr ? String(entry.nameAr) : "").trim();
    if (!nameEn && !nameAr) return res.status(400).json({ error: `A title (English or Arabic) is required for every tier` });
    db.committeeTierLabels[tier] = { nameEn: nameEn || db.committeeTierLabels[tier].nameEn, nameAr: nameAr || db.committeeTierLabels[tier].nameAr };
  }
  writeDb(db);
  res.json({ committeeTierLabels: db.committeeTierLabels });
});

// Photo framing inside the round committee photo: horizontal/vertical focus
// (0-100; the default of 25 vertically keeps heads in portrait photos in view) and zoom (100-300 %). Out-of-range input is clamped.
function committeePhotoFrame(body, prev) {
  const num = (v, lo, hi, d) => { if (v === undefined || v === null || v === "") return d; const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
  const p = prev || {};
  return {
    photoX: num(body.photoX, 0, 100, p.photoX === undefined ? 50 : p.photoX),
    photoY: num(body.photoY, 0, 100, p.photoY === undefined ? 25 : p.photoY),
    photoZoom: num(body.photoZoom, 100, 300, p.photoZoom === undefined ? 100 : p.photoZoom),
    // true = show the whole picture inside the circle (no cropping)
    photoFit: body.photoFit === undefined || body.photoFit === "" ? !!p.photoFit : body.photoFit === true || body.photoFit === "true" || body.photoFit === "1",
  };
}
app.post("/api/admin/committee", requireStaffRole("admin"), uploadEventPhoto.single("photo"), (req, res) => {
  const db = req.db;
  const nameEn = (req.body.nameEn || "").trim();
  const nameAr = (req.body.nameAr || "").trim();
  const titleEn = (req.body.titleEn || "").trim();
  const titleAr = (req.body.titleAr || "").trim();
  const tier = req.body.tier;
  if (!nameEn && !nameAr) return res.status(400).json({ error: "A name (English or Arabic) is required" });
  if (!COMMITTEE_TIERS.includes(tier)) return res.status(400).json({ error: "A valid committee tier is required" });
  // New member goes to the end of their tier's list, same as the landing
  // page gallery/sponsors pattern - reorder afterward via the move endpoint.
  const maxOrder = db.committee.filter((m) => m.tier === tier).reduce((max, m) => Math.max(max, m.order), -1);
  const member = {
    id: db.nextIds.committeeMember++,
    nameEn,
    nameAr,
    titleEn,
    titleAr,
    tier,
    order: maxOrder + 1,
    photo: req.file ? `/uploads/events/${req.file.filename}` : "",
    ...committeePhotoFrame(req.body),
    createdAt: new Date().toISOString(),
  };
  db.committee.push(member);
  writeDb(db);
  res.status(201).json(member);
});

app.put("/api/admin/committee/:id", requireStaffRole("admin"), uploadEventPhoto.single("photo"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const member = db.committee.find((m) => m.id === id);
  if (!member) return res.status(404).json({ error: "No such committee member" });
  const nameEn = (req.body.nameEn || "").trim();
  const nameAr = (req.body.nameAr || "").trim();
  if (!nameEn && !nameAr) return res.status(400).json({ error: "A name (English or Arabic) is required" });
  const tier = req.body.tier;
  if (!COMMITTEE_TIERS.includes(tier)) return res.status(400).json({ error: "A valid committee tier is required" });
  // Moving to a different tier goes to the end of the new tier's list,
  // same placement rule as a brand-new member - its old position in the
  // previous tier is meaningless once it's no longer in that list.
  const order =
    tier === member.tier
      ? member.order
      : db.committee.filter((m) => m.tier === tier && m.id !== id).reduce((max, m) => Math.max(max, m.order), -1) + 1;
  const oldPhotoPath = member.photo ? path.join(EVENT_UPLOADS_DIR, path.basename(member.photo)) : null;
  member.nameEn = nameEn;
  member.nameAr = nameAr;
  member.titleEn = (req.body.titleEn || "").trim();
  member.titleAr = (req.body.titleAr || "").trim();
  member.tier = tier;
  member.order = order;
  Object.assign(member, committeePhotoFrame(req.body, member));
  if (req.file) {
    member.photo = `/uploads/events/${req.file.filename}`;
    if (oldPhotoPath) fs.unlink(oldPhotoPath, () => {});
  } else if (req.body.removePhoto === "true") {
    member.photo = "";
    if (oldPhotoPath) fs.unlink(oldPhotoPath, () => {});
  }
  writeDb(db);
  res.json(member);
});

app.delete("/api/admin/committee/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const member = db.committee.find((m) => m.id === id);
  if (!member) return res.status(404).json({ error: "No such committee member" });
  if (member.photo) fs.unlink(path.join(EVENT_UPLOADS_DIR, path.basename(member.photo)), () => {});
  db.committee = db.committee.filter((m) => m.id !== id);
  writeDb(db);
  res.json({ ok: true });
});

// Swaps this member's order with their immediate neighbor within the same
// tier - same "move up/down" contract as the landing sections reorder,
// just per-tier instead of one global list.
app.put("/api/admin/committee/:id/move", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const member = db.committee.find((m) => m.id === id);
  if (!member) return res.status(404).json({ error: "No such committee member" });
  const direction = req.body.direction;
  if (direction !== "up" && direction !== "down") return res.status(400).json({ error: "direction must be 'up' or 'down'" });
  const tierMembers = db.committee.filter((m) => m.tier === member.tier).sort((a, b) => a.order - b.order);
  const idx = tierMembers.findIndex((m) => m.id === id);
  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= tierMembers.length) return res.json(member); // already at the edge - no-op
  const other = tierMembers[swapIdx];
  const tmp = member.order;
  member.order = other.order;
  other.order = tmp;
  writeDb(db);
  res.json({ ok: true });
});

// -------------------------------------------------------------------------
// VIDEOS PAGE: how-to and information videos anyone can watch without an
// account. Each video has a visibility - "public" (everyone), "members" (a
// logged-in member or staff), "staff" (staff only) or "hidden" (a draft only
// admins see). Uploaded files live in data/uploads/videos (inside the
// backed-up uploads folder) and are NOT reachable by URL directly: they are
// streamed through /api/videos/:id/file, which checks the visibility and
// supports Range requests so phones can seek. The clips that ship with the
// site (public/videos/...) keep their static path and are always public.
// -------------------------------------------------------------------------
const VIDEO_UPLOADS_DIR = path.join(__dirname, "data", "uploads", "videos");
fs.mkdirSync(VIDEO_UPLOADS_DIR, { recursive: true });
const VIDEO_CATEGORIES = ["start", "security", "activities", "committee", "other"];
const VIDEO_VISIBILITIES = ["public", "members", "staff", "hidden"];
const uploadVideoMedia = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, file.fieldname === "video" ? VIDEO_UPLOADS_DIR : EVENT_UPLOADS_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || "").toLowerCase();
      if (file.fieldname === "video") {
        const safeExt = [".mp4", ".webm", ".mov", ".m4v"].includes(ext) ? ext : ".mp4";
        return cb(null, `video-${Date.now()}-${crypto.randomBytes(8).toString("hex")}${safeExt}`);
      }
      const safeExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg";
      cb(null, `vposter-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
    },
  }),
  limits: { fileSize: 60 * 1024 * 1024, files: 2 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === "video") {
      if (!/^video\//.test(file.mimetype)) return cb(new Error("Only video files (MP4, WebM, or MOV) are allowed"));
      return cb(null, true);
    }
    if (!/^image\//.test(file.mimetype)) return cb(new Error("Only image files are allowed"));
    cb(null, true);
  },
});
function videoIsUploaded(v) { return !!v.file && !v.file.startsWith("/"); }
function videoViewerLevel(req) {
  const session = getSession(req);
  if (!session) return 0;
  if (session.type === "staff") return 3;
  if (session.type === "member") return 2;
  return 0;
}
const VIDEO_NEED = { public: 0, members: 2, staff: 3, hidden: 99 };
function videoCanWatch(v, level) { return level >= (VIDEO_NEED[v.visibility] ?? 99); }
function videoPublicShape(v) {
  return {
    id: v.id, titleEn: v.titleEn, titleAr: v.titleAr, descEn: v.descEn, descAr: v.descAr, category: v.category, visibility: v.visibility,
    order: v.order, sizeBytes: v.sizeBytes || 0, createdAt: v.createdAt, updatedAt: v.updatedAt || "",
    videoDate: v.videoDate || (v.createdAt ? String(v.createdAt).slice(0, 10) : ""),
    url: videoIsUploaded(v) ? `/api/videos/${v.id}/file` : v.file,
    poster: v.poster || "",
  };
}
function removeVideoFiles(v, { file = true, poster = true } = {}) {
  if (file && videoIsUploaded(v)) fs.unlink(path.join(VIDEO_UPLOADS_DIR, path.basename(v.file)), () => {});
  if (poster && v.poster && v.poster.startsWith("/uploads/events/")) fs.unlink(path.join(EVENT_UPLOADS_DIR, path.basename(v.poster)), () => {});
}
function cleanUploadedVideoFiles(req) {
  const f = req.files || {};
  for (const x of (f.video || [])) fs.unlink(x.path, () => {});
  for (const x of (f.poster || [])) fs.unlink(x.path, () => {});
}

app.get("/api/videos", (req, res) => {
  const db = readDb();
  const level = videoViewerLevel(req);
  res.json(db.videos.filter((v) => videoCanWatch(v, level)).sort((a, b) => a.order - b.order).map(videoPublicShape));
});

app.get("/api/videos/:id/file", (req, res) => {
  const db = readDb();
  const v = db.videos.find((x) => x.id === Number(req.params.id));
  if (!v || !videoIsUploaded(v)) return res.status(404).json({ error: "No such video" });
  if (!videoCanWatch(v, videoViewerLevel(req))) return res.status(videoViewerLevel(req) ? 403 : 401).json({ error: "Please log in to watch this video" });
  const full = path.join(VIDEO_UPLOADS_DIR, path.basename(v.file));
  if (!fs.existsSync(full)) return res.status(404).json({ error: "The video file is missing" });
  // sendFile answers Range requests (needed for seeking and for Safari) and sets ETag/Last-Modified.
  res.setHeader("Cache-Control", v.visibility === "public" ? "public, max-age=3600" : "private, no-cache");
  res.sendFile(full);
});

app.get("/api/admin/videos", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  res.json(db.videos.slice().sort((a, b) => a.order - b.order).map(videoPublicShape));
});

function readVideoFields(body, existing) {
  const titleEn = (body.titleEn || "").trim();
  const titleAr = (body.titleAr || "").trim();
  if (!titleEn && !titleAr) return { error: "A title (English or Arabic) is required" };
  const category = body.category || (existing && existing.category) || "other";
  if (!VIDEO_CATEGORIES.includes(category)) return { error: "A valid category is required" };
  const visibility = body.visibility || (existing && existing.visibility) || "public";
  if (!VIDEO_VISIBILITIES.includes(visibility)) return { error: "A valid visibility is required" };
  // Date the video is about / was made (YYYY-MM-DD, shown to staff). Empty keeps
  // the old value, or falls back to the day it was added.
  let videoDate = existing && existing.videoDate ? existing.videoDate : "";
  if (body.videoDate !== undefined && body.videoDate !== "") {
    const d = String(body.videoDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + "T00:00:00Z")) || new Date(d + "T00:00:00Z").toISOString().slice(0, 10) !== d) return { error: "The video date must be a real date (YYYY-MM-DD)" };
    videoDate = d;
  }
  return { titleEn, titleAr, descEn: (body.descEn || "").trim().slice(0, 600), descAr: (body.descAr || "").trim().slice(0, 600), category, visibility, videoDate };
}

app.post("/api/admin/videos", requireStaffRole("admin"), uploadVideoMedia.fields([{ name: "video", maxCount: 1 }, { name: "poster", maxCount: 1 }]), (req, res) => {
  const db = req.db;
  const fields = readVideoFields(req.body || {}, null);
  const vf = req.files && req.files.video && req.files.video[0];
  if (fields.error || !vf) {
    cleanUploadedVideoFiles(req);
    return res.status(400).json({ error: fields.error || "A video file is required" });
  }
  const pf = req.files.poster && req.files.poster[0];
  const maxOrder = db.videos.reduce((m, v) => Math.max(m, v.order), -1);
  const video = {
    id: db.nextIds.video++, ...fields, file: vf.filename, poster: pf ? `/uploads/events/${pf.filename}` : "", order: maxOrder + 1,
    sizeBytes: vf.size, createdAt: new Date().toISOString(),
  };
  db.videos.push(video);
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "video_added", details: video.titleEn || video.titleAr });
  writeDb(db);
  res.status(201).json(videoPublicShape(video));
});

app.put("/api/admin/videos/:id", requireStaffRole("admin"), uploadVideoMedia.fields([{ name: "video", maxCount: 1 }, { name: "poster", maxCount: 1 }]), (req, res) => {
  const db = req.db;
  const v = db.videos.find((x) => x.id === Number(req.params.id));
  if (!v) { cleanUploadedVideoFiles(req); return res.status(404).json({ error: "No such video" }); }
  const fields = readVideoFields(req.body || {}, v);
  if (fields.error) { cleanUploadedVideoFiles(req); return res.status(400).json({ error: fields.error }); }
  const vf = req.files && req.files.video && req.files.video[0];
  const pf = req.files && req.files.poster && req.files.poster[0];
  Object.assign(v, fields);
  v.updatedAt = new Date().toISOString();
  if (vf) { removeVideoFiles(v, { poster: false }); v.file = vf.filename; v.sizeBytes = vf.size; }
  if (pf) { removeVideoFiles(v, { file: false }); v.poster = `/uploads/events/${pf.filename}`; }
  else if (req.body.removePoster === "true") { removeVideoFiles(v, { file: false }); v.poster = ""; }
  writeDb(db);
  res.json(videoPublicShape(v));
});

app.delete("/api/admin/videos/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const v = db.videos.find((x) => x.id === Number(req.params.id));
  if (!v) return res.status(404).json({ error: "No such video" });
  removeVideoFiles(v);
  db.videos = db.videos.filter((x) => x.id !== v.id);
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "video_deleted", details: v.titleEn || v.titleAr });
  writeDb(db);
  res.json({ ok: true });
});

// One-click show / hide from the admin list. Hiding remembers who could watch it, so showing restores that.
app.put("/api/admin/videos/:id/hidden", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const v = db.videos.find((x) => x.id === Number(req.params.id));
  if (!v) return res.status(404).json({ error: "No such video" });
  if (typeof req.body.hidden !== "boolean") return res.status(400).json({ error: "hidden must be true or false" });
  if (req.body.hidden && v.visibility !== "hidden") { v.shownAs = v.visibility; v.visibility = "hidden"; }
  else if (!req.body.hidden && v.visibility === "hidden") { v.visibility = VIDEO_VISIBILITIES.includes(v.shownAs) && v.shownAs !== "hidden" ? v.shownAs : "public"; delete v.shownAs; }
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: req.body.hidden ? "video_hidden" : "video_shown", details: v.titleEn || v.titleAr });
  writeDb(db);
  res.json(videoPublicShape(v));
});

app.put("/api/admin/videos/:id/move", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const v = db.videos.find((x) => x.id === Number(req.params.id));
  if (!v) return res.status(404).json({ error: "No such video" });
  const direction = req.body.direction;
  if (direction !== "up" && direction !== "down") return res.status(400).json({ error: "direction must be 'up' or 'down'" });
  const list = db.videos.slice().sort((a, b) => a.order - b.order);
  const idx = list.findIndex((x) => x.id === v.id);
  const other = list[direction === "up" ? idx - 1 : idx + 1];
  if (!other) return res.json({ ok: true });
  const tmp = v.order; v.order = other.order; other.order = tmp;
  writeDb(db);
  res.json({ ok: true });
});

// A no-privacy-risk "the community is alive" strip for the landing page:
// member/event counts plus a top-earners leaderboard (name + balance only -
// nothing else about a member is exposed here).
app.get("/api/community-stats", (req, res) => {
  const db = readDb();
  const totalMembers = Object.keys(db.members).length;
  const eventsHeld = db.events.filter((e) => eventEndDate(e) < todayStr()).length;
  const topEarners = Object.keys(db.members)
    .map((membershipNumber) => {
      const snap = balanceSnapshot(db, membershipNumber);
      return { name: publicDisplayName(db, membershipNumber), balance: snap ? snap.balance : 0 };
    })
    .filter((m) => m.balance > 0)
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 5);
  res.json({ totalMembers, eventsHeld, topEarners });
});

// -------------------------------------------------------------------------
// MY JOURNEY (private, per member) + CHAMPIONS (public)
// -------------------------------------------------------------------------
// Everything is computed from the registrations, check-ins and tournament
// results on every request (see journey.js) - nothing extra is stored except
// the member's own "show me on the Champions page" switch.
const Journey = require("./journey");
function journeyDeps() {
  return { registrationPoints, tournamentEntrants, tournamentIsGenerated, publicDisplayName, eventEndDate, todayStr };
}
app.get("/api/me/journey", requireMember, (req, res) => {
  const out = Journey.journeyFor(req.db, req.member, journeyDeps());
  out.attendance = NoShow.attendanceFor(req.db, req.member, noShowDeps());
  out.ratings = Rating.ratingsForMember(req.db, req.member, journeyDeps());
  res.json(out);
});
app.post("/api/me/champions-visibility", requireMember, (req, res) => {
  const db = req.db;
  db.members[req.member.membershipNumber].hideFromChampions = req.body.hidden === true;
  writeDb(db);
  res.json({ hideFromChampions: db.members[req.member.membershipNumber].hideFromChampions });
});
app.get("/api/champions", (req, res) => {
  res.json(Journey.championsFor(readDb(), journeyDeps()));
});

// -------------------------------------------------------------------------
// ATTENDANCE RULES (no-shows) - member side. Engine: noshow.js
// -------------------------------------------------------------------------
app.get("/api/me/attendance", requireMember, (req, res) => {
  res.json(NoShow.attendanceFor(req.db, req.member, noShowDeps()));
});
// The mandatory "I accept the attendance rules" window shown at sign-in whenever the rules are on and the member's
// accepted version is behind the current one (the version goes up every time the committee changes a number).
app.post("/api/me/accept-attendance-rules", requireMember, (req, res) => {
  const db = req.db;
  const S = NoShow.settingsOf(db);
  const m = db.members[req.member.membershipNumber];
  m.noShowRulesAcceptedVersion = S.version;
  m.noShowRulesAcceptedAt = new Date().toISOString();
  writeDb(db);
  res.json({ member: publicMember(m) });
});
// -------------------------------------------------------------------------
// ATTENDANCE RULES - admin side: settings, the list of no-shows, waive / restore with a written reason
// -------------------------------------------------------------------------
// Admin only. Waiving a penalty cancels the absence (points come back, the block lifts); restoring puts it back.
// Both need a detailed written reason (NoShow.MIN_REASON characters at least) and are appended to
// db.noShowLog, which nothing deletes.
function noShowLogLine(db, req, line) {
  db.noShowLog = db.noShowLog || [];
  const last = db.noShowLog[db.noShowLog.length - 1];
  const entry = Object.assign({ id: (last ? last.id : 0) + 1, at: new Date().toISOString(), by: req.staff.username, byName: req.staff.name }, line);
  db.noShowLog.push(entry);
  return entry;
}
function noShowReason(req, res) {
  const reason = String(req.body.reason || "").trim();
  if (reason.length < NoShow.MIN_REASON) {
    res.status(400).json({ code: "reason_too_short", error: `Please write the reason in detail - at least ${NoShow.MIN_REASON} characters (what happened, who told you, what proof you saw).` });
    return null;
  }
  return reason.slice(0, 1000);
}
app.get("/api/admin/no-shows", requireStaffRole("admin"), (req, res) => {
  res.json(NoShow.adminOverview(req.db, noShowDeps()));
});
app.put("/api/admin/no-show-settings", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const old = NoShow.settingsOf(db);
  let clean;
  try { clean = NoShow.cleanSettings(req.body, old); } catch (e) { return res.status(400).json({ error: e.message }); }
  db.settings.noShow = clean;
  noShowLogLine(db, req, { action: "settings", reason: String(req.body.reason || "").trim().slice(0, 1000), details: `enabled=${clean.enabled} start=${clean.startDate || "-"} deduct=${clean.deduct1}/${clean.deductNext} cap=${clean.pendingCap} blocks=${clean.block2}/${clean.block3} version=${clean.version}` });
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "noshow.settings", details: `Attendance rules ${clean.enabled ? "ON from " + clean.startDate : "OFF"} (version ${clean.version})` });
  writeDb(db);
  NoShow.invalidate(db);
  res.json(NoShow.adminOverview(db, noShowDeps()));
});
function applyWaiver(db, req, reg, action, reason) {
  const ev = db.events.find((e) => e.id === reg.eventId);
  noShowLogLine(db, req, { action, regId: reg.id, membershipNumber: reg.membershipNumber, eventId: reg.eventId, reason });
  const m = db.members[reg.membershipNumber];
  logActivity(db, {
    actorType: "staff", actorId: req.staff.username, actorName: req.staff.name,
    action: action === "waive" ? "noshow.waived" : "noshow.restored",
    details: `${m ? m.name : reg.membershipNumber} - ${ev ? ev.nameEn : "event"}${reg.dependentName ? ` (for ${reg.dependentName})` : ""}: ${reason}`,
  });
}
app.post("/api/admin/no-shows/member/:mn/:action", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const action = req.params.action;
  if (action !== "waive" && action !== "restore") return res.status(404).json({ error: "Unknown action" });
  const mn = req.params.mn;
  if (!db.members[mn]) return res.status(404).json({ error: "No such member" });
  const reason = noShowReason(req, res);
  if (!reason) return;
  const h = NoShow.historyOf(db, mn, noShowDeps());
  const targets = h.misses.filter((m) => (action === "waive" ? !m.waived : m.waived));
  if (!targets.length) return res.status(409).json({ error: action === "waive" ? "This member has no penalties to waive" : "This member has no waived penalties to restore" });
  for (const m of targets) applyWaiver(db, req, db.registrations.find((r) => r.id === m.regId), action, reason);
  writeDb(db);
  NoShow.invalidate(db);
  res.json({ ok: true, changed: targets.length, overview: NoShow.adminOverview(db, noShowDeps()) });
});
app.post("/api/admin/no-shows/:regId/:action", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const action = req.params.action;
  if (action !== "waive" && action !== "restore") return res.status(404).json({ error: "Unknown action" });
  const reason = noShowReason(req, res);
  if (!reason) return;
  const reg = db.registrations.find((r) => r.id === Number(req.params.regId));
  if (!reg) return res.status(404).json({ error: "No such registration" });
  const miss = NoShow.historyOf(db, reg.membershipNumber, noShowDeps()).misses.find((m) => m.regId === reg.id);
  if (!miss) return res.status(404).json({ error: "This registration is not a recorded no-show" });
  if (action === "waive" && miss.waived) return res.status(409).json({ error: "This penalty is already waived" });
  if (action === "restore" && !miss.waived) return res.status(409).json({ error: "This penalty is not waived" });
  applyWaiver(db, req, reg, action, reason);
  writeDb(db);
  NoShow.invalidate(db);
  res.json({ ok: true, overview: NoShow.adminOverview(db, noShowDeps()) });
});

// "I will attend" - the member's own confirmation of a seat. (Cancelling is the normal cancel, with its cut-off.)
app.post("/api/me/registrations/:id/confirm-attendance", requireMember, (req, res) => {
  const db = req.db;
  const reg = db.registrations.find((r) => r.id === Number(req.params.id));
  if (!reg || reg.membershipNumber !== req.member.membershipNumber) return res.status(404).json({ error: "No such registration" });
  if (reg.waitlisted) return res.status(400).json({ error: "You are on the waiting list for this event - there is nothing to confirm yet" });
  if (reg.checkedIn) return res.status(409).json({ error: "You are already checked in" });
  const ev = db.events.find((e) => e.id === reg.eventId);
  if (!ev || eventEndDate(ev) < todayStr()) return res.status(400).json({ error: "This event is over" });
  const status = req.body.status === "none" ? "none" : "yes";
  if (status === "yes") {
    reg.attendanceConfirm = "yes";
    reg.attendanceConfirmAt = new Date().toISOString();
    reg.attendanceConfirmBy = "member";
  } else {
    delete reg.attendanceConfirm; delete reg.attendanceConfirmAt; delete reg.attendanceConfirmBy;
  }
  writeDb(db);
  res.json({ ok: true, attendanceConfirm: reg.attendanceConfirm || null });
});

// -------------------------------------------------------------------------
// TERMS & CONDITIONS
// -------------------------------------------------------------------------
// Bilingual text a member must accept - at sign-up, and again whenever the
// committee changes it (this endpoint always bumps `version`, so every
// existing member's own termsAcceptedVersion falls behind and the frontend's
// blocking re-accept gate shows the next time they sign in - see
// applyMaybeShowTermsGate() in app.js). Read side is folded into
// GET /api/settings, same pattern as landing-page content below.
app.put("/api/admin/terms", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const { textEn, textAr } = req.body;
  if (!textEn || !textEn.trim() || !textAr || !textAr.trim()) {
    return res.status(400).json({ error: "Both the English and Arabic terms text are required" });
  }
  db.termsAndConditions = {
    textEn: textEn.trim(),
    textAr: textAr.trim(),
    version: db.termsAndConditions.version + 1,
    updatedAt: new Date().toISOString(),
  };
  writeDb(db);
  res.json({ termsAndConditions: db.termsAndConditions });
});

// -------------------------------------------------------------------------
// LANDING PAGE CUSTOMIZATION
// -------------------------------------------------------------------------
// Hero banner text, About block, sponsors/partners, photo gallery, and the
// order/visibility of every section on the Events landing page. Read side
// is folded into GET /api/settings (see below) since the public landing
// page already fetches that once at load; these are just the admin write
// endpoints. All reuse uploadEventPhoto for photos/logos, same as news and
// spotlights above - except the hero banner, which also optionally takes a
// background video (see uploadHeroMedia above).
app.put(
  "/api/admin/landing/hero",
  requireStaffRole("admin"),
  uploadHeroMedia.fields([
    { name: "photo", maxCount: 1 },
    { name: "video", maxCount: 1 },
  ]),
  (req, res) => {
    const db = req.db;
    const { headlineEn, headlineAr, taglineEn, taglineAr, removePhoto, removeVideo } = req.body;
    if (!headlineEn || !headlineEn.trim()) return res.status(400).json({ error: "An English headline is required" });
    const newPhotoFile = req.files && req.files.photo && req.files.photo[0];
    const newVideoFile = req.files && req.files.video && req.files.video[0];
    const oldVideo = db.landingPage.hero.video;
    // A video is a much bigger file than any photo this app handles, and
    // the persistent volume is capped at 500MB total - unlike small photo
    // replacements elsewhere in this file, delete the previous one on disk
    // whenever it's being replaced or explicitly removed, so re-uploads
    // (an admin trying a few different clips) don't silently pile up.
    if (oldVideo && (newVideoFile || removeVideo === "true")) {
      fs.unlink(path.join(HERO_VIDEO_UPLOADS_DIR, path.basename(oldVideo)), () => {});
    }
    db.landingPage.hero = {
      headlineEn: headlineEn.trim(),
      headlineAr: (headlineAr || "").trim(),
      taglineEn: (taglineEn || "").trim(),
      taglineAr: (taglineAr || "").trim(),
      photo: newPhotoFile ? `/uploads/events/${newPhotoFile.filename}` : removePhoto === "true" ? "" : db.landingPage.hero.photo,
      video: newVideoFile ? `/uploads/hero/${newVideoFile.filename}` : removeVideo === "true" ? "" : db.landingPage.hero.video,
    };
    writeDb(db);
    res.json({ hero: db.landingPage.hero });
  }
);

app.put("/api/admin/landing/about", requireStaffRole("admin"), uploadEventPhoto.single("photo"), (req, res) => {
  const db = req.db;
  const { titleEn, titleAr, bodyEn, bodyAr, removePhoto } = req.body;
  db.landingPage.about = {
    titleEn: (titleEn || "").trim() || db.landingPage.about.titleEn,
    titleAr: (titleAr || "").trim(),
    bodyEn: (bodyEn || "").trim(),
    bodyAr: (bodyAr || "").trim(),
    photo: req.file ? `/uploads/events/${req.file.filename}` : removePhoto === "true" ? "" : db.landingPage.about.photo,
  };
  writeDb(db);
  res.json({ about: db.landingPage.about });
});

app.put("/api/admin/landing/whatsapp", requireStaffRole("admin"), uploadEventPhoto.single("qrImage"), (req, res) => {
  const db = req.db;
  const { titleEn, titleAr, bodyEn, bodyAr, link, removeQrImage, committeePhone } = req.body;
  const oldQrImage = db.landingPage.whatsapp.qrImage;
  // Committee WhatsApp number: optional; digits with an optional leading "+"
  // (spaces, dashes and brackets are stripped). Omitted = keep what is saved.
  let phone = db.landingPage.whatsapp.committeePhone || "";
  if (committeePhone !== undefined) {
    const cleaned = String(committeePhone).trim().replace(/[\s\-().]/g, "");
    if (cleaned && !/^\+?\d{8,15}$/.test(cleaned)) {
      return res.status(400).json({ error: "Enter the committee WhatsApp number using digits only, 8 to 15 digits (for example 01012345678 or +201012345678)." });
    }
    phone = cleaned;
  }
  db.landingPage.whatsapp = {
    committeePhone: phone,
    titleEn: (titleEn || "").trim() || db.landingPage.whatsapp.titleEn,
    titleAr: (titleAr || "").trim(),
    bodyEn: (bodyEn || "").trim(),
    bodyAr: (bodyAr || "").trim(),
    link: (link || "").trim(),
    linkSeeded: true, // an admin has saved this block: never re-seed the default invite link over their choice
    qrImage: req.file
      ? `/uploads/events/${req.file.filename}`
      : removeQrImage === "true"
      ? ""
      : db.landingPage.whatsapp.qrImage,
  };
  // QR images get replaced (a new export from WhatsApp) more than most other
  // landing-page photos - clean up the old file on disk when that happens so
  // re-uploads don't quietly pile up on the persistent volume.
  if (oldQrImage && oldQrImage !== db.landingPage.whatsapp.qrImage) {
    fs.unlink(path.join(EVENT_UPLOADS_DIR, path.basename(oldQrImage)), () => {});
  }
  writeDb(db);
  res.json({ whatsapp: db.landingPage.whatsapp });
});

app.put("/api/admin/landing/contact", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const { titleEn, titleAr, bodyEn, bodyAr } = req.body;
  db.landingPage.contact = {
    titleEn: (titleEn || "").trim() || db.landingPage.contact.titleEn,
    titleAr: (titleAr || "").trim(),
    bodyEn: (bodyEn || "").trim(),
    bodyAr: (bodyAr || "").trim(),
  };
  writeDb(db);
  res.json({ contact: db.landingPage.contact });
});

app.post("/api/admin/landing/gallery", requireStaffRole("admin"), uploadEventPhoto.single("photo"), (req, res) => {
  const db = req.db;
  if (!req.file) return res.status(400).json({ error: "A photo is required" });
  const item = {
    id: db.nextIds.galleryPhoto++,
    photo: `/uploads/events/${req.file.filename}`,
    captionEn: (req.body.captionEn || "").trim(),
    captionAr: (req.body.captionAr || "").trim(),
    createdAt: new Date().toISOString(),
  };
  db.landingPage.gallery.push(item);
  writeDb(db);
  res.status(201).json(item);
});

app.delete("/api/admin/landing/gallery/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const before = db.landingPage.gallery.length;
  db.landingPage.gallery = db.landingPage.gallery.filter((g) => g.id !== id);
  if (db.landingPage.gallery.length === before) return res.status(404).json({ error: "No such gallery photo" });
  writeDb(db);
  res.json({ ok: true });
});

app.post("/api/admin/landing/sponsors", requireStaffRole("admin"), uploadEventPhoto.single("logo"), (req, res) => {
  const db = req.db;
  const name = (req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Sponsor name is required" });
  const sponsor = {
    id: db.nextIds.sponsor++,
    name,
    url: (req.body.url || "").trim(),
    logo: req.file ? `/uploads/events/${req.file.filename}` : "",
    createdAt: new Date().toISOString(),
  };
  db.landingPage.sponsors.push(sponsor);
  writeDb(db);
  res.status(201).json(sponsor);
});

app.delete("/api/admin/landing/sponsors/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const before = db.landingPage.sponsors.length;
  db.landingPage.sponsors = db.landingPage.sponsors.filter((s) => s.id !== id);
  if (db.landingPage.sponsors.length === before) return res.status(404).json({ error: "No such sponsor" });
  writeDb(db);
  res.json({ ok: true });
});

// Replaces the whole section order/visibility list in one call - simplest
// contract for a reorder-by-arrows admin UI that always has the full list
// in hand anyway. "events" is forced back to enabled regardless of what's
// posted: turning off the actual event listing would make the site
// pointless, so that's not a mistake this endpoint will let happen.
app.put("/api/admin/landing/sections", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const sections = req.body.sections;
  const keys = Array.isArray(sections) ? sections.map((s) => s && s.key) : [];
  const keySet = new Set(keys);
  const valid =
    Array.isArray(sections) &&
    sections.length === LANDING_SECTION_KEYS.length &&
    keySet.size === LANDING_SECTION_KEYS.length &&
    LANDING_SECTION_KEYS.every((k) => keySet.has(k));
  if (!valid) return res.status(400).json({ error: "sections must include every landing page section exactly once" });
  db.landingPage.sections = sections.map((s) => ({ key: s.key, enabled: !!s.enabled }));
  writeDb(db);
  res.json({ sections: db.landingPage.sections });
});

// -------------------------------------------------------------------------
// LADDER
// -------------------------------------------------------------------------
app.get("/api/ladder", (req, res) => {
  const db = readDb();
  res.json({ ladder: db.ladder, rules: db.rules });
});

// Admin-only: edit the point values (participation, early bonus, position
// bonus per finishing place). Points are computed live from these values
// whenever a balance is calculated - nothing is frozen at the moment a
// member earns them - so a change here immediately re-values every past
// registration too, not just future ones. The frontend warns about this
// before saving.
app.put("/api/rules", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const { participation, earlyBonus, positionBonus } = req.body;

  const errors = [];
  const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
  if (!isNonNegInt(participation)) errors.push("participation must be a non-negative whole number");
  if (!isNonNegInt(earlyBonus)) errors.push("earlyBonus must be a non-negative whole number");
  const cleanPositionBonus = {};
  if (typeof positionBonus !== "object" || positionBonus === null) {
    errors.push("positionBonus must be an object keyed 1-6");
  } else {
    for (const place of ["1", "2", "3", "4", "5", "6"]) {
      const v = Number(positionBonus[place]);
      if (!isNonNegInt(v)) {
        errors.push(`positionBonus[${place}] must be a non-negative whole number`);
      } else {
        cleanPositionBonus[place] = v;
      }
    }
  }
  if (errors.length) return res.status(400).json({ error: errors.join("; ") });

  db.rules = { participation, earlyBonus, positionBonus: cleanPositionBonus };
  writeDb(db);
  res.json({ rules: db.rules });
});

// Admin-only: edit one tier of the redemption ladder (points required and
// all reward/approver text). Tiers are fixed at 7 (matching the source
// document's ladder) - this edits an existing tier, it doesn't add/remove one.
app.put("/api/ladder/:tier", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const tierNum = Number(req.params.tier);
  const tier = db.ladder.find((t) => t.tier === tierNum);
  if (!tier) return res.status(404).json({ error: "No such ladder tier" });

  const { pointsRequired, rewardEn, rewardAr, descEn, descAr, approverEn, approverAr } = req.body;
  if (!Number.isInteger(pointsRequired) || pointsRequired <= 0) {
    return res.status(400).json({ error: "pointsRequired must be a positive whole number" });
  }
  if (!rewardEn || !approverEn) {
    return res.status(400).json({ error: "rewardEn and approverEn are required" });
  }

  Object.assign(tier, {
    pointsRequired,
    rewardEn,
    rewardAr: rewardAr || "",
    descEn: descEn || "",
    descAr: descAr || "",
    approverEn,
    approverAr: approverAr || "",
  });
  writeDb(db);
  res.json({ tier });
});

// -------------------------------------------------------------------------
// MY ACCOUNT (member-only, tied to the logged-in session)
// -------------------------------------------------------------------------
app.get("/api/me/balance", requireMember, (req, res) => {
  res.json(balanceSnapshot(req.db, req.member.membershipNumber));
});

app.patch("/api/me/profile", requireMember, (req, res) => {
  const db = req.db;
  const { name, familyGroup, phone, ageGroup } = req.body;
  const member = db.members[req.member.membershipNumber];
  if (name) member.name = name;
  if (familyGroup !== undefined) member.familyGroup = familyGroup;
  if (phone !== undefined) {
    // The mobile number is mandatory at sign-up, so it can be changed but not blanked.
    const newPhone = String(phone || "").trim().slice(0, 30);
    if (!newPhone) return res.status(400).json({ error: "Please enter your mobile phone number" });
    if (newPhone !== (member.phone || "")) {
      logActivity(db, { actorType: "member", actorId: member.membershipNumber, actorName: member.name, action: "member_phone_changed", details: `${member.phone || "-"} -> ${newPhone}` });
    }
    member.phone = newPhone;
  }
  if (req.body.gender !== undefined) {
    const g = sanitizeGender(req.body.gender);
    if (!g) return res.status(400).json({ error: "Please select male or female" });
    member.gender = g;
  }
  if (req.body.birthDate !== undefined) {
    // Date of birth can be corrected but never cleared or set to nonsense;
    // the age group is recalculated from it.
    const bd = AgeUtils.parseBirthDate(req.body.birthDate);
    if (!bd) return res.status(400).json({ error: "Please enter a valid date of birth" });
    member.birthDate = bd;
    member.birthConfirmedAt = new Date().toISOString();
    member.ageGroup = AgeUtils.ageInfo(member).ageGroup;
  } else if (ageGroup !== undefined && member.birthDate) {
    // With a date of birth on file the group is calculated - ignore a manual pick.
  } else if (ageGroup !== undefined) {
    // Age group is mandatory - it can be changed to another valid value but
    // never cleared or set to something unknown.
    const ag = sanitizeAgeGroup(ageGroup);
    if (!ag) return res.status(400).json({ error: "Please select a valid age group" });
    member.ageGroup = ag;
  }
  writeDb(db);
  res.json({ member: publicMember(member) });
});

// First-login confirmation of the date of birth: the member checks the date
// on file (typed by them, or loaded by the committee from the club's records)
// and confirms or corrects it. Until then the app keeps asking.
app.post("/api/me/birth-date/confirm", requireMember, (req, res) => {
  const db = req.db;
  const member = db.members[req.member.membershipNumber];
  const bd = AgeUtils.parseBirthDate(req.body && req.body.birthDate);
  if (!bd) return res.status(400).json({ error: "Please enter a valid date of birth" });
  const before = member.birthDate || "";
  member.birthDate = bd;
  member.ageGroup = AgeUtils.ageInfo(member).ageGroup;
  member.birthConfirmedAt = new Date().toISOString();
  logActivity(db, {
    actorType: "member",
    actorId: member.membershipNumber,
    actorName: member.name,
    action: before && before !== bd ? "member_birthdate_changed" : "member_birthdate_confirmed",
    details: before && before !== bd ? `${before} -> ${bd}` : bd,
  });
  writeDb(db);
  res.json({ member: publicMember(member) });
});

// Member-side half of "admin edited my details / issued new login": the member
// reviews the details the committee changed, confirms them and replaces the
// temporary password with one only they know. Until then the app keeps asking
// (non-dismissible gate - see applyMaybeShowDetailsConfirmGate in app.js).
app.post("/api/me/details/confirm", requireMember, async (req, res) => {
  const num = req.member.membershipNumber;
  const { oldPassword, newPassword } = req.body || {};
  if (!req.db.members[num] || !req.db.members[num].detailsConfirmPending) {
    return res.status(409).json({ error: "There is nothing to confirm" });
  }
  if (req.body.confirmed !== true) return res.status(400).json({ error: "Please tick the box to confirm your details" });
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ error: "New password must be at least 6 characters" });
  }
  if (String(newPassword) === String(oldPassword)) {
    return res.status(400).json({ error: "The new password must be different from the temporary one" });
  }
  if (!(await bcrypt.compare(oldPassword || "", req.db.members[num].passwordHash || ""))) {
    return res.status(401).json({ error: "Current password is incorrect" });
  }
  const newPasswordHash = await bcrypt.hash(String(newPassword), 10);
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const db = readDb();
  const member = db.members[num];
  if (!member) return res.status(401).json({ error: "Please sign in" });
  member.passwordHash = newPasswordHash;
  member.mustChangePassword = false;
  member.detailsConfirmPending = false;
  member.detailsConfirmedAt = new Date().toISOString();
  member.pendingDetailsChange = null;
  logActivity(db, {
    actorType: "member",
    actorId: num,
    actorName: member.name,
    action: "member.details_confirmed",
    details: "Confirmed updated details and set a new password",
  });
  writeDb(db);
  res.json({ ok: true, member: publicMember(member) });
});

// Family members ("dependents") don't get their own login - they're added
// under the primary member's account, who registers them for events and
// manages their QR codes. Their registrations still count toward the
// primary member's own points balance (same membershipNumber), which is
// also how the existing point-pooling logic already works.
app.post("/api/me/dependents", requireMember, (req, res) => {
  const db = req.db;
  const name = (req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Name is required" });
  // Optional relationship label (e.g. "Son", "Daughter", "Spouse", "Parent")
  // so the primary member can identify who each family member actually is
  // on the My Family card and on admin/attendance rosters. The client offers
  // a dropdown of the common relations plus "Other" (free text), but this
  // stays an unvalidated string here - not a fixed enum - since "Other" and
  // the PUT below (retagging an existing dependent) can both still send any
  // wording, including Arabic terms.
  const relationship = (req.body.relationship || "").trim();
  // Optional contact details for the family member themselves - a plain
  // stored record (visible to staff/admin, e.g. as an emergency contact on
  // the Member Directory), not a login of their own and not, today, wired
  // into any notification-sending (this app doesn't send SMS/email to
  // anyone yet, including the primary member). Same "trim and store, no
  // format validation" handling as the member's own phone/email above.
  const phone = (req.body.phone || "").trim();
  const email = (req.body.email || "").trim();
  // Mandatory: every family member needs an age group (used for the
  // age-group breakdown on printed reports and age-based tournaments).
  const depBirth = AgeUtils.parseBirthDate(req.body.birthDate);
  if (!depBirth) return res.status(400).json({ error: "Please enter a valid date of birth for this family member" });
  const depAgeGroup = AgeUtils.ageInfo({ birthDate: depBirth }).ageGroup;
  const member = db.members[req.member.membershipNumber];
  member.dependents = member.dependents || [];
  const dependent = { id: db.nextIds.dependent++, name, relationship, phone, email, birthDate: depBirth, ageGroup: depAgeGroup, gender: sanitizeGender(req.body.gender) };
  member.dependents.push(dependent);
  writeDb(db);
  res.status(201).json({ dependents: member.dependents });
});

// Lets a member update a dependent added earlier (before this feature
// existed, or just to fix a typo) without deleting and re-adding them -
// re-adding would mint a new dependent id and disconnect them from any
// registrations already made in their name.
app.put("/api/me/dependents/:id", requireMember, (req, res) => {
  const db = req.db;
  const member = db.members[req.member.membershipNumber];
  const id = Number(req.params.id);
  const dependent = (member.dependents || []).find((d) => d.id === id);
  if (!dependent) return res.status(404).json({ error: "No such family member" });
  if (typeof req.body.name === "string" && req.body.name.trim()) dependent.name = req.body.name.trim();
  if (typeof req.body.relationship === "string") dependent.relationship = req.body.relationship.trim();
  if (typeof req.body.phone === "string") dependent.phone = req.body.phone.trim();
  if (typeof req.body.email === "string") dependent.email = req.body.email.trim();
  if (req.body.gender !== undefined) {
    const g = sanitizeGender(req.body.gender);
    if (!g) return res.status(400).json({ error: "Please select male or female" });
    dependent.gender = g;
  }
  if (req.body.birthDate !== undefined) {
    const bd = AgeUtils.parseBirthDate(req.body.birthDate);
    if (!bd) return res.status(400).json({ error: "Please enter a valid date of birth for this family member" });
    dependent.birthDate = bd;
    dependent.ageGroup = AgeUtils.ageInfo(dependent).ageGroup;
  } else if (req.body.ageGroup !== undefined && !dependent.birthDate) {
    const ag = sanitizeAgeGroup(req.body.ageGroup);
    if (!ag) return res.status(400).json({ error: "Please select a valid age group for this family member" });
    dependent.ageGroup = ag;
  }
  writeDb(db);
  res.json({ dependents: member.dependents });
});

app.delete("/api/me/dependents/:id", requireMember, (req, res) => {
  const db = req.db;
  const member = db.members[req.member.membershipNumber];
  const id = Number(req.params.id);
  member.dependents = (member.dependents || []).filter((d) => d.id !== id);
  writeDb(db);
  res.json({ dependents: member.dependents });
});

// A member-chosen display name, unique across every member on the whole
// platform (case-insensitive), shown instead of their real name on
// public-facing surfaces only (community leaderboard, public tournament
// pages, the big-screen display, the live matches board) - every
// admin/staff-facing view (Member directory, rosters, check-in, the
// Management Dashboard) always shows the real name regardless, so staff can
// always tell who someone actually is.
app.post("/api/me/nickname", requireMember, (req, res) => {
  const db = req.db;
  const nickname = (req.body.nickname || "").trim();
  if (!nickname) return res.status(400).json({ error: "Nickname is required" });
  if (nickname.length > 24) return res.status(400).json({ error: "Nickname must be 24 characters or fewer" });
  const me = req.member.membershipNumber;
  const nicknameKey = nickname.toLowerCase();
  const taken = Object.keys(db.members).some(
    (num) => num !== me && (db.members[num].nickname || "").trim().toLowerCase() === nicknameKey
  );
  if (taken) return res.status(409).json({ error: "This nickname has already been taken. Please choose another." });
  db.members[me].nickname = nickname;
  writeDb(db);
  res.json({ nickname });
});

app.delete("/api/me/nickname", requireMember, (req, res) => {
  const db = req.db;
  db.members[req.member.membershipNumber].nickname = "";
  writeDb(db);
  res.json({ ok: true });
});

// Linking family members by club ID is different from dependents above: it
// connects two EXISTING club member accounts (e.g. a spouse or adult child
// who already has their own membership number, and possibly their own
// login) into the same familyGroup, so poolingKey() pools their points
// together automatically - no separate "merge points" logic needed. Each
// member keeps registering for events under their own account; only the
// points balance is shared.
//
// Shared by both the member self-service endpoints right below AND their
// admin equivalents further down (POST /api/admin/members/:id/family/link
// and .../unlink) - an admin doing this on a member's behalf, e.g. to link a
// child's own new account to a parent's, without either of them needing to
// be logged in or to already know each other's membership number.
function linkFamilyGroups(db, memberA, memberB) {
  if (memberA.membershipNumber === memberB.membershipNumber) {
    return { ok: false, status: 400, error: "A member can't be linked to themselves" };
  }
  const groupA = memberA.familyGroup && memberA.familyGroup.trim() ? memberA.familyGroup.trim() : null;
  const groupB = memberB.familyGroup && memberB.familyGroup.trim() ? memberB.familyGroup.trim() : null;
  if (groupA && groupB && groupA !== groupB) {
    // Both are already pooled with someone else under different groups -
    // silently merging those two existing families together is more likely
    // to be a typo than what was actually intended, so this asks for it to
    // be sorted out explicitly (unlink one first) rather than guessing.
    return { ok: false, status: 400, conflict: true };
  }
  // Whichever of the two already has a group wins (so linking a third or
  // fourth member later keeps joining the same established group); if
  // neither has one yet, mint a new one from memberA's own ID.
  const sharedGroup = groupA || groupB || `FAM-${memberA.membershipNumber}`;
  memberA.familyGroup = sharedGroup;
  memberB.familyGroup = sharedGroup;
  return { ok: true, sharedGroup };
}

// Undoes a link: only removes the TARGET member from the shared group (their
// own familyGroup field is cleared), leaving everyone else in the pool
// untouched. If that was the last other member in the group, there's no
// pool left to be part of - `me`'s own familyGroup is cleared too instead of
// leaving them "pooled" with nobody.
function unlinkFamilyMember(db, me, target) {
  const myKey = poolingKey(db, me.membershipNumber);
  if (poolingKey(db, target.membershipNumber) !== myKey || target.membershipNumber === me.membershipNumber) {
    return { ok: false, status: 400, error: "That member isn't linked to this family group" };
  }
  target.familyGroup = "";
  const remaining = membersInPool(db, myKey).filter((m) => m.membershipNumber !== target.membershipNumber);
  if (remaining.length <= 1) me.familyGroup = "";
  return { ok: true };
}

app.post("/api/me/family/link", requireMember, (req, res) => {
  const db = req.db;
  const me = db.members[req.member.membershipNumber];
  const otherId = String(req.body.membershipNumber || "").trim();
  if (!otherId) return res.status(400).json({ error: "Club member ID is required" });
  const other = db.members[otherId];
  if (!other) return res.status(404).json({ error: "No club member found with that ID" });
  const result = linkFamilyGroups(db, me, other);
  if (!result.ok) {
    return res.status(result.status).json({
      error: result.conflict
        ? "That member is already linked to a different family group. Contact the committee to merge them."
        : result.error,
    });
  }
  writeDb(db);
  res.json({
    familyGroup: result.sharedGroup,
    poolMembers: membersInPool(db, poolingKey(db, me.membershipNumber)).map((m) => ({
      membershipNumber: m.membershipNumber,
      name: m.name,
    })),
  });
});

// Either side of a link can undo it - there's no separate "owner" of a
// family group once two members are joined.
app.post("/api/me/family/unlink", requireMember, (req, res) => {
  const db = req.db;
  const me = db.members[req.member.membershipNumber];
  const targetId = String(req.body.membershipNumber || "").trim();
  if (!targetId) return res.status(400).json({ error: "Club member ID is required" });
  const target = db.members[targetId];
  if (!target) return res.status(404).json({ error: "No club member found with that ID" });
  const result = unlinkFamilyMember(db, me, target);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  writeDb(db);
  res.json({
    poolMembers: membersInPool(db, poolingKey(db, me.membershipNumber)).map((m) => ({
      membershipNumber: m.membershipNumber,
      name: m.name,
    })),
  });
});

app.get("/api/me/registrations", requireMember, async (req, res) => {
  const db = req.db;
  const regs = db.registrations.filter((r) => r.membershipNumber === req.member.membershipNumber);
  const enriched = await Promise.all(
    regs.map(async (r) => ({
      ...r,
      event: db.events.find((e) => e.id === r.eventId),
      rankingCategories: (() => {
        const tn = findTournament(db, r.eventId);
        return !!(tn && tn.format === "swiss");
      })(),
      categoriesLocked: tournamentIsGenerated(findTournament(db, r.eventId)),
      teamName: r.teamId ? ((db.eventTeams || []).find((x) => x.id === r.teamId) || {}).name || null : null,
      points: registrationPoints(db, r),
      qrDataUrl: r.checkedIn || r.waitlisted ? null : await qrDataUrl(r), // no QR once checked in, or while still just a waitlist request
    }))
  );
  res.json(enriched);
});

// A member declaring (or changing) which extra rankings they're competing
// for - Women / Juniors (under 14) - on their own registration. Locked once
// round 1 has been drawn; after that only tournament staff can change it
// (see PUT /api/admin/tournaments/:eventId/categories).
app.put("/api/me/registrations/:id/categories", requireMember, (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const reg = db.registrations.find((r) => r.id === id);
  if (!reg || reg.membershipNumber !== req.member.membershipNumber) {
    return res.status(404).json({ error: "No such registration" });
  }
  const tn = findTournament(db, reg.eventId);
  if (!tn || tn.format !== "swiss") return res.status(400).json({ error: "This event has no ranking categories" });
  if (tournamentIsGenerated(tn)) {
    return res.status(400).json({ error: "The first round has already been drawn - ask the tournament staff to change your category." });
  }
  if (typeof req.body.women !== "boolean" || typeof req.body.junior !== "boolean") {
    return res.status(400).json({ error: "women and junior must be true or false" });
  }
  reg.catWomen = req.body.women;
  reg.catJunior = req.body.junior;
  writeDb(db);
  res.json({ ok: true, catWomen: reg.catWomen, catJunior: reg.catJunior });
});

// Self-service cancellation: a member removing their own (or a dependent's)
// registration, any time up until they choose to - no cutoff, and allowed
// even after check-in (the balance is computed fresh from db.registrations
// every time - see registrationPoints()/totalEarned() above - so removing a
// checked-in registration automatically drops whatever points it had earned,
// with nothing extra to reverse). The one thing this can't safely undo is a
// spot already baked into a generated tournament bracket/group stage (see
// the tournament data-shape comment above findTournament()) - once that
// exists, pulling an entrant out would leave dangling references in already-
// generated matches, so that specific case is blocked with a message to
// contact the committee instead.
app.delete("/api/me/registrations/:id", requireMember, (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const reg = db.registrations.find((r) => r.id === id);
  if (!reg || reg.membershipNumber !== req.member.membershipNumber) {
    return res.status(404).json({ error: "No such registration" });
  }
  // Attendance rules: a confirmed seat can be given up until the end of the day BEFORE the event; from the event
  // day on it is locked (a last-minute cancellation leaves a seat nobody can take). Cancelling after the event
  // would also wipe a no-show from the record, so that is locked too. A waiting-list request can be withdrawn
  // any time until the event is over.
  {
    const cEv = db.events.find((e) => e.id === reg.eventId);
    if (NoShow.appliesTo(NoShow.settingsOf(db), cEv)) {
      const today = todayStr();
      const locked = reg.waitlisted ? eventEndDate(cEv) < today : today >= cEv.date;
      if (locked) {
        return res.status(403).json({ code: "cancel_locked", error: "This registration can no longer be cancelled - cancelling is only possible until the day before the event. If you cannot attend, please tell the committee." });
      }
    }
  }
  const tournament = findTournament(db, reg.eventId);
  if (tournamentIsGenerated(tournament) && !reg.waitlisted) {
    return res.status(400).json({
      error: "This event's tournament bracket has already been generated - contact the committee to cancel this spot.",
    });
  }
  db.registrations = db.registrations.filter((r) => r.id !== id);
  // A confirmed spot just opened up - automatically hand it to whoever's
  // been on the waiting list the longest, same effect as the admin's manual
  // "promote" action (see POST /api/admin/registrations/:id/promote above).
  let promoted = null;
  let promotedTeam = null;
  const teamEvent = db.events.find((e) => e.id === reg.eventId);
  if (teamEvent && teamEvent.teamRegistration) {
    promotedTeam = handleTeamRegistrationRemoved(db, teamEvent, reg);
  } else if (!reg.waitlisted) {
    // The longest-waiting person moves up - but only while the event's CURRENT limit has room (an event that
    // was pushed over its limit by hand stays put until enough places are free). Same function as when the
    // capacity is raised, so it never exceeds the maximum.
    promoted = autoPromoteWaitlist(db, teamEvent || db.events.find((e) => e.id === reg.eventId) || { id: reg.eventId, maxCapacity: null }).people[0] || null;
  }
  const event = db.events.find((e) => e.id === reg.eventId);
  logActivity(db, {
    actorType: "member",
    actorId: req.member.membershipNumber,
    actorName: req.member.name,
    action: "event_registration_cancelled",
    details: `${event ? event.nameEn : "Event"}${reg.dependentName ? ` (for ${reg.dependentName})` : ""}${
      promoted ? ` - waiting-list spot opened up for membership ${promoted.membershipNumber}` : ""
    }`,
  });
  writeDb(db);
  res.json({ ok: true, promoted: !!promoted, promotedTeam: promotedTeam ? promotedTeam.name : null });
});

// This is the "online registration" endpoint: the logged-in member signs up
// for an event. Early registration is detected automatically from the
// event's deadline.
app.post("/api/register", requireMember, async (req, res) => {
  const db = req.db;
  const { eventId, dependentId, joinWaitlist } = req.body;
  const membershipNumber = req.member.membershipNumber;
  if (!eventId) return res.status(400).json({ error: "eventId is required" });
  const event = db.events.find((e) => e.id === Number(eventId));
  if (!event) return res.status(404).json({ error: "Event not found" });

  // A parent "event day" that has activities nested under it is just a
  // poster/wrapper - members must register for one of the individual
  // activities instead, never for the parent event itself.
  if (eventHasChildren(db, event.id)) {
    return res.status(400).json({
      error: "This is a multi-activity event day - please register for one of its individual activities instead.",
    });
  }
  // Announced but not open yet (see "Registration open / opens soon" above).
  // Refused here on the server, not just hidden in the page, so a saved link or
  // an old open tab can't get around it. Admin invites are unaffected.
  if (!eventRegistrationOpen(db, event)) {
    return res.status(403).json({
      code: "registration_not_open",
      error: "Registration for this event is not open yet - it will open soon.",
      opensAt: event.registrationOpensAt || null,
    });
  }

  // Attendance rules (see noshow.js): every member must have accepted the current rules, and a member who is
  // serving a block (after repeated no-shows) can't take a seat in the next limited-seat event(s).
  {
    const nsS = NoShow.settingsOf(db);
    if (NoShow.isOn(nsS) && (req.member.noShowRulesAcceptedVersion || 0) < nsS.version) {
      return res.status(403).json({ code: "rules_not_accepted", error: "Please read and accept the attendance rules first (they open when you sign in)." });
    }
    const blk = NoShow.blockFor(db, membershipNumber, event, noShowDeps());
    if (blk) {
      return res.status(403).json({
        code: "no_show_blocked", strikeNo: blk.strikeNo, until: blk.until,
        error: `You can't register for this event because of a previous no-show (no-show #${blk.strikeNo}).` + (blk.until ? ` You can register again from "${blk.until.nameEn}" (${blk.until.date}).` : " You can register again for the events that follow."),
      });
    }
  }

  // Registering for a family member (dependent) instead of yourself: their
  // registration still lives under the primary member's membershipNumber
  // (so points pool the same way as everything else), but is tagged with
  // who's actually attending.
  let dependentName = null;
  const normalizedDependentId = dependentId ? Number(dependentId) : null;
  if (normalizedDependentId) {
    const dependent = (req.member.dependents || []).find((d) => d.id === normalizedDependentId);
    if (!dependent) return res.status(400).json({ error: "No such family member on your account" });
    dependentName = dependent.name;
  }
  // Limited to a range of birth years (an age category)?
  const eligibility = eligibilityProblem(event, normalizedDependentId ? (req.member.dependents || []).find((d) => d.id === normalizedDependentId) : req.member);
  if (eligibility) {
    return res.status(eligibility.code === "birthdate_required" || eligibility.code === "gender_required" ? 400 : 403).json({
      code: eligibility.code,
      error: eligibility.error,
      genderRestriction: eligibility.gender || "",
      birthYearFrom: eligibility.from,
      birthYearTo: eligibility.to,
      birthYear: eligibility.birthYear || null,
      attendeeName: dependentName || req.member.name,
    });
  }

  const already = db.registrations.find(
    (r) =>
      r.membershipNumber === membershipNumber &&
      r.eventId === event.id &&
      (r.dependentId || null) === normalizedDependentId
  );
  if (already) {
    // Not just a bare error: if they're not checked in yet and not on the
    // waiting list, their original QR code is still valid, so hand it back
    // here too - otherwise a member who double-taps "register" (or
    // re-registers after navigating away) sees an error message with no way
    // to get back to their QR without digging through My Registrations.
    return res.status(409).json({
      error: `${dependentName ? dependentName + " is" : "You're"} already ${
        already.waitlisted ? "on the waiting list for" : "registered for"
      } this event`,
      alreadyRegistered: true,
      checkedIn: !!already.checkedIn,
      waitlisted: !!already.waitlisted,
      registration: already,
      qrDataUrl: already.checkedIn || already.waitlisted ? null : await qrDataUrl(already),
      potentialPoints: potentialPoints(db, already),
    });
  }

  // Sub-activity restriction: unless the parent event day has explicitly
  // opted into "allow multiple activities," a member (or a specific
  // dependent) can only be registered for one sibling activity under the
  // same parent at a time.
  if (event.parentEventId) {
    const parent = db.events.find((e) => e.id === event.parentEventId);
    if (parent && !parent.allowMultipleActivities) {
      const siblingIds = db.events.filter((e) => e.parentEventId === event.parentEventId).map((e) => e.id);
      const siblingRegistration = db.registrations.find(
        (r) =>
          r.membershipNumber === membershipNumber &&
          siblingIds.includes(r.eventId) &&
          (r.dependentId || null) === normalizedDependentId
      );
      if (siblingRegistration) {
        const siblingEvent = db.events.find((e) => e.id === siblingRegistration.eventId);
        return res.status(409).json({
          error: `${dependentName ? dependentName + " is" : "You're"} already registered for ${
            siblingEvent ? siblingEvent.nameEn : "another activity"
          } under this event day. Only one activity per person is allowed here.`,
        });
      }
    }
  }

  // Same event code on another event (e.g. Amateurs vs Professionals): only one.
  {
    const clash = exclusiveConflict(db, event, membershipNumber, normalizedDependentId);
    if (clash) {
      return res.status(409).json({
        code: "exclusive_event",
        error: `${dependentName ? dependentName + " is" : "You're"} already registered for ${clash.event ? clash.event.nameEn : "another event"}. Only one of these events is allowed per person.`,
        otherEventNameEn: clash.event ? clash.event.nameEn : "",
        otherEventNameAr: clash.event ? clash.event.nameAr || clash.event.nameEn : "",
        attendeeName: dependentName || "",
      });
    }
  }

  // Capacity check: a "confirmed" registration counts against maxCapacity;
  // once that's full, new sign-ups need to explicitly opt into the waiting
  // list rather than silently becoming a confirmed spot (or a silent error).
  let isWaitlisted = false;
  let joinedTeam = null;
  let newTeamName = "";
  if (event.teamRegistration) {
    // Team event: sign up by joining a team, or by starting one (becoming its
    // captain). Capacity is counted in teams, not players.
    const ts = event.teamRegistration;
    const teamIdIn = req.body.teamId ? Number(req.body.teamId) : null;
    newTeamName = typeof req.body.newTeamName === "string" ? req.body.newTeamName.trim().replace(/\s+/g, " ") : "";
    if (teamIdIn) {
      const team = (db.eventTeams || []).find((t) => t.id === teamIdIn && t.eventId === event.id);
      if (!team) return res.status(404).json({ code: "team_not_found", error: "That team no longer exists - pick another team or start a new one." });
      if (teamRegistrations(db, team.id).length >= ts.maxPlayers) {
        return res.status(409).json({ code: "team_full", error: `This team already has the maximum of ${ts.maxPlayers} players.` });
      }
      joinedTeam = team;
      isWaitlisted = !!team.waitlisted;
    } else if (newTeamName) {
      if (newTeamName.length < 2 || newTeamName.length > 40) {
        return res.status(400).json({ code: "team_name_invalid", error: "The team name must be 2 to 40 characters." });
      }
      if (eventTeamsOf(db, event.id).some((t) => t.name.toLowerCase() === newTeamName.toLowerCase())) {
        return res.status(409).json({ code: "team_name_taken", error: "Another team already uses this name - choose a different name." });
      }
      const teamsFull = ts.maxTeams !== null && ts.maxTeams !== undefined && confirmedTeamCount(db, event.id) >= ts.maxTeams;
      if (teamsFull) {
        if (!joinWaitlist) {
          return res.status(200).json({
            needsWaitlistConfirmation: true,
            messageEn: "All team places for this event are taken. Would you like to put your team on the waiting list? A waiting-list place is not guaranteed - the committee will confirm your team if a place opens up.",
            messageAr: "اكتمل عدد الفرق في هذه الفعالية. هل ترغب في وضع فريقك على قائمة الانتظار؟ الانضمام لقائمة الانتظار لا يضمن مكاناً - ستؤكد اللجنة فريقك في حال توفر مكان.",
          });
        }
        isWaitlisted = true;
      }
    } else {
      return res.status(400).json({ code: "team_required", error: "This event is played in teams - join a team or start a new one." });
    }
  } else if (event.maxCapacity !== null && confirmedRegistrationCount(db, event.id) >= event.maxCapacity) {
    if (!joinWaitlist) {
      return res.status(200).json({
        needsWaitlistConfirmation: true,
        messageEn:
          "Registration for this event has reached its limit. Would you like to be added to the waiting list? A waiting-list spot is not a guaranteed place at the event - the committee will confirm you if a spot opens up.",
        messageAr:
          "اكتمل عدد المسجلين في هذه الفعالية. هل ترغب في الانضمام إلى قائمة الانتظار؟ الانضمام لقائمة الانتظار لا يضمن مكاناً في الفعالية - ستقوم اللجنة بتأكيد مكانك في حال توفر مكان.",
      });
    }
    isWaitlisted = true;
  }

  const registeredAt = new Date().toISOString();
  const earlyRegistration = event.earlyDeadline ? registeredAt <= event.earlyDeadline : false;
  if (event.teamRegistration && !joinedTeam) {
    joinedTeam = {
      id: db.nextIds.eventTeam++,
      eventId: event.id,
      name: newTeamName,
      captainMembership: membershipNumber,
      captainDependentId: normalizedDependentId,
      createdAt: registeredAt,
      waitlisted: isWaitlisted,
    };
    db.eventTeams.push(joinedTeam);
  }

  const registration = {
    id: db.nextIds.registration++,
    membershipNumber,
    eventId: event.id,
    dependentId: normalizedDependentId,
    dependentName,
    registeredAt,
    earlyRegistration,
    position: null,
    checkedIn: false,
    checkInAt: null,
    waitlisted: isWaitlisted,
    whatsappConfirmedAt: null,
    // Ranking categories the player declared at sign-up (only meaningful for
    // Swiss/chess events): Women's ranking and Juniors (under 14) ranking.
    // Everyone is always in the Open ranking. Staff can correct these.
    catWomen: req.body.women === true,
    catJunior: req.body.junior === true,
  };
  if (joinedTeam) registration.teamId = joinedTeam.id;
  db.registrations.push(registration);
  notifyMember(db, membershipNumber, isWaitlisted ? "waitlisted" : "registration", evCtx(event, { attendee: dependentName || "" }));
  logActivity(db, {
    actorType: "member",
    actorId: membershipNumber,
    actorName: req.member.name,
    action: isWaitlisted ? "event_waitlisted" : "event_registered",
    details: `${event.nameEn}${dependentName ? ` (for ${dependentName})` : ""}`,
  });
  writeDb(db);

  const possessive = dependentName ? `${dependentName}'s` : "Your";
  if (isWaitlisted) {
    return res.status(201).json({
      registration,
      team: joinedTeam ? { id: joinedTeam.id, name: joinedTeam.name } : undefined,
      qrDataUrl: null,
      waitlisted: true,
      message: `${possessive} spot on the waiting list is confirmed. Check My Registrations for updates - you'll get a QR code here if a spot opens up.`,
    });
  }

  const qr = await qrDataUrl(registration);
  res.status(201).json({
    registration,
    team: joinedTeam ? { id: joinedTeam.id, name: joinedTeam.name } : undefined,
    qrDataUrl: qr,
    potentialPoints: potentialPoints(db, registration),
    message: earlyRegistration
      ? `${possessive} slot is booked - early-registration bonus locked in! Show this QR code at the event to earn points.`
      : `${possessive} slot is booked! Show this QR code at the event to earn points.`,
  });
});

app.get("/api/registrations", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  let regs = db.registrations;
  if (req.query.eventId) regs = regs.filter((r) => r.eventId === Number(req.query.eventId));
  const enriched = regs.map((r) => {
    const member = publicMember(db.members[r.membershipNumber]);
    return {
      ...r,
      member,
      attendeeName: r.dependentName || (member ? member.name : ""),
      points: registrationPoints(db, r),
    };
  });
  res.json(enriched);
});

// -------------------------------------------------------------------------
// CHECK-IN (staff/admin only)
// -------------------------------------------------------------------------
// Shared by both check-in paths (QR scan and the manual roster button) so
// "already checked in" / waitlisted / points-awarded logic can't drift
// between them. Mutates reg and persists on success; the caller just maps
// the returned {status, body} onto the HTTP response.
// opts (all optional): at = ISO time the person was really scanned (an offline scan is recorded when the
// phone gets signal again), ref = the phone's own id for this scan (a repeated send of the same scan is
// answered "ok" instead of "already checked in"), offline = mark it in the activity log, noWrite = the
// caller saves the database itself (batch sync).
function performCheckIn(db, reg, staffActor, opts) {
  opts = opts || {};
  const event = db.events.find((e) => e.id === reg.eventId);
  const member = publicMember(db.members[reg.membershipNumber]);
  // The person actually walking through the gate might be a family member
  // (dependent) registered under this member's account, not the member
  // themselves - show whoever it really is.
  const attendeeName = reg.dependentName || member.name;

  if (reg.checkedIn) {
    if (opts.ref && reg.checkInRef === opts.ref) {
      // The same scan arriving twice (the answer to the first one never reached the phone): not a new check-in.
      return {
        status: 200,
        body: {
          success: true, duplicate: true, member, attendeeName, event, checkedInAt: reg.checkInAt,
          pointsAwarded: registrationPoints(db, reg), earlyRegistration: reg.earlyRegistration,
        },
      };
    }
    return {
      status: 409,
      body: { error: "Already checked in", checkedInAt: reg.checkInAt, member, attendeeName, event },
    };
  }
  if (reg.waitlisted) {
    return {
      status: 409,
      body: {
        error: "This registration is on the waiting list, not a confirmed spot - promote it from the Admin dashboard first if there's room",
        member,
        attendeeName,
        event,
      },
    };
  }

  reg.checkedIn = true;
  reg.checkInAt = opts.at || new Date().toISOString();
  if (opts.ref) reg.checkInRef = String(opts.ref).slice(0, 80);
  if (staffActor) {
    logActivity(db, {
      actorType: "staff",
      actorId: staffActor.username,
      actorName: staffActor.name,
      action: "checkin",
      details: `${attendeeName} — ${event ? event.nameEn : "unknown event"}${opts.offline ? ` (scanned offline at ${reg.checkInAt})` : ""}`,
    });
  }
  if (!opts.noWrite) writeDb(db);

  return {
    status: 200,
    body: {
      success: true,
      member,
      attendeeName,
      event,
      checkedInAt: reg.checkInAt,
      pointsAwarded: registrationPoints(db, reg),
      earlyRegistration: reg.earlyRegistration,
    },
  };
}

// Staff-only: scan a member's QR code at the event entrance. This is what
// actually awards their points (participation + early bonus + position
// bonus once results are in) - registering alone earns nothing.
app.post("/api/checkin", requireStaffRole("staff"), async (req, res) => {
  const db = req.db;
  const { code } = req.body;
  const { reg, error } = parseAndVerify(db, code);
  if (error) return res.status(400).json({ error });
  {
    const access = eventAccessCheck(db, req.staff, reg.eventId);
    if (!access.ok) return res.status(403).json({ error: access.error });
  }
  const result = performCheckIn(db, reg, req.staff, { ref: cleanScanRef(req.body && req.body.ref) });
  res.status(result.status).json(result.body);
});

// ---- Offline gate scanning ---------------------------------------------------------------
// The scanner phone downloads a "scan pack" for the events it may check in (who is registered, a short
// fingerprint of each QR code - never the secret that signs it - and who is already in). With no signal it
// decides PASS / FAILED from that pack, keeps each scan in a queue, and sends the queue here when the
// connection is back. The server re-checks every scan exactly like a live one; the first scan wins.
function cleanScanRef(v) {
  const r = String(v || "").trim();
  return /^[A-Za-z0-9._-]{6,80}$/.test(r) ? r : "";
}
function scanFingerprint(code) {
  return crypto.createHash("sha256").update(String(code)).digest("hex").slice(0, 16);
}
app.get("/api/staff/scan-pack", requireStaffRole("staff"), (req, res) => {
  const db = req.db;
  const today = todayStr();
  const horizon = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10); // today and the next 3 days
  const events = db.events.filter((ev) => !eventHasChildren(db, ev.id) && eventEndDate(ev) >= today && String(ev.date) <= horizon && eventAccessCheck(db, req.staff, ev.id).ok);
  const ids = new Set(events.map((e) => e.id));
  const regs = db.registrations.filter((r) => ids.has(r.eventId)).map((r) => {
    const member = db.members[r.membershipNumber];
    const team = r.teamId ? (db.eventTeams || []).find((x) => x.id === r.teamId) : null;
    return {
      i: r.id,
      e: r.eventId,
      h: scanFingerprint(qrPayload(r)),
      n: r.dependentName || (member ? member.name : r.membershipNumber),
      m: r.membershipNumber,
      no: r.eventNo || null,
      c: r.checkedIn ? 1 : 0,
      t: r.checkedIn ? r.checkInAt || null : null,
      w: r.waitlisted ? 1 : 0,
      p: potentialPoints(db, r),
      tm: team ? team.name : null,
    };
  });
  res.json({
    v: 1,
    at: new Date().toISOString(),
    staff: req.staff.username,
    events: events.map((ev) => ({ id: ev.id, nameEn: ev.nameEn, nameAr: ev.nameAr || "", date: ev.date })),
    regs,
  });
});
// Receives the scans a phone kept while it had no signal. Body: { scans: [{ ref, code | registrationId, at }] }.
app.post("/api/checkin/sync", requireStaffRole("staff"), (req, res) => {
  const db = req.db;
  const scans = Array.isArray(req.body && req.body.scans) ? req.body.scans.slice(0, 300) : null;
  if (!scans) return res.status(400).json({ error: "No scans sent" });
  const now = Date.now();
  const results = [];
  let changed = false;
  for (const sc of scans) {
    const ref = cleanScanRef(sc && sc.ref);
    const out = { ref };
    results.push(out);
    let reg = null;
    if (sc && sc.code) {
      const parsed = parseAndVerify(db, sc.code);
      if (parsed.error) { out.status = "invalid"; out.error = parsed.error; continue; }
      reg = parsed.reg;
    } else if (sc && sc.registrationId !== undefined) {
      reg = db.registrations.find((r) => r.id === Number(sc.registrationId)) || null;
      if (!reg) { out.status = "missing"; out.error = "Registration not found"; continue; }
    } else {
      out.status = "invalid"; out.error = "Nothing to check"; continue;
    }
    const access = eventAccessCheck(db, req.staff, reg.eventId);
    if (!access.ok) { out.status = "forbidden"; out.error = access.error; continue; }
    // The moment it was really scanned - but never in the future and never absurdly old.
    let at = new Date(sc.at);
    if (isNaN(at.getTime()) || at.getTime() > now + 5 * 60000 || at.getTime() < now - 7 * 86400000) at = new Date(now);
    const r = performCheckIn(db, reg, req.staff, { at: at.toISOString(), ref, offline: true, noWrite: true });
    out.attendeeName = r.body.attendeeName || "";
    if (r.status === 200) {
      out.status = "ok";
      out.checkedInAt = r.body.checkedInAt;
      out.pointsAwarded = r.body.pointsAwarded;
      if (!r.body.duplicate) changed = true;
    } else if (r.status === 409 && r.body.checkedInAt) {
      out.status = "already";
      out.checkedInAt = r.body.checkedInAt;
    } else if (r.status === 409) {
      out.status = "waitlist";
      out.error = r.body.error;
    } else {
      out.status = "invalid";
      out.error = r.body.error || "Not accepted";
    }
  }
  if (changed) writeDb(db);
  res.json({ results, serverTime: new Date().toISOString() });
});

// Staff-only: the roster behind the "missed the QR code" manual check-in
// list next to the scanner. Includes waitlisted registrations too (shown,
// not checkable - performCheckIn rejects those the same way the QR path
// does) so staff see the full picture at the gate, not just who's eligible.
app.get("/api/staff/events/:eventId/roster", requireStaffRole("staff"), requireEventAccess, async (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const event = db.events.find((e) => e.id === eventId);
  // A registration's QR is only worth showing while it could still actually
  // be used: not already checked in, not waitlisted (no QR was ever issued
  // for those), and the event itself hasn't closed. Lets staff/admin pull up
  // and resend a code to someone who missed it at the gate, without also
  // showing a stale code for someone already checked in or an event that's
  // over. Mirrors the exact same rule the member's own "My Registrations"
  // view already uses (see loadMyRegistrations() in app.js).
  const eventOver = !event || eventEndDate(event) < todayStr();
  const roster = await Promise.all(
    db.registrations
      .filter((r) => r.eventId === eventId)
      .map(async (r) => {
        const member = db.members[r.membershipNumber];
        const canShowQr = !r.checkedIn && !r.waitlisted && !eventOver;
        // Whoever is actually attending gets their own phone used first (a
        // dependent can have one on file - see /api/me/dependents), falling
        // back to the primary member's phone. Feeds the "Send WhatsApp
        // confirmation" click-to-chat link in the admin UI - never sent from
        // here server-side, just handed to the client to build a wa.me URL.
        const dependent = r.dependentId && member ? (member.dependents || []).find((d) => d.id === r.dependentId) : null;
        return {
          registrationId: r.id,
          attendeeName: r.dependentName || (member ? member.name : r.membershipNumber),
          membershipNumber: r.membershipNumber,
          eventNo: r.eventNo || null,
          memberUid: (dependent ? dependent.uid : member && member.uid) || null,
          // The Tournament Manager never receives mobile numbers.
          phone: req.staff.role === "tournament" ? "" : (dependent && dependent.phone) || (member ? member.phone : "") || "",
          hasPhone: !!((dependent && dependent.phone) || (member && member.phone)),
          checkedIn: !!r.checkedIn,
          checkInAt: r.checkInAt,
          waitlisted: !!r.waitlisted,
          teamId: r.teamId || null,
          teamName: r.teamId ? ((db.eventTeams || []).find((x) => x.id === r.teamId) || {}).name || null : null,
          registeredAt: r.registeredAt || null,
          whatsappConfirmedAt: r.whatsappConfirmedAt || null,
          whatsappReminderAt: r.whatsappReminderAt || null,
          whatsappDayOfAt: r.whatsappDayOfAt || null,
          // Staff-recorded answer to "will you attend?": "yes" | "no" | null (no answer yet).
          attendanceConfirm: r.attendanceConfirm || null,
          attendanceConfirmAt: r.attendanceConfirmAt || null,
          qrDataUrl: canShowQr ? await qrDataUrl(r) : null,
        };
      })
  );
  roster.sort((a, b) => a.attendeeName.localeCompare(b.attendeeName));
  res.json(roster);
});

// Marks a registration's WhatsApp confirmation as sent, so the admin/staff
// roster can show "Sent" + when instead of a bare "Send" button forever, and
// offer "Resend" afterwards. There's still no real send mechanism here (see
// waLink()/waConfirmBtnHtml() in app.js) - clicking "Send"/"Resend" just
// opens the pre-filled wa.me chat in the staff member's own WhatsApp, and
// this records that they did so. Callable any number of times; each call
// simply bumps the timestamp forward rather than refusing a resend.
app.post("/api/staff/registrations/:id/whatsapp-confirmed", requireStaffRole("staff"), requireRegistrationAccess, (req, res) => {
  const db = req.db;
  const reg = db.registrations.find((r) => r.id === Number(req.params.id));
  if (!reg) return res.status(404).json({ error: "Registration not found" });
  // Nothing goes to someone still on the waiting list - they have not been
  // confirmed a place yet, so a confirmation / reminder / event-day message
  // would be wrong. The buttons only appear once the registration is confirmed
  // (promoted); this refuses direct calls too.
  if (reg.waitlisted) {
    return res.status(409).json({ error: "This registration is still on the waiting list. WhatsApp messages are only sent after it is confirmed." });
  }
  // Three kinds of WhatsApp message, each tracked separately: the booking
  // confirmation, a reminder before the event, and an event-day attendance
  // check. (The date windows for reminder / event day are enforced in the UI.)
  const WA_FIELDS = { confirm: "whatsappConfirmedAt", reminder: "whatsappReminderAt", dayof: "whatsappDayOfAt" };
  const waType = req.body && req.body.type !== undefined ? String(req.body.type) : "confirm";
  if (!WA_FIELDS[waType]) return res.status(400).json({ error: "Unknown message type" });
  reg[WA_FIELDS[waType]] = new Date().toISOString();
  writeDb(db);
  const out = { whatsappConfirmedAt: reg.whatsappConfirmedAt || null, whatsappReminderAt: reg.whatsappReminderAt || null, whatsappDayOfAt: reg.whatsappDayOfAt || null };
  // The Tournament Manager never receives phone numbers in lists or sheets,
  // but can still send the WhatsApp confirmation: the number is handed back
  // here only at the moment of sending, just to open the chat link.
  if (req.staff.role === "tournament") {
    const member = db.members[reg.membershipNumber];
    const dependent = reg.dependentId && member ? (member.dependents || []).find((d) => d.id === reg.dependentId) : null;
    out.phone = (dependent && dependent.phone) || (member ? member.phone : "") || "";
  }
  res.json(out);
});

// Staff-only: manual check-in by picking a row on that roster, for a member
// who couldn't show their QR code (lost phone, dead battery, screenshot
// didn't save, etc). Same rules and same points-award path as the QR scan -
// only the lookup (registrationId instead of a signed QR payload) differs.
app.post("/api/checkin/manual", requireStaffRole("staff"), requireRegistrationAccess, (req, res) => {
  const db = req.db;
  const registrationId = Number(req.body.registrationId);
  const reg = db.registrations.find((r) => r.id === registrationId);
  if (!reg) return res.status(404).json({ error: "Registration not found" });
  const result = performCheckIn(db, reg, req.staff, { ref: cleanScanRef(req.body && req.body.ref) });
  res.status(result.status).json(result.body);
});

// Staff: undo a mistaken check-in (e.g. the wrong row was tapped in the manual
// list). Gate staff, Tournament Managers (for their own events) and admins may
// do it; the Management role may not. The registration goes back to "not
// checked in", its points disappear (points are always derived from
// checkedIn - see registrationPoints), and the QR becomes valid again. Not
// allowed once the event is over, and refused if reversing it would push the
// member's pooled balance below zero (the points were already redeemed).
// Staff records whether a registered person has confirmed they will attend
// (after a call / WhatsApp reply): "yes", "no", or "none" to clear it. Purely
// informational - it never changes points, check-in or the registration itself;
// it just helps the committee see who to expect and who to cancel before the
// draw. Not for the waiting list or for someone already checked in.
app.post("/api/staff/registrations/:id/attendance-confirmation", requireStaffRole("staff"), requireRegistrationAccess, (req, res) => {
  const db = req.db;
  if (req.staff.role === "management") return res.status(403).json({ error: "Not allowed for this account" });
  const reg = db.registrations.find((r) => r.id === Number(req.params.id));
  if (!reg) return res.status(404).json({ error: "Registration not found" });
  const status = String((req.body && req.body.status) || "");
  if (!["yes", "no", "none"].includes(status)) return res.status(400).json({ error: "Status must be yes, no or none" });
  if (reg.waitlisted) return res.status(400).json({ error: "This person is on the waiting list" });
  if (reg.checkedIn) return res.status(409).json({ error: "This person is already checked in" });
  const event = db.events.find((e) => e.id === reg.eventId);
  if (!event || eventEndDate(event) < todayStr()) return res.status(400).json({ error: "The event is over" });
  if (!event.attendanceConfirmEnabled) return res.status(409).json({ error: "Attendance confirmation is switched off for this event", code: "attendance_confirmation_off" });
  if (status === "none") {
    delete reg.attendanceConfirm; delete reg.attendanceConfirmAt; delete reg.attendanceConfirmBy;
  } else {
    reg.attendanceConfirm = status;
    reg.attendanceConfirmAt = new Date().toISOString();
    reg.attendanceConfirmBy = req.staff.username;
  }
  const attendeeName = reg.dependentName || (db.members[reg.membershipNumber] ? db.members[reg.membershipNumber].name : String(reg.membershipNumber));
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "attendance_confirmation_set",
    details: `${attendeeName} — ${event.nameEn} — ${status === "yes" ? "confirmed" : status === "no" ? "declined" : "cleared"}`,
  });
  writeDb(db);
  res.json({ success: true, registrationId: reg.id, attendanceConfirm: reg.attendanceConfirm || null, attendanceConfirmAt: reg.attendanceConfirmAt || null });
});

// Per-event switch for the "Will attend / Won't attend" column on the Check-in list and the
// Event hub. Off by default; only Admin and the Tournament Manager of that event can change it.
// Answers already recorded are kept when it is switched off (they show again if it is switched back on).
app.put("/api/staff/events/:eventId/attendance-confirmation-setting", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const event = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!event) return res.status(404).json({ error: "Event not found" });
  const enabled = req.body && (req.body.enabled === true || req.body.enabled === "true");
  event.attendanceConfirmEnabled = !!enabled;
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "attendance_confirmation_switch",
    details: `${event.nameEn} — attendance confirmation ${enabled ? "switched on" : "switched off"}`,
  });
  writeDb(db);
  res.json({ success: true, eventId: event.id, attendanceConfirmEnabled: !!event.attendanceConfirmEnabled });
});

app.post("/api/checkin/undo", requireStaffRole("staff"), requireRegistrationAccess, (req, res) => {
  const db = req.db;
  if (req.staff.role === "management") return res.status(403).json({ error: "Not allowed for this account" });
  const registrationId = Number(req.body.registrationId);
  const reg = db.registrations.find((r) => r.id === registrationId);
  if (!reg) return res.status(404).json({ error: "Registration not found" });
  if (!reg.checkedIn) return res.status(409).json({ error: "This person is not checked in" });
  const event = db.events.find((e) => e.id === reg.eventId);
  if (!event || eventEndDate(event) < todayStr()) {
    return res.status(400).json({ error: "The event is over - a check-in can no longer be undone" });
  }
  const prevInAt = reg.checkInAt;
  const pointsBefore = registrationPoints(db, reg);
  reg.checkedIn = false;
  delete reg.checkInAt;
  delete reg.checkInRef;
  const snap = balanceSnapshot(db, reg.membershipNumber);
  if (snap) {
    // Refuse if these points were already spent (Approved/Fulfilled), or are
    // what makes a still-pending reward request affordable.
    const pool = new Set(membersInPool(db, snap.poolingKey).map((m) => m.membershipNumber));
    const pendingCosts = db.redemptions
      .filter((r) => pool.has(r.membershipNumber) && r.status === "Pending" && redemptionCounts(db, r))
      .map((r) => (ladderTier(db, r.tier) || { pointsRequired: 0 }).pointsRequired);
    const pendingNeed = pendingCosts.length ? Math.max(...pendingCosts) : 0;
    const wasCovered = snap.balance + pointsBefore >= pendingNeed;
    if (snap.balance < 0 || (pendingNeed > 0 && wasCovered && snap.balance < pendingNeed)) {
      reg.checkedIn = true;
      reg.checkInAt = prevInAt;
      return res.status(409).json({ error: "Can't undo - these points were already redeemed, or a pending reward request depends on them" });
    }
  }
  const attendeeName = reg.dependentName || (db.members[reg.membershipNumber] ? db.members[reg.membershipNumber].name : String(reg.membershipNumber));
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "checkin_undo",
    details: `${attendeeName} — ${event.nameEn}`,
  });
  writeDb(db);
  res.json({ success: true, attendeeName, registrationId: reg.id });
});

// admin: enter finishing positions after an event, and optionally attach the
// after-event recap (a short write-up + extra photos) at the same time -
// this is what makes the event show up with full details on the Annual
// Activities page once it's moved there (automatically, based on its date).
app.post(
  "/api/events/:eventId/results",
  requireStaffRole("admin"),
  uploadEventRecapMedia.fields([
    { name: "recapPhotos", maxCount: 10 },
    { name: "recapVideo", maxCount: 1 },
  ]),
  (req, res) => {
    const db = req.db;
    const eventId = Number(req.params.eventId);
    let results;
    try {
      results = JSON.parse(req.body.results || "[]");
    } catch (e) {
      return res.status(400).json({ error: "results must be valid JSON" });
    }
    if (!Array.isArray(results)) return res.status(400).json({ error: "results must be an array" });

    // Matched by registration id, not membershipNumber - a member can have
    // more than one registration for the same event now (themselves plus
    // any family members they registered), all sharing one membershipNumber.
    let updated = 0;
    for (const { registrationId, position } of results) {
      const reg = db.registrations.find((r) => r.id === Number(registrationId) && r.eventId === eventId);
      if (reg) {
        reg.position = position ? Number(position) : null;
        updated++;
      }
    }

    const event = db.events.find((e) => e.id === eventId);
    if (!event) return res.status(404).json({ error: "No such event" });
    event.recap = event.recap || { descriptionEn: "", descriptionAr: "", photos: [], video: "" };
    if (typeof req.body.recapDescriptionEn === "string") event.recap.descriptionEn = req.body.recapDescriptionEn;
    if (typeof req.body.recapDescriptionAr === "string") event.recap.descriptionAr = req.body.recapDescriptionAr;
    const recapPhotoFiles = (req.files && req.files.recapPhotos) || [];
    const recapVideoFile = req.files && req.files.recapVideo && req.files.recapVideo[0];
    if (recapPhotoFiles.length) {
      event.recap.photos.push(...recapPhotoFiles.map((f) => `/uploads/events/${f.filename}`));
    }
    if (recapVideoFile) {
      // Same disk-cleanup reasoning as the cover video above - delete the
      // previous recap video whenever a new one replaces it.
      const oldVideo = event.recap.video;
      event.recap.video = `/uploads/events/${recapVideoFile.filename}`;
      if (oldVideo) fs.unlink(path.join(EVENT_UPLOADS_DIR, path.basename(oldVideo)), () => {});
    }

    writeDb(db);
    res.json({ updated, event });
  }
);

// -------------------------------------------------------------------------
// REDEMPTIONS
// -------------------------------------------------------------------------
app.post("/api/redeem", requireMember, (req, res) => {
  const db = req.db;
  const membershipNumber = req.member.membershipNumber;
  const { tier } = req.body;
  const tierDef = ladderTier(db, tier);
  if (!tierDef) return res.status(400).json({ error: "Invalid tier" });

  const snapshot = balanceSnapshot(db, membershipNumber);
  // A member can only request a reward their current balance actually
  // covers - the ladder's own tier-1 minimum (1500 by default, admin-
  // editable) is the floor for any redemption at all, and every tier above
  // that follows the same rule (a tier-2 request needs the tier-2 points,
  // not just "more than tier 1"). Previously this was only a client-side
  // warning shown after the fact - the request still went through and sat
  // in the admin's Pending queue regardless of balance, which is what this
  // fix closes.
  if (snapshot.balance < tierDef.pointsRequired) {
    return res.status(400).json({
      error: `You need at least ${tierDef.pointsRequired} points for this reward — your current balance is ${snapshot.balance}.`,
    });
  }
  const redemption = {
    id: db.nextIds.redemption++,
    membershipNumber,
    tier: tierDef.tier,
    pointsCost: tierDef.pointsRequired,
    approvalLevel: tierDef.approverEn,
    requestedAt: new Date().toISOString(),
    status: "Pending",
    approvedBy: null,
    fulfilledAt: null,
    balanceAtRequestTime: snapshot.balance,
  };
  db.redemptions.push(redemption);
  logActivity(db, {
    actorType: "member",
    actorId: membershipNumber,
    actorName: req.member.name,
    action: "redemption_requested",
    details: `${tierDef.rewardEn || "Tier " + tierDef.tier} (${tierDef.pointsRequired} pts)`,
  });
  writeDb(db);
  res.status(201).json({
    redemption,
    sufficientBalance: snapshot.balance >= tierDef.pointsRequired,
    currentBalance: snapshot.balance,
  });
});

app.get("/api/redemptions", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  let list = db.redemptions;
  if (req.query.status) list = list.filter((r) => r.status === req.query.status);
  const enriched = list.map((r) => ({
    ...r,
    member: publicMember(db.members[r.membershipNumber]),
    reward: ladderTier(db, r.tier),
    currentBalance: balanceSnapshot(db, r.membershipNumber).balance,
  }));
  res.json(enriched);
});

app.post("/api/redemptions/:id/status", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const { status } = req.body;
  const valid = ["Pending", "Approved", "Rejected", "Fulfilled"];
  if (!valid.includes(status)) return res.status(400).json({ error: "Invalid status" });
  const redemption = db.redemptions.find((r) => r.id === id);
  if (!redemption) return res.status(404).json({ error: "Redemption not found" });
  // /api/redeem only checks the member's balance at the moment they submit a
  // request - it does not (and can't) know about other Pending requests
  // from the same member/family pool that haven't been decided yet, since
  // totalRedeemed() only counts Approved/Fulfilled redemptions. That means
  // a member can have several Pending requests outstanding whose combined
  // cost exceeds their real balance, and nothing previously stopped an
  // admin from approving all of them, one by one, driving the balance
  // negative. Re-check right before a Pending/Rejected redemption is moved
  // to Approved/Fulfilled (using the balance as of right now, which does
  // reflect every other redemption already Approved/Fulfilled) so this
  // specific approval is still affordable.
  const movingIntoApproved = (status === "Approved" || status === "Fulfilled") && redemption.status !== "Approved" && redemption.status !== "Fulfilled";
  if (movingIntoApproved) {
    const snapshot = balanceSnapshot(db, redemption.membershipNumber);
    if (!snapshot || snapshot.balance < redemption.pointsCost) {
      return res.status(409).json({
        error: `This member's current balance (${snapshot ? snapshot.balance : 0}) no longer covers this reward's cost (${redemption.pointsCost}) - likely because another redemption was approved in the meantime.`,
      });
    }
  }
  redemption.status = status;
  // Recorded automatically from the logged-in admin's own account now,
  // instead of free-typed text - a real audit trail.
  redemption.approvedBy = `${req.staff.name} (${req.staff.username})`;
  if (status === "Fulfilled") redemption.fulfilledAt = new Date().toISOString();
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "redemption_status_changed",
    details: `Redemption #${id} → ${status} (${redemption.membershipNumber})`,
  });
  writeDb(db);
  res.json(redemption);
});

// -------------------------------------------------------------------------
// ADMIN OVERVIEW
// -------------------------------------------------------------------------
app.get("/api/admin/overview", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  res.json({
    totalMembers: Object.keys(db.members).length,
    totalEvents: db.events.length,
    totalRegistrations: db.registrations.length,
    totalCheckedIn: db.registrations.filter((r) => r.checkedIn).length,
    pendingRedemptions: db.redemptions.filter((r) => r.status === "Pending").length,
    totalStaffAccounts: Object.keys(db.staffAccounts).length,
  });
});

// -------------------------------------------------------------------------
// ACTIVITY LOG (admin-only report - see logActivity() near readDb() above)
// -------------------------------------------------------------------------
// Shared by both the in-app report and the .xlsx export below, so the two
// can never show different rows for the same filters. Returns newest-first.
function filterActivityLog(db, query) {
  let rows = db.activityLog.slice().reverse();
  const { actorType, q, action, from, to } = query;
  if (actorType) rows = rows.filter((r) => r.actorType === actorType);
  if (action) rows = rows.filter((r) => r.action === action);
  if (q) {
    const needle = String(q).trim().toLowerCase();
    if (needle) {
      rows = rows.filter(
        (r) =>
          (r.actorId || "").toLowerCase().includes(needle) ||
          (r.actorName || "").toLowerCase().includes(needle)
      );
    }
  }
  // `at` is a full ISO timestamp; from/to are plain "YYYY-MM-DD" dates from a
  // date-picker, so string comparison against just the date portion is
  // enough - no timezone-aware parsing needed for a same-day boundary check.
  if (from) rows = rows.filter((r) => r.at.slice(0, 10) >= from);
  if (to) rows = rows.filter((r) => r.at.slice(0, 10) <= to);
  return rows;
}
app.get("/api/admin/activity-log", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const rows = filterActivityLog(db, req.query);
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  // The distinct action tags seen across the WHOLE log (not just the current
  // filtered page) - the frontend uses this to populate the "Action" filter
  // dropdown with only tags that have ever actually occurred.
  const actions = Array.from(new Set(db.activityLog.map((r) => r.action))).sort();
  res.json({ entries: rows.slice(offset, offset + limit), total: rows.length, actions });
});

// Same filters as the report above, exported as a real .xlsx download (the
// SheetJS package this app already depends on for member import/export) -
// capped at ACTIVITY_LOG_MAX rows since that's the most the log ever holds.
app.get("/api/admin/activity-log/export.xlsx", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const rows = filterActivityLog(db, req.query).map((r) => ({
    Time: r.at,
    "User type": r.actorType === "member" ? "Member" : "Staff/Admin",
    "User ID": r.actorId,
    "User name": r.actorName,
    Action: r.action,
    Details: r.details,
  }));
  const sheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Activity Log");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="ahlawy-activity-log.xlsx"');
  res.send(buffer);
});

// Per-event registration/attendance breakdown for the admin dashboard - one
// row per event, newest first, with confirmed/waitlist/checked-in counts and
// the capacity the admin set (if any). Min is informational only (shown so
// the committee can see at a glance whether an event is under its target),
// it never blocks a registration.
app.get("/api/admin/dashboard", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const today = todayStr();
  const rows = db.events
    .filter((ev) => eventEndDate(ev) >= today && eventAccessCheck(db, req.staff, ev.id).ok)
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((ev) => {
      const regs = db.registrations.filter((r) => r.eventId === ev.id);
      const confirmed = regs.filter((r) => !r.waitlisted);
      const waitlist = regs.filter((r) => r.waitlisted);
      const checkedIn = confirmed.filter((r) => r.checkedIn);
      // Lets the dashboard show a tournament-status pill and an "Open
      // tournament" quick-jump per row without a separate round-trip per
      // event - hasChildren mirrors the same "no direct tournament of its
      // own" rule the Tournament dropdown already applies (see
      // isParentEventWithChildren() client-side / eventHasChildren() here).
      const tournament = findTournament(db, ev.id);
      return {
        eventId: ev.id,
        nameEn: ev.nameEn,
        nameAr: ev.nameAr,
        date: ev.date,
        minCapacity: ev.minCapacity,
        maxCapacity: ev.maxCapacity,
        confirmedCount: confirmed.length,
        waitlistCount: waitlist.length,
        checkedInCount: checkedIn.length,
        attendanceRate: confirmed.length ? Math.round((checkedIn.length / confirmed.length) * 100) : null,
        tournamentStatus: tournament ? tournament.status : null,
        tournamentFormat: tournament ? tournament.format : null,
        hasChildren: eventHasChildren(db, ev.id),
        ...registrationFields(db, ev),
      };
    });
  res.json(rows);
});

// Attendance rollup for a parent "event day": its own confirmed/checked-in
// counts (usually zero - eventHasChildren's own comment above notes members
// register for a specific sub-activity, not the poster event itself, once
// it has children) combined with every child activity's own counts, plus
// each child's individual numbers so the admin hub can show both the
// whole-day combined total and where it came from. The hierarchy is always
// exactly 2 levels deep (validateParentEventId forbids a child from itself
// becoming a parent), so this never needs to recurse.
app.get("/api/admin/events/:eventId/attendance-rollup", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const event = db.events.find((e) => e.id === eventId);
  if (!event) return res.status(404).json({ error: "Event not found" });

  function countsFor(id) {
    const regs = db.registrations.filter((r) => r.eventId === id);
    const confirmed = regs.filter((r) => !r.waitlisted);
    const checkedIn = confirmed.filter((r) => r.checkedIn);
    const waitlisted = regs.filter((r) => r.waitlisted);
    return { confirmedCount: confirmed.length, checkedInCount: checkedIn.length, waitlistCount: waitlisted.length };
  }

  const own = countsFor(eventId);
  const children = db.events
    .filter((e) => e.parentEventId === eventId)
    .map((e) => ({ eventId: e.id, nameEn: e.nameEn, nameAr: e.nameAr, ...countsFor(e.id) }));
  const combined = children.reduce(
    (acc, c) => ({
      confirmedCount: acc.confirmedCount + c.confirmedCount,
      checkedInCount: acc.checkedInCount + c.checkedInCount,
      waitlistCount: acc.waitlistCount + c.waitlistCount,
    }),
    { ...own }
  );

  res.json({ own, children, combined });
});

// Lists everyone on an event's waiting list, in join order, so the admin can
// decide who to promote first if a confirmed spot opens up.
app.get("/api/admin/events/:eventId/waitlist", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const rows = db.registrations
    .filter((r) => r.eventId === eventId && r.waitlisted)
    .sort((a, b) => a.registeredAt.localeCompare(b.registeredAt))
    .map((r) => {
      const member = publicMember(db.members[r.membershipNumber]);
      return { ...r, attendeeName: r.dependentName || (member ? member.name : ""), member };
    });
  res.json(rows);
});

// Moves one waitlisted registration to confirmed. Deliberately does not
// re-check maxCapacity - if the admin is promoting someone, it's because
// they know there's room (a spot freed up, or they raised the cap), and
// this is the manual override for that judgment call.
// Manual promote from the waiting list is allowed even when the event is full, but never silently: the
// first call is answered with 409 "over_capacity" (limit, how many are confirmed, the number that would fit
// everyone). The staff member then either raises the limit in the same step (raiseCapacityTo) or confirms
// going over it (force). Applies to people (maxCapacity) and to whole teams (maxTeams).
function capacityGateForPromote(db, event, isTeam, body, staff) {
  const cfg = isTeam ? (event.teamRegistration || {}) : event;
  const max = isTeam ? cfg.maxTeams : cfg.maxCapacity;
  if (max === null || max === undefined) return { ok: true };
  const confirmed = isTeam ? confirmedTeamCount(db, event.id) : confirmedRegistrationCount(db, event.id);
  if (confirmed < max) return { ok: true };
  const need = confirmed + 1;
  const raiseTo = body && body.raiseCapacityTo !== undefined ? Number(body.raiseCapacityTo) : NaN;
  const who = { actorType: "staff", actorId: staff.username, actorName: staff.name };
  if (Number.isFinite(raiseTo) && raiseTo >= need && raiseTo <= 100000) {
    if (isTeam) event.teamRegistration.maxTeams = Math.floor(raiseTo); else event.maxCapacity = Math.floor(raiseTo);
    logActivity(db, { ...who, action: "event_capacity_raised", details: `${event.nameEn} - ${isTeam ? "teams" : "places"} ${max} -> ${Math.floor(raiseTo)} (while promoting from the waiting list)` });
    return { ok: true, raised: { from: max, to: Math.floor(raiseTo) } };
  }
  if (body && body.force === true) {
    logActivity(db, { ...who, action: "waitlist_promoted_over_capacity", details: `${event.nameEn} - ${confirmed + 1} confirmed against a limit of ${max}` });
    return { ok: true, over: true };
  }
  return {
    ok: false,
    payload: {
      code: "over_capacity",
      error: `The event is full (${confirmed} of ${max} ${isTeam ? "teams" : "places"}). Confirming this ${isTeam ? "team" : "person"} goes over the limit - raise the capacity to ${need} first.`,
      maxCapacity: max, confirmed, suggested: need, unit: isTeam ? "teams" : "people", eventId: event.id,
    },
  };
}

app.post("/api/admin/registrations/:id/promote", requireStaffRole(["tournament"]), requireRegistrationAccess, (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const reg = db.registrations.find((r) => r.id === id);
  if (!reg) return res.status(404).json({ error: "No such registration" });
  if (!reg.waitlisted) return res.status(400).json({ error: "This registration isn't on a waiting list" });
  if (reg.teamId) return res.status(400).json({ code: "team_event", error: "This player is on a team that is on the waiting list - promote the whole team instead." });
  {
    const clash = exclusiveConflict(db, db.events.find((e) => e.id === reg.eventId), reg.membershipNumber, reg.dependentId);
    if (clash) {
      return res.status(409).json({
        code: "exclusive_event",
        error: `This person is already confirmed in ${clash.event ? clash.event.nameEn : "another event"} (same event code), so they can't be moved off the waiting list here. Cancel that registration first, or leave them on the waiting list.`,
      });
    }
  }
  const promoEvent = db.events.find((e) => e.id === reg.eventId);
  const gate = promoEvent ? capacityGateForPromote(db, promoEvent, false, req.body, req.staff) : { ok: true };
  if (!gate.ok) return res.status(409).json(gate.payload);
  reg.waitlisted = false;
  // Any WhatsApp stamp from before the promotion no longer counts as a real
  // confirmation - the person is only confirmed from now on.
  reg.whatsappConfirmedAt = null; reg.whatsappReminderAt = null; reg.whatsappDayOfAt = null;
  // If the capacity was raised by more than this one place, the next people in line fill the rest.
  const alsoMoved = gate.raised && promoEvent ? autoPromoteWaitlist(db, promoEvent) : { people: [], teams: [] };
  if (promoEvent) notifyMember(db, reg.membershipNumber, "promoted", evCtx(promoEvent, { attendee: reg.dependentName || "" }));
  writeDb(db);
  res.json({ ...reg, capacityRaised: gate.raised || null, overCapacity: !!gate.over, alsoPromoted: alsoMoved.people.length });
});

// Staff-side cancellation of a member's registration - same underlying
// effect as the member's own self-service cancel just above (remove the
// registration, auto-promote whoever's been longest on the waiting list
// into the now-open confirmed spot), but reachable from the Event Manage
// hub for when a member asks staff to pull them from an event, or a spot
// needs freeing up for any other reason. A short reason is required and
// kept in the activity log - this is someone else's registration being
// removed on their behalf, not the member's own action, so it needs an
// audit trail the self-cancel path doesn't.
app.post("/api/admin/registrations/:id/cancel", requireStaffRole(["tournament"]), requireRegistrationAccess, (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "Please enter a reason for this cancellation" });
  const reg = db.registrations.find((r) => r.id === id);
  if (!reg) return res.status(404).json({ error: "No such registration" });
  const tournament = findTournament(db, reg.eventId);
  if (tournamentIsGenerated(tournament) && !reg.waitlisted) {
    return res.status(400).json({
      error: "This event's tournament bracket has already been generated - cancelling this spot isn't safe. A full admin can remove it directly from the database if it really has to go.",
    });
  }
  const member = db.members[reg.membershipNumber];
  const attendeeName = reg.dependentName || (member ? member.name : reg.membershipNumber);
  db.registrations = db.registrations.filter((r) => r.id !== id);
  let promoted = null;
  let promotedTeam = null;
  const teamEvent = db.events.find((e) => e.id === reg.eventId);
  if (teamEvent && teamEvent.teamRegistration) {
    promotedTeam = handleTeamRegistrationRemoved(db, teamEvent, reg);
  } else if (!reg.waitlisted) {
    // The longest-waiting person moves up - but only while the event's CURRENT limit has room (an event that
    // was pushed over its limit by hand stays put until enough places are free). Same function as when the
    // capacity is raised, so it never exceeds the maximum.
    promoted = autoPromoteWaitlist(db, teamEvent || db.events.find((e) => e.id === reg.eventId) || { id: reg.eventId, maxCapacity: null }).people[0] || null;
  }
  const event = db.events.find((e) => e.id === reg.eventId);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "registration_cancelled_by_staff",
    details: `${attendeeName} - ${event ? event.nameEn : "Event"} - reason: ${reason}${
      promoted ? ` - waiting-list spot opened up for membership ${promoted.membershipNumber}` : ""
    }`,
  });
  writeDb(db);
  res.json({ ok: true, promoted: !!promoted, promotedTeam: promotedTeam ? promotedTeam.name : null, attendeeName });
});

// -------------------------------------------------------------------------
// MEMBERS: admin roster, import/export, bulk-invite to an event
// -------------------------------------------------------------------------

// Full member roster for the admin UI - used both to browse/search who's in
// the system and to pick who to invite to an event. Never includes password
// hashes.
app.get("/api/admin/members", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const rows = Object.values(db.members)
    .filter((m) => !m.archivedAt)
    .map((m) => ({
      membershipNumber: m.membershipNumber,
      name: m.name,
      phone: m.phone || "",
      familyGroup: m.familyGroup || "",
      uid: m.uid || "",
      dependentUids: (m.dependents || []).map((d) => d.uid).filter(Boolean),
      ageGroup: m.ageGroup || "",
      ...ageFields(m),
      hasLoggedInAccount: !!m.passwordHash,
      hasClaimCode: !!m.claimCodeHash,
      dependentsCount: (m.dependents || []).length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json(rows);
});

// ------------------------------------------------ member credentials (admin) --
// Passwords are stored hashed, so an existing one can never be read back.
// Instead the admin issues a NEW temporary password for a member right when
// they are about to send it (WhatsApp click-to-chat on the admin's own
// device); the member must replace it at first login. The temporary
// password is returned once, never logged and never stored in clear.
const TEMP_PW_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"; // no 0/O/1/l/I
function generateTempPassword(len = 10) {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += TEMP_PW_ALPHABET[bytes[i] % TEMP_PW_ALPHABET.length];
  return out;
}
app.post("/api/admin/members/:membershipNumber/send-credentials", requireStaffRole("admin"), async (req, res) => {
  const num = req.params.membershipNumber;
  const peek = req.db.members[num];
  if (!peek) return res.status(404).json({ error: "No member found with that membership number" });
  if (peek.archivedAt) return res.status(409).json({ error: "This member is archived - restore the member first" });
  if (!String(peek.phone || "").replace(/\D/g, "")) return res.status(400).json({ error: "This member has no phone number on file" });
  if (peek.passwordHash && req.body && req.body.replaceExisting !== true) {
    return res.status(409).json({
      error: "This member already has a password. Issuing new login details will replace it.",
      needsConfirm: true,
    });
  }
  const tempPassword = generateTempPassword();
  // Hash before re-reading the db - see the comment above POST /api/auth/signup.
  const passwordHash = await bcrypt.hash(tempPassword, 10);
  const db = readDb();
  const member = db.members[num];
  if (!member || member.archivedAt) return res.status(404).json({ error: "No member found with that membership number" });
  member.passwordHash = passwordHash;
  member.mustChangePassword = true;
  member.credentialsIssuedAt = new Date().toISOString();
  closeResetRequests(db, num, req.staff, "credentials_issued");
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "member.credentials_issued",
    details: `${member.name} (#${num})`,
  });
  writeDb(db);
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    membershipNumber: num,
    name: member.name,
    phone: member.phone || "",
    tempPassword,
    loginUrl: `${req.protocol}://${req.get("host")}/`,
  });
});

// ----------------------------------------- ask a member for a date of birth --
// For members / family members who still have no date of birth on file. Like
// the credentials flow, the admin sends it from their OWN WhatsApp one chat at
// a time (click-to-chat); this endpoint only works out who is missing, stamps
// "asked on", and hands back the phone number at the moment of sending.
app.post("/api/admin/members/:membershipNumber/birthdate-request", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const num = req.params.membershipNumber;
  const member = db.members[num];
  if (!member) return res.status(404).json({ error: "No member found with that membership number" });
  if (member.archivedAt) return res.status(409).json({ error: "This member is archived - restore the member first" });
  if (!String(member.phone || "").replace(/\D/g, "")) return res.status(400).json({ error: "This member has no phone number on file" });
  const missing = [];
  if (!member.birthDate) missing.push({ name: member.name, self: true });
  for (const d of member.dependents || []) if (!d.birthDate) missing.push({ name: d.name, self: false });
  if (!missing.length) return res.status(409).json({ error: "Everyone on this account already has a date of birth on file", nothingMissing: true });
  member.birthRequestAt = new Date().toISOString();
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "birthdate_requested",
    details: `${member.name} (#${num}) - missing: ${missing.map((x) => x.name).join(", ")}`,
  });
  writeDb(db);
  res.json({
    ok: true,
    membershipNumber: num,
    name: member.name,
    phone: member.phone || "",
    missing,
    birthRequestAt: member.birthRequestAt,
    loginUrl: `${req.protocol}://${req.get("host")}/`,
  });
});

// ------------------------------------------------------ points start date --
// Non-destructive cutoff: events dated before the chosen start event earn no
// points and redemptions requested before it are ignored. History stays in
// the database, and clearing the setting brings every old point back.
function pointsStartInfo(db) {
  const ev = db.settings.pointsStartEventId != null ? db.events.find((e) => e.id === db.settings.pointsStartEventId) : null;
  return {
    eventId: ev ? ev.id : null,
    date: db.settings.pointsStartDate || "",
    nameEn: ev ? ev.nameEn : "",
    nameAr: ev ? ev.nameAr : "",
  };
}
app.get("/api/admin/points-start", requireStaffRole("admin"), (req, res) => {
  res.json(pointsStartInfo(req.db));
});
// What would change if this event became the start: used for the confirm box.
app.get("/api/admin/points-start/preview", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const ev = db.events.find((e) => e.id === Number(req.query.eventId));
  if (!ev) return res.status(404).json({ error: "No such event" });
  const date = String(ev.date);
  const saved = db.settings.pointsStartDate;
  db.settings.pointsStartDate = ""; // raw points, request-local copy (never written)
  let pointsRemoved = 0;
  let checkInsAffected = 0;
  for (const r of db.registrations) {
    if (!r.checkedIn) continue;
    const rev = db.events.find((e) => e.id === r.eventId);
    if (!rev || String(rev.date) >= date) continue;
    checkInsAffected++;
    pointsRemoved += registrationPoints(db, r);
  }
  db.settings.pointsStartDate = saved;
  const redemptionsIgnored = db.redemptions.filter((r) => String(r.requestedAt || "").slice(0, 10) < date).length;
  res.json({ eventId: ev.id, date, nameEn: ev.nameEn, nameAr: ev.nameAr, checkInsAffected, pointsRemoved, redemptionsIgnored });
});
app.put("/api/admin/points-start", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const raw = req.body && req.body.eventId;
  if (raw === null || raw === undefined || raw === "") {
    db.settings.pointsStartDate = "";
    db.settings.pointsStartEventId = null;
  } else {
    const ev = db.events.find((e) => e.id === Number(raw));
    if (!ev) return res.status(404).json({ error: "No such event" });
    db.settings.pointsStartDate = String(ev.date);
    db.settings.pointsStartEventId = ev.id;
  }
  const info = pointsStartInfo(db);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "points.start_set",
    details: info.date ? `Points count from ${info.nameEn} (${info.date})` : "Points start date cleared - all history counts again",
  });
  writeDb(db);
  res.json(info);
});

// ------------------------------------------------- manual points editing --
// Admin-only correction of a member's points: add / subtract a number, or set
// the balance to a target. Points are shared inside a family pool, so the
// change applies to the pooled balance. Every change keeps a reason and is
// listed in the member's details and the activity log.
app.post("/api/admin/members/:membershipNumber/points-adjust", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const num = req.params.membershipNumber;
  const member = db.members[num];
  if (!member) return res.status(404).json({ error: "No member found with that membership number" });
  if (member.archivedAt) return res.status(409).json({ error: "This member is archived" });
  if (req.body.mode !== "set" && req.body.mode !== "add") {
    return res.status(400).json({ error: "Mode must be add or set" });
  }
  const mode = req.body.mode;
  const amount = Number(req.body.amount);
  if (!Number.isInteger(amount) || Math.abs(amount) > 1000000) return res.status(400).json({ error: "Enter a whole number of points" });
  if (mode === "set" && amount < 0) return res.status(400).json({ error: "The balance can't be negative" });
  const reason = String(req.body.reason || "").trim().slice(0, 200);
  if (!reason) return res.status(400).json({ error: "Please write a reason for this change" });
  const snap = balanceSnapshot(db, num);
  const delta = mode === "set" ? amount - snap.balance : amount;
  if (delta === 0) return res.status(400).json({ error: "That doesn't change the balance" });
  if (snap.balance + delta < 0) return res.status(400).json({ error: "The balance can't go below zero" });
  const adjustment = {
    id: db.nextIds.pointAdjustment++,
    membershipNumber: num,
    delta,
    reason,
    createdAt: new Date().toISOString(),
    by: req.staff.username,
    byName: req.staff.name,
  };
  db.pointAdjustments.push(adjustment);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "points.adjusted",
    details: `${member.name} (#${num}): ${delta > 0 ? "+" : ""}${delta} - ${reason}`,
  });
  writeDb(db);
  const after = balanceSnapshot(db, num);
  res.json({ ok: true, balance: after.balance, familyPooled: after.familyPooled, adjustment });
});

// ---------------------------------------- archive / restore / delete members --
// Archive hides a member and blocks login (reversible). Permanent delete is
// only possible for an archived member, needs the word DELETE as typed
// confirmation, and removes the member with their registrations, reward
// requests, chat and point corrections. Both refuse while the member still has
// upcoming registrations; delete also refuses for tournament participants
// (their results are part of the tournament record).
function dropMemberSessions(num) {
  let changed = false;
  for (const [token, sess] of sessions) {
    if (sess.type === "member" && sess.id === num) {
      sessions.delete(token);
      changed = true;
    }
  }
  if (changed) persistSessions();
}
app.post("/api/admin/members/bulk", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const action = req.body.action;
  if (!["archive", "restore", "delete"].includes(action)) return res.status(400).json({ error: "Unknown action" });
  const list = Array.isArray(req.body.membershipNumbers) ? [...new Set(req.body.membershipNumbers.map((x) => String(x)))] : [];
  if (!list.length) return res.status(400).json({ error: "Choose at least one member" });
  if (list.length > 500) return res.status(400).json({ error: "Choose at most 500 members at a time" });
  if (action === "delete" && req.body.confirm !== "DELETE") return res.status(400).json({ error: "Type DELETE to confirm" });
  const today = todayStr();
  const results = [];
  const droppedSessions = [];
  for (const num of list) {
    const m = db.members[num];
    if (!m) { results.push({ membershipNumber: num, ok: false, error: "Not found" }); continue; }
    const regs = db.registrations.filter((r) => r.membershipNumber === num);
    if (action === "restore") {
      if (!m.archivedAt) { results.push({ membershipNumber: num, ok: false, error: "Not archived" }); continue; }
      delete m.archivedAt;
      delete m.archivedBy;
      logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "member.restored", details: `${m.name} (#${num})` });
      results.push({ membershipNumber: num, ok: true });
      continue;
    }
    if (action === "archive") {
      if (m.archivedAt) { results.push({ membershipNumber: num, ok: false, error: "Already archived" }); continue; }
    } else if (!m.archivedAt) {
      results.push({ membershipNumber: num, ok: false, error: "Archive the member first" });
      continue;
    }
    const upcoming = regs.filter((r) => {
      const ev = db.events.find((e) => e.id === r.eventId);
      return ev && eventEndDate(ev) >= today;
    });
    if (upcoming.length) {
      results.push({ membershipNumber: num, ok: false, error: `Has ${upcoming.length} upcoming registration(s) - cancel them first` });
      continue;
    }
    if (action === "archive") {
      if (db.redemptions.some((r) => r.membershipNumber === num && r.status === "Pending")) {
        results.push({ membershipNumber: num, ok: false, error: "Has a pending reward request - resolve it first" });
        continue;
      }
      m.archivedAt = new Date().toISOString();
      m.archivedBy = req.staff.username;
      droppedSessions.push(num);
      logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "member.archived", details: `${m.name} (#${num})` });
      results.push({ membershipNumber: num, ok: true });
      continue;
    }
    // delete
    if (regs.some((r) => findTournament(db, r.eventId))) {
      results.push({ membershipNumber: num, ok: false, error: "Took part in a tournament - keep the member archived" });
      continue;
    }
    db.registrations = db.registrations.filter((r) => r.membershipNumber !== num);
    db.redemptions = db.redemptions.filter((r) => r.membershipNumber !== num);
    db.chatMessages = db.chatMessages.filter((c) => c.membershipNumber !== num);
    db.pointAdjustments = db.pointAdjustments.filter((a) => a.membershipNumber !== num);
    delete db.members[num];
    droppedSessions.push(num);
    logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "member.deleted", details: `${m.name} (#${num}) - ${regs.length} registration(s) removed` });
    results.push({ membershipNumber: num, ok: true });
  }
  writeDb(db);
  droppedSessions.forEach(dropMemberSessions);
  res.json({ results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length });
});

// Adds a single new member directly - for the common "just one or two
// people" case where building/uploading an .xlsx via the import endpoint
// above would be overkill. Deliberately rejects an already-used membership
// number (409) rather than upserting like import does: this is an explicit
// "create new" action, so a collision almost certainly means the admin
// meant to search for the existing member (e.g. via the invite table or the
// per-event hub) instead of silently overwriting them.
app.post("/api/admin/members", requireStaffRole("admin"), async (req, res) => {
  const membershipNumber = String(req.body.membershipNumber || "").trim();
  const name = String(req.body.name || "").trim();
  const phone = String(req.body.phone || "").trim();
  const familyGroup = String(req.body.familyGroup || "").trim();
  const birthDate = AgeUtils.parseBirthDate(req.body.birthDate);
  if (req.body.birthDate && !birthDate) return res.status(400).json({ error: "Please enter a valid date of birth" });
  const ageGroup = birthDate ? AgeUtils.ageInfo({ birthDate }).ageGroup : sanitizeAgeGroup(req.body.ageGroup);
  // Optional claim code - a secret the committee hands this member through
  // some channel OTHER than their printed club card (text message, a slip
  // of paper, in person), separate from the membershipNumber itself (which
  // IS printed on the card and isn't secret). When set, claiming this
  // profile at sign-up (see /api/auth/signup) requires typing this code
  // too, on top of the existing phone-match check - closing the gap where
  // anyone who only knew/saw the card number could otherwise claim the
  // profile. Hashed immediately, same as a password, so it's never stored
  // or shown back in plain text - if it's lost, the admin sets a new one.
  const trimmedClaimCode = String(req.body.claimCode || "").trim();
  if (trimmedClaimCode && trimmedClaimCode.length < MIN_PIN_LENGTH) {
    return res.status(400).json({ error: `Claim code must be at least ${MIN_PIN_LENGTH} characters` });
  }
  const claimCodeHash = trimmedClaimCode ? await bcrypt.hash(trimmedClaimCode, 10) : null;
  if (!membershipNumber || !name) {
    return res.status(400).json({ error: "Membership number and name are required" });
  }
  // Re-read right before the write - see the comment in POST /api/auth/login.
  const db = readDb();
  if (db.members[membershipNumber]) {
    return res.status(409).json({ error: "A member with this membership number already exists" });
  }
  db.members[membershipNumber] = {
    membershipNumber,
    name,
    familyGroup,
    phone,
    ageGroup,
    birthDate,
    passwordHash: null,
    claimCodeHash,
    dependents: [],
    nickname: "",
    // Used by the management dashboard's club-growth chart. Only tracked
    // going forward (added in the same change as that dashboard) - members
    // created before this field existed simply have no createdAt, and the
    // dashboard buckets those into a "before tracking" baseline instead of
    // guessing a date for them.
    createdAt: new Date().toISOString(),
    accountCreatedAt: null,
  };
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "member_added",
    details: `${name} (#${membershipNumber})`,
  });
  writeDb(db);
  res.status(201).json({
    member: { membershipNumber, name, phone, familyGroup, ageGroup, hasLoggedInAccount: false, hasClaimCode: !!claimCodeHash, dependentsCount: 0 },
  });
});

// Admin equivalent of the member self-service family link/unlink above (see
// linkFamilyGroups()/unlinkFamilyMember() there) - lets staff pool any
// number of EXISTING member accounts into one shared family group directly
// from the Member Directory, without needing either member to be logged in
// or to already know each other's membership number. Typical use: a family
// member gets their own membership number and login (so they can register
// for events themselves) but should still share the family's points - link
// them here once, or call this again with a third/fourth account to grow
// the same group.
// ------------------------------------------- admin: edit a member's details --
// Lets the admin correct a member's details - including the membership number
// (which is also the member's login id) - and optionally issue a fresh
// temporary password in the same step. Everything that points at the old
// membership number (registrations, point corrections, reward requests, chat)
// moves with it. The member's open sessions are closed; at the next login the
// member must review what changed, confirm it and choose a new password
// (POST /api/me/details/confirm). Body: { name, phone, email, memberType,
// relationshipToMain, familyGroup, newMembershipNumber, issueLogin }.
const MEMBER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
function renameMemberAccount(db, oldNum, newNum) {
  const member = db.members[oldNum];
  const soleOwnerOfCard = member.clubId === oldNum &&
    !Object.values(db.members).some((m) => m !== member && m.clubId === oldNum);
  delete db.members[oldNum];
  member.membershipNumber = newNum;
  // A single-account member's printed card number follows the rename; a card
  // shared with other family accounts stays as it is so the pool is untouched.
  if (soleOwnerOfCard) member.clubId = newNum;
  db.members[newNum] = member;
  for (const r of db.registrations) if (r.membershipNumber === oldNum) r.membershipNumber = newNum;
  for (const a of db.pointAdjustments || []) if (a.membershipNumber === oldNum) a.membershipNumber = newNum;
  for (const r of db.redemptions || []) if (r.membershipNumber === oldNum) r.membershipNumber = newNum;
  for (const c of db.chatMessages || []) if (c.membershipNumber === oldNum) c.membershipNumber = newNum;
  for (const n of db.notifications || []) if (n.to === oldNum) n.to = newNum;
  for (const t of db.resetTokens || []) if (t.membershipNumber === oldNum) t.membershipNumber = newNum;
}
app.put("/api/admin/members/:membershipNumber/details", requireStaffRole("admin"), async (req, res) => {
  const oldNum = req.params.membershipNumber;
  const body = req.body || {};
  const peek = req.db.members[oldNum];
  if (!peek) return res.status(404).json({ error: "No member found with that membership number" });
  const name = body.name === undefined ? peek.name : String(body.name || "").trim().slice(0, 120);
  if (!name) return res.status(400).json({ error: "Name is required" });
  const phone = body.phone === undefined ? (peek.phone || "") : String(body.phone || "").trim().slice(0, 30);
  const email = body.email === undefined ? (peek.email || "") : String(body.email || "").trim().slice(0, 120);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Please enter a valid email address" });
  const memberType = body.memberType === undefined ? (peek.memberType || "main") : body.memberType;
  if (memberType !== "main" && memberType !== "follower") return res.status(400).json({ error: "Member type must be main or follower" });
  const relationshipToMain = memberType === "main" ? "" : (body.relationshipToMain === undefined ? (peek.relationshipToMain || "") : String(body.relationshipToMain || "").trim().slice(0, 60));
  const familyGroup = body.familyGroup === undefined ? (peek.familyGroup || "") : String(body.familyGroup || "").trim().slice(0, 80);
  const newNum = body.newMembershipNumber === undefined || body.newMembershipNumber === "" ? oldNum : String(body.newMembershipNumber).trim();
  const renaming = newNum !== oldNum;
  if (renaming) {
    if (!MEMBER_ID_RE.test(newNum)) return res.status(400).json({ error: "Membership number may contain only letters, digits, dot, dash and underscore (max 40)" });
    if (req.db.members[newNum]) return res.status(409).json({ error: "Another member already uses this membership number" });
    if (Object.values(req.db.members).some((m) => m.membershipNumber !== oldNum && m.clubId === newNum)) {
      return res.status(409).json({ error: "This number is the club card of another family - choose a different number" });
    }
  }
  const issueLogin = body.issueLogin === true;
  if (issueLogin && !String(phone).replace(/\D/g, "")) return res.status(400).json({ error: "A phone number is needed to send the login details" });
  const tempPassword = issueLogin ? generateTempPassword() : null;
  // Hash before re-reading the db - see the comment above POST /api/auth/signup.
  const passwordHash = tempPassword ? await bcrypt.hash(tempPassword, 10) : null;
  const db = readDb();
  const member = db.members[oldNum];
  if (!member) return res.status(404).json({ error: "No member found with that membership number" });
  if (renaming && (db.members[newNum] || Object.values(db.members).some((m) => m.membershipNumber !== oldNum && m.clubId === newNum))) {
    return res.status(409).json({ error: "Another member already uses this membership number" });
  }
  const changes = [];
  const track = (field, from, to) => { if (String(from || "") !== String(to || "")) changes.push({ field, from: String(from || ""), to: String(to || "") }); };
  track("name", member.name, name);
  track("phone", member.phone, phone);
  track("email", member.email, email);
  track("memberType", member.memberType || "main", memberType);
  track("relationshipToMain", member.relationshipToMain, relationshipToMain);
  track("familyGroup", member.familyGroup, familyGroup);
  track("membershipNumber", oldNum, newNum);
  member.name = name;
  member.phone = phone;
  member.email = email;
  member.memberType = memberType;
  member.relationshipToMain = relationshipToMain;
  member.familyGroup = familyGroup;
  if (renaming) renameMemberAccount(db, oldNum, newNum);
  const hasLogin = !!member.passwordHash || !!passwordHash;
  if (passwordHash) {
    member.passwordHash = passwordHash;
    member.mustChangePassword = true;
    member.credentialsIssuedAt = new Date().toISOString();
  }
  // Only an account that can actually log in has anything to confirm; a
  // profile nobody has claimed yet simply carries the new details.
  const needsConfirm = hasLogin && (changes.length > 0 || !!passwordHash);
  if (needsConfirm) {
    member.detailsConfirmPending = true;
    const prev = member.pendingDetailsChange && Array.isArray(member.pendingDetailsChange.changes) ? member.pendingDetailsChange.changes : [];
    // Keep the ORIGINAL value of each field across several edits before confirmation.
    const merged = new Map(prev.map((c) => [c.field, { ...c }]));
    for (const c of changes) {
      const was = merged.get(c.field);
      merged.set(c.field, { field: c.field, from: was ? was.from : c.from, to: c.to });
    }
    member.pendingDetailsChange = {
      at: new Date().toISOString(),
      by: req.staff.name,
      previousMembershipNumber: (member.pendingDetailsChange && member.pendingDetailsChange.previousMembershipNumber) || (renaming ? oldNum : ""),
      newPassword: !!passwordHash || !!(member.pendingDetailsChange && member.pendingDetailsChange.newPassword),
      changes: [...merged.values()].filter((c) => c.from !== c.to),
    };
  }
  if (changes.length === 0 && !passwordHash) return res.status(400).json({ error: "Nothing was changed" });
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "member.details_edited",
    details: `${name} (#${newNum}): ${changes.map((c) => c.field).join(", ") || "-"}${passwordHash ? " + new temporary password" : ""}`,
  });
  writeDb(db);
  // The member signs in again with the new details (the old session may name
  // the old membership number, and a new password was just issued).
  if (renaming || passwordHash || needsConfirm) dropMemberSessions(oldNum);
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    membershipNumber: newNum,
    name: member.name,
    phone: member.phone || "",
    changes: changes.map((c) => c.field),
    tempPassword,
    detailsConfirmPending: !!member.detailsConfirmPending,
    loginUrl: `${req.protocol}://${req.get("host")}/`,
  });
});

// Sets (or clears, with "") the date of birth of a member or one of their
// family members. The age group follows automatically. Body: { birthDate,
// dependentId? }. Used by the Members editor and by the birthdates file tool.
function setBirthDate(db, staff, membershipNumber, dependentId, rawBirth) {
  const member = db.members[String(membershipNumber)];
  if (!member) return { status: 404, error: "Member not found" };
  const clearing = rawBirth === "" || rawBirth === null;
  const bd = clearing ? "" : AgeUtils.parseBirthDate(rawBirth);
  if (!clearing && !bd) return { status: 400, error: "Please enter a valid date of birth (not in the future, year 1900 or later)" };
  let target = member;
  if (dependentId !== undefined && dependentId !== null && dependentId !== "") {
    target = (member.dependents || []).find((d) => d.id === Number(dependentId));
    if (!target) return { status: 404, error: "Family member not found" };
  }
  const before = target.birthDate || "";
  target.birthDate = bd;
  if (bd) target.ageGroup = AgeUtils.ageInfo(target).ageGroup;
  logActivity(db, {
    actorType: "staff",
    actorId: staff.id || staff.username,
    actorName: staff.name,
    action: "member.birth_date_set",
    details: `${target.name} (${member.membershipNumber}) ${before || "-"} -> ${bd || "-"}`,
  });
  return { status: 200, birthDate: bd, ...ageFields(target), ageGroup: target.ageGroup || "" };
}
app.put("/api/admin/members/:membershipNumber/birth-date", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const r = setBirthDate(db, req.staff, req.params.membershipNumber, req.body.dependentId, req.body.birthDate === undefined ? undefined : req.body.birthDate);
  if (r.status !== 200) return res.status(r.status).json({ error: r.error });
  writeDb(db);
  const { status, ...out } = r;
  res.json({ ok: true, ...out });
});

// Sets the gender of a member or one of their family members. Body:
// { gender: "male"|"female", dependentId? }.
app.put("/api/admin/members/:membershipNumber/gender", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const member = db.members[String(req.params.membershipNumber)];
  if (!member) return res.status(404).json({ error: "No member found with that membership number" });
  const g = sanitizeGender(req.body && req.body.gender);
  if (!g) return res.status(400).json({ error: "Please select male or female" });
  let target = member;
  if (req.body.dependentId != null && req.body.dependentId !== "") {
    target = (member.dependents || []).find((d) => d.id === Number(req.body.dependentId));
    if (!target) return res.status(404).json({ error: "No such family member" });
  }
  const before = target.gender || "";
  target.gender = g;
  logActivity(db, {
    actorType: "staff", actorId: req.staff.username, actorName: req.staff.name,
    action: "member.gender_set",
    details: `${target.name} (#${member.membershipNumber}): ${before || "-"} -> ${g}`,
  });
  writeDb(db);
  res.json({ ok: true, gender: g });
});

// Lets an admin set/fix the age group of a member or one of their family
// members (dependents) - used to fill in accounts created before age group
// became mandatory. Body: { ageGroup, dependentId? }. Cannot be cleared.
app.put("/api/admin/members/:membershipNumber/age-group", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const member = db.members[String(req.params.membershipNumber)];
  if (!member) return res.status(404).json({ error: "Member not found" });
  const ag = sanitizeAgeGroup(req.body.ageGroup);
  if (!ag) return res.status(400).json({ error: "Please select a valid age group" });
  let targetName = member.name;
  if (req.body.dependentId !== undefined && req.body.dependentId !== null && req.body.dependentId !== "") {
    const dep = (member.dependents || []).find((d) => d.id === Number(req.body.dependentId));
    if (!dep) return res.status(404).json({ error: "Family member not found" });
    if (dep.birthDate) return res.status(409).json({ error: "This person has a date of birth on file - the age group is calculated from it" });
    dep.ageGroup = ag;
    targetName = dep.name;
  } else {
    if (member.birthDate) return res.status(409).json({ error: "This person has a date of birth on file - the age group is calculated from it" });
    member.ageGroup = ag;
  }
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.id,
    actorName: req.staff.name,
    action: "member.age_group_set",
    details: `${targetName} (${member.membershipNumber}) -> ${ag}`,
  });
  writeDb(db);
  res.json({ ok: true, ageGroup: ag });
});

app.post("/api/admin/members/:membershipNumber/family/link", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const me = db.members[req.params.membershipNumber];
  if (!me) return res.status(404).json({ error: "No such member" });
  const otherId = String(req.body.membershipNumber || "").trim();
  if (!otherId) return res.status(400).json({ error: "The other member's club ID is required" });
  const other = db.members[otherId];
  if (!other) return res.status(404).json({ error: "No club member found with that ID" });
  const result = linkFamilyGroups(db, me, other);
  if (!result.ok) {
    return res.status(result.status).json({
      error: result.conflict
        ? "Both members are already linked to different family groups - unlink one from its current group first, then relink."
        : result.error,
    });
  }
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "family_linked",
    details: `${me.name} (#${me.membershipNumber}) + ${other.name} (#${other.membershipNumber})`,
  });
  writeDb(db);
  res.json({
    familyGroup: result.sharedGroup,
    poolMembers: membersInPool(db, poolingKey(db, me.membershipNumber)).map((m) => ({
      membershipNumber: m.membershipNumber,
      name: m.name,
    })),
  });
});

app.post("/api/admin/members/:membershipNumber/family/unlink", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const me = db.members[req.params.membershipNumber];
  if (!me) return res.status(404).json({ error: "No such member" });
  const targetId = String(req.body.membershipNumber || "").trim();
  if (!targetId) return res.status(400).json({ error: "The member's club ID is required" });
  const target = db.members[targetId];
  if (!target) return res.status(404).json({ error: "No club member found with that ID" });
  const result = unlinkFamilyMember(db, me, target);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "family_unlinked",
    details: `${target.name} (#${target.membershipNumber}) removed from ${me.name}'s (#${me.membershipNumber}) family group`,
  });
  writeDb(db);
  res.json({
    poolMembers: membersInPool(db, poolingKey(db, me.membershipNumber)).map((m) => ({
      membershipNumber: m.membershipNumber,
      name: m.name,
    })),
  });
});

// Plain-English labels for the export column / what the import parser below
// accepts back - kept in sync with VALID_AGE_GROUPS and the client-side
// ageGroup dropdown options (see AGE_GROUP_LABEL_KEYS in app.js).
const AGE_GROUP_EXPORT_LABELS = {
  under12: "Kids (Under 12)",
  "12to17": "Youth (12-17)",
  "18to45": "Adults (18-45)",
  "46plus": "Masters (46+)",
};
const AGE_GROUP_IMPORT_LOOKUP = {
  "kids (under 12)": "under12",
  "under 12": "under12",
  kids: "under12",
  "youth (12-17)": "12to17",
  "teens (12-17)": "12to17",
  youth: "12to17",
  "12-17": "12to17",
  teens: "12to17",
  "adults (18-45)": "18to45",
  "18-45": "18to45",
  adults: "18to45",
  "masters (46+)": "46plus",
  "seniors (46+)": "46plus",
  masters: "46plus",
  "46+": "46plus",
  seniors: "46plus",
};
// Also accepts the raw internal codes (under12/12to17/18to45/46plus), so a
// roster exported from here always re-imports cleanly.
function parseAgeGroupCell(raw) {
  const normalized = String(raw || "").trim().toLowerCase();
  if (!normalized) return "";
  if (VALID_AGE_GROUPS.includes(normalized)) return normalized;
  return AGE_GROUP_IMPORT_LOOKUP[normalized] || "";
}

// Exports the member roster as an .xlsx file. Re-importing this same file
// (see below) is a safe no-op for anyone unchanged, so this also doubles as
// a simple backup/round-trip format.
app.get("/api/admin/members/export", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const rows = Object.values(db.members).map((m) => ({
    "Membership Number": m.membershipNumber,
    Name: m.name,
    Phone: m.phone || "",
    "Family Group": m.familyGroup || "",
    "Age Group": AGE_GROUP_EXPORT_LABELS[AgeUtils.ageInfo(m).ageGroup] || "",
    "Birth Date": AgeUtils.ageInfo(m).birthDate,
    "Birth Year": AgeUtils.ageInfo(m).birthYear || "",
    Age: AgeUtils.ageInfo(m).age == null ? "" : AgeUtils.ageInfo(m).age,
    Gender: sanitizeGender(m.gender),
  }));
  const sheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Members");
  // Family members on a second sheet (the importer only reads the first one).
  const famRows = [];
  for (const m of Object.values(db.members)) {
    for (const d of m.dependents || []) {
      const i = AgeUtils.ageInfo(d);
      famRows.push({
        "Membership Number": m.membershipNumber,
        "Member Name": m.name,
        "Family Member": d.name,
        Relationship: d.relationship || "",
        "Age Group": AGE_GROUP_EXPORT_LABELS[i.ageGroup] || "",
        "Birth Date": i.birthDate,
        "Birth Year": i.birthYear || "",
        Age: i.age == null ? "" : i.age,
      });
    }
  }
  if (famRows.length) XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(famRows), "Family members");
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="ahlawy-members.xlsx"');
  res.send(buffer);
});

// A spreadsheet cell (Excel serial number, JS Date or text) -> { iso, problem }.
function sheetCellToISO(v) {
  if (typeof v === "number" && v > 59 && v < 3000000) {
    const o = XLSX.SSF.parse_date_code(v);
    if (o) return AgeUtils.parseSheetDate({ y: o.y, m: o.m, d: o.d });
  }
  if (typeof v === "string" && /^\d{5,7}(\.\d+)?$/.test(v.trim())) {
    const o = XLSX.SSF.parse_date_code(Number(v));
    if (o) return AgeUtils.parseSheetDate({ y: o.y, m: o.m, d: o.d });
  }
  return AgeUtils.parseSheetDate(v);
}

// Reads a "name + date of birth" sheet. Works with or without a header row
// (the club's list has none): the name is the first text cell that is not a
// date, the date is the first cell that is a date. An optional membership
// number column (header "Membership Number") pins a row to one account.
function parseBirthSheet(workbook) {
  const sheetName = workbook.SheetNames[0];
  const grid = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, raw: true, defval: "" });
  const isDateCell = (c) => c !== "" && (typeof c === "number" ? c > 59 : c instanceof Date || (typeof c === "string" && AgeUtils.parseSheetDate(c).problem !== "format"));
  const HEADER_RE = /name|الاسم|اسم|birth|dob|date|ميلاد|تاريخ|membership|عضوية/i;
  let start = 0;
  let cols = null;
  if (grid.length) {
    const first = grid[0].map((c) => (typeof c === "string" ? c.trim() : c));
    const looksHeader = first.some((c) => typeof c === "string" && HEADER_RE.test(c)) && !first.some((c) => typeof c === "number" || c instanceof Date);
    if (looksHeader) {
      start = 1;
      cols = { name: -1, date: -1, mn: -1 };
      first.forEach((c, i) => {
        const k = String(c).toLowerCase().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
        if (cols.mn < 0 && /membership|عضوية|member no|^id$/.test(k)) cols.mn = i;
        else if (cols.date < 0 && /birth|dob|date|ميلاد|تاريخ/.test(k)) cols.date = i;
        else if (cols.name < 0 && /name|الاسم|اسم/.test(k)) cols.name = i;
      });
    }
  }
  const rows = [];
  for (let i = start; i < grid.length; i++) {
    const cells = grid[i];
    if (!cells.some((c) => String(c).trim() !== "")) continue;
    let name = "";
    let dateCell = "";
    let mn = "";
    if (cols && cols.name >= 0) {
      name = String(cells[cols.name] == null ? "" : cells[cols.name]).trim();
      dateCell = cols.date >= 0 ? cells[cols.date] : "";
      mn = cols.mn >= 0 ? String(cells[cols.mn] == null ? "" : cells[cols.mn]).trim() : "";
    } else {
      for (const c of cells) {
        if (!name && typeof c === "string" && c.trim() && !isDateCell(c)) name = c.trim();
        else if (dateCell === "" && isDateCell(c)) dateCell = c;
      }
    }
    const d = dateCell === "" ? { iso: "", problem: "empty" } : sheetCellToISO(dateCell);
    rows.push({ rowNum: i + 1, name, iso: d.iso, problem: name ? d.problem : "noname", membershipNumber: mn });
  }
  return rows;
}

// Everyone a name from the file could belong to: all members + their family
// members, archived ones included (flagged).
function peopleForMatching(db) {
  const people = [];
  for (const m of Object.values(db.members)) {
    people.push({ membershipNumber: m.membershipNumber, dependentId: null, name: m.name, kind: "member", parentName: "", archived: !!m.archivedAt, birthDate: m.birthDate || "" });
    for (const d of m.dependents || []) {
      people.push({ membershipNumber: m.membershipNumber, dependentId: d.id, name: d.name, kind: "dependent", parentName: m.name, archived: !!m.archivedAt, birthDate: d.birthDate || "" });
    }
  }
  return people;
}
const personView = (p) => ({
  membershipNumber: p.membershipNumber,
  dependentId: p.dependentId,
  name: p.name,
  kind: p.kind,
  parentName: p.parentName,
  archived: p.archived,
  currentBirthDate: p.birthDate,
});

// Upload a "name + date of birth" sheet. Every row is matched against the
// platform's members and family members by NAME. Rows with one exact match
// (same name after normalising spelling/case/spaces) and no date on file yet
// are saved straight away; everything else comes back for the admin to
// resolve, so nothing is ever guessed. Re-uploading the same file is safe.
app.post(
  "/api/admin/members/birthdates/import",
  requireStaffRole("admin"),
  uploadMembersFile.single("file"),
  (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    let workbook;
    try {
      workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    } catch (e) {
      return res.status(400).json({ error: "Couldn't read that file - please upload a valid .xlsx file" });
    }
    if (!workbook.SheetNames[0]) return res.status(400).json({ error: "That file has no sheets" });
    const rows = parseBirthSheet(workbook);
    if (!rows.length) return res.status(400).json({ error: "No rows found - the sheet needs a name and a date of birth on each row" });
    if (rows.length > 5000) return res.status(400).json({ error: "Too many rows (max 5000)" });
    const db = readDb();
    const people = peopleForMatching(db);
    const results = AgeUtils.analyzeBirthRows(rows, people);
    let applied = 0;
    const appliedNames = [];
    for (const r of results) {
      if (r.status !== "exact") continue;
      const t = r.target;
      const member = db.members[t.membershipNumber];
      const holder = t.dependentId == null ? member : (member.dependents || []).find((d) => d.id === t.dependentId);
      if (!holder || holder.birthDate) { r.status = "conflict"; continue; }
      holder.birthDate = r.iso;
      holder.ageGroup = AgeUtils.ageInfo(holder).ageGroup;
      applied++;
      appliedNames.push(holder.name);
    }
    if (applied) {
      logActivity(db, {
        actorType: "staff",
        actorId: req.staff.username,
        actorName: req.staff.name,
        action: "birthdates_imported",
        details: `${applied} date(s) of birth saved from a file of ${rows.length} row(s): ${appliedNames.slice(0, 15).join(", ")}${appliedNames.length > 15 ? ", ..." : ""}`,
      });
      writeDb(db);
    }
    const summary = { total: results.length, applied, already: 0, linked: 0, conflict: 0, ambiguous: 0, near: 0, none: 0, invalid: 0, dupFile: 0, dupDiff: 0 };
    const out = results.map((r) => {
      if (r.status === "exact") r.status = "applied";
      if (r.status === "applied") { /* counted above */ }
      else if (r.status === "already") summary.already++;
      else if (r.status === "linked") summary.linked++;
      else if (r.status === "conflict") summary.conflict++;
      else if (r.status === "ambiguous") summary.ambiguous++;
      else if (r.status === "near") summary.near++;
      else if (r.status === "none") summary.none++;
      else if (r.status === "invalid") summary.invalid++;
      else if (r.status === "dup-file") summary.dupFile++;
      else if (r.status === "dup-diff") summary.dupDiff++;
      return {
        rowNum: r.rowNum,
        name: r.name,
        birthDate: r.iso,
        problem: r.problem,
        status: r.status,
        target: r.target ? personView(r.target) : null,
        candidates: r.candidates.map((c) => ({ ...personView(c.p), score: Math.round(c.score * 100) })),
      };
    });
    // Rows that are fully settled count towards the 100% target.
    summary.matched = summary.applied + summary.already + summary.linked + summary.dupFile;
    res.json({ summary, rows: out });
  }
);

// Bulk-imports members from an .xlsx file. Expected columns (case-insensitive,
// any order): "Membership Number", "Name", "Phone" (optional), "Family Group"
// (optional), "Age Group" (optional - accepts the export's labels like "Kids
// (Under 12)", a bare range like "18-45", or the internal code) - matching
// the export above. Header cells are also tolerant of
// stray leading/trailing quote characters (straight or curly) - some
// club-exported sheets literally bake a `"Membership Number"` string,
// quotes and all, into the header cell, which would otherwise silently fail
// to match and skip every row with "Missing membership number or name".
//
// Al Ahly's real membership numbers are apparently issued per FAMILY, not
// per person - the same number can legitimately appear on several rows with
// different names. Rather than let later rows silently overwrite earlier
// ones under the same membership number (the previous behavior), rows are
// grouped by membership number first: the first row for a given number
// becomes/updates that primary member's own profile (same as before), and
// any additional rows sharing that number become dependents on that primary
// member's account (matched/deduped by name so re-importing the same file
// doesn't create duplicate dependents). A row whose membership number
// already exists updates that member's name/phone/family group in place;
// their password and existing dependents are never removed by import. A
// brand-new membership number gets a fresh, password-less profile - that
// person (or the admin, on their behalf) turns it into a real login later by
// signing up with that same membership number, which claims the profile
// instead of overwriting it (see /api/auth/signup).
app.post(
  "/api/admin/members/import",
  requireStaffRole("admin"),
  uploadMembersFile.single("file"),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    let workbook;
    try {
      workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    } catch (e) {
      return res.status(400).json({ error: "Couldn't read that file - please upload a valid .xlsx file" });
    }
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) return res.status(400).json({ error: "That file has no sheets" });
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "" });

    const pick = (row, keys) => {
      for (const key of Object.keys(row)) {
        const normalizedKey = key
          .trim()
          .toLowerCase()
          .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
          .trim();
        if (keys.includes(normalizedKey)) return String(row[key]).trim();
      }
      return "";
    };

    const created = [];
    const updated = [];
    const errors = [];
    const dependentsAdded = [];
    const dependentsSkipped = [];

    // Group parsed rows by membership number, preserving file order, before
    // touching the database at all.
    const groups = new Map(); // membershipNumber -> [{ name, phone, familyGroup, rowNum }]
    rows.forEach((row, i) => {
      const membershipNumber = pick(row, ["membership number", "membershipnumber", "membership no", "id"]);
      const name = pick(row, ["name"]);
      const phone = pick(row, ["phone", "phone number"]);
      const familyGroup = pick(row, ["family group", "familygroup"]);
      const ageGroup = parseAgeGroupCell(pick(row, ["age group", "agegroup", "age"]));
      const birthCell = (() => {
        for (const key of Object.keys(row)) {
          const k = key.trim().toLowerCase().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
          if (["birth date", "birthdate", "date of birth", "dob", "تاريخ الميلاد"].includes(k)) return row[key];
        }
        return "";
      })();
      const birthDate = birthCell === "" ? "" : sheetCellToISO(birthCell).iso && !sheetCellToISO(birthCell).problem ? sheetCellToISO(birthCell).iso : "";
      // Optional claim code column - see the comment on POST /api/admin/members
      // for why this exists. Never exported back out (it's a secret, hashed
      // on the way in, same as a password) - only a sheet the committee
      // builds themselves would ever carry one.
      const claimCode = pick(row, ["claim code", "claimcode", "secret code", "secret number"]);
      const rowNum = i + 2; // header row + 1-indexing

      if (!membershipNumber || !name) {
        errors.push({ row: rowNum, reason: "Missing membership number or name" });
        return;
      }
      if (claimCode && claimCode.length < MIN_PIN_LENGTH) {
        errors.push({ row: rowNum, reason: `Claim code must be at least ${MIN_PIN_LENGTH} characters - member was still saved/updated without it` });
      }
      if (!groups.has(membershipNumber)) groups.set(membershipNumber, []);
      groups.get(membershipNumber).push({ name, phone, familyGroup, ageGroup, birthDate, claimCode: claimCode.length >= MIN_PIN_LENGTH ? claimCode : "", rowNum });
    });

    // Hashing is async, so every claim code in the sheet is hashed up front,
    // before any readDb()/writeDb() - same reasoning as the single "add a
    // member" endpoint's "re-read right before the write" comment: no await
    // may sit between reading the db and writing it back, or a concurrent
    // request's write in that window would be silently discarded.
    const primaryRows = Array.from(groups.values()).map((groupRows) => groupRows[0]);
    const claimCodeHashes = await Promise.all(
      primaryRows.map((row) => (row.claimCode ? bcrypt.hash(row.claimCode, 10) : Promise.resolve(null)))
    );
    const claimCodeHashByMembershipNumber = new Map();
    Array.from(groups.keys()).forEach((membershipNumber, idx) => {
      if (claimCodeHashes[idx]) claimCodeHashByMembershipNumber.set(membershipNumber, claimCodeHashes[idx]);
    });

    // Re-read right before the write - see the comment in POST /api/auth/login.
    const db = readDb();

    groups.forEach((groupRows, membershipNumber) => {
      const [primaryRow, ...dependentRows] = groupRows;
      const newClaimCodeHash = claimCodeHashByMembershipNumber.get(membershipNumber) || null;
      const existing = db.members[membershipNumber];
      let member;
      if (existing) {
        existing.name = primaryRow.name;
        if (primaryRow.phone) existing.phone = primaryRow.phone;
        if (primaryRow.familyGroup) existing.familyGroup = primaryRow.familyGroup;
        if (primaryRow.ageGroup && !existing.birthDate) existing.ageGroup = primaryRow.ageGroup;
        if (primaryRow.birthDate) { existing.birthDate = primaryRow.birthDate; existing.ageGroup = AgeUtils.ageInfo(existing).ageGroup; }
        if (newClaimCodeHash) existing.claimCodeHash = newClaimCodeHash;
        member = existing;
        updated.push({ membershipNumber, name: primaryRow.name });
      } else {
        member = {
          membershipNumber,
          name: primaryRow.name,
          familyGroup: primaryRow.familyGroup || "",
          phone: primaryRow.phone || "",
          ageGroup: primaryRow.birthDate ? AgeUtils.ageInfo({ birthDate: primaryRow.birthDate }).ageGroup : primaryRow.ageGroup || "",
          birthDate: primaryRow.birthDate || "",
          passwordHash: null,
          claimCodeHash: newClaimCodeHash,
          dependents: [],
          nickname: "",
          createdAt: new Date().toISOString(),
          accountCreatedAt: null,
        };
        db.members[membershipNumber] = member;
        created.push({ membershipNumber, name: primaryRow.name });
      }

      member.dependents = member.dependents || [];
      dependentRows.forEach((row) => {
        const nameKey = row.name.trim().toLowerCase();
        if (nameKey === member.name.trim().toLowerCase()) {
          // A repeated row for the primary member themselves (e.g. their row
          // appears twice in the sheet) - not a separate family member, so
          // don't create a duplicate dependent that's just a copy of them.
          dependentsSkipped.push({ membershipNumber, name: row.name, reason: "Matches the primary member's own name" });
          return;
        }
        const alreadyExists = member.dependents.some((d) => d.name.trim().toLowerCase() === nameKey);
        if (alreadyExists) {
          dependentsSkipped.push({ membershipNumber, name: row.name, reason: "Already a dependent on this account" });
          return;
        }
        const dependent = { id: db.nextIds.dependent++, name: row.name, relationship: "", ageGroup: row.birthDate ? AgeUtils.ageInfo({ birthDate: row.birthDate }).ageGroup : row.ageGroup || "", birthDate: row.birthDate || "" };
        member.dependents.push(dependent);
        dependentsAdded.push({ membershipNumber, name: row.name, primaryName: member.name });
      });
    });

    logActivity(db, {
      actorType: "staff",
      actorId: req.staff.username,
      actorName: req.staff.name,
      action: "members_imported",
      details: `${created.length} created, ${updated.length} updated, ${dependentsAdded.length} dependent(s) added, ${errors.length} error(s)`,
    });
    writeDb(db);
    res.json({ created, updated, errors, dependentsAdded, dependentsSkipped, totalRows: rows.length });
  }
);

// Bulk-registers a list of already-known members directly for an event -
// skips the normal self-service registration flow entirely (no waiting-list
// prompt, no confirmation step from the member). Meant for "invite people
// we already have on file," not everyday sign-ups. Deliberately does not
// enforce maxCapacity - same reasoning as /promote above: the admin is
// making a judgment call with full visibility into the event dashboard, not
// something the system should silently block.
app.post("/api/admin/events/:eventId/invite", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const event = db.events.find((e) => e.id === eventId);
  if (!event) return res.status(404).json({ error: "Event not found" });
  if (eventHasChildren(db, event.id)) {
    return res.status(400).json({
      error: "This is a multi-activity event day - invite people to one of its individual activities instead.",
    });
  }
  const membershipNumbers = Array.isArray(req.body.membershipNumbers) ? req.body.membershipNumbers : [];
  if (!membershipNumbers.length) return res.status(400).json({ error: "membershipNumbers is required" });
  // Team events: invited players must be placed in a team.
  let inviteTeam = null;
  if (event.teamRegistration) {
    inviteTeam = (db.eventTeams || []).find((t) => t.id === Number(req.body.teamId) && t.eventId === eventId);
    if (!inviteTeam) return res.status(400).json({ code: "team_required", error: "This event is played in teams - choose the team to add these players to." });
  }

  const invited = [];
  const skipped = [];
  const registeredAt = new Date().toISOString();
  const earlyRegistration = event.earlyDeadline ? registeredAt <= event.earlyDeadline : false;

  membershipNumbers.forEach((membershipNumber) => {
    const member = db.members[membershipNumber];
    if (!member) {
      skipped.push({ membershipNumber, reason: "No such member" });
      return;
    }
    const already = db.registrations.find(
      (r) => r.membershipNumber === membershipNumber && r.eventId === eventId && !r.dependentId
    );
    if (already) {
      skipped.push({
        membershipNumber,
        reason: already.waitlisted ? "Already on the waiting list" : "Already registered",
      });
      return;
    }
    const clash = exclusiveConflict(db, event, membershipNumber, null);
    if (clash) {
      skipped.push({ membershipNumber, reason: `Already registered for ${clash.event ? clash.event.nameEn : "another event"} (same event code)` });
      return;
    }
    const registration = {
      id: db.nextIds.registration++,
      membershipNumber,
      eventId,
      dependentId: null,
      dependentName: null,
      registeredAt,
      earlyRegistration,
      position: null,
      checkedIn: false,
      checkInAt: null,
      waitlisted: inviteTeam ? !!inviteTeam.waitlisted : false,
      whatsappConfirmedAt: null,
    };
    if (inviteTeam) registration.teamId = inviteTeam.id;
    db.registrations.push(registration);
    notifyMember(db, membershipNumber, registration.waitlisted ? "waitlisted" : "registration", evCtx(event, {}));
    invited.push({ membershipNumber, name: member.name, registrationId: registration.id });
  });
  if (invited.length) {
    logActivity(db, {
      actorType: "staff",
      actorId: req.staff.username,
      actorName: req.staff.name,
      action: "members_invited_to_event",
      details: `${invited.length} member(s) → ${event.nameEn}`,
    });
  }
  writeDb(db);

  const overCapacity =
    event.maxCapacity !== null
      ? Math.max(0, confirmedRegistrationCount(db, eventId) - event.maxCapacity)
      : 0;

  res.json({ invited, skipped, overCapacity });
});

// Full member directory for the admin UI: everything about every member in
// one place - contact details, current points balance (pooled the same way
// as everywhere else), family members/dependents, and their registration
// history (which events, confirmed or waitlisted, checked in or not, and
// points earned per event). Meant for browsing/printing the whole roster
// with real detail, as opposed to /api/admin/members which is the lighter
// list used for search + bulk-invite.
app.get("/api/admin/directory", requireStaffRole("admin"), async (req, res) => {
  const db = req.db;
  const today = todayStr();
  const rows = await Promise.all(
    Object.values(db.members).map(async (m) => {
      const snap = balanceSnapshot(db, m.membershipNumber);
      const registrations = await Promise.all(
        db.registrations
          .filter((r) => r.membershipNumber === m.membershipNumber)
          .map(async (r) => {
            const event = db.events.find((e) => e.id === r.eventId);
            // Same "still usable" rule as the staff roster endpoint above -
            // only show a QR while it hasn't been checked in/waitlisted and
            // the event hasn't closed yet, so admin can resend a real,
            // still-valid code rather than a stale one.
            const eventOver = !event || eventEndDate(event) < today;
            const canShowQr = !r.checkedIn && !r.waitlisted && !eventOver;
            return {
              eventId: r.eventId,
              nameEn: event ? event.nameEn : "",
              nameAr: event ? event.nameAr : "",
              date: event ? event.date : "",
              dependentName: r.dependentName,
              waitlisted: !!r.waitlisted,
              checkedIn: !!r.checkedIn,
              points: registrationPoints(db, r),
              qrDataUrl: canShowQr ? await qrDataUrl(r) : null,
            };
          })
      );
      registrations.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      return {
        membershipNumber: m.membershipNumber,
        name: m.name,
        phone: m.phone || "",
        email: m.email || "",
        familyGroup: m.familyGroup || "",
        ageGroup: m.ageGroup || "",
        gender: sanitizeGender(m.gender),
        ...ageFields(m),
        memberType: m.memberType || "main",
        relationshipToMain: m.relationshipToMain || "",
        hasLoggedInAccount: !!m.passwordHash,
        mustChangePassword: !!m.mustChangePassword,
        detailsConfirmPending: !!m.detailsConfirmPending,
        credentialsIssuedAt: m.credentialsIssuedAt || null,
        birthRequestAt: m.birthRequestAt || null,
        archivedAt: m.archivedAt || null,
        balance: snap ? snap.balance : 0,
        familyPooled: snap ? snap.familyPooled : false,
        adjustments: (db.pointAdjustments || [])
          .filter((a) => a.membershipNumber === m.membershipNumber)
          .sort((a, b) => b.id - a.id)
          .slice(0, 20),
        dependents: (m.dependents || []).map((d) => ({
          id: d.id,
          name: d.name,
          relationship: d.relationship || "",
          phone: d.phone || "",
          email: d.email || "",
          ageGroup: d.ageGroup || "",
          gender: sanitizeGender(d.gender),
          ...ageFields(d),
        })),
        registrations,
        registeredCount: registrations.filter((r) => !r.waitlisted).length,
        checkedInCount: registrations.filter((r) => r.checkedIn).length,
      };
    })
  );
  rows.sort((a, b) => a.name.localeCompare(b.name));
  res.json(rows);
});

// -------------------------------------------------------------------------
// SETTINGS (admin-controlled feature toggles)
// -------------------------------------------------------------------------
// Public so the frontend can decide what to render before anyone logs in
// (e.g. whether to show the Redemption Ladder tab at all).
// The dark shade is derived, never stored - one less thing for the admin
// to pick, and it always stays in sync with whatever primary color is set.
function themePayload(db) {
  return {
    primaryColor: db.settings.theme.primaryColor,
    primaryColorDark: darkenHex(db.settings.theme.primaryColor),
    accentColor: db.settings.theme.accentColor,
    logoUrl: db.settings.theme.logoUrl,
  };
}

app.get("/api/settings", (req, res) => {
  const db = readDb();
  res.json({
    pointsVisibleToMembers: db.settings.pointsVisibleToMembers,
    theme: themePayload(db),
    landingPage: db.landingPage,
    terms: db.termsAndConditions,
    noShow: NoShow.publicSettings(db),
    committeeTierLabels: db.committeeTierLabels,
    // Only the links switched on, in order - they are public by nature (they go into messages to members).
    messageLinks: (db.messageLinks || []).filter((l) => l.enabled && l.url),
  });
});

// Links shown at the end of the WhatsApp confirmation / reminder / event-day messages.
app.get("/api/admin/message-links", requireStaffRole("admin"), (req, res) => {
  res.json({ links: req.db.messageLinks || [] });
});
app.put("/api/admin/message-links", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const raw = req.body && req.body.links;
  if (!Array.isArray(raw) || raw.length > 12) return res.status(400).json({ error: "Send a list of up to 12 links" });
  const links = [];
  for (const [i, l] of raw.entries()) {
    const titleEn = String((l && l.titleEn) || "").trim().slice(0, 100);
    const titleAr = String((l && l.titleAr) || "").trim().slice(0, 100);
    const url = String((l && l.url) || "").trim();
    if (!titleEn && !titleAr) return res.status(400).json({ error: `Link ${i + 1}: add a title (Arabic or English)` });
    if (!/^https?:\/\/[^\s]{3,490}$/i.test(url)) return res.status(400).json({ error: `Link ${i + 1}: the address must start with http:// or https://` });
    links.push({ id: i + 1, titleEn, titleAr, url, enabled: l.enabled !== false });
  }
  db.messageLinks = links;
  writeDb(db);
  res.json({ links });
});

app.put("/api/settings", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const { pointsVisibleToMembers } = req.body;
  if (typeof pointsVisibleToMembers !== "boolean") {
    return res.status(400).json({ error: "pointsVisibleToMembers must be true or false" });
  }
  db.settings.pointsVisibleToMembers = pointsVisibleToMembers;
  writeDb(db);
  res.json({ pointsVisibleToMembers: db.settings.pointsVisibleToMembers });
});

// Colors + logo, applied everywhere at once (they're just CSS custom
// properties overridden at runtime on every page - see applyThemeToUI() in
// app.js). Accepts multipart so the logo file and the two color fields can
// be saved together in one request; a request with no file just updates
// the colors and leaves whatever logo is already set alone. removeLogo="true"
// clears the logo back to the plain text header without needing a new file.
app.put("/api/settings/theme", requireStaffRole("admin"), uploadLogo.single("logo"), (req, res) => {
  const db = req.db;
  const { primaryColor, accentColor, removeLogo } = req.body;
  if (primaryColor !== undefined) {
    if (!HEX_COLOR_RE.test(primaryColor)) return res.status(400).json({ error: "Primary color must be a hex color like #8B0000" });
    db.settings.theme.primaryColor = primaryColor;
  }
  if (accentColor !== undefined) {
    if (!HEX_COLOR_RE.test(accentColor)) return res.status(400).json({ error: "Accent color must be a hex color like #C9A227" });
    db.settings.theme.accentColor = accentColor;
  }
  if (req.file) {
    db.settings.theme.logoUrl = `/uploads/branding/${req.file.filename}`;
  } else if (removeLogo === "true") {
    db.settings.theme.logoUrl = "";
  }
  writeDb(db);
  res.json(themePayload(db));
});

// -------------------------------------------------------------------------
// TOURNAMENTS
// -------------------------------------------------------------------------
// At most one tournament per event. It generates either a knockout bracket
// directly, or a round-robin group stage that feeds a knockout bracket,
// from that event's confirmed registrations - either one entrant per
// registration ("individual" mode) or admin-defined teams grouping several
// registrations together ("team" mode, for sports like football where the
// event registers individual members but the tournament is played by
// teams). Data shape:
//
//   { id, eventId, mode: "individual"|"team", format: "knockout"|"groups",
//     numGroups, advancePerGroup,        // only meaningful when format=groups
//     teams: [{ id, name, memberIds: [registrationId,...] }],  // team mode only
//     seedOrder: [entrantId,...],        // admin-controlled order, used to
//                                        // seed groups or the bracket
//     nextMatchId,
//     courts, matchMinutes, startTime, breakMinutes,   // optional court/
//                                        // timing setup - null unless the
//                                        // admin filled all three of
//                                        // courts/matchMinutes/startTime in;
//                                        // when set, every match generated
//                                        // from then on gets a court+time
//                                        // (see scheduleGroupMatches/
//                                        // scheduleKnockoutRounds below)
//     lastGroupSlotEnd,                 // minutes-after-midnight the group
//                                        // stage's last scheduled slot ends
//                                        // - only set when scheduled; lets
//                                        // the knockout stage's schedule
//                                        // start breakMinutes after it
//     attendance: { [registrationId]: "present"|"absent" },  // "not_yet" is
//                                        // just the absence of a key here
//     groups: [{ entrantIds:[...], matches:[{id,a,b,result,court,time}] }] | null,
//                                        // result: {scoreA,scoreB,winnerId}
//     knockout: { rounds: [ [{id,a,b,winnerId,scoreA,scoreB,note,court,time,bye}, ...], ... ] } | null,
//     standings: [{entrantId, rank}] | null,   // set once knockout completes
//     pointsAwardedAt: isoString | null,
//     status: "setup"|"team-setup"|"seeding"|"groups"|"knockout"|"casual"|"completed" }
//   "swiss" (individual chess events): t.swiss = { totalRounds, rounds, withdrawn,
//   nextPairingId } - see the "Swiss system" section below and swiss.js.
//   Its status goes seeding -> "swiss" (rounds in play) -> "completed".
//   "casual" is a fourth tournament format (alongside "knockout"/"groups")
//   for a no-results "just for fun" session - entrants/teams and attendance
//   work exactly as normal, but there's no seeding, generated bracket,
//   scores or standings. Its status goes team-setup (team mode only) ->
//   "casual" (active) -> "completed" (a manual admin toggle, purely for
//   display - see PUT .../casual-status), skipping "seeding"/"groups"/
//   "knockout" entirely.
//
// An "entrant" is either one registration (individual mode: entrant id is
// "reg" + registrationId) or one team (team mode: entrant id is the team's
// own id). Either way an entrant maps to one or more registrationIds, which
// is what lets the "award points" step reuse the exact same reg.position
// field (and therefore the exact same points math) as the existing manual
// Enter Event Results feature.

function findTournament(db, eventId) {
  return db.tournaments.find((t) => t.eventId === eventId);
}
// True once entrants are locked in (bracket / group stage / Swiss round 1).
function tournamentIsGenerated(t) {
  return !!(t && (t.groups || t.knockout || (t.swiss && t.swiss.rounds.length > 0)));
}

// Individual-mode entrants are derived live from current registrations
// (not stored) so someone registering or being removed after tournament
// creation is automatically reflected. Team-mode entrants ARE stored (teams
// are a manual grouping the admin defines once).
// `forPublic` (default false) swaps a real member's name for their chosen
// nickname, if set - used only by the public tournament read (and the
// pages that build on it: the public tournament page, the big-screen
// display, the live matches board). A dependent's name is never swapped
// (dependents don't have their own account/nickname); admin reads always
// pass forPublic=false (the default) so staff can always see real names.
function tournamentEntrantName(db, reg, forPublic) {
  if (!reg) return "Member";
  if (reg.dependentName) return reg.dependentName;
  const member = db.members[reg.membershipNumber];
  if (!member) return "Member";
  return forPublic ? publicDisplayName(db, reg.membershipNumber) : member.name;
}
// "Only checked-in players play" mode (t.fromCheckin, set from the gate Check-in screen): the
// players are whoever the gate has checked in. Until the draw is made that is read live; the
// moment the draw is made the list is frozen (t.frozenRegIds) so a later undo / late check-in can
// never change who is in the bracket. Swiss keeps accepting latecomers for later rounds. Practice
// runs (simulations) have their own dummy players and ignore this mode.
function checkinModeOn(db, t) {
  return !!(t && t.fromCheckin && !(db && db.__sim));
}
// Present / absent / not_yet for one player. In check-in mode the gate decides: checked in = present.
function tournamentAttendanceOf(db, t, regId) {
  if (checkinModeOn(db, t)) {
    const reg = db.registrations.find((r) => r.id === regId);
    return reg && reg.checkedIn ? "present" : "absent";
  }
  return (t.attendance || {})[regId] || "not_yet";
}
function checkinAllowedRegIds(db, t) {
  const frozen = Array.isArray(t.frozenRegIds) ? new Set(t.frozenRegIds) : null;
  const inNow = new Set(db.registrations.filter((r) => r.eventId === t.eventId && !r.waitlisted && r.checkedIn).map((r) => r.id));
  if (!frozen) return inNow;
  if (t.format === "swiss") return new Set([...frozen, ...inNow]);
  return frozen;
}
function tournamentEntrants(db, t, forPublic) {
  if (t.mode === "team") {
    const allowed = checkinModeOn(db, t) ? checkinAllowedRegIds(db, t) : null;
    return t.teams.filter((team) => !allowed || (team.memberIds.length && team.memberIds.every((id) => allowed.has(id)))).map((team) => ({
      id: team.id,
      label: team.name,
      registrationIds: team.memberIds,
      // The names behind this team, in the order they were grouped - lets
      // every place a team's name is shown (seeding, standings, bracket,
      // group matches, the public/big-screen/live-matches pages) also show
      // a numbered player roster without a separate lookup. Individual-mode
      // entrants below leave this null since the entrant already IS the one
      // player - there's no separate roster to show.
      players: team.memberIds.map((regId) => {
        const reg = db.registrations.find((r) => r.id === regId);
        return tournamentEntrantName(db, reg, forPublic);
      }),
    }));
  }
  const allowedReg = checkinModeOn(db, t) ? checkinAllowedRegIds(db, t) : null;
  return db.registrations
    .filter((r) => r.eventId === t.eventId && !r.waitlisted && (!allowedReg || allowedReg.has(r.id)))
    .map((r) => ({
      id: "reg" + r.id,
      label: tournamentEntrantName(db, r, forPublic),
      registrationIds: [r.id],
      players: null,
    }));
}

// Keeps seedOrder in sync with whatever tournamentEntrants() currently
// returns: entrants still present keep their relative order, newly-appeared
// entrants are appended, entrants no longer present are dropped. Mutates
// t.seedOrder and returns the (possibly unchanged) entrant list.
function reconcileSeedOrder(db, t, forPublic) {
  const entrants = tournamentEntrants(db, t, forPublic);
  const ids = new Set(entrants.map((e) => e.id));
  const kept = t.seedOrder.filter((id) => ids.has(id));
  const keptSet = new Set(kept);
  const appended = entrants.map((e) => e.id).filter((id) => !keptSet.has(id));
  t.seedOrder = [...kept, ...appended];
  return entrants;
}

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

// The standard single-elimination "sports bracket" seeding order: returns
// an array of length `size` holding seed numbers 1..size in bracket-slot
// order, arranged so seed 1 and seed 2 can only meet in the final, seeds
// 1-4 can't meet before the semifinal, and so on.
function bracketSeedSlots(size) {
  let seeds = [1];
  while (seeds.length < size) {
    const n = seeds.length * 2;
    const next = [];
    for (const s of seeds) next.push(s, n + 1 - s);
    seeds = next;
  }
  return seeds;
}

// Writes a decided match's winner into the next round's slot. If this was
// the final round's match, computes and stores final standings instead.
function propagateKnockoutWinner(t, roundIndex, matchIndex, winnerId) {
  const rounds = t.knockout.rounds;
  const match = rounds[roundIndex][matchIndex];
  match.winnerId = winnerId;
  const nextRound = rounds[roundIndex + 1];
  if (!nextRound) {
    computeFinalStandings(t);
    return;
  }
  const nextMatch = nextRound[Math.floor(matchIndex / 2)];
  if (matchIndex % 2 === 0) nextMatch.a = winnerId;
  else nextMatch.b = winnerId;
}

function computeFinalStandings(t) {
  if (t.finalsMode === "table") return computeTableFinalStandings(t);
  const rounds = t.knockout.rounds;
  const final = rounds[rounds.length - 1][0];
  const standings = [];
  if (final.winnerId) standings.push({ entrantId: final.winnerId, rank: 1 });
  const runnerUp = final.a === final.winnerId ? final.b : final.a;
  if (runnerUp) standings.push({ entrantId: runnerUp, rank: 2 });
  // The round right before the final is always the semifinal round (two
  // matches feeding the final's two slots), whatever the bracket's overall
  // depth - both losers there are conventionally tied for 3rd/4th, since
  // this app doesn't play a separate third-place match.
  if (rounds.length >= 2) {
    for (const m of rounds[rounds.length - 2]) {
      const loser = m.a === m.winnerId ? m.b : m.a;
      if (loser && loser !== final.winnerId && loser !== runnerUp) standings.push({ entrantId: loser, rank: 3 });
    }
  }
  t.standings = standings;
  t.status = "completed";
}

// League with table finals: 1st/2nd from the final, 3rd/4th from the 3rd-place
// match. The tournament is only "completed" once both matches are decided.
function computeTableFinalStandings(t) {
  const round = t.knockout.rounds[0];
  const final = round.find((m) => m.place === 1);
  const third = round.find((m) => m.place === 3);
  const standings = [];
  const other = (m) => (m.winnerId === m.a ? m.b : m.a);
  if (final && final.winnerId) {
    standings.push({ entrantId: final.winnerId, rank: 1 });
    standings.push({ entrantId: other(final), rank: 2 });
  }
  if (third && third.winnerId) {
    standings.push({ entrantId: third.winnerId, rank: 3 });
    standings.push({ entrantId: other(third), rank: 4 });
  }
  t.standings = standings;
  t.status = round.every((m) => m.winnerId) ? "completed" : "knockout";
}

// Group-stage -> knockout seeding: the plain seed order can put a group's
// winner against that same group's runner-up in round 1 (e.g. 2 groups,
// 2 advance: seeds 1 and 4 are A1 and A2). Rematching a group so soon is
// pointless, so this swaps players WITHIN the same finishing tier (winners
// stay winners, runners-up stay runners-up, so seeding quality is kept)
// until no first-round match is between two players of the same group,
// whenever that is possible. `order` is index 0 = top seed.
function separateSameGroupFirstRound(order, groupOf, tierOf) {
  const out = [...order];
  const n = out.length;
  if (n < 4) return out;
  const size = nextPowerOfTwo(n);
  const slots = bracketSeedSlots(size);
  const partner = {};
  for (let i = 0; i < size; i += 2) {
    partner[slots[i]] = slots[i + 1];
    partner[slots[i + 1]] = slots[i];
  }
  const g = (seedNo) => groupOf[out[seedNo - 1]];
  const clash = (a, b) => b <= n && a <= n && g(a) === g(b);
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (let s = 1; s <= n; s++) {
      const p = partner[s];
      if (!clash(s, p)) continue;
      // Move the player at seed p (the lower-ranked of the pair keeps tier) to
      // a same-tier seed q so that neither affected match is a clash.
      const tier = tierOf[out[p - 1]];
      for (let q = 1; q <= n; q++) {
        if (q === p || q === s || tierOf[out[q - 1]] !== tier) continue;
        const r = partner[q];
        const X = out[q - 1];
        const Y = out[p - 1];
        // after the swap: seed p holds X, seed q holds Y
        const gX = groupOf[X], gY = groupOf[Y];
        const okP = gX !== g(s);
        const okQ = r > n || r === p ? true : gY !== g(r);
        const okQr = r === p ? gY !== gX : true;
        if (okP && okQ && okQr) {
          out[p - 1] = X;
          out[q - 1] = Y;
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }
  return out;
}

// Builds a fresh knockout bracket from an ordered entrant-id list (index 0
// = the top seed). Entrant counts that aren't a power of two get byes,
// placed per the standard seeding above; byes are resolved immediately.
function buildKnockoutRounds(t, orderedEntrantIds) {
  const n = orderedEntrantIds.length;
  const size = nextPowerOfTwo(n);
  const slots = bracketSeedSlots(size);
  const numRounds = Math.log2(size);
  const round0 = [];
  for (let i = 0; i < size; i += 2) {
    const seedA = slots[i];
    const seedB = slots[i + 1];
    const a = seedA <= n ? orderedEntrantIds[seedA - 1] : null;
    const b = seedB <= n ? orderedEntrantIds[seedB - 1] : null;
    const match = { id: t.nextMatchId++, a, b, winnerId: null, scoreA: null, scoreB: null, note: "", bye: false, court: null, time: null };
    if (a && !b) {
      match.winnerId = a;
      match.bye = true;
    } else if (b && !a) {
      match.winnerId = b;
      match.bye = true;
    }
    round0.push(match);
  }
  const rounds = [round0];
  let prevCount = round0.length;
  for (let r = 1; r < numRounds; r++) {
    const roundMatches = [];
    for (let i = 0; i < prevCount / 2; i++) {
      roundMatches.push({ id: t.nextMatchId++, a: null, b: null, winnerId: null, scoreA: null, scoreB: null, note: "", bye: false, court: null, time: null });
    }
    rounds.push(roundMatches);
    prevCount = roundMatches.length;
  }
  t.knockout = { rounds };
  t.status = "knockout";
  scheduleKnockoutRounds(t);
  // Propagate round-0 byes forward. A later round's match is only ever a
  // bye itself if BOTH its feeders were byes, which the loop below reaches
  // naturally on its next iteration since propagateKnockoutWinner is called
  // for every round-0 bye in slot order.
  round0.forEach((m, i) => {
    if (m.bye) propagateKnockoutWinner(t, 0, i, m.winnerId);
  });
}

// ---- court + time scheduling (optional - only runs when the tournament
// was set up with courts/matchMinutes/startTime) -------------------------
function timeStrToMinutes(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}
function minutesToTimeStr(mins) {
  const wrapped = ((Math.round(mins) % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}
function hasSchedule(t) {
  return !!(t.courts && t.matchMinutes && t.startTime);
}

// Fills every court in each time slot with a queued match whose two
// entrants aren't already playing elsewhere in that same slot, so nobody
// is double-booked. Matches are pulled from the queue interleaved one
// round per group (group A match 1, group B match 1, ... group A match 2,
// ...) so groups progress roughly together instead of one group finishing
// long before the others start. Leaves t.lastGroupSlotEnd (minutes after
// midnight) so the knockout stage's schedule can continue right after it.
function scheduleGroupMatches(t) {
  if (!hasSchedule(t)) return;
  const maxLen = Math.max(0, ...t.groups.map((g) => g.matches.length));
  const queue = [];
  for (let r = 0; r < maxLen; r++) {
    for (const g of t.groups) if (g.matches[r]) queue.push(g.matches[r]);
  }
  let slotStart = timeStrToMinutes(t.startTime);
  while (queue.length) {
    const busy = new Set();
    let court = 0;
    let placedAny = false;
    while (court < t.courts) {
      const idx = queue.findIndex((m) => !busy.has(m.a) && !busy.has(m.b));
      if (idx === -1) break;
      const m = queue.splice(idx, 1)[0];
      m.court = court + 1;
      m.time = minutesToTimeStr(slotStart);
      busy.add(m.a);
      busy.add(m.b);
      court++;
      placedAny = true;
    }
    slotStart += t.matchMinutes;
    if (!placedAny) break; // safety net - shouldn't happen, avoids an infinite loop
  }
  t.lastGroupSlotEnd = slotStart;
}

// Assigns each knockout round its own consecutive block of time slots
// (a later round can't start until the round before it can actually be
// played), cycling matches across courts evenly over the whole bracket. Bye matches don't
// need a real time slot since nothing is actually played. Starts right
// after the group stage's schedule (plus breakMinutes) when this
// tournament had a group stage, otherwise at the tournament's start time.
function scheduleKnockoutRounds(t) {
  if (!hasSchedule(t)) return;
  let slotStart =
    t.format === "groups" && t.lastGroupSlotEnd != null
      ? t.lastGroupSlotEnd + (t.breakMinutes || 0)
      : timeStrToMinutes(t.startTime);
  // Matches already decided keep the court and time they were played at (so a
  // re-schedule mid-event never rewrites history). They also count towards each
  // court's load and occupy their court at their time.
  const keep = (m) => !!m.winnerId && m.court != null && m.time != null;
  const load = Array(t.courts + 1).fill(0);
  const taken = new Set();
  for (const round of t.knockout.rounds) {
    for (const m of round) {
      if (m.bye || !keep(m)) continue;
      if (m.court >= 1 && m.court <= t.courts) load[m.court]++;
      taken.add(m.time + "|" + m.court);
    }
  }
  for (const round of t.knockout.rounds) {
    const real = round.filter((m) => !m.bye);
    let localSlot = slotStart;
    for (let i = 0; i < real.length; i += t.courts) {
      const time = minutesToTimeStr(localSlot);
      const slot = real.slice(i, i + t.courts);
      const todo = slot.filter((m) => !keep(m));
      // Courts that can take this slot's remaining matches: the ones not already
      // used at this time, the least-used first, so matches that don't fill a
      // whole slot are shared out evenly and every court ends up with the same
      // number of matches (+/- 1) over the whole bracket.
      let free = [];
      for (let c = 1; c <= t.courts; c++) if (!taken.has(time + "|" + c)) free.push(c);
      if (free.length < todo.length) free = Array.from({ length: t.courts }, (_, k) => k + 1);
      free.sort((x, y) => load[x] - load[y] || x - y);
      const chosen = free.slice(0, todo.length).sort((x, y) => x - y);
      todo.forEach((m, k) => {
        m.court = chosen[k];
        m.time = time;
        load[chosen[k]]++;
        taken.add(time + "|" + chosen[k]);
      });
      localSlot += t.matchMinutes;
    }
    slotStart = localSlot;
  }
  t.estimatedFinishMinutes = slotStart;
}

// Gives every match of a single round-robin group a round number using the
// circle method: with n teams (n+1 when odd, one sits out each round) there are
// n-1 rounds and every team plays at most once per round. Match order and ids
// are untouched, only a `round` field is added.
function assignRoundNumbers(group) {
  const ids = [...group.entrantIds];
  if (ids.length < 2) return;
  if (ids.length % 2) ids.push(null);
  const n = ids.length;
  const roundOf = {};
  const key = (a, b) => (a < b ? a + "|" + b : b + "|" + a);
  let ring = ids.slice();
  for (let r = 1; r < n; r++) {
    for (let i = 0; i < n / 2; i++) {
      const a = ring[i], b = ring[n - 1 - i];
      if (a !== null && b !== null) roundOf[key(a, b)] = r;
    }
    ring = [ring[0], ring[n - 1], ...ring.slice(1, n - 1)];
  }
  for (const m of group.matches) m.round = roundOf[key(m.a, m.b)] || null;
}

function buildGroups(t, orderedEntrantIds, numGroups) {
  const groups = Array.from({ length: numGroups }, () => ({ entrantIds: [], matches: [] }));
  // Plain deal (default): seeds 1..G go to groups A..G, then again A..G - so group A is always the strongest.
  // Snake draw (t.snakeDraw, set by "Seed by rating"): 1..G, then G..1, ... - every group gets the same mix.
  orderedEntrantIds.forEach((id, i) => groups[t.snakeDraw ? Rating.snakeIndex(i, numGroups) : i % numGroups].entrantIds.push(id));
  for (const g of groups) {
    for (let i = 0; i < g.entrantIds.length; i++) {
      for (let j = i + 1; j < g.entrantIds.length; j++) {
        g.matches.push({ id: t.nextMatchId++, a: g.entrantIds[i], b: g.entrantIds[j], result: null, court: null, time: null });
      }
    }
    assignRoundNumbers(g);
  }
  t.groups = groups;
  t.status = "groups";
  scheduleGroupMatches(t);
}

// Points-per-result default to 3 for a win, 1 each for a draw, 0 for a
// loss, but are configurable per tournament (see pointsConfigOf below) so a
// committee running a different sport/scoring convention can match it.
// Ranked by points, then goal difference, then goals scored, then each
// entrant's position in the tournament's seed order (stands in for "lower
// team number" - stable and always available, unlike head-to-head). Matches
// recorded before scores existed in this app (result only has winnerId, no
// scoreA/scoreB) still count fully for points/W-D-L, just contribute 0 to
// GF/GA/GD.
function pointsConfigOf(t) {
  return {
    win: Number.isFinite(t.winPoints) ? t.winPoints : 3,
    draw: Number.isFinite(t.drawPoints) ? t.drawPoints : 1,
    loss: Number.isFinite(t.lossPoints) ? t.lossPoints : 0,
    // League tournaments (table finals) break ties on points by the matches
    // between the tied teams (head-to-head) before overall goal difference.
    h2h: !!t.h2hTiebreak,
  };
}
function computeGroupStandings(group, seedOrder, points) {
  const pts = points || { win: 3, draw: 1, loss: 0 };
  const stat = {};
  group.entrantIds.forEach((id) => (stat[id] = { played: 0, wins: 0, draws: 0, losses: 0, gf: 0, ga: 0, points: 0 }));
  for (const m of group.matches) {
    if (!m.result) continue;
    const sa = Number.isFinite(m.result.scoreA) ? m.result.scoreA : null;
    const sb = Number.isFinite(m.result.scoreB) ? m.result.scoreB : null;
    stat[m.a].played++;
    stat[m.b].played++;
    if (sa !== null && sb !== null) {
      stat[m.a].gf += sa;
      stat[m.a].ga += sb;
      stat[m.b].gf += sb;
      stat[m.b].ga += sa;
    }
    if (m.result.winnerId === null) {
      stat[m.a].draws++;
      stat[m.b].draws++;
      stat[m.a].points += pts.draw;
      stat[m.b].points += pts.draw;
    } else {
      const loserId = m.result.winnerId === m.a ? m.b : m.a;
      stat[m.result.winnerId].wins++;
      stat[loserId].losses++;
      stat[m.result.winnerId].points += pts.win;
      stat[loserId].points += pts.loss;
    }
  }
  // Head-to-head (optional): among teams level on points, a mini-table made of
  // only the matches between them decides first (points, then goal difference,
  // then goals scored), and only after that the overall goal difference.
  const h2hKey = {};
  if (pts.h2h) {
    const byPoints = {};
    for (const id of group.entrantIds) (byPoints[stat[id].points] = byPoints[stat[id].points] || []).push(id);
    for (const ids of Object.values(byPoints)) {
      if (ids.length < 2) continue;
      const set = new Set(ids);
      const mini = {};
      ids.forEach((id) => (mini[id] = { pts: 0, gf: 0, ga: 0 }));
      for (const m of group.matches) {
        if (!m.result || !set.has(m.a) || !set.has(m.b)) continue;
        const sa = Number.isFinite(m.result.scoreA) ? m.result.scoreA : 0;
        const sb = Number.isFinite(m.result.scoreB) ? m.result.scoreB : 0;
        mini[m.a].gf += sa; mini[m.a].ga += sb;
        mini[m.b].gf += sb; mini[m.b].ga += sa;
        if (m.result.winnerId === null) { mini[m.a].pts += pts.draw; mini[m.b].pts += pts.draw; }
        else {
          const loserId = m.result.winnerId === m.a ? m.b : m.a;
          mini[m.result.winnerId].pts += pts.win;
          mini[loserId].pts += pts.loss;
        }
      }
      for (const id of ids) h2hKey[id] = [mini[id].pts, mini[id].gf - mini[id].ga, mini[id].gf];
    }
  }
  return [...group.entrantIds]
    .sort((a, b) => {
      const sa = stat[a], sb = stat[b];
      if (sb.points !== sa.points) return sb.points - sa.points;
      if (h2hKey[a] && h2hKey[b]) {
        for (let i = 0; i < 3; i++) if (h2hKey[b][i] !== h2hKey[a][i]) return h2hKey[b][i] - h2hKey[a][i];
      }
      const gda = sa.gf - sa.ga, gdb = sb.gf - sb.ga;
      if (gdb !== gda) return gdb - gda;
      if (sb.gf !== sa.gf) return sb.gf - sa.gf;
      return seedOrder.indexOf(a) - seedOrder.indexOf(b);
    })
    .map((id) => ({ entrantId: id, ...stat[id], gd: stat[id].gf - stat[id].ga }));
}

// ---- Swiss system (chess) ------------------------------------------------
// format "swiss": t.swiss = { totalRounds, rounds: [{number, pairings, warnings}],
// withdrawn: [entrantId], nextPairingId }. Pairing/ranking maths lives in
// swiss.js; this section owns storage, validation and the client shape.
// Prizes are set per tournament by the admin (EGP, all optional):
// t.swiss.prizes = { open: [1st, 2nd, ...], women: [...], junior: [...] }.
// The number of prize places in a ranking is simply the length of its list.
// Everyone is ranked in the Open category; Women and Juniors (under 14) are
// separate rankings over the players who ticked those categories, shown
// independently (a player can appear in more than one). With no prizes set
// the rankings still show a top-3 podium, just without amounts.
const SWISS_PODIUM_PLACES = 3;
const SWISS_MAX_PRIZE_PLACES = 20;
const SWISS_MAX_ROUNDS = 30;
const SWISS_PRIZE_KEYS = ["open", "women", "junior"];
function swissPrizesOf(sw) {
  const p = (sw && sw.prizes) || {};
  const out = {};
  for (const k of SWISS_PRIZE_KEYS) out[k] = Array.isArray(p[k]) ? p[k].filter((n) => Number.isFinite(n) && n >= 0) : [];
  return out;
}
function swissPlacesOf(sw) {
  const prizes = swissPrizesOf(sw);
  const hasPrizes = SWISS_PRIZE_KEYS.some((k) => prizes[k].length > 0);
  const places = {};
  for (const k of SWISS_PRIZE_KEYS) places[k] = hasPrizes ? prizes[k].length : SWISS_PODIUM_PLACES;
  return { prizes, hasPrizes, places };
}

// How many boards a round plays on and how many "waves" that takes when
// there are fewer boards (courts) than games - e.g. 100 players on 25
// boards play each round in two waves of 25 games.
function swissWaves(t, games) {
  if (!t.courts) return 1;
  return Math.max(1, Math.ceil(games / t.courts));
}
function swissGamesIn(round) {
  return round.pairings.filter((p) => p.b != null).length;
}
// Start time (minutes after midnight) of round `number`, accounting for each
// earlier round's waves; a round not drawn yet is estimated from the last
// one drawn.
function swissRoundStartMinutes(t, number) {
  let start = timeStrToMinutes(t.startTime);
  const rounds = t.swiss.rounds;
  for (let r = 1; r < number; r++) {
    const round = rounds[r - 1] || rounds[rounds.length - 1];
    const games = round ? swissGamesIn(round) : 0;
    start += swissWaves(t, games) * t.matchMinutes + (t.breakMinutes || 0);
  }
  return start;
}
// Details that only the printable regulation sheet needs (editable from the
// admin panel). Defaults come from the committee's regulation flyer.
const SWISS_INFO_DEFAULTS = {
  venueAr: "فرع مدينة نصر",
  venueEn: "Madinat Nasr branch",
  organizerAr: "تنظيم أكاديمية عدلي للشطرنج",
  organizerEn: "Organized by Adly Chess Academy",
  timeControlAr: "10 دقائق + 5 ثوانٍ/نقلة (فيشر)",
  timeControlEn: "10 minutes + 5 seconds per move (Fischer)",
  ceremonyTime: "20:30",
  // Free text under the prize table (e.g. "Top 3 also receive a trophy and medal").
  prizeNoteAr: "",
  prizeNoteEn: "",
};
function swissRoundTime(t, number) {
  if (!hasSchedule(t)) return null;
  return minutesToTimeStr(swissRoundStartMinutes(t, number));
}
function swissRoundComplete(round) {
  return round.pairings.every((p) => p.result != null);
}

function serializeSwiss(db, t, entrants, labelOf, forPublic) {
  const sw = t.swiss;
  const entrantById = new Map(entrants.map((e) => [e.id, e]));
  const idSet = new Set(entrants.map((e) => e.id));
  sw.rounds.forEach((r) =>
    r.pairings.forEach((p) => {
      idSet.add(p.a);
      if (p.b != null) idSet.add(p.b);
    })
  );
  const rows = Swiss.computeStandings(sw.rounds, [...idSet], t.seedOrder, sw.totalRounds);
  const withdrawn = new Set(sw.withdrawn);
  const regById = new Map(db.registrations.map((r) => [r.id, r]));
  const counters = { women: 0, junior: 0 };
  const standings = rows.map((r) => {
    const e = entrantById.get(r.entrantId);
    const reg = e ? regById.get(e.registrationIds[0]) : null;
    const out = {
      rank: r.rank,
      entrantId: r.entrantId,
      label: labelOf(r.entrantId),
      registrationId: reg ? reg.id : null,
      women: !!(reg && reg.catWomen),
      junior: !!(reg && reg.catJunior),
      withdrawn: withdrawn.has(r.entrantId),
      absent: !!(reg && tournamentAttendanceOf(db, t, reg.id) === "absent"),
      points: r.points,
      games: r.games,
      recorded: r.recorded,
      wins: r.wins,
      buchholz: r.buchholz,
      buchholzCut1: r.buchholzCut1,
      sonnebornBerger: r.sonnebornBerger,
      direct: r.direct,
      // Only meaningful for the final ranking (mid-event everyone on the
      // same score is "level" until more rounds are played).
      tiedOnAll: t.status === "completed" && r.tiedOnAll,
      rankWomen: null,
      rankJunior: null,
    };
    if (r.recorded > 0) {
      if (out.women) out.rankWomen = ++counters.women;
      if (out.junior) out.rankJunior = ++counters.junior;
    }
    return out;
  });
  const { prizes, hasPrizes, places } = swissPlacesOf(sw);
  const prizeAt = (k, i) => (prizes[k][i] !== undefined ? prizes[k][i] : null);
  const pick = (k, filter, place) =>
    standings
      .filter(filter)
      .slice(0, places[k])
      .map((r) => ({ place: place(r), entrantId: r.entrantId, label: r.label, points: r.points, tiedOnAll: r.tiedOnAll, prize: prizeAt(k, place(r) - 1) }));
  const rankings = {
    open: standings
      .filter((r) => r.recorded > 0)
      .slice(0, places.open)
      .map((r, i) => ({ place: i + 1, entrantId: r.entrantId, label: r.label, points: r.points, tiedOnAll: r.tiedOnAll, prize: prizeAt("open", i) })),
    women: pick("women", (r) => r.rankWomen != null, (r) => r.rankWomen),
    junior: pick("junior", (r) => r.rankJunior != null, (r) => r.rankJunior),
  };
  const rounds = sw.rounds.map((r) => ({
    number: r.number,
    time: swissRoundTime(t, r.number),
    waves: swissWaves(t, swissGamesIn(r)),
    complete: swissRoundComplete(r),
    warnings: (r.warnings || []).map((w) => ({ aLabel: labelOf(w.a), bLabel: labelOf(w.b) })),
    pairings: r.pairings.map((p) => ({
      id: p.id,
      board: p.board,
      // Physical board/table and start time when fewer boards than games
      // force the round into waves (null without a schedule).
      table: p.board != null && t.courts ? ((p.board - 1) % t.courts) + 1 : p.board,
      time: p.board != null && hasSchedule(t) ? minutesToTimeStr(swissRoundStartMinutes(t, r.number) + (Math.ceil(p.board / t.courts) - 1) * t.matchMinutes) : null,
      a: p.a,
      b: p.b,
      aLabel: labelOf(p.a),
      bLabel: p.b != null ? labelOf(p.b) : null,
      result: p.result,
      report: forPublic ? null : p.report || null,
    })),
  }));
  const last = sw.rounds[sw.rounds.length - 1];
  const allResultsIn = !last || swissRoundComplete(last);
  return {
    totalRounds: sw.totalRounds,
    generatedRounds: sw.rounds.length,
    nextRound: sw.rounds.length < sw.totalRounds ? sw.rounds.length + 1 : null,
    allResultsIn,
    canGenerateNext: sw.rounds.length < sw.totalRounds && allResultsIn,
    nextRoundTime: sw.rounds.length < sw.totalRounds ? swissRoundTime(t, sw.rounds.length + 1) : null,
    info: { ...SWISS_INFO_DEFAULTS, ...(sw.info || {}) },
    prizes,
    places,
    hasPrizes,
    prizeTotal: [...prizes.open, ...prizes.women, ...prizes.junior].reduce((a, b) => a + b, 0),
    maxRounds: SWISS_MAX_ROUNDS,
    rounds,
    standings,
    rankings,
    final: t.status === "completed",
    withdrawn: standings.filter((r) => r.withdrawn).map((r) => ({ entrantId: r.entrantId, label: r.label })),
  };
}

// Draws the next round from the current standings. Players who withdrew or
// are marked absent in the tournament attendance list sit the round out.
function generateSwissRound(db, t) {
  const sw = t.swiss;
  if (!sw) return { error: "This isn't a Swiss tournament" };
  if (sw.rounds.length >= sw.totalRounds) return { error: `All ${sw.totalRounds} rounds have already been drawn` };
  const last = sw.rounds[sw.rounds.length - 1];
  if (last && !swissRoundComplete(last)) {
    const missing = last.pairings.filter((p) => p.result == null).length;
    return { error: `Round ${last.number} still has ${missing} game${missing === 1 ? "" : "s"} without a result` };
  }
  const entrants = reconcileSeedOrder(db, t);
  const withdrawn = new Set(sw.withdrawn);
  const activeIds = entrants
    .filter((e) => !withdrawn.has(e.id) && tournamentAttendanceOf(db, t, e.registrationIds[0]) !== "absent")
    .map((e) => e.id);
  if (activeIds.length < 2) return { error: "Need at least 2 active (not withdrawn / not absent) players to draw a round" };
  const made = Swiss.buildNextRound({
    activeIds,
    rounds: sw.rounds,
    seedOrder: t.seedOrder,
    totalRounds: sw.totalRounds,
    nextPairingId: sw.nextPairingId,
  });
  if (made.error) return { error: made.error };
  made.round.warnings = made.warnings.map((w) => ({ a: w.a, b: w.b }));
  sw.rounds.push(made.round);
  sw.nextPairingId = made.nextPairingId;
  t.status = "swiss";
  t.standings = null;
  return { warnings: made.round.warnings };
}

// Keeps t.status / t.standings in step with the recorded results: the
// tournament completes when the last planned round is fully scored, and
// re-opens if a result is cleared afterwards.
function refreshSwissStatus(db, t) {
  const sw = t.swiss;
  const last = sw.rounds[sw.rounds.length - 1];
  const finished = sw.rounds.length >= sw.totalRounds && last && swissRoundComplete(last);
  if (finished) {
    const entrants = tournamentEntrants(db, t);
    const ids = new Set(entrants.map((e) => e.id));
    sw.rounds.forEach((r) =>
      r.pairings.forEach((p) => {
        ids.add(p.a);
        if (p.b != null) ids.add(p.b);
      })
    );
    const rows = Swiss.computeStandings(sw.rounds, [...ids], t.seedOrder, sw.totalRounds);
    t.standings = rows.filter((r) => r.recorded > 0).map((r) => ({ entrantId: r.entrantId, rank: r.rank }));
    t.status = "completed";
  } else {
    t.standings = null;
    t.pointsAwardedAt = t.status === "completed" ? null : t.pointsAwardedAt;
    t.status = sw.rounds.length ? "swiss" : "seeding";
  }
}

// Serializes a tournament for the client, resolving entrant ids to display
// labels along the way so the frontend never has to cross-reference.
// ---- Scorers & awards (top scorer, best goalkeeper, best player, fair play) --
// t.scorers[matchId] = [{ regId, goals }]; t.awards = { bestGoalkeeper: regId|null,
// bestPlayer: regId|null, fairPlay: entrantId|null }. The top scorer is
// calculated from the recorded goals, never typed in.
function allTournamentMatches(t) {
  const out = [];
  (t.groups || []).forEach((g) => g.matches.forEach((m) => out.push(m)));
  if (t.knockout) t.knockout.rounds.forEach((round) => round.forEach((m) => out.push(m)));
  return out;
}
function matchScoreOf(m) {
  if (m.result) return { a: m.result.scoreA, b: m.result.scoreB };
  if (Number.isInteger(m.scoreA) && Number.isInteger(m.scoreB)) return { a: m.scoreA, b: m.scoreB };
  return null;
}
function scorersBySide(t, db, m) {
  const list = (t.scorers && t.scorers[m.id]) || [];
  const entrants = tournamentEntrants(db, t);
  const ea = entrants.find((e) => e.id === m.a);
  const eb = entrants.find((e) => e.id === m.b);
  let a = 0, b = 0;
  for (const s of list) {
    if (ea && ea.registrationIds.includes(s.regId)) a += s.goals;
    else if (eb && eb.registrationIds.includes(s.regId)) b += s.goals;
  }
  return { a, b };
}
// A score correction must not drop below the goals already credited to scorers.
function scorersConflict(t, db, m, sa, sb) {
  if (!t.scorers || !t.scorers[m.id] || !t.scorers[m.id].length) return false;
  if (!Number.isInteger(sa) || !Number.isInteger(sb)) return false;
  const by = scorersBySide(t, db, m);
  return by.a > sa || by.b > sb;
}
function playerInfo(db, t, entrants, regId, forPublic) {
  const entrant = entrants.find((e) => e.registrationIds.includes(regId));
  if (!entrant) return null;
  const reg = db.registrations.find((r) => r.id === regId);
  return { registrationId: regId, name: tournamentEntrantName(db, reg, forPublic), entrantId: entrant.id, entrantLabel: entrant.label };
}
function tournamentTopScorers(db, t, entrants, forPublic) {
  const totals = new Map();
  for (const list of Object.values(t.scorers || {})) {
    for (const s of list) totals.set(s.regId, (totals.get(s.regId) || 0) + s.goals);
  }
  const rows = [];
  for (const [regId, goals] of totals) {
    const info = playerInfo(db, t, entrants, regId, forPublic);
    if (info && goals > 0) rows.push({ ...info, goals });
  }
  rows.sort((x, y) => y.goals - x.goals || x.name.localeCompare(y.name));
  return rows;
}
function serializeAwards(db, t, entrants, forPublic) {
  const top = tournamentTopScorers(db, t, entrants, forPublic);
  const leaders = top.length ? top.filter((r) => r.goals === top[0].goals) : [];
  const a = t.awards || {};
  const entrantOf = (id) => {
    const e = id ? entrants.find((x) => x.id === id) : null;
    return e ? { entrantId: e.id, label: e.label } : null;
  };
  return {
    topScorers: top.slice(0, 10),
    topScorer: leaders,
    bestGoalkeeper: a.bestGoalkeeper ? playerInfo(db, t, entrants, a.bestGoalkeeper, forPublic) : null,
    bestPlayer: a.bestPlayer ? playerInfo(db, t, entrants, a.bestPlayer, forPublic) : null,
    fairPlay: entrantOf(a.fairPlay),
  };
}

function matchScorersOut(db, t, entrants, m, forPublic) {
  return ((t.scorers && t.scorers[m.id]) || [])
    .map((s) => { const info = playerInfo(db, t, entrants, s.regId, forPublic); return info ? { ...info, goals: s.goals } : null; })
    .filter(Boolean);
}
function serializeTournament(db, t, forPublic) {
  const entrants = reconcileSeedOrder(db, t, forPublic);
  const labelOf = (id) => {
    const e = entrants.find((x) => x.id === id);
    return e ? e.label : t.mode === "team" ? "(removed team)" : "(no longer registered)";
  };
  const groups = t.groups
    ? t.groups.map((g) => ({
        entrantIds: g.entrantIds,
        standings: computeGroupStandings(g, t.seedOrder, pointsConfigOf(t)).map((s) => ({ ...s, label: labelOf(s.entrantId) })),
        matches: g.matches.map((m) => ({ ...m, report: forPublic ? undefined : m.report, aLabel: labelOf(m.a), bLabel: labelOf(m.b), scorers: matchScorersOut(db, t, entrants, m, forPublic) })),
      }))
    : null;
  const knockout = t.knockout
    ? {
        finalsMode: t.finalsMode || null,
        rounds: t.knockout.rounds.map((round) =>
          round.map((m) => ({
            ...m,
            report: forPublic ? undefined : m.report,
            aLabel: m.a ? labelOf(m.a) : null,
            bLabel: m.b ? labelOf(m.b) : null,
            scorers: matchScorersOut(db, t, entrants, m, forPublic),
          }))
        ),
      }
    : null;
  // Attendance is stored keyed by registrationId; resolve it to a small
  // array with each player's name attached so the frontend never has to
  // cross-reference members/registrations itself, same as entrants/labels.
  const attendanceList = entrants.flatMap((e) =>
    e.registrationIds.map((regId) => {
      const reg = db.registrations.find((r) => r.id === regId);
      const name = tournamentEntrantName(db, reg, forPublic);
      return {
        registrationId: regId,
        entrantId: e.id,
        entrantLabel: e.label,
        name,
        status: tournamentAttendanceOf(db, t, regId),
      };
    })
  );
  return {
    id: t.id,
    eventId: t.eventId,
    mode: t.mode,
    format: t.format,
    numGroups: t.numGroups,
    advancePerGroup: t.advancePerGroup,
    finalsMode: t.finalsMode || null,
    h2hTiebreak: !!t.h2hTiebreak,
    playerScores: !!t.playerScores,
    seasonSchedule: t.seasonSchedule || null,
    winPoints: pointsConfigOf(t).win,
    drawPoints: pointsConfigOf(t).draw,
    lossPoints: pointsConfigOf(t).loss,
    availableHours: Number.isFinite(t.availableHours) ? t.availableHours : null,
    status: t.status,
    teams: t.teams,
    entrants,
    seedOrder: t.seedOrder,
    snakeDraw: !!t.snakeDraw,
    groups,
    knockout,
    // Swiss tournaments store a full ranking of every player; only the prize
    // places (top 5) are exposed through the generic standings field the
    // public/podium views and reports read.
    standings: t.standings
      ? t.standings.slice(0, t.format === "swiss" ? swissPlacesOf(t.swiss).places.open : undefined).map((s) => ({ ...s, label: labelOf(s.entrantId) }))
      : null,
    swiss: t.format === "swiss" && t.swiss ? serializeSwiss(db, t, entrants, labelOf, forPublic) : null,
    pointsAwardedAt: t.pointsAwardedAt,
    schedule: hasSchedule(t)
      ? {
          courts: t.courts,
          matchMinutes: t.matchMinutes,
          startTime: t.startTime,
          breakMinutes: t.breakMinutes || 0,
          estimatedFinishTime: t.estimatedFinishMinutes != null ? minutesToTimeStr(t.estimatedFinishMinutes) : null,
        }
      : null,
    attendance: attendanceList,
    // Gate check-in mode ("only checked-in players play") - staff views only.
    fromCheckin: forPublic ? undefined : checkinModeOn(db, t),
    checkin: forPublic ? undefined : checkinSummary(db, t),
    awards: serializeAwards(db, t, entrants, forPublic),
  };
}
// Numbers shown on the Check-in screen's tournament panel.
function checkinSummary(db, t) {
  const regs = db.registrations.filter((r) => r.eventId === t.eventId && !r.waitlisted);
  const inIds = new Set(regs.filter((r) => r.checkedIn).map((r) => r.id));
  const out = { registered: regs.length, checkedIn: inIds.size, locked: Array.isArray(t.frozenRegIds), teamsTotal: null, teamsReady: null };
  if (t.mode === "team") {
    out.teamsTotal = (t.teams || []).length;
    out.teamsReady = (t.teams || []).filter((team) => team.memberIds.length && team.memberIds.every((id) => inIds.has(id))).length;
  }
  return out;
}

// =========================================================================
// SIMULATION (practice runs of a tournament)
// =========================================================================
// A simulation is a private sandbox for one event's tournament: its own copy of the players
// (real registrants and/or dummy players), its own tournament record and its own counters, stored
// in db.simulations[]. The real tournament screens are reused unchanged - requests to
// /api/sim/:id/admin/tournaments/... are rewritten (see SIM_REWRITE_RE) and requireStaffRole hands
// the handlers a virtual db built by buildSimDb(); writeDb() on that virtual db saves only the
// sandbox. Nothing here can touch real registrations, members, points, reports or public pages.
// A simulation can be run at any time; the REAL tournament opens for Tournament Managers on the
// event day (requireTournamentDayAccess).
const SIM_MAX_PLAYERS = 1200;
const SIM_MAX_PER_EVENT = 6;
const SIM_STALE_DAYS = 45;
function simEventAccess(db, staff, eventId) {
  const ev = db.events.find((e) => e.id === Number(eventId));
  if (!ev) return { ok: false, status: 404, error: "No such event" };
  if (staff.role === "admin") return { ok: true, ev };
  if (staff.role !== "tournament") return { ok: false, status: 403, error: "Not allowed for this account" };
  if (!isEventManager(db, ev, staff.username)) return { ok: false, status: 403, error: "You are not assigned as a manager of this event" };
  if (!managerAccessOpen(ev)) return { ok: false, status: 403, error: "Manager access to this event ended 7 days after it finished" };
  return { ok: true, ev };
}
function simAccess(db, staff, simId, eventId) {
  const sim = (db.simulations || []).find((s) => s.id === Number(simId));
  if (!sim || (eventId != null && sim.eventId !== Number(eventId))) return { status: 404, error: "No such simulation" };
  const acc = simEventAccess(db, staff, sim.eventId);
  if (!acc.ok) return { status: acc.status, error: acc.error };
  return { sim };
}
// The tournament code works on a whole db object, so give it one: the real events/staff/settings
// are shared read-only, everything a tournament writes to is the simulation's own copy.
function buildSimDb(realDb, sim) {
  const d = sim.data;
  return Object.assign({}, realDb, {
    registrations: d.registrations,
    members: d.members,
    tournaments: d.tournaments,
    nextIds: d.nextIds,
    eventTeams: d.eventTeams || [],
    activityLog: [],
    __sim: sim.id,
  });
}
function writeSimDb(vdb) {
  const real = readDb();
  const sim = real.simulations.find((s) => s.id === vdb.__sim);
  if (!sim) return;
  sim.data = { registrations: vdb.registrations, members: vdb.members, tournaments: vdb.tournaments, nextIds: vdb.nextIds, eventTeams: vdb.eventTeams || [] };
  sim.updatedAt = new Date().toISOString();
  writeDb(real);
}
function simPlayerName(n) {
  return "SIM Player " + String(n).padStart(3, "0");
}
// Builds a fresh sandbox for `ev`. mode: "registrants" (every confirmed real registration, copied),
// "dummy" (exactly `playerCount` made-up players) or "both" (real registrants topped up with dummy
// players until `playerCount`). `copySetup` carries over the event's real tournament set-up
// (format, courts, minutes, start time ...) when there is one, reset to "not started".
function buildSimData(real, ev, p) {
  const data = { registrations: [], members: {}, tournaments: [], eventTeams: [], nextIds: { ...real.nextIds } };
  const nextReg = () => data.nextIds.registration++;
  if (p.mode === "registrants" || p.mode === "both") {
    for (const r of real.registrations) {
      if (r.eventId !== ev.id || r.waitlisted) continue;
      const m = real.members[r.membershipNumber];
      if (m && !data.members[m.membershipNumber]) {
        data.members[m.membershipNumber] = {
          membershipNumber: m.membershipNumber, name: m.name, nickname: "", gender: m.gender || "", ageGroup: m.ageGroup || "", birthDate: m.birthDate || "", clubId: m.clubId || m.membershipNumber, dependents: [],
        };
      }
      data.registrations.push({ ...r, checkedIn: false, checkInAt: null, position: null, teamId: undefined, waitlisted: false });
    }
  }
  const realCount = data.registrations.length;
  const target = p.mode === "dummy" ? p.playerCount : p.mode === "both" ? Math.max(p.playerCount, realCount) : realCount;
  for (let i = realCount; i < target; i++) {
    const n = i - realCount + 1;
    const key = "SIM" + String(n).padStart(4, "0");
    data.members[key] = { membershipNumber: key, name: simPlayerName(n), nickname: "", gender: "", ageGroup: "", birthDate: "", clubId: key, dependents: [] };
    data.registrations.push({
      id: nextReg(), membershipNumber: key, eventId: ev.id, dependentId: null, dependentName: null, registeredAt: new Date().toISOString(), earlyRegistration: false,
      position: null, checkedIn: false, checkInAt: null, waitlisted: false, whatsappConfirmedAt: null,
      catWomen: Math.random() < 0.12, catJunior: Math.random() < 0.12,
    });
  }
  const t0 = p.copySetup ? (real.tournaments || []).find((t) => t.eventId === ev.id) : null;
  if (t0) {
    const t = JSON.parse(JSON.stringify(t0));
    t.id = data.nextIds.tournament++;
    Object.assign(t, { teams: [], seedOrder: [], nextMatchId: 1, groups: null, knockout: null, standings: null, pointsAwardedAt: null, attendance: {}, awards: undefined, scorers: undefined, seasonSchedule: undefined, finalsPlan: undefined, estimatedFinishMinutes: undefined, lastGroupSlotEnd: undefined });
    delete t.awards; delete t.seasonSchedule; delete t.finalsPlan;
    delete t.fromCheckin; delete t.frozenRegIds; // a practice run uses its own dummy players, not the gate
    if (t.format === "swiss" && t.swiss) t.swiss = { ...t.swiss, rounds: [], withdrawn: [], nextPairingId: 1 };
    if (t.mode === "team") {
      const size = Math.max(2, Number(p.teamSize) || (t0.teams.length ? Math.round(t0.teams.reduce((a, x) => a + x.memberIds.length, 0) / t0.teams.length) : 5));
      const ids = data.registrations.map((r) => r.id);
      for (let i = 0; i < ids.length; i += size) t.teams.push({ id: "team" + (t.teams.length + 1), name: "Team " + (t.teams.length + 1), memberIds: ids.slice(i, i + size) });
      t.teams = t.teams.filter((x) => x.memberIds.length >= 1);
    }
    t.status = t.mode === "team" && t.teams.length < 2 ? "team-setup" : t.format === "casual" ? "casual" : "seeding";
    data.tournaments.push(t);
    const vdb = Object.assign({}, real, { registrations: data.registrations, members: data.members, tournaments: data.tournaments, nextIds: data.nextIds, eventTeams: [] });
    reconcileSeedOrder(vdb, t);
  }
  return data;
}
function simSummary(real, sim) {
  const ev = real.events.find((e) => e.id === sim.eventId);
  const t = sim.data.tournaments[0] || null;
  return {
    id: sim.id, eventId: sim.eventId, eventNameEn: ev ? ev.nameEn : "", eventNameAr: ev ? ev.nameAr : "", eventDate: ev ? ev.date : "",
    name: sim.name, mode: sim.mode, playerCount: sim.data.registrations.length, teamSize: sim.teamSize || null,
    tournament: t ? { format: t.format, mode: t.mode, status: t.status } : null,
    createdBy: sim.createdBy, createdAt: sim.createdAt, updatedAt: sim.updatedAt,
  };
}
function simParams(body, ev) {
  const mode = ["registrants", "dummy", "both"].includes(body.mode) ? body.mode : null;
  if (!mode) return { error: "mode must be 'registrants', 'dummy' or 'both'" };
  let playerCount = body.playerCount === undefined || body.playerCount === "" ? Number(ev.maxCapacity) || 16 : Number(body.playerCount);
  if (mode !== "registrants" && (!Number.isInteger(playerCount) || playerCount < 2 || playerCount > SIM_MAX_PLAYERS)) {
    return { error: `Number of players must be a whole number from 2 to ${SIM_MAX_PLAYERS}` };
  }
  const teamSize = body.teamSize === undefined || body.teamSize === "" ? null : Number(body.teamSize);
  if (teamSize !== null && (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > 50)) return { error: "Team size must be a whole number from 1 to 50" };
  const name = String(body.name || "").trim().slice(0, 60);
  return { mode, playerCount, teamSize, copySetup: body.copySetup !== false, name };
}

app.get("/api/sim", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const eventId = req.query.eventId !== undefined ? Number(req.query.eventId) : null;
  const list = (db.simulations || [])
    .filter((s) => (eventId === null || s.eventId === eventId) && simEventAccess(db, req.staff, s.eventId).ok)
    .map((s) => simSummary(db, s))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  res.json({ simulations: list, maxPerEvent: SIM_MAX_PER_EVENT, maxPlayers: SIM_MAX_PLAYERS });
});

app.post("/api/sim", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const acc = simEventAccess(db, req.staff, req.body.eventId);
  if (!acc.ok) return res.status(acc.status).json({ error: acc.error });
  const p = simParams(req.body, acc.ev);
  if (p.error) return res.status(400).json({ error: p.error });
  // housekeeping: forget abandoned practice runs
  const cutoff = Date.now() - SIM_STALE_DAYS * 86400000;
  db.simulations = (db.simulations || []).filter((s) => new Date(s.updatedAt || s.createdAt).getTime() >= cutoff);
  if (db.simulations.filter((s) => s.eventId === acc.ev.id).length >= SIM_MAX_PER_EVENT) {
    return res.status(400).json({ error: `This event already has ${SIM_MAX_PER_EVENT} simulations - delete one first`, code: "sim_limit" });
  }
  const data = buildSimData(db, acc.ev, p);
  if (data.registrations.length < 2) {
    return res.status(400).json({ error: "This event has fewer than 2 confirmed registrants - choose dummy players (or both) for the simulation", code: "sim_too_few" });
  }
  const now = new Date().toISOString();
  const sim = { id: db.nextIds.simulation++, eventId: acc.ev.id, name: p.name || "", mode: p.mode, playerCount: p.playerCount, teamSize: p.teamSize, copySetup: p.copySetup, createdBy: req.staff.username, createdAt: now, updatedAt: now, data };
  db.simulations.push(sim);
  writeDb(db);
  res.status(201).json({ simulation: simSummary(db, sim) });
});

app.delete("/api/sim/:id", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const found = simAccess(db, req.staff, req.params.id);
  if (found.error) return res.status(found.status).json({ error: found.error });
  db.simulations = db.simulations.filter((s) => s.id !== found.sim.id);
  writeDb(db);
  res.json({ ok: true });
});

// Throws the sandbox away and rebuilds it with the same settings (fresh players, no tournament played).
app.post("/api/sim/:id/restart", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const found = simAccess(db, req.staff, req.params.id);
  if (found.error) return res.status(found.status).json({ error: found.error });
  const sim = found.sim;
  const ev = db.events.find((e) => e.id === sim.eventId);
  const data = buildSimData(db, ev, { mode: sim.mode, playerCount: sim.playerCount, teamSize: sim.teamSize, copySetup: sim.copySetup !== false });
  if (data.registrations.length < 2) return res.status(400).json({ error: "Fewer than 2 players to simulate" });
  sim.data = data;
  sim.updatedAt = new Date().toISOString();
  writeDb(db);
  res.json({ simulation: simSummary(db, sim) });
});

// ---- auto-play with random results -------------------------------------------------------
function simPoisson(lambda) {
  const L = Math.exp(-lambda);
  let k = 0, p = 1;
  do { k++; p *= Math.random(); } while (p > L);
  return k - 1;
}
// strength 0..1 per side; 0.5/0.5 is a pure coin-flip match
function simScore(sA, sB) {
  return [simPoisson(0.7 + sA * 1.6), simPoisson(0.7 + sB * 1.6)];
}
function simStrengthFn(t, style) {
  const n = Math.max(1, t.seedOrder.length);
  return (id) => {
    if (style !== "seeded") return 0.5;
    const i = t.seedOrder.indexOf(id);
    return i < 0 ? 0.5 : 0.75 - (i / n) * 0.5;
  };
}
function simPlayGroups(t, str) {
  let played = 0;
  for (const g of t.groups) {
    for (const m of g.matches) {
      if (m.result) continue;
      const [sa, sb] = simScore(str(m.a), str(m.b));
      m.result = { scoreA: sa, scoreB: sb, winnerId: sa === sb ? null : sa > sb ? m.a : m.b };
      played++;
    }
  }
  return played;
}
function simPlayKnockoutRound(t, ri, str) {
  let played = 0;
  const round = t.knockout.rounds[ri];
  round.forEach((m, mi) => {
    if (m.bye || m.winnerId || !m.a || !m.b) return;
    let [sa, sb] = simScore(str(m.a), str(m.b));
    let winner;
    if (sa === sb) {
      winner = Math.random() < 0.5 ? m.a : m.b; // level after extra time - decided on penalties
      m.note = "pens";
    } else {
      winner = sa > sb ? m.a : m.b;
      m.note = "";
    }
    m.scoreA = sa;
    m.scoreB = sb;
    propagateKnockoutWinner(t, ri, mi, winner);
    played++;
  });
  return played;
}
function simPlayKnockout(t, str, onlyFirstRound) {
  let played = 0;
  for (let ri = 0; ri < t.knockout.rounds.length; ri++) {
    const n = simPlayKnockoutRound(t, ri, str);
    played += n;
    if (onlyFirstRound && n > 0) break;
  }
  return played;
}
function simSwissResult(sA, sB) {
  const r = Math.random();
  const pDraw = 0.2;
  const pA = (1 - pDraw) * (sA / (sA + sB));
  if (r < pDraw) return "1/2-1/2";
  return r < pDraw + pA ? "1-0" : "0-1";
}
// until: "draw" = only draw the bracket / groups / round 1; "stage" = finish the stage in progress
// (the group stage, one knockout round or one Swiss round); "end" = play everything to the final.
function simAutoPlay(vdb, t, until, style) {
  const str = simStrengthFn(t, style);
  const out = { played: 0, steps: [] };
  if (t.format === "casual") return { error: "Fun sessions have no matches to simulate" };
  if (t.mode === "team" && t.teams.length < 2) return { error: "Define at least 2 teams before simulating" };
  if (!tournamentIsGenerated(t)) {
    const made = generateTournamentDraw(vdb, t);
    if (made.error) return { error: made.error };
    out.steps.push("draw");
    if (until === "draw") return out;
  } else if (until === "draw") {
    return { error: "The draw has already been made" };
  }
  if (t.status === "completed") return { error: "This simulated tournament is already finished" };
  if (t.format === "swiss") {
    const sw = t.swiss;
    for (let guard = 0; guard < 60; guard++) {
      const last = sw.rounds[sw.rounds.length - 1];
      if (!last) break;
      for (const p of last.pairings) {
        if (p.b == null || p.result != null) continue;
        p.result = simSwissResult(str(p.a), str(p.b));
        out.played++;
      }
      refreshSwissStatus(vdb, t);
      out.steps.push("round " + last.number);
      if (t.status === "completed" || until === "stage") break;
      const made = generateSwissRound(vdb, t);
      if (made.error) break;
    }
    return out;
  }
  if (t.groups && !t.knockout) {
    out.played += simPlayGroups(t, str);
    out.steps.push("groups");
    if (until === "stage") return out;
    const made = buildKnockoutFromGroups(t);
    if (made.error) return { error: made.error };
    out.steps.push("knockout drawn");
  }
  if (t.knockout) {
    out.played += simPlayKnockout(t, str, until === "stage");
    out.steps.push("knockout");
  }
  return out;
}
app.post("/api/sim/:id/autoplay", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const found = simAccess(db, req.staff, req.params.id);
  if (found.error) return res.status(found.status).json({ error: found.error });
  const sim = found.sim;
  const until = ["draw", "stage", "end"].includes(req.body.until) ? req.body.until : "end";
  const style = req.body.style === "seeded" ? "seeded" : "random";
  const vdb = buildSimDb(db, sim);
  const t = findTournament(vdb, sim.eventId);
  if (!t) return res.status(400).json({ error: "Create the tournament in this simulation first (format, mode, courts ...)", code: "sim_no_tournament" });
  const out = simAutoPlay(vdb, t, until, style);
  if (out.error) return res.status(400).json({ error: out.error });
  writeDb(vdb);
  res.json({ played: out.played, steps: out.steps, tournament: serializeTournament(vdb, t) });
});

// ---- "what-if" projection: how long will it take with these settings? ------------------------
// Builds a throw-away bracket / group stage with the REAL scheduling code for N anonymous
// entrants, so the finish time shown is exactly what the real tournament would be given.
function projectTournament(cfg) {
  const players = Number(cfg.players);
  const courts = Number(cfg.courts);
  const matchMinutes = Number(cfg.matchMinutes);
  const breakMinutes = cfg.breakMinutes === undefined || cfg.breakMinutes === "" ? 0 : Number(cfg.breakMinutes);
  const startTime = String(cfg.startTime || "");
  if (!Number.isInteger(players) || players < 2 || players > 5000) return { error: "Players must be a whole number of at least 2" };
  if (!Number.isInteger(courts) || courts < 1) return { error: "Courts must be a whole number of at least 1" };
  if (!Number.isInteger(matchMinutes) || matchMinutes < 1) return { error: "Minutes per match must be a whole number of at least 1" };
  if (!Number.isInteger(breakMinutes) || breakMinutes < 0) return { error: "Break must be a whole number of 0 or more" };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) return { error: "Start time must be in HH:MM format" };
  const teamSize = Math.max(1, Number(cfg.teamSize) || 1);
  const entrants = cfg.mode === "team" ? Math.max(2, Math.ceil(players / teamSize)) : players;
  const format = cfg.format;
  const startMin = timeStrToMinutes(startTime);
  const ids = Array.from({ length: entrants }, (_, i) => "e" + (i + 1));
  const t = { format, courts, matchMinutes, startTime, breakMinutes, nextMatchId: 1, groups: null, knockout: null, finalsMode: cfg.finalsMode === "table" ? "table" : null };
  let totalMatches = 0;
  let finishMin;
  let note = "";
  if (format === "knockout") {
    buildKnockoutRounds(t, ids);
    totalMatches = t.knockout.rounds.reduce((a, r) => a + r.filter((m) => !m.bye).length, 0);
    finishMin = t.estimatedFinishMinutes;
  } else if (format === "groups") {
    const tableFinals = t.finalsMode === "table";
    const numGroups = tableFinals ? 1 : Number(cfg.numGroups);
    const advance = tableFinals ? 4 : Number(cfg.advancePerGroup);
    if (!Number.isInteger(numGroups) || numGroups < 1 || !Number.isInteger(advance) || advance < 1) return { error: "Groups and qualifiers per group must be whole numbers" };
    if (entrants < numGroups * 2) return { error: `Need at least ${numGroups * 2} entrants for ${numGroups} group(s)` };
    if (tableFinals && entrants < 4) return { error: "A league with finals needs at least 4 teams" };
    t.numGroups = numGroups;
    t.advancePerGroup = advance;
    buildGroups(t, ids, numGroups);
    totalMatches = t.groups.reduce((a, g) => a + g.matches.length, 0);
    if (tableFinals) {
      const finals = entrants >= 4 ? 2 : 1;
      totalMatches += finals;
      finishMin = t.lastGroupSlotEnd + breakMinutes + Math.ceil(finals / courts) * matchMinutes;
    } else {
      const q = Math.min(entrants, numGroups * advance);
      if (q < 2) return { error: "Not enough qualifiers for a knockout stage" };
      buildKnockoutRounds(t, ids.slice(0, q));
      totalMatches += t.knockout.rounds.reduce((a, r) => a + r.filter((m) => !m.bye).length, 0);
      finishMin = t.estimatedFinishMinutes;
    }
  } else if (format === "swiss") {
    const rounds = Number(cfg.swissRounds) || 7;
    const games = Math.floor(entrants / 2);
    const waves = Math.max(1, Math.ceil(games / courts));
    totalMatches = games * rounds;
    finishMin = startMin + rounds * waves * matchMinutes + (rounds - 1) * breakMinutes;
    note = `${rounds} rounds x ${waves} wave(s)`;
  } else {
    return { error: "Choose knockout, groups or swiss" };
  }
  const duration = finishMin - startMin;
  const availableHours = Number(cfg.availableHours) > 0 ? Number(cfg.availableHours) : null;
  return {
    players, entrants, courts, matchMinutes, breakMinutes, startTime, totalMatches,
    finishTime: minutesToTimeStr(finishMin), durationMinutes: duration, nextDay: finishMin >= 1440, note,
    fitsAvailableHours: availableHours ? duration <= availableHours * 60 : null,
  };
}
app.post("/api/sim/:id/whatif", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const found = simAccess(db, req.staff, req.params.id);
  if (found.error) return res.status(found.status).json({ error: found.error });
  const sim = found.sim;
  const t = sim.data.tournaments[0] || null;
  const base = {
    format: t ? t.format : undefined, mode: t ? t.mode : "individual", numGroups: t ? t.numGroups : undefined, advancePerGroup: t ? t.advancePerGroup : undefined,
    finalsMode: t ? t.finalsMode : null, swissRounds: t && t.swiss ? t.swiss.totalRounds : undefined, availableHours: t ? t.availableHours : null,
    teamSize: sim.teamSize || (t && t.mode === "team" && t.teams.length ? Math.round(t.teams.reduce((a, x) => a + x.memberIds.length, 0) / t.teams.length) : 1),
    players: sim.data.registrations.length, courts: t ? t.courts : undefined, matchMinutes: t ? t.matchMinutes : undefined, startTime: t ? t.startTime : undefined, breakMinutes: t ? t.breakMinutes : 0,
  };
  if (req.body.base && typeof req.body.base === "object") Object.assign(base, req.body.base);
  const scenarios = Array.isArray(req.body.scenarios) ? req.body.scenarios.slice(0, 12) : [];
  if (!scenarios.length) return res.status(400).json({ error: "Add at least one scenario to compare" });
  const results = scenarios.map((sc, i) => {
    const cfg = { ...base, ...(sc || {}) };
    const out = projectTournament(cfg);
    return { label: String((sc && sc.label) || "").slice(0, 40) || "#" + (i + 1), ...(out.error ? { error: out.error } : out) };
  });
  res.json({ base: { format: base.format || null, mode: base.mode }, results });
});

// =========================================================================
// PLAYER-REPORTED SCORES
// =========================================================================
// When the manager switches "Players report their own scores" on for a tournament, a player (or any
// member of their team) can enter the score of their own match from their member account. The
// opponent then confirms it (becoming the official result through the very same code the manager's
// Save uses) or disputes it (the manager decides). The manager can always edit or replace any result.
// A report lives on the match as `report` and is never exposed on public pages.
function psActive(t) {
  return !!(t && t.playerScores && tournamentIsGenerated(t) && t.status !== "completed");
}
function psFindMatch(t, ref) {
  if (ref.kind === "gr" && t.groups) {
    for (const g of t.groups) {
      const m = g.matches.find((x) => x.id === ref.matchId);
      if (m) return { kind: "gr", match: m, a: m.a, b: m.b, decided: !!m.result, ready: true };
    }
  } else if (ref.kind === "ko" && t.knockout) {
    const round = t.knockout.rounds[ref.roundIndex];
    const mi = round ? round.findIndex((x) => x.id === ref.matchId) : -1;
    if (mi >= 0) {
      const m = round[mi];
      return { kind: "ko", match: m, ri: ref.roundIndex, mi, a: m.a, b: m.b, decided: !!m.winnerId, ready: !m.bye && !!m.a && !!m.b };
    }
  } else if (ref.kind === "sw" && t.swiss) {
    const round = t.swiss.rounds.find((r) => r.number === ref.roundNumber);
    const p = round ? round.pairings.find((x) => x.id === ref.matchId) : null;
    if (p) return { kind: "sw", match: p, round, a: p.a, b: p.b, decided: p.result != null, ready: p.b != null };
  }
  return null;
}
function psSide(db, t, member, aId, bId) {
  const ents = tournamentEntrants(db, t);
  const mine = new Set(db.registrations.filter((r) => r.eventId === t.eventId && !r.waitlisted && r.membershipNumber === member.membershipNumber).map((r) => r.id));
  const hit = (id) => { const e = ents.find((x) => x.id === id); return !!e && e.registrationIds.some((r) => mine.has(r)); };
  const ha = hit(aId), hb = hit(bId);
  return ha && !hb ? "a" : hb && !ha ? "b" : null;
}
function psRefOf(body) {
  return { kind: String(body.kind || ""), matchId: Number(body.matchId), roundIndex: Number(body.roundIndex), roundNumber: Number(body.roundNumber) };
}
// Shared checks for every member action. Replies and returns null on failure.
function psContext(req, res) {
  const db = req.db;
  const t = findTournament(db, Number(req.body.eventId));
  if (!t || !psActive(t)) { res.status(403).json({ error: "Players can't enter scores for this tournament right now" }); return null; }
  const found = psFindMatch(t, psRefOf(req.body));
  if (!found) { res.status(404).json({ error: "No such match" }); return null; }
  if (!found.ready) { res.status(409).json({ error: "This match isn't ready to be played yet" }); return null; }
  const side = psSide(db, t, req.member, found.a, found.b);
  if (!side) { res.status(403).json({ error: "You are not playing in this match" }); return null; }
  return { db, t, found, side };
}
function psParseScore(found, body) {
  if (found.kind === "sw") {
    if (!["1-0", "0-1", "1/2-1/2"].includes(body.result)) return { error: "result must be 1-0, 0-1 or 1/2-1/2" };
    return { result: body.result };
  }
  const sa = Number(body.scoreA), sb = Number(body.scoreB);
  if (!Number.isInteger(sa) || sa < 0 || sa > 999 || !Number.isInteger(sb) || sb < 0 || sb > 999) return { error: "Both scores must be whole numbers of 0 or more" };
  if (found.kind === "gr") return { scoreA: sa, scoreB: sb };
  let winnerId;
  if (sa !== sb) winnerId = sa > sb ? found.a : found.b;
  else if (body.winner === "a") winnerId = found.a;
  else if (body.winner === "b") winnerId = found.b;
  else return { error: "The score is level - say who won (for example on penalties)", code: "winner_needed" };
  return { scoreA: sa, scoreB: sb, winnerId };
}
function psLog(db, req, action, details) {
  logActivity(db, { actorType: "member", actorId: req.member.membershipNumber, actorName: req.member.name, action, details });
}
function psEventName(db, t) {
  const ev = db.events.find((e) => e.id === t.eventId);
  return ev ? ev.nameEn : "event " + t.eventId;
}

app.get("/api/me/tournament-matches", requireMember, (req, res) => {
  const db = req.db;
  const member = req.member;
  const evIds = new Set(db.registrations.filter((r) => r.membershipNumber === member.membershipNumber && !r.waitlisted).map((r) => r.eventId));
  const out = [];
  for (const t of db.tournaments) {
    if (!evIds.has(t.eventId) || !tournamentIsGenerated(t)) continue;
    const scoring = psActive(t); // players only get score buttons while the manager has the switch on
    const ev = db.events.find((e) => e.id === t.eventId);
    const ents = tournamentEntrants(db, t, true);
    const labelOf = (id) => { const e = ents.find((x) => x.id === id); return e ? e.label : ""; };
    const items = [];
    const push = (kind, m, a, b, extra, decided, result) => {
      if (!a || !b) return;
      const side = psSide(db, t, member, a, b);
      if (!side) return;
      let state = scoring ? "to_report" : "scheduled";
      if (decided) state = "done";
      else if (!scoring) state = "scheduled";
      else if (m.report) state = m.report.status === "disputed" ? "disputed" : m.report.side === side ? "waiting_opponent" : "to_confirm";
      items.push({
        eventId: t.eventId, eventNameEn: ev ? ev.nameEn : "", eventNameAr: ev ? ev.nameAr : "", eventDate: ev ? ev.date || "" : "", kind, ...extra, court: m.court || null, time: m.time || null,
        side, cardToken: signCard(t.eventId, side === "a" ? a : b), aLabel: labelOf(a), bLabel: labelOf(b), state, scoring, result: decided ? result : null,
        report: m.report && !decided ? { side: m.report.side, scoreA: m.report.scoreA, scoreB: m.report.scoreB, winnerId: m.report.winnerId || null, result: m.report.result || null, status: m.report.status, disputeNote: m.report.disputeNote || "", at: m.report.at } : null,
        aId: a, bId: b,
      });
    };
    if (t.groups) t.groups.forEach((g, gi) => g.matches.forEach((m) => push("gr", m, m.a, m.b, { matchId: m.id, stage: { type: "group", groupIndex: gi } }, !!m.result, m.result ? { scoreA: m.result.scoreA, scoreB: m.result.scoreB, winnerId: m.result.winnerId } : null)));
    if (t.knockout) t.knockout.rounds.forEach((round, ri) => round.forEach((m) => { if (!m.bye) push("ko", m, m.a, m.b, { matchId: m.id, roundIndex: ri, stage: { type: "ko", roundIndex: ri, totalRounds: t.knockout.rounds.length, place: m.place || null, table: t.finalsMode === "table" } }, !!m.winnerId, m.winnerId ? { scoreA: m.scoreA, scoreB: m.scoreB, winnerId: m.winnerId } : null); }));
    if (t.swiss) t.swiss.rounds.forEach((r) => r.pairings.forEach((p) => { if (p.b != null) push("sw", p, p.a, p.b, { matchId: p.id, roundNumber: r.number, stage: { type: "swiss", roundNumber: r.number } }, p.result != null, p.result != null ? { result: p.result } : null); }));
    const done = items.filter((x) => x.state === "done").slice(-4);
    out.push(...items.filter((x) => x.state !== "done"), ...done);
  }
  const order = { to_confirm: 0, disputed: 1, to_report: 2, waiting_opponent: 3, scheduled: 4, done: 5 };
  out.sort((x, y) => order[x.state] - order[y.state] || String(x.time || "99:99").localeCompare(String(y.time || "99:99")) || (x.court || 99) - (y.court || 99));
  res.json({ matches: out.slice(0, 60) });
});

app.post("/api/me/tournament-matches/report", requireMember, (req, res) => {
  const ctx = psContext(req, res);
  if (!ctx) return;
  const { db, t, found, side } = ctx;
  if (found.decided) return res.status(409).json({ error: "A result is already recorded for this match" });
  const m = found.match;
  if (m.report) {
    if (m.report.status === "disputed") return res.status(409).json({ error: "This score is disputed - the tournament manager will decide" });
    if (m.report.side !== side) return res.status(409).json({ error: "Your opponent already entered a score - open it and confirm or dispute it", code: "opponent_reported" });
  }
  const parsed = psParseScore(found, req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error, code: parsed.code });
  m.report = { ...parsed, side, by: req.member.membershipNumber, byName: req.member.name, at: new Date().toISOString(), status: "pending" };
  psLog(db, req, "tournament_score_reported", `${psEventName(db, t)} - match ${found.kind}${found.match.id}`);
  writeDb(db);
  res.json({ ok: true });
});

app.post("/api/me/tournament-matches/confirm", requireMember, (req, res) => {
  const ctx = psContext(req, res);
  if (!ctx) return;
  const { db, t, found, side } = ctx;
  if (found.decided) return res.status(409).json({ error: "A result is already recorded for this match" });
  const rep = found.match.report;
  if (!rep || rep.status !== "pending") return res.status(409).json({ error: "There is no score waiting for your confirmation" });
  if (rep.side === side) return res.status(403).json({ error: "Your opponent has to confirm the score you entered" });
  let applied = {};
  if (found.kind === "gr") applied = applyGroupResult(db, t, found.match, rep.scoreA, rep.scoreB);
  else if (found.kind === "ko") applied = applyKnockoutResult(db, t, found.ri, found.mi, rep.scoreA, rep.scoreB, rep.winnerId, "");
  else { found.match.result = rep.result; delete found.match.report; refreshSwissStatus(db, t); }
  if (applied.error) return res.status(applied.status).json({ error: applied.error });
  psLog(db, req, "tournament_score_confirmed", `${psEventName(db, t)} - match ${found.kind}${found.match.id}`);
  writeDb(db);
  res.json({ ok: true });
});

app.post("/api/me/tournament-matches/dispute", requireMember, (req, res) => {
  const ctx = psContext(req, res);
  if (!ctx) return;
  const { db, t, found, side } = ctx;
  const rep = found.match.report;
  if (found.decided || !rep || rep.status !== "pending") return res.status(409).json({ error: "There is no score waiting for your answer" });
  if (rep.side === side) return res.status(403).json({ error: "Only your opponent can dispute the score you entered" });
  rep.status = "disputed";
  rep.disputeNote = String(req.body.note || "").trim().slice(0, 200);
  rep.disputedAt = new Date().toISOString();
  psLog(db, req, "tournament_score_disputed", `${psEventName(db, t)} - match ${found.kind}${found.match.id}`);
  writeDb(db);
  res.json({ ok: true });
});

app.post("/api/me/tournament-matches/retract", requireMember, (req, res) => {
  const ctx = psContext(req, res);
  if (!ctx) return;
  const { db, found, side } = ctx;
  const rep = found.match.report;
  if (found.decided || !rep) return res.status(409).json({ error: "Nothing to take back" });
  if (rep.side !== side) return res.status(403).json({ error: "You can only take back a score you entered" });
  delete found.match.report;
  writeDb(db);
  res.json({ ok: true });
});

// Manager: switch the feature on/off for one tournament.
app.put("/api/admin/tournaments/:eventId/player-scores", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  if (t.format === "casual") return res.status(400).json({ error: "Fun sessions have no scores to report" });
  t.playerScores = req.body.enabled === true;
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});
// Manager: throw away a player's report without recording a result (e.g. a dispute that was settled elsewhere).
app.put("/api/admin/tournaments/:eventId/report-clear", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  const found = psFindMatch(t, psRefOf(req.body));
  if (!found) return res.status(404).json({ error: "No such match" });
  delete found.match.report;
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Public: lightweight list of every event that has a tournament, for the
// public Tournaments nav tab. Kept separate from serializeTournament (which
// resolves the full bracket/groups) since the listing page only needs enough
// to render one row per event - the full detail is fetched afterward via
// GET /api/tournaments/:eventId once a member picks one.
app.get("/api/tournaments", (req, res) => {
  const db = readDb();
  const list = (db.tournaments || [])
    .map((t) => {
      const ev = db.events.find((e) => e.id === t.eventId);
      if (!ev) return null;
      return {
        eventId: t.eventId,
        nameEn: ev.nameEn,
        nameAr: ev.nameAr,
        sport: ev.sport,
        date: ev.date,
        mode: t.mode,
        format: t.format,
        finalsMode: t.finalsMode || undefined,
        status: t.status,
        hasSchedule: hasSchedule(t),
      };
    })
    .filter(Boolean)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  res.json(list);
});

app.get("/api/tournaments/:eventId", (req, res) => {
  const db = readDb();
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.json({ tournament: null });
  // forPublic=true: this is the one and only tournament read used by the
  // public tournament page, the big-screen display, and the live matches
  // board (see "How to ship future updates" / this feature's summary) -
  // every other serializeTournament() call site is an admin route and
  // deliberately leaves this off (defaults to false/real names).
  res.json({ tournament: serializeTournament(db, t, true) });
});


// ---- Player match card: a public, sign-in-free page per player (/card.html?c=TOKEN) ----------------------------
// The link carries a signed token (event + entrant), so it cannot be guessed or edited to look at another player,
// and the page only ever shows what the public tournament pages already show (public names, courts, times, scores).
function signCard(eventId, entrantId) {
  const payload = Buffer.from(JSON.stringify([Number(eventId), String(entrantId)])).toString("base64url");
  const mac = crypto.createHmac("sha256", QR_SECRET).update("card:" + payload).digest("hex").slice(0, 20);
  return payload + "." + mac;
}
function verifyCard(token) {
  const [payload, mac] = String(token || "").split(".");
  if (!payload || !mac || mac.length !== 20) return null;
  const want = crypto.createHmac("sha256", QR_SECRET).update("card:" + payload).digest("hex").slice(0, 20);
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  try {
    const [eventId, entrantId] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return Number.isInteger(eventId) && typeof entrantId === "string" ? { eventId, entrantId } : null;
  } catch (e) { return null; }
}
// Everything the card page needs for one entrant, from the already-public tournament view.
function buildPlayerCard(db, eventId, entrantId, tnIn) {
  const t = findTournament(db, eventId);
  const ev = db.events.find((e) => e.id === eventId);
  if (!t || !ev) return null;
  const tn = tnIn || serializeTournament(db, t, true);
  const me = (tn.entrants || []).find((e) => e.id === entrantId);
  if (!me) return null;
  const labelOf = (id) => { const e = (tn.entrants || []).find((x) => x.id === id); return e ? e.label : ""; };
  const mine = []; // every match this entrant plays, in tournament order
  const push = (stage, m, extra) => {
    const isA = m.a === entrantId, isB = m.b === entrantId;
    if (!isA && !isB) return;
    mine.push({ stage, ...extra, court: m.court || null, time: m.time || null, date: m.date || null, oppId: isA ? m.b : m.a, opponent: m.a && m.b ? labelOf(isA ? m.b : m.a) : "", opponentKnown: !!(m.a && m.b), decided: !!extra.decided, decidedAt: m.decidedAt || null, hint: extra.hint || null });
  };
  (tn.groups || []).forEach((g, gi) => g.matches.forEach((m) => {
    const r = m.result;
    const isA = m.a === entrantId;
    push({ type: "group", groupIndex: gi }, m, { decided: !!r, scoreFor: r ? (isA ? r.scoreA : r.scoreB) : null, scoreAgainst: r ? (isA ? r.scoreB : r.scoreA) : null, won: r ? (r.winnerId ? r.winnerId === entrantId : null) : null });
  }));
  if (tn.knockout) {
    const total = tn.knockout.rounds.length;
    tn.knockout.rounds.forEach((round, ri) => round.forEach((m, mi) => {
      if (m.bye) return;
      const isA = m.a === entrantId;
      const has = m.scoreA != null && m.scoreB != null;
      // Opponent not known yet: which earlier match decides it (for "winner of A v B").
      let hint = null;
      if (ri > 0 && ((isA && !m.b) || (!isA && !m.a))) {
        const f = tn.knockout.rounds[ri - 1][mi * 2 + (isA ? 1 : 0)];
        if (f && !f.bye) hint = { a: f.a ? labelOf(f.a) : null, b: f.b ? labelOf(f.b) : null, court: f.court || null, time: f.time || null };
      }
      push({ type: "ko", roundIndex: ri, totalRounds: total, place: m.place || null }, m, { decided: !!m.winnerId, scoreFor: has ? (isA ? m.scoreA : m.scoreB) : null, scoreAgainst: has ? (isA ? m.scoreB : m.scoreA) : null, won: m.winnerId ? m.winnerId === entrantId : null, hint, koPos: { ri, mi } });
    }));
  }
  let swissInfo = null;
  if (tn.swiss) {
    tn.swiss.rounds.forEach((r) => r.pairings.forEach((p) => {
      if (p.b == null) return;
      const isA = p.a === entrantId;
      if (!isA && p.b !== entrantId) return;
      const res = p.result;
      const won = res == null ? null : res === "1/2-1/2" ? null : (res === "1-0") === isA;
      mine.push({ stage: { type: "swiss", roundNumber: r.number }, court: p.table || p.board || null, time: p.time || r.time || null, oppId: isA ? p.b : p.a, opponent: labelOf(isA ? p.b : p.a), opponentKnown: true, decided: res != null, scoreFor: null, scoreAgainst: null, won, draw: res === "1/2-1/2" });
    }));
    const row = (tn.swiss.standings || []).find((x) => x.entrantId === entrantId);
    swissInfo = row ? { rank: row.rank, points: row.points, totalRounds: tn.swiss.totalRounds, generated: tn.swiss.generatedRounds } : { rank: null, points: 0, totalRounds: tn.swiss.totalRounds, generated: tn.swiss.generatedRounds };
  }
  const played = mine.filter((m) => m.decided);
  const pending = mine.filter((m) => !m.decided);
  const next = pending.find((m) => m.opponentKnown) || pending[0] || null;
  const koRounds = tn.knockout ? tn.knockout.rounds.length : 0;
  const lostKo = mine.find((m) => m.stage.type === "ko" && m.decided && m.won === false);
  const standing = (tn.standings || []).findIndex((x) => x.entrantId === entrantId);
  const finished = tn.status === "completed";
  let groupInfo = null;
  if (tn.groups) {
    const gi = tn.groups.findIndex((g) => g.entrantIds.includes(entrantId));
    if (gi >= 0) {
      const rows = tn.groups[gi].standings;
      const rank = rows.findIndex((r) => r.entrantId === entrantId);
      groupInfo = { groupIndex: gi, rank: rank + 1, size: rows.length, points: rank >= 0 ? rows[rank].points : 0, advance: tn.advancePerGroup || null };
    }
  }
  return {
    event: { id: ev.id, nameEn: ev.nameEn, nameAr: ev.nameAr, date: ev.date || "", sport: ev.sport || "" },
    tournament: { format: tn.format, status: tn.status, finalsMode: tn.finalsMode || null, koRounds, hasSchedule: hasSchedule(t) },
    player: { label: me.label, players: me.players || null },
    next: next ? { stage: next.stage, court: next.court, time: next.time, date: next.date, opponent: next.opponent, opponentKnown: next.opponentKnown } : null,
    played: played.map((m) => ({ stage: m.stage, opponent: m.opponent, scoreFor: m.scoreFor, scoreAgainst: m.scoreAgainst, won: m.won, draw: !!m.draw })),
    // Every match this entrant has, in order, from the first one up to the first whose opponent is still open.
    path: (() => {
      const out = [];
      for (const m of mine) {
        out.push({ stage: m.stage, court: m.court, time: m.time, date: m.date || null, opponent: m.opponent, opponentKnown: m.opponentKnown, hint: m.hint || null, decided: !!m.decided, scoreFor: m.scoreFor == null ? null : m.scoreFor, scoreAgainst: m.scoreAgainst == null ? null : m.scoreAgainst, won: m.won == null ? null : m.won, draw: !!m.draw });
        if (!m.decided && !m.opponentKnown) break;
        // A knockout match still to be played: show the match that follows it ("if you win") with whoever
        // is already through from the neighbouring match, or "winner of A vs B" while that is still open.
        if (!m.decided && m.koPos && tn.knockout && !(m.stage && m.stage.place)) {
          const { ri, mi } = m.koPos;
          const nextMatch = (tn.knockout.rounds[ri + 1] || [])[mi >> 1];
          const sib = tn.knockout.rounds[ri][mi ^ 1];
          if (nextMatch && sib) {
            const sibWinner = sib.winnerId || (sib.bye ? sib.a || sib.b : null);
            out.push({
              stage: { type: "ko", roundIndex: ri + 1, totalRounds: tn.knockout.rounds.length, place: nextMatch.place || null },
              court: nextMatch.court || null, time: nextMatch.time || null, date: nextMatch.date || null,
              opponent: sibWinner ? labelOf(sibWinner) : "", opponentKnown: !!sibWinner,
              hint: sibWinner ? null : { a: sib.a ? labelOf(sib.a) : null, b: sib.b ? labelOf(sib.b) : null, court: sib.court || null, time: sib.time || null },
              decided: false, projected: true, scoreFor: null, scoreAgainst: null, won: null, draw: false,
            });
            if (!sibWinner) break;
          }
        }
      }
      return out;
    })(),
    journey: { groupInfo, swissInfo, inKnockout: mine.some((m) => m.stage.type === "ko"), koRounds, lostAtRound: lostKo ? lostKo.stage.roundIndex : null, champion: finished && standing === 0, finalPlace: finished && standing >= 0 ? standing + 1 : null, finished },
  };
}
app.get("/api/public/card/:token", (req, res) => {
  res.set("Cache-Control", "no-store");
  const v = verifyCard(req.params.token);
  if (!v) return res.status(404).json({ error: "This card link is not valid" });
  const card = buildPlayerCard(readDb(), v.eventId, v.entrantId);
  if (!card) return res.status(404).json({ error: "This card is no longer available" });
  res.json(card);
});

// ---- Member event page: a player types the short number printed above the QR code and sees where he stands ----
// Public, no sign-in. Off unless Admin / the event's Tournament Manager switch it on for that event, and it only
// answers on the days the event is running. It shows a first name plus the initial of the last name, the
// registration and check-in status and the tournament path with public names - nothing else about the member.
const memberLookupMisses = new Map(); // ip -> { count, first }
const MEMBER_LOOKUP_MAX_MISSES = 40, MEMBER_LOOKUP_WINDOW_MS = 10 * 60 * 1000;
function memberLookupBlocked(ip) {
  const rec = memberLookupMisses.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > MEMBER_LOOKUP_WINDOW_MS) { memberLookupMisses.delete(ip); return false; }
  return rec.count >= MEMBER_LOOKUP_MAX_MISSES;
}
function memberLookupMiss(ip) {
  const rec = memberLookupMisses.get(ip);
  if (!rec || Date.now() - rec.first > MEMBER_LOOKUP_WINDOW_MS) memberLookupMisses.set(ip, { count: 1, first: Date.now() });
  else rec.count++;
}
function shortPublicName(full) {
  const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  return parts.length > 1 ? `${parts[0]} ${Array.from(parts[parts.length - 1])[0]}.` : parts[0];
}
function cairoNowParts() {
  const d = new Date();
  const date = d.toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const [h, m] = d.toLocaleTimeString("en-GB", { timeZone: "Africa/Cairo", hour12: false }).split(":").map(Number);
  return { date, minutes: h * 60 + m };
}
function hhmmToMinutes(str) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(str || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function minutesToHhmm(min) {
  const x = ((Math.round(min) % 1440) + 1440) % 1440;
  return String(Math.floor(x / 60)).padStart(2, "0") + ":" + String(x % 60).padStart(2, "0");
}
// How long until this player's next match. Starts from the scheduled time and adds however far behind the day
// is running: the earliest still-undecided match that should already have finished (its start + one match
// length) shows the delay. An estimate only - kinds: "unknown" (no time), "later" (another day), "due" (go now),
// "waiting" (time passed but the opponent is not decided yet), "soon" (minutes + expected start).
function estimateNextMatch(t, tn, ev, next, now) {
  if (!next || !next.time) return { kind: "unknown" };
  const S = hhmmToMinutes(next.time);
  const date = next.date || ev.date || now.date;
  if (S == null) return { kind: "unknown" };
  if (date > now.date) return { kind: "later", date, time: next.time };
  const M = Number(t.matchMinutes) || 20;
  if (date < now.date || S <= now.minutes) {
    return next.opponentKnown ? { kind: "due", time: next.time } : { kind: "waiting", time: next.time };
  }
  // lateness of the day
  let oldest = null;
  const consider = (m, a, b, decided) => {
    if (decided || !a || !b || !m.time) return;
    if ((m.date || ev.date || now.date) !== now.date) return;
    const st = hhmmToMinutes(m.time);
    if (st == null || st > now.minutes) return;
    if (oldest == null || st < oldest) oldest = st;
  };
  (tn.groups || []).forEach((g) => g.matches.forEach((m) => consider(m, m.a, m.b, !!m.result)));
  if (tn.knockout) tn.knockout.rounds.forEach((r) => r.forEach((m) => { if (!m.bye) consider(m, m.a, m.b, !!m.winnerId); }));
  if (tn.swiss) tn.swiss.rounds.forEach((r) => r.pairings.forEach((p) => { if (p.b != null) consider({ time: p.time || r.time, date: null }, p.a, p.b, p.result != null); }));
  const delay = oldest == null ? 0 : Math.min(240, Math.max(0, now.minutes - (oldest + M)));
  const start = S + delay;
  return { kind: "soon", minutes: Math.max(1, start - now.minutes), startAt: minutesToHhmm(start), scheduled: next.time, delayMinutes: delay, opponentKnown: !!next.opponentKnown };
}
const memberViewCache = new Map(); // "eventId:no" -> { at, body, status }
function buildMemberView(db, ev, reg) {
  const member = db.members[reg.membershipNumber];
  const dep = reg.dependentId && member ? (member.dependents || []).find((d) => d.id === reg.dependentId) : null;
  const fullName = reg.dependentName || (dep && dep.name) || (member && member.name) || "";
  const now = cairoNowParts();
  const t = findTournament(db, ev.id);
  const out = {
    state: "ok",
    now: { date: now.date, time: minutesToHhmm(now.minutes) },
    event: { id: ev.id, nameEn: ev.nameEn, nameAr: ev.nameAr, date: ev.date || "", endDate: ev.endDate || null, sport: ev.sport || "" },
    player: {
      name: shortPublicName(fullName), eventNo: reg.eventNo,
      waitlisted: !!reg.waitlisted, checkedIn: !!reg.checkedIn, checkedInAt: reg.checkedIn ? reg.checkInAt || null : null,
      teamName: reg.teamId ? ((db.eventTeams || []).find((x) => x.id === reg.teamId) || {}).name || null : null,
    },
    tournament: null, card: null, estimate: null,
  };
  if (!t) return out;
  const generated = tournamentIsGenerated(t);
  out.tournament = { format: t.format, status: t.status, generated, hasSchedule: hasSchedule(t), fromCheckin: !!t.fromCheckin, inDraw: false };
  if (!generated || reg.waitlisted) return out;
  const ent = tournamentEntrants(db, t, false).find((e) => (e.registrationIds || []).includes(reg.id));
  if (!ent) return out;
  const tn = serializeTournament(db, t, true);
  const card = buildPlayerCard(db, ev.id, ent.id, tn);
  if (!card) return out;
  // In the draw = has a match, a result, a group or a Swiss ranking. A player who registered after the draw has none.
  out.tournament.inDraw = !!(card.path.length || card.played.length || (card.journey && (card.journey.groupInfo || (card.journey.swissInfo && card.journey.swissInfo.rank != null))));
  if (!out.tournament.inDraw) return out;
  out.card = { player: card.player, next: card.next, path: card.path, journey: card.journey, tournament: card.tournament };
  out.estimate = estimateNextMatch(t, tn, ev, card.next, now);
  return out;
}
app.get("/api/public/me", (req, res) => {
  res.set("Cache-Control", "no-store");
  const eventId = Number(req.query.event);
  const digits = String(req.query.no || "").replace(/\D/g, "");
  if (!Number.isInteger(eventId) || digits.length > 6) return res.status(400).json({ state: "bad_request", error: "Enter the number printed above your QR code" });
  if (digits && memberLookupBlocked(req.ip)) return res.status(429).json({ state: "blocked", error: "Too many wrong numbers. Please wait a few minutes and try again." });
  const no = Number(digits);
  const key = `${eventId}:${no}`;
  const hit = memberViewCache.get(key);
  if (hit && Date.now() - hit.at < 5000) return res.status(hit.status).json(hit.body);
  const reply = (status, body, cache) => { if (cache) { if (memberViewCache.size > 5000) memberViewCache.clear(); memberViewCache.set(key, { at: Date.now(), body, status }); } return res.status(status).json(body); };
  const db = readDb();
  const ev = db.events.find((e) => e.id === eventId);
  if (!ev) { memberLookupMiss(req.ip); return res.status(404).json({ state: "no_event", error: "This event was not found" }); }
  const evInfo = { id: ev.id, nameEn: ev.nameEn, nameAr: ev.nameAr, date: ev.date || "" };
  if (!ev.memberPageEnabled) return res.status(200).json({ state: "off", event: evInfo });
  const today = cairoToday();
  if (ev.date && today < ev.date) return res.status(200).json({ state: "not_started", event: evInfo });
  if (today > (ev.endDate || ev.date || today)) return res.status(200).json({ state: "ended", event: evInfo });
  if (!digits) return res.status(200).json({ state: "ready", event: evInfo }); // the page's first call: is it open?
  const reg = db.registrations.find((r) => r.eventId === ev.id && r.eventNo === no);
  if (!reg) { memberLookupMiss(req.ip); return res.status(404).json({ state: "no_such_number", event: evInfo, error: "No registration has this number in this event" }); }
  return reply(200, buildMemberView(db, ev, reg), true);
});
// Per-event switch (Admin and the event's Tournament Manager). Off by default.
app.put("/api/staff/events/:eventId/member-page-setting", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const event = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!event) return res.status(404).json({ error: "Event not found" });
  const enabled = req.body && (req.body.enabled === true || req.body.enabled === "true");
  event.memberPageEnabled = !!enabled;
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "member_page_switch", details: `${event.nameEn} - member page ${enabled ? "switched on" : "switched off"}` });
  writeDb(db);
  memberViewCache.clear();
  res.json({ success: true, eventId: event.id, memberPageEnabled: !!event.memberPageEnabled });
});


app.get("/api/admin/tournaments/:eventId", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const t = findTournament(db, eventId);
  const registrations = db.registrations
    .filter((r) => r.eventId === eventId && !r.waitlisted)
    .map((r) => {
      const member = db.members[r.membershipNumber];
      return { id: r.id, label: r.dependentName || (member ? member.name : "Member"), women: !!r.catWomen, junior: !!r.catJunior };
    });
  if (!t) return res.json({ tournament: null, registrations });
  res.json({ tournament: serializeTournament(db, t), registrations });
});

// Validates the optional win/draw/loss point values and available-hours
// field shared by tournament creation and the setup-editing endpoint below.
// Every field is optional - a field left out of the request keeps whatever
// value is passed in as its "current"/default. Returns { error } on a bad
// value, otherwise the three point values (each defaulted if not given) and
// availableHours (null if not given).
function parseSetupFields(body, current) {
  const result = { winPoints: current.winPoints, drawPoints: current.drawPoints, lossPoints: current.lossPoints, availableHours: current.availableHours };
  for (const [key, label] of [["winPoints", "Points for a win"], ["drawPoints", "Points for a draw"], ["lossPoints", "Points for a loss"]]) {
    if (body[key] === undefined || body[key] === "" || body[key] === null) continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < 0) return { error: `${label} must be a number of 0 or more` };
    result[key] = n;
  }
  if (body.availableHours === undefined) {
    // field not sent at all - leave whatever was already there unchanged
  } else if (body.availableHours === "" || body.availableHours === null) {
    result.availableHours = null; // sent but blank - explicit clear
  } else {
    const h = Number(body.availableHours);
    if (!Number.isFinite(h) || h <= 0) return { error: "Available hours must be a number greater than 0" };
    result.availableHours = h;
  }
  return result;
}

app.post("/api/admin/tournaments/:eventId", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const event = db.events.find((e) => e.id === eventId);
  if (!event) return res.status(404).json({ error: "No such event" });
  if (findTournament(db, eventId)) {
    return res.status(400).json({ error: "This event already has a tournament - delete it first to start over" });
  }
  const { mode, format } = req.body;
  if (mode !== "individual" && mode !== "team") return res.status(400).json({ error: "mode must be 'individual' or 'team'" });
  if (format !== "knockout" && format !== "groups" && format !== "casual" && format !== "swiss") {
    return res.status(400).json({ error: "format must be 'knockout', 'groups', 'casual' or 'swiss'" });
  }
  let swissRounds = null;
  if (format === "swiss") {
    if (mode !== "individual") return res.status(400).json({ error: "A Swiss tournament is played by individual players, not teams" });
    swissRounds = req.body.swissRounds === undefined || req.body.swissRounds === "" ? 7 : Number(req.body.swissRounds);
    if (!Number.isInteger(swissRounds) || swissRounds < 1 || swissRounds > SWISS_MAX_ROUNDS) {
      return res.status(400).json({ error: `Number of rounds must be a whole number from 1 to ${SWISS_MAX_ROUNDS}` });
    }
  }
  let numGroups = null;
  let advancePerGroup = null;
  // "League with finals from the table": one round-robin table, then a final
  // between 1st and 2nd and a 3rd-place match between 3rd and 4th, played
  // straight from the table with no bracket. Ties on points use head-to-head.
  const tableFinals = format === "groups" && String(req.body.finalsMode) === "table";
  if (format === "groups" && tableFinals) {
    numGroups = 1;
    advancePerGroup = 4;
  } else if (format === "groups") {
    numGroups = Number(req.body.numGroups);
    advancePerGroup = Number(req.body.advancePerGroup);
    if (!Number.isInteger(numGroups) || numGroups < 2) return res.status(400).json({ error: "numGroups must be a whole number of at least 2" });
    if (!Number.isInteger(advancePerGroup) || advancePerGroup < 1) return res.status(400).json({ error: "advancePerGroup must be a whole number of at least 1" });
  }
  if (String(req.body.finalsMode) === "table" && format !== "groups") {
    return res.status(400).json({ error: "Finals from the table only apply to the league (groups) format" });
  }
  // Court/timing setup is entirely optional - fill in all three of
  // courts/matchMinutes/startTime to get an auto-generated schedule, or
  // leave them out for a tournament with no assigned courts or times
  // (matches just get recorded whenever they're actually played).
  let courts = null;
  let matchMinutes = null;
  let startTime = null;
  let breakMinutes = 0;
  const anyScheduleField = req.body.courts !== undefined || req.body.matchMinutes !== undefined || req.body.startTime !== undefined;
  if (anyScheduleField) {
    courts = Number(req.body.courts);
    matchMinutes = Number(req.body.matchMinutes);
    startTime = req.body.startTime;
    if (!Number.isInteger(courts) || courts < 1) return res.status(400).json({ error: "Courts must be a whole number of at least 1" });
    if (!Number.isInteger(matchMinutes) || matchMinutes < 1) return res.status(400).json({ error: "Minutes per match must be a whole number of at least 1" });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(startTime || ""))) return res.status(400).json({ error: "Start time must be in HH:MM 24-hour format" });
    if (req.body.breakMinutes !== undefined && req.body.breakMinutes !== "") {
      breakMinutes = Number(req.body.breakMinutes);
      if (!Number.isInteger(breakMinutes) || breakMinutes < 0) return res.status(400).json({ error: "Break minutes must be a whole number of 0 or more" });
    }
  }
  const setup = parseSetupFields(req.body, { winPoints: 3, drawPoints: 1, lossPoints: 0, availableHours: null });
  if (setup.error) return res.status(400).json({ error: setup.error });
  const t = {
    id: db.nextIds.tournament++,
    eventId,
    mode,
    format,
    numGroups,
    advancePerGroup,
    winPoints: setup.winPoints,
    drawPoints: setup.drawPoints,
    lossPoints: setup.lossPoints,
    availableHours: setup.availableHours,
    finalsMode: tableFinals ? "table" : null,
    h2hTiebreak: tableFinals || String(req.body.h2hTiebreak) === "true",
    courts,
    matchMinutes,
    startTime,
    breakMinutes,
    teams: [],
    seedOrder: [],
    nextMatchId: 1,
    groups: null,
    knockout: null,
    swiss: format === "swiss" ? { totalRounds: swissRounds, rounds: [], withdrawn: [], nextPairingId: 1 } : null,
    standings: null,
    pointsAwardedAt: null,
    attendance: {},
    // Casual ("just for fun") tournaments skip seeding entirely - there's no
    // bracket/groups to order entrants for - so an individual-mode one goes
    // straight to "casual" (the active, attendance-only session), and a
    // team-mode one still needs the team-setup step first (see PUT .../teams
    // below for the matching transition once teams are saved).
    status: mode === "team" ? "team-setup" : format === "casual" ? "casual" : "seeding",
  };
  reconcileSeedOrder(db, t);
  db.tournaments.push(t);
  writeDb(db);
  res.status(201).json({ tournament: serializeTournament(db, t) });
});

app.delete("/api/admin/tournaments/:eventId", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const before = db.tournaments.length;
  db.tournaments = db.tournaments.filter((t) => t.eventId !== eventId);
  if (db.tournaments.length === before) return res.status(404).json({ error: "No tournament for this event" });
  writeDb(db);
  res.json({ ok: true });
});

// Team mode only: groups this event's registrations into named teams. Any
// registration not included in a team is simply left out of the
// tournament. Replaces the whole team list each call (simplest mental
// model - re-submit the full set to make a change).
app.put("/api/admin/tournaments/:eventId/teams", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const t = findTournament(db, eventId);
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  if (t.mode !== "team") return res.status(400).json({ error: "This tournament is not in team mode" });
  const teamsInput = Array.isArray(req.body.teams) ? req.body.teams : null;
  if (!teamsInput) return res.status(400).json({ error: "teams must be an array" });
  const validRegIds = new Set(
    db.registrations.filter((r) => r.eventId === eventId && !r.waitlisted).map((r) => r.id)
  );
  const seen = new Set();
  const teams = [];
  for (const raw of teamsInput) {
    const name = (raw.name || "").trim();
    const memberIds = Array.isArray(raw.memberIds) ? raw.memberIds.map(Number).filter((id) => validRegIds.has(id)) : [];
    if (!name || !memberIds.length) continue;
    for (const id of memberIds) {
      if (seen.has(id)) return res.status(400).json({ error: `Registration ${id} is assigned to more than one team` });
      seen.add(id);
    }
    // Team ids only need to be unique within this one tournament (not
    // globally), so a plain 1-based index each time the team list is
    // (re)submitted is enough - simple and fully deterministic.
    teams.push({ id: "team" + (teams.length + 1), name, memberIds });
  }
  if (teams.length < 2) return res.status(400).json({ error: "Define at least 2 teams (with at least one member each) before continuing" });
  t.teams = teams;
  t.status = t.format === "casual" ? "casual" : "seeding";
  reconcileSeedOrder(db, t);
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

app.put("/api/admin/tournaments/:eventId/seed-order", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  const entrants = reconcileSeedOrder(db, t);
  const validIds = new Set(entrants.map((e) => e.id));
  const order = Array.isArray(req.body.seedOrder) ? req.body.seedOrder : null;
  if (!order || order.length !== entrants.length || !order.every((id) => validIds.has(id)) || new Set(order).size !== order.length) {
    return res.status(400).json({ error: "seedOrder must contain exactly the current entrant ids, each once" });
  }
  t.seedOrder = order;
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// ---- ratings + rating-based seeding (see rating.js) -----------------------------------------
// GET  .../seeding         every entrant's rating, plus a preview of the draw the CURRENT seed order gives
// POST .../seed-by-rating  puts the strongest first (ties broken by a fixed hash, not by who registered first)
//                          and switches group draws to a snake deal. Only before the draw is made.
function seedingView(db, t) {
  const ev = db.events.find((e) => e.id === t.eventId);
  const entrants = reconcileSeedOrder(db, t);
  const table = Rating.computeRatings(db, journeyDeps());
  const regs = Rating.regMap(db);
  const info = new Map(entrants.map((e) => [e.id, Rating.entrantStrength(regs, ev, e, table)]));
  const labelById = new Map(entrants.map((e) => [e.id, e.label]));
  const labelOf = (id) => labelById.get(id) || id;
  return {
    sport: ev ? String(ev.sport || "").trim() : "",
    snakeDraw: !!t.snakeDraw,
    ratings: Object.fromEntries([...info].map(([id, v]) => [id, v])),
    preview: t.seedOrder.length >= 2 ? Rating.seedingPreview(t, t.seedOrder, info, labelOf) : null,
    params: { start: Rating.START, scale: Rating.SCALE, kNew: Rating.K_NEW, kMid: Rating.K_MID, kSettled: Rating.K_SETTLED, newUntil: Rating.NEW_UNTIL, midUntil: Rating.MID_UNTIL },
  };
}
app.get("/api/admin/tournaments/:eventId/seeding", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  if (t.format === "casual") return res.status(400).json({ error: "Fun sessions don't use seeding" });
  res.json(seedingView(db, t));
});
app.post("/api/admin/tournaments/:eventId/seed-by-rating", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  if (t.format === "casual") return res.status(400).json({ error: "Fun sessions don't use seeding" });
  if (tournamentIsGenerated(t)) return res.status(400).json({ error: "The draw is already made - use Reseed first if nothing has been played yet" });
  const entrants = reconcileSeedOrder(db, t);
  if (entrants.length < 2) return res.status(400).json({ error: "Need at least 2 entrants to seed" });
  const ev = db.events.find((e) => e.id === t.eventId);
  const table = Rating.computeRatings(db, journeyDeps());
  t.seedOrder = Rating.seedByRating(db, t, ev, entrants, table).order;
  t.snakeDraw = true;
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name || req.staff.username, action: "tournament.seed_by_rating", details: `Event ${t.eventId}: ${entrants.length} entrants seeded by rating` });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t), seeding: seedingView(db, t) });
});

// Sets or changes courts/matchMinutes/startTime/breakMinutes, at any point
// in the tournament's life - before anything is generated (same as filling
// them in at creation), or after groups/knockout already exist. In the
// latter case every match's court/time is wiped and recomputed from
// scratch with the same scheduling algorithm used at generation time;
// results and winners already recorded are untouched, only when/where each
// still-to-play match happens moves.
app.put("/api/admin/tournaments/:eventId/schedule", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  const courts = Number(req.body.courts);
  const matchMinutes = Number(req.body.matchMinutes);
  const startTime = req.body.startTime;
  if (!Number.isInteger(courts) || courts < 1) return res.status(400).json({ error: "Courts must be a whole number of at least 1" });
  if (!Number.isInteger(matchMinutes) || matchMinutes < 1) return res.status(400).json({ error: "Minutes per match must be a whole number of at least 1" });
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(startTime || ""))) return res.status(400).json({ error: "Start time must be in HH:MM 24-hour format" });
  let breakMinutes = 0;
  if (req.body.breakMinutes !== undefined && req.body.breakMinutes !== "" && req.body.breakMinutes !== null) {
    breakMinutes = Number(req.body.breakMinutes);
    if (!Number.isInteger(breakMinutes) || breakMinutes < 0) return res.status(400).json({ error: "Break minutes must be a whole number of 0 or more" });
  }
  const currentPts = pointsConfigOf(t);
  const setup = parseSetupFields(req.body, { winPoints: currentPts.win, drawPoints: currentPts.draw, lossPoints: currentPts.loss, availableHours: t.availableHours });
  if (setup.error) return res.status(400).json({ error: setup.error });
  if (t.seasonSchedule) return res.status(400).json({ error: "This league is scheduled by the season scheduler - change its days and pitches there" });
  t.courts = courts;
  t.matchMinutes = matchMinutes;
  t.startTime = startTime;
  t.breakMinutes = breakMinutes;
  t.winPoints = setup.winPoints;
  t.drawPoints = setup.drawPoints;
  t.lossPoints = setup.lossPoints;
  t.availableHours = setup.availableHours;
  if (t.groups) {
    t.groups.forEach((g) => g.matches.forEach((m) => { m.court = null; m.time = null; }));
    scheduleGroupMatches(t);
  }
  if (t.knockout) {
    // Matches already played keep the court/time they were played at; only the rest are re-planned.
    t.knockout.rounds.forEach((round) => round.forEach((m) => { if (!m.winnerId) { m.court = null; m.time = null; } }));
    scheduleKnockoutRounds(t);
  }
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Builds the group stage (format=groups) or the knockout bracket directly
// (format=knockout) from the current seed order. One-way door: once
// generated, entrants are locked in for this tournament (delete and
// recreate to change who's playing).
// Builds the draw (group stage / knockout bracket / Swiss round 1) from the current seed order.
// Shared by the real Generate button and the simulation auto-play. Returns { error } or { warnings }.
function generateTournamentDraw(db, t) {
  if (t.format === "casual") return { error: "Fun sessions don't use a generated bracket - just track attendance" };
  if (tournamentIsGenerated(t)) return { error: "Already generated for this tournament" };
  const entrants = reconcileSeedOrder(db, t);
  if (entrants.length < 2) {
    return { error: checkinModeOn(db, t) ? "Need at least 2 checked-in players (or complete teams) to generate a tournament - check people in first on the Check-in screen" : "Need at least 2 entrants to generate a tournament" };
  }
  // Check-in mode: lock in exactly who was checked in at the moment of the draw.
  const freezePlayers = () => { if (checkinModeOn(db, t)) t.frozenRegIds = entrants.flatMap((e) => e.registrationIds); };
  if (t.format === "swiss") {
    const made = generateSwissRound(db, t);
    if (made.error) return { error: made.error };
    freezePlayers();
    return { warnings: made.warnings };
  }
  if (t.format === "groups") {
    if (entrants.length < t.numGroups * 2) {
      return { error: `Need at least ${t.numGroups * 2} entrants for ${t.numGroups} groups (2 per group minimum)` };
    }
    if (t.finalsMode === "table" && entrants.length < 4) {
      return { error: "A league with a final and a 3rd-place match needs at least 4 teams" };
    }
    buildGroups(t, t.seedOrder, t.numGroups);
  } else {
    buildKnockoutRounds(t, t.seedOrder);
  }
  freezePlayers();
  return {};
}
app.post("/api/admin/tournaments/:eventId/generate", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  const made = generateTournamentDraw(db, t);
  if (made.error) return res.status(400).json({ error: made.error });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t), warnings: made.warnings });
});

// Undoes generation and sends the tournament back to the seeding step, so
// the admin can fix a wrong seed order (or reorder further) and regenerate
// through the exact same Generate flow used the first time - deliberately
// NOT a reseed-in-place, since entrant ids are baked into every match once
// generated. Only allowed while nothing has actually been played yet
// (byes don't count - nobody played those, they just auto-advanced), so
// there's nothing at risk of being silently discarded. If any real result
// already exists, the admin needs to delete and recreate the tournament
// instead - same trade-off already made for editing team rosters/seed
// order after generation (see the project notes on that decision).
app.post("/api/admin/tournaments/:eventId/reseed", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  if (t.format === "swiss") {
    return res.status(400).json({ error: "Swiss tournaments use 'Undo last round' instead of reseeding" });
  }
  if (!t.groups && !t.knockout) {
    return res.status(400).json({ error: "This tournament hasn't been generated yet - just edit the seed order directly" });
  }
  if (t.status === "completed") {
    return res.status(400).json({ error: "This tournament is already completed and can't be reseeded" });
  }
  const playedGroupMatches = (t.groups || []).reduce((sum, g) => sum + g.matches.filter((m) => m.result).length, 0);
  const playedKnockoutMatches = t.knockout
    ? t.knockout.rounds.reduce((sum, round) => sum + round.filter((m) => m.winnerId && !m.bye).length, 0)
    : 0;
  const played = playedGroupMatches + playedKnockoutMatches;
  if (played > 0) {
    return res.status(400).json({
      error: `Can't reseed - ${played} match result${played === 1 ? " has" : "s have"} already been recorded. Delete and recreate the tournament instead if you need to change the seeding now.`,
    });
  }
  t.groups = null;
  t.knockout = null;
  t.standings = null;
  t.pointsAwardedAt = null;
  t.lastGroupSlotEnd = null;
  t.status = "seeding";
  delete t.frozenRegIds; // check-in mode: the player list is read live again until the next draw
  reconcileSeedOrder(db, t);
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Casual ("just for fun") tournaments only: there's no bracket/groups to
// finish, so "completed" here is purely a manual admin toggle for display
// purposes (the public list badge, the Management Dashboard's completion
// rate) - no standings are computed and no points are auto-awarded, since
// participation points already accrue automatically via the event's normal
// gate check-in regardless of this toggle. Reversible either direction, so
// an admin who ends a session by mistake (or wants to reopen it for a late
// arrival) isn't stuck.
app.put("/api/admin/tournaments/:eventId/casual-status", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  if (t.format !== "casual") return res.status(400).json({ error: "This isn't a fun/casual session" });
  const { status } = req.body;
  if (status !== "casual" && status !== "completed") return res.status(400).json({ error: "status must be 'casual' or 'completed'" });
  if (t.status !== "casual" && t.status !== "completed") {
    return res.status(400).json({ error: "Finish setting up teams before ending or reopening this session" });
  }
  t.status = status;
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Ordered knockout qualifiers (index 0 = top seed) from the current group
// standings: group winners first, then runners-up (snake order), and so on,
// then adjusted so nobody meets a player from their own group in round 1.
function qualifiersFromGroups(t, standingsPerGroup) {
  const qualifiers = [];
  const groupOf = {};
  const tierOf = {};
  for (let rank = 0; rank < t.advancePerGroup; rank++) {
    const tierGroups = rank % 2 === 0 ? standingsPerGroup : [...standingsPerGroup].reverse();
    for (const standing of tierGroups) {
      if (standing[rank]) {
        qualifiers.push(standing[rank].entrantId);
        tierOf[standing[rank].entrantId] = rank;
      }
    }
  }
  t.groups.forEach((grp, gi) => grp.entrantIds.forEach((id) => (groupOf[id] = gi)));
  return separateSameGroupFirstRound(qualifiers, groupOf, tierOf);
}

// League finals straight from the table: one round holding the Final (1st v
// 2nd, place 1) and the 3rd-place match (3rd v 4th, place 3). Placing the
// match on the date/time/pitch planned by the season scheduler is automatic.
function buildTableFinals(t, orderedIds) {
  const mk = (a, b, place) => ({ id: t.nextMatchId++, a, b, place, winnerId: null, scoreA: null, scoreB: null, note: "", bye: false, court: null, time: null, date: null });
  const round = [mk(orderedIds[0], orderedIds[1], 1)];
  if (orderedIds.length >= 4) round.push(mk(orderedIds[2], orderedIds[3], 3));
  t.knockout = { rounds: [round] };
  t.status = "knockout";
  applyFinalsPlan(t);
}
function applyFinalsPlan(t) {
  const plan = t.finalsPlan;
  if (!plan || !t.knockout) return;
  for (const m of t.knockout.rounds[0]) {
    m.date = plan.date || null;
    m.time = (m.place === 3 ? plan.thirdPlaceTime : plan.finalTime) || null;
    m.court = plan.court || null;
  }
}

// Records a group-stage result (shared by the manager's Save and a player's confirmed report).
// Returns {} or { status, error, code }.
function applyGroupResult(db, t, match, sa, sb) {
  if (scorersConflict(t, db, match, sa, sb)) {
    return { status: 409, error: "This match already has scorers recorded for more goals than the new score - edit the scorers first.", code: "scorers_exceed_score" };
  }
  const winnerId = sa === sb ? null : sa > sb ? match.a : match.b;
  const previous = match.result;
  match.result = { scoreA: sa, scoreB: sb, winnerId };
  match.decidedAt = new Date().toISOString(); // lets the TV screen show the latest results in the order they were played
  // Once the knockout stage has been drawn from these groups, a correction is
  // only allowed if the same players still qualify - otherwise the bracket
  // would silently disagree with the group tables.
  if (t.knockout) {
    const standingsPerGroup = t.groups.map((g) => computeGroupStandings(g, t.seedOrder, pointsConfigOf(t)));
    let same;
    if (t.finalsMode === "table") {
      // The final and 3rd-place pairings must still be exactly the same pairs.
      const order = standingsPerGroup[0].map((s) => s.entrantId);
      const pairKey = (x, y) => [x, y].sort().join("|");
      const expected = new Set([pairKey(order[0], order[1]), order[3] ? pairKey(order[2], order[3]) : null].filter(Boolean));
      const actual = new Set(t.knockout.rounds[0].map((m) => pairKey(m.a, m.b)));
      same = expected.size === actual.size && [...expected].every((k) => actual.has(k));
    } else {
      const nowQualified = new Set(qualifiersFromGroups(t, standingsPerGroup));
      const inBracket = new Set(t.knockout.rounds[0].flatMap((m) => [m.a, m.b]).filter(Boolean));
      same = nowQualified.size === inBracket.size && [...nowQualified].every((id) => inBracket.has(id));
    }
    if (!same) {
      match.result = previous;
      return { status: 400, error: "The knockout stage was already drawn from these group tables - this correction would change who qualifies. Delete and recreate the tournament if the result really has to change." };
    }
  }
  delete match.report; // a manager's / confirmed result replaces any player report
  return {};
}
app.put("/api/admin/tournaments/:eventId/group-result", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t || !t.groups) return res.status(404).json({ error: "No group stage for this event" });
  const { matchId, scoreA, scoreB } = req.body;
  let match = null;
  for (const g of t.groups) {
    match = g.matches.find((m) => m.id === Number(matchId));
    if (match) break;
  }
  if (!match) return res.status(404).json({ error: "No such match" });
  const sa = Number(scoreA);
  const sb = Number(scoreB);
  if (!Number.isInteger(sa) || sa < 0 || !Number.isInteger(sb) || sb < 0) {
    return res.status(400).json({ error: "scoreA and scoreB must both be whole numbers of 0 or more" });
  }
  const applied = applyGroupResult(db, t, match, sa, sb);
  if (applied.error) return res.status(applied.status).json({ error: applied.error, code: applied.code });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Present/absent check-in for the players actually in this tournament
// (every registrationId behind every entrant - in team mode that's every
// team member, not just the team as a whole). Separate from the event's
// own gate-scanner check-in, which is about arriving at the venue at all
// rather than being ready to play a specific match. "not_yet" is just the
// absence of a key, so clearing it back to not_yet removes the entry.
app.put("/api/admin/tournaments/:eventId/attendance", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  const { registrationId, status } = req.body;
  if (!["present", "absent", "not_yet"].includes(status)) {
    return res.status(400).json({ error: "status must be 'present', 'absent' or 'not_yet'" });
  }
  if (checkinModeOn(db, t)) {
    return res.status(409).json({ error: "This tournament takes its players from the gate check-in - check the person in (or undo the check-in) on the Check-in screen instead", code: "attendance_from_checkin" });
  }
  const entrants = tournamentEntrants(db, t);
  const validRegIds = new Set(entrants.flatMap((e) => e.registrationIds));
  const regId = Number(registrationId);
  if (!validRegIds.has(regId)) return res.status(400).json({ error: "That registration isn't part of this tournament" });
  if (!t.attendance) t.attendance = {};
  if (status === "not_yet") delete t.attendance[regId];
  else t.attendance[regId] = status;
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Switch "Only checked-in players play" for this tournament (set from the Check-in screen by Admin
// or the event's Tournament Manager). Allowed until the draw is made; the draw then locks the list.
app.put("/api/admin/tournaments/:eventId/checkin-mode", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  if (tournamentIsGenerated(t)) return res.status(409).json({ error: "The draw has already been made - the players are locked in", code: "already_generated" });
  const enabled = req.body && (req.body.enabled === true || req.body.enabled === "true");
  t.fromCheckin = !!enabled;
  delete t.frozenRegIds;
  reconcileSeedOrder(db, t);
  const event = db.events.find((e) => e.id === t.eventId);
  logActivity(db, {
    actorType: "staff",
    actorId: req.staff.username,
    actorName: req.staff.name,
    action: "tournament_checkin_mode",
    details: `${event ? event.nameEn : "#" + t.eventId} — only checked-in players play: ${enabled ? "on" : "off"}`,
  });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Small read for the Check-in screen's "Tournament" panel (light enough to call after every check-in
// tap, unlike the full tournament read). Not held back before the event day - the panel just says when
// the real tournament opens for the manager.
app.get("/api/admin/tournaments/:eventId/checkin-summary", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.json({ exists: false });
  const ev = db.events.find((e) => e.id === t.eventId);
  const dayOpen = !(req.staff.role === "tournament" && ev && ev.date && cairoToday() < ev.date);
  res.json({
    exists: true,
    mode: t.mode,
    format: t.format,
    finalsMode: t.finalsMode || null,
    status: t.status,
    generated: tournamentIsGenerated(t),
    fromCheckin: checkinModeOn(db, t),
    checkin: checkinSummary(db, t),
    dayOpen,
    opensOn: ev ? ev.date : null,
  });
});

// Draws the knockout stage (or the table finals) from finished group tables. Returns { error } or {}.
function buildKnockoutFromGroups(t) {
  const undecided = t.groups.reduce((sum, g) => sum + g.matches.filter((m) => !m.result).length, 0);
  if (undecided > 0) {
    return { error: `${undecided} group-stage match(es) still need a result before the knockout stage can be generated` };
  }
  const standingsPerGroup = t.groups.map((g) => computeGroupStandings(g, t.seedOrder, pointsConfigOf(t)));
  if (t.finalsMode === "table") {
    buildTableFinals(t, standingsPerGroup[0].map((s) => s.entrantId));
    return {};
  }
  const qualifiers = qualifiersFromGroups(t, standingsPerGroup);
  if (qualifiers.length < 2) return { error: "Not enough qualifiers to build a knockout stage" };
  buildKnockoutRounds(t, qualifiers);
  return {};
}
app.post("/api/admin/tournaments/:eventId/generate-knockout", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t || !t.groups) return res.status(404).json({ error: "No group stage for this event" });
  if (t.knockout) return res.status(400).json({ error: "Knockout stage already generated" });
  const made = buildKnockoutFromGroups(t);
  if (made.error) return res.status(400).json({ error: made.error });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Records a knockout result (shared by the manager's Save and a player's confirmed report).
// `match` is round[mIdx]; sa/sb are integers or null; finalWinnerId must be one of the two sides.
function applyKnockoutResult(db, t, rIdx, mIdx, sa, sb, finalWinnerId, note) {
  const match = t.knockout.rounds[rIdx][mIdx];
  if (finalWinnerId !== match.a && finalWinnerId !== match.b) {
    return { status: 400, error: "winnerId must be one of the match's two entrants" };
  }
  if (sa !== null && sb !== null && scorersConflict(t, db, match, sa, sb)) {
    return { status: 409, error: "This match already has scorers recorded for more goals than the new score - edit the scorers first.", code: "scorers_exceed_score" };
  }
  // Correcting a score without changing who won is always safe. Changing
  // who won is only safe if the next round hasn't already been decided off
  // the old winner - otherwise the next match (and anything past it) would
  // be left pointing at a matchup that never happened. Ask the admin to
  // undo/edit that later match first rather than silently cascading.
  if (match.winnerId && finalWinnerId !== match.winnerId) {
    const nextRound = t.knockout.rounds[rIdx + 1];
    if (nextRound) {
      const nextMatch = nextRound[Math.floor(mIdx / 2)];
      if (nextMatch.winnerId) {
        return { status: 400, error: "Can't change the winner - the next round's match already has a result. Edit or undo that match first." };
      }
    }
  }
  match.scoreA = sa;
  match.scoreB = sb;
  match.decidedAt = new Date().toISOString(); // see applyGroupResult
  match.note = typeof note === "string" ? note.slice(0, 60) : "";
  delete match.report; // a manager's / confirmed result replaces any player report
  propagateKnockoutWinner(t, rIdx, mIdx, finalWinnerId);
  return {};
}
app.put("/api/admin/tournaments/:eventId/knockout-result", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t || !t.knockout) return res.status(404).json({ error: "No knockout bracket for this event" });
  const { roundIndex, matchId, winnerId, scoreA, scoreB, note } = req.body;
  const rIdx = Number(roundIndex);
  const round = t.knockout.rounds[rIdx];
  if (!round) return res.status(404).json({ error: "No such round" });
  const mIdx = round.findIndex((m) => m.id === Number(matchId));
  if (mIdx === -1) return res.status(404).json({ error: "No such match" });
  const match = round[mIdx];
  if (match.bye) return res.status(400).json({ error: "This match was already decided by a bye" });
  if (!match.a || !match.b) return res.status(400).json({ error: "Both entrants aren't set for this match yet" });
  // Scores are optional (an admin can just declare a winner with no score
  // entered), but when both are given and unambiguous they decide the
  // winner themselves - a knockout match can't end in a draw, so a tied
  // score (extra time still level, going to penalties) needs an explicit
  // winnerId from the admin, same as when no score is entered at all.
  let sa = null, sb = null;
  if (scoreA !== undefined && scoreA !== null && scoreA !== "") {
    sa = Number(scoreA);
    if (!Number.isInteger(sa) || sa < 0) return res.status(400).json({ error: "scoreA must be a whole number of 0 or more" });
  }
  if (scoreB !== undefined && scoreB !== null && scoreB !== "") {
    sb = Number(scoreB);
    if (!Number.isInteger(sb) || sb < 0) return res.status(400).json({ error: "scoreB must be a whole number of 0 or more" });
  }
  let finalWinnerId = winnerId;
  if (sa !== null && sb !== null && sa !== sb) finalWinnerId = sa > sb ? match.a : match.b;
  const applied = applyKnockoutResult(db, t, rIdx, mIdx, sa, sb, finalWinnerId, note);
  if (applied.error) return res.status(applied.status).json({ error: applied.error, code: applied.code });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Records who scored in one match. Body: { matchId, scorers: [{ registrationId, goals }] }
// - replaces the match's list. Scorers must belong to one of the two sides and
// a side's scorers can't add up to more goals than the side's score.
app.put("/api/admin/tournaments/:eventId/match-scorers", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  const m = allTournamentMatches(t).find((x) => x.id === Number(req.body.matchId));
  if (!m) return res.status(404).json({ error: "No such match" });
  if (!m.a || !m.b) return res.status(400).json({ error: "Both sides aren't set for this match yet" });
  const incoming = Array.isArray(req.body.scorers) ? req.body.scorers : null;
  if (!incoming) return res.status(400).json({ error: "scorers must be a list" });
  const entrants = tournamentEntrants(db, t);
  const ea = entrants.find((e) => e.id === m.a);
  const eb = entrants.find((e) => e.id === m.b);
  if (!ea || !eb) return res.status(400).json({ error: "Both sides aren't set for this match yet" });
  const merged = new Map();
  for (const row of incoming) {
    const regId = Number(row && row.registrationId);
    const goals = Number(row && row.goals);
    if (!Number.isInteger(regId)) return res.status(400).json({ error: "Each scorer needs a registrationId" });
    if (!Number.isInteger(goals) || goals < 0 || goals > 30) return res.status(400).json({ error: "Goals must be a whole number between 0 and 30" });
    if (!ea.registrationIds.includes(regId) && !eb.registrationIds.includes(regId)) {
      return res.status(400).json({ error: "A scorer must belong to one of the two sides of this match", code: "scorer_not_in_match" });
    }
    if (goals > 0) merged.set(regId, (merged.get(regId) || 0) + goals);
  }
  let ga = 0, gb = 0;
  for (const [regId, goals] of merged) { if (ea.registrationIds.includes(regId)) ga += goals; else gb += goals; }
  const score = matchScoreOf(m);
  if (!score) return res.status(400).json({ error: "Enter the match score first, then the scorers", code: "score_first" });
  if (ga > score.a || gb > score.b) {
    return res.status(400).json({ error: "The scorers add up to more goals than the score of their side", code: "scorers_exceed_score", scorerGoals: { a: ga, b: gb }, score });
  }
  t.scorers = t.scorers || {};
  if (merged.size) t.scorers[m.id] = [...merged].map(([regId, goals]) => ({ regId, goals }));
  else delete t.scorers[m.id];
  logActivity(db, {
    actorType: "staff", actorId: req.staff.username, actorName: req.staff.name,
    action: "tournament.scorers_set",
    details: `event ${t.eventId} match ${m.id}: ${[...merged].map(([r, g]) => `${r}x${g}`).join(", ") || "none"}`,
  });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Sets the tournament awards. Body (any subset): { bestGoalkeeper, bestPlayer }
// = a registrationId of a player in the tournament, { fairPlay } = an entrant
// id (a team, or a player in individual mode); null/"" clears one.
app.put("/api/admin/tournaments/:eventId/awards", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) return res.status(404).json({ error: "No tournament for this event" });
  const entrants = tournamentEntrants(db, t);
  const awards = { bestGoalkeeper: null, bestPlayer: null, fairPlay: null, ...(t.awards || {}) };
  for (const key of ["bestGoalkeeper", "bestPlayer"]) {
    if (req.body[key] === undefined) continue;
    if (req.body[key] === null || req.body[key] === "") { awards[key] = null; continue; }
    const regId = Number(req.body[key]);
    if (!Number.isInteger(regId) || !entrants.some((e) => e.registrationIds.includes(regId))) {
      return res.status(400).json({ error: "That player isn't part of this tournament" });
    }
    awards[key] = regId;
  }
  if (req.body.fairPlay !== undefined) {
    if (req.body.fairPlay === null || req.body.fairPlay === "") awards.fairPlay = null;
    else {
      const id = String(req.body.fairPlay);
      if (!entrants.some((e) => String(e.id) === id)) return res.status(400).json({ error: "That team isn't part of this tournament" });
      awards.fairPlay = entrants.find((e) => String(e.id) === id).id;
    }
  }
  t.awards = awards;
  logActivity(db, {
    actorType: "staff", actorId: req.staff.username, actorName: req.staff.name,
    action: "tournament.awards_set",
    details: `event ${t.eventId}: GK ${awards.bestGoalkeeper || "-"}, best ${awards.bestPlayer || "-"}, fair play ${awards.fairPlay || "-"}`,
  });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Applies final tournament standings to reg.position on every registration
// belonging to each ranked entrant (every member of a team gets the team's
// finishing rank) - the exact same field the manual Enter Event Results
// admin tool uses, so points calculate identically either way. Safe to
// call more than once (e.g. after fixing a mistake); each call just
// re-applies the current standings.
app.post("/api/admin/tournaments/:eventId/award-points", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const t = findTournament(db, eventId);
  if (!t || t.status !== "completed") return res.status(400).json({ error: "This tournament isn't completed yet" });
  if (!t.standings) return res.status(400).json({ error: "No standings to award points from" });
  const entrants = tournamentEntrants(db, t);
  let updated = 0;
  for (const standing of t.standings) {
    const entrant = entrants.find((e) => e.id === standing.entrantId);
    if (!entrant) continue;
    for (const regId of entrant.registrationIds) {
      const reg = db.registrations.find((r) => r.id === regId && r.eventId === eventId);
      if (reg) {
        reg.position = standing.rank;
        updated++;
      }
    }
  }
  t.pointsAwardedAt = new Date().toISOString();
  writeDb(db);
  res.json({ updated, tournament: serializeTournament(db, t) });
});

// ---- Season scheduler (several leagues sharing the same pitches) -------------
// A season (e.g. the Ahlawy 120 league) runs several age categories, each its
// own event with its own league table, over several Saturdays on a limited
// number of pitches. The scheduler places every unplayed league match of the
// chosen events into dated time slots: round by round, categories interleaved,
// never two matches of one team in the same slot, at most N matches per team
// per day, and (where possible) a rest slot between a team's matches. It also
// reserves the date, times and pitch of each league's 3rd-place match and Final
// so they are filled in automatically as soon as the finals are drawn.
const SEASON_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEASON_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function isRealIsoDate(d) {
  if (!SEASON_DATE_RE.test(String(d))) return false;
  const dt = new Date(String(d) + "T00:00:00Z");
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === d;
}
function planSeasonSchedule(tournaments, cfg) {
  const step = cfg.matchMinutes + cfg.gapMinutes;
  const k = (t, id) => t.id + ":" + id;
  const perDay = {};
  const bump = (date, key) => {
    perDay[date] = perDay[date] || {};
    perDay[date][key] = (perDay[date][key] || 0) + 1;
  };
  const queue = [];
  let maxRound = 0;
  for (const t of tournaments) for (const g of t.groups) for (const m of g.matches) maxRound = Math.max(maxRound, m.round || 0);
  for (let r = 1; r <= maxRound + 1; r++) {
    for (const t of tournaments) {
      for (const g of t.groups) {
        for (const m of g.matches) {
          const rr = m.round || maxRound + 1;
          if (rr !== r) continue;
          if (m.result) {
            if (m.date) { bump(m.date, k(t, m.a)); bump(m.date, k(t, m.b)); }
            continue;
          }
          queue.push({ t, m });
        }
      }
    }
  }
  const assignments = [];
  const lastEnd = {};
  for (const day of cfg.days) {
    let prevBusy = new Set();
    for (let slot = 0; slot < day.slots; slot++) {
      const start = timeStrToMinutes(day.startTime) + slot * step;
      const busy = new Set();
      for (let court = 1; court <= day.pitches; court++) {
        const free = (q, strict) => {
          const ka = k(q.t, q.m.a), kb = k(q.t, q.m.b);
          if (busy.has(ka) || busy.has(kb)) return false;
          const cnt = perDay[day.date] || {};
          if ((cnt[ka] || 0) >= cfg.maxPerTeamPerDay || (cnt[kb] || 0) >= cfg.maxPerTeamPerDay) return false;
          if (strict && (prevBusy.has(ka) || prevBusy.has(kb))) return false;
          return true;
        };
        let idx = queue.findIndex((q) => free(q, true));
        if (idx === -1) idx = queue.findIndex((q) => free(q, false));
        if (idx === -1) break;
        const q = queue.splice(idx, 1)[0];
        const ka = k(q.t, q.m.a), kb = k(q.t, q.m.b);
        busy.add(ka); busy.add(kb);
        bump(day.date, ka); bump(day.date, kb);
        assignments.push({ match: q.m, date: day.date, time: minutesToTimeStr(start), court });
        lastEnd[day.date] = Math.max(lastEnd[day.date] || 0, start + cfg.matchMinutes);
      }
      prevBusy = busy;
    }
  }
  return { assignments, unscheduled: queue.length, lastEnd };
}
function parseSeasonConfig(body) {
  const num = (v, def, min, max, label) => {
    if (v === undefined || v === null || v === "") return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) return { error: `${label} must be a whole number from ${min} to ${max}` };
    return n;
  };
  const matchMinutes = num(body.matchMinutes, 30, 1, 300, "Minutes per match");
  if (matchMinutes.error) return matchMinutes;
  const gapMinutes = num(body.gapMinutes, 5, 0, 120, "Minutes between matches");
  if (gapMinutes.error) return gapMinutes;
  const maxPerTeamPerDay = num(body.maxPerTeamPerDay, 2, 1, 10, "Matches per team per day");
  if (maxPerTeamPerDay.error) return maxPerTeamPerDay;
  if (!Array.isArray(body.days) || !body.days.length) return { error: "Add at least one match day" };
  const days = [];
  const seen = new Set();
  for (const raw of body.days) {
    const date = raw && raw.date;
    if (!isRealIsoDate(date)) return { error: "Each match day needs a valid date (YYYY-MM-DD)" };
    if (seen.has(date)) return { error: `The date ${date} is listed twice` };
    seen.add(date);
    const pitches = num(raw.pitches, undefined, 1, 30, "Pitches");
    if (pitches === undefined || pitches.error) return { error: `Pitches on ${date} must be a whole number from 1 to 30` };
    const slots = num(raw.slots, undefined, 1, 40, "Time slots");
    if (slots === undefined || slots.error) return { error: `Time slots on ${date} must be a whole number from 1 to 40` };
    if (!SEASON_TIME_RE.test(String(raw.startTime || ""))) return { error: `Start time on ${date} must be HH:MM` };
    days.push({ date, pitches, slots, startTime: raw.startTime });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  let finals = null;
  if (body.finals) {
    const f = body.finals;
    if (!isRealIsoDate(f.date)) return { error: "The finals day needs a valid date (YYYY-MM-DD)" };
    if (!SEASON_TIME_RE.test(String(f.thirdPlaceTime || "")) || !SEASON_TIME_RE.test(String(f.finalTime || ""))) {
      return { error: "The 3rd-place and Final start times must be HH:MM" };
    }
    if (timeStrToMinutes(f.thirdPlaceTime) + matchMinutes > timeStrToMinutes(f.finalTime)) {
      return { error: "The 3rd-place match must finish before the Final starts" };
    }
    let pitchList = [];
    if (Array.isArray(f.pitches) && f.pitches.length) {
      pitchList = f.pitches.map(Number);
      if (!pitchList.every((n) => Number.isInteger(n) && n >= 1 && n <= 30)) return { error: "Finals pitches must be pitch numbers from 1 to 30" };
    }
    finals = { date: f.date, thirdPlaceTime: f.thirdPlaceTime, finalTime: f.finalTime, pitches: pitchList };
  }
  return { matchMinutes, gapMinutes, maxPerTeamPerDay, days, finals };
}
app.post("/api/admin/season-schedule", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const ids = Array.isArray(req.body.eventIds) ? [...new Set(req.body.eventIds.map(Number))] : [];
  if (!ids.length || !ids.every((n) => Number.isInteger(n) && n > 0)) return res.status(400).json({ error: "Choose at least one league" });
  const tournaments = [];
  for (const id of ids) {
    const access = eventAccessCheck(db, req.staff, id);
    if (!access.ok) return res.status(403).json({ error: access.error });
    const ev = db.events.find((e) => e.id === id);
    const t = findTournament(db, id);
    if (!ev || !t) return res.status(400).json({ error: `Event ${id} has no tournament yet` });
    if (t.format !== "groups" || !t.groups) return res.status(400).json({ error: `${ev.nameEn}: generate the league first (round-robin matches are needed to schedule)` });
    tournaments.push(t);
  }
  const cfg = parseSeasonConfig(req.body);
  if (cfg.error) return res.status(400).json({ error: cfg.error });
  const plan = planSeasonSchedule(tournaments, cfg);
  if (plan.unscheduled > 0) {
    const capacity = cfg.days.reduce((sum, d) => sum + d.pitches * d.slots, 0);
    return res.status(400).json({
      code: "not_enough_capacity",
      error: `${plan.unscheduled} match(es) don't fit in the days given. Add a day, a pitch or more time slots, or allow more matches per team per day.`,
      unscheduled: plan.unscheduled,
      capacity,
    });
  }
  // The finals day: pitches and times must not clash with league matches.
  let finalsPitches = [];
  if (cfg.finals) {
    finalsPitches = cfg.finals.pitches.length ? cfg.finals.pitches : tournaments.map((_, i) => i + 1);
    if (new Set(finalsPitches).size < tournaments.length) {
      return res.status(400).json({ error: "Give each league its own pitch for the 3rd-place match and the Final (or they would clash)" });
    }
    const day = cfg.days.find((d) => d.date === cfg.finals.date);
    if (day && finalsPitches.some((n) => n > day.pitches)) return res.status(400).json({ error: `There are only ${day.pitches} pitches on ${day.date}` });
    if (day && plan.lastEnd[day.date] !== undefined && timeStrToMinutes(cfg.finals.thirdPlaceTime) < plan.lastEnd[day.date]) {
      return res.status(400).json({ error: `The 3rd-place matches would start before the last league match ends (${minutesToTimeStr(plan.lastEnd[day.date])}) on ${day.date}` });
    }
  }
  if (String(req.body.dryRun) === "true") {
    return res.json({ ok: true, dryRun: true, scheduled: plan.assignments.length, lastEnd: Object.fromEntries(Object.entries(plan.lastEnd).map(([d, m]) => [d, minutesToTimeStr(m)])) });
  }
  for (const t of tournaments) {
    for (const g of t.groups) for (const m of g.matches) if (!m.result) { m.date = null; m.time = null; m.court = null; }
  }
  for (const a of plan.assignments) { a.match.date = a.date; a.match.time = a.time; a.match.court = a.court; }
  tournaments.forEach((t, i) => {
    t.seasonSchedule = { matchMinutes: cfg.matchMinutes, gapMinutes: cfg.gapMinutes, maxPerTeamPerDay: cfg.maxPerTeamPerDay, days: cfg.days, finals: cfg.finals, updatedAt: new Date().toISOString() };
    if (cfg.finals) {
      t.finalsPlan = { date: cfg.finals.date, thirdPlaceTime: cfg.finals.thirdPlaceTime, finalTime: cfg.finals.finalTime, court: finalsPitches[i] };
      applyFinalsPlan(t);
    } else {
      t.finalsPlan = null;
    }
  });
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "season_scheduled", details: `${tournaments.length} league(s), ${plan.assignments.length} matches` });
  writeDb(db);
  res.json({ ok: true, scheduled: plan.assignments.length, lastEnd: Object.fromEntries(Object.entries(plan.lastEnd).map(([d, m]) => [d, minutesToTimeStr(m)])) });
});

// Public: every dated match of a season (the parent event's activities, or one
// event on its own), ready to show as a calendar by day, time and pitch.
app.get("/api/season/:eventId", (req, res) => {
  const db = readDb();
  const parent = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!parent) return res.status(404).json({ error: "No such event" });
  const kids = db.events.filter((e) => e.parentEventId === parent.id);
  const events = kids.length ? kids : [parent];
  const matches = [];
  const categories = [];
  for (const ev of events) {
    const t = findTournament(db, ev.id);
    if (!t || (!t.groups && !t.knockout)) continue;
    const ser = serializeTournament(db, t, true);
    categories.push({
      eventId: ev.id, nameEn: ev.nameEn, nameAr: ev.nameAr || "", birthYearFrom: ev.birthYearFrom == null ? null : ev.birthYearFrom, birthYearTo: ev.birthYearTo == null ? null : ev.birthYearTo,
      status: ser.status, finalsMode: ser.finalsMode, awards: ser.awards, standings: ser.groups && ser.groups[0] ? ser.groups[0].standings : [], finalStandings: ser.standings,
    });
    for (const g of ser.groups || []) {
      for (const m of g.matches) {
        matches.push({ eventId: ev.id, eventNameEn: ev.nameEn, eventNameAr: ev.nameAr || "", kind: "league", round: m.round || null, date: m.date || null, time: m.time || null, court: m.court || null, aLabel: m.aLabel, bLabel: m.bLabel, result: m.result ? { scoreA: m.result.scoreA, scoreB: m.result.scoreB } : null });
      }
    }
    if (ser.knockout) {
      for (const round of ser.knockout.rounds) {
        for (const m of round) {
          if (m.bye) continue;
          matches.push({ eventId: ev.id, eventNameEn: ev.nameEn, eventNameAr: ev.nameAr || "", kind: m.place === 3 ? "third" : "final", round: null, date: m.date || null, time: m.time || null, court: m.court || null, aLabel: m.aLabel, bLabel: m.bLabel, result: m.winnerId ? { scoreA: m.scoreA, scoreB: m.scoreB, winnerId: m.winnerId } : null });
        }
      }
    }
  }
  // Reserved (not yet drawn) finals show up as "to be decided" lines.
  for (const ev of events) {
    const t = findTournament(db, ev.id);
    if (t && t.finalsPlan && !t.knockout) {
      for (const kind of ["third", "final"]) {
        matches.push({ eventId: ev.id, eventNameEn: ev.nameEn, eventNameAr: ev.nameAr || "", kind, round: null, date: t.finalsPlan.date, time: kind === "third" ? t.finalsPlan.thirdPlaceTime : t.finalsPlan.finalTime, court: t.finalsPlan.court, aLabel: null, bLabel: null, result: null, tbd: true });
      }
    }
  }
  matches.sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999") || (a.time || "99").localeCompare(b.time || "99") || (a.court || 0) - (b.court || 0));
  res.json({ eventId: parent.id, nameEn: parent.nameEn, nameAr: parent.nameAr || "", categories, matches });
});

// ---- Team registration endpoints ----------------------------------------------
// Public: the teams of an event (names and squad sizes only - never player names)
// so the Register tab can offer "join a team".
app.get("/api/events/:eventId/teams", (req, res) => {
  const db = readDb();
  const ev = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!ev) return res.status(404).json({ error: "No such event" });
  const ts = ev.teamRegistration;
  if (!ts) return res.json({ teamRegistration: null, teams: [] });
  const teams = eventTeamsOf(db, ev.id)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((t) => {
      const n = teamRegistrations(db, t.id).length;
      return { id: t.id, name: t.name, playerCount: n, maxPlayers: ts.maxPlayers, full: n >= ts.maxPlayers, waitlisted: !!t.waitlisted };
    });
  res.json({ teamRegistration: ts, confirmedTeams: confirmedTeamCount(db, ev.id), waitlistedTeams: waitlistedTeamCount(db, ev.id), teams });
});

function teamForStaff(req, res) {
  const team = (req.db.eventTeams || []).find((t) => t.id === Number(req.params.id));
  if (!team) { res.status(404).json({ error: "No such team" }); return null; }
  const access = eventAccessCheck(req.db, req.staff, team.eventId);
  if (!access.ok) { res.status(403).json({ error: access.error }); return null; }
  return team;
}

app.get("/api/admin/events/:eventId/teams", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const ev = db.events.find((e) => e.id === Number(req.params.eventId));
  if (!ev) return res.status(404).json({ error: "No such event" });
  const ts = ev.teamRegistration;
  if (!ts) return res.json({ teamRegistration: null, teams: [] });
  const teams = eventTeamsOf(db, ev.id)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((t) => {
      const players = teamRegistrations(db, t.id).sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt))).map((r) => {
        const m = db.members[r.membershipNumber];
        return {
          registrationId: r.id,
          name: r.dependentName || (m ? m.name : r.membershipNumber),
          membershipNumber: r.membershipNumber,
          checkedIn: !!r.checkedIn,
          isCaptain: t.captainMembership === r.membershipNumber && (t.captainDependentId || null) === (r.dependentId || null),
        };
      });
      return { id: t.id, name: t.name, waitlisted: !!t.waitlisted, createdAt: t.createdAt, players, playerCount: players.length, complete: players.length >= ts.minPlayers, full: players.length >= ts.maxPlayers };
    });
  const confirmed = teams.filter((t) => !t.waitlisted).length;
  res.json({
    teamRegistration: ts,
    confirmedTeams: confirmed,
    waitlistedTeams: teams.length - confirmed,
    belowMinTeams: ts.minTeams ? confirmed < ts.minTeams : false,
    teams,
  });
});

app.put("/api/admin/event-teams/:id", requireStaffRole(["tournament"]), (req, res) => {
  const team = teamForStaff(req, res);
  if (!team) return;
  const name = typeof req.body.name === "string" ? req.body.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 40) return res.status(400).json({ error: "The team name must be 2 to 40 characters." });
  if (eventTeamsOf(req.db, team.eventId).some((t) => t.id !== team.id && t.name.toLowerCase() === name.toLowerCase())) {
    return res.status(409).json({ error: "Another team already uses this name" });
  }
  const tn = findTournament(req.db, team.eventId);
  if (tournamentIsGenerated(tn)) return res.status(400).json({ error: "The tournament is already generated - team names are locked" });
  team.name = name;
  writeDb(req.db);
  res.json({ ok: true, team });
});

app.post("/api/admin/event-teams/:id/promote", requireStaffRole(["tournament"]), (req, res) => {
  const team = teamForStaff(req, res);
  if (!team) return;
  if (!team.waitlisted) return res.status(400).json({ error: "This team isn't on the waiting list" });
  const teamEvent = req.db.events.find((e) => e.id === team.eventId);
  const gate = teamEvent && teamEvent.teamRegistration ? capacityGateForPromote(req.db, teamEvent, true, req.body, req.staff) : { ok: true };
  if (!gate.ok) return res.status(409).json(gate.payload);
  promoteTeam(req.db, team);
  const alsoMovedTeams = gate.raised && teamEvent ? autoPromoteWaitlist(req.db, teamEvent) : { people: [], teams: [] };
  writeDb(req.db);
  res.json({ ok: true, team, capacityRaised: gate.raised || null, overCapacity: !!gate.over, alsoPromoted: alsoMovedTeams.teams.length });
});

app.post("/api/admin/event-teams/:id/remove", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const team = teamForStaff(req, res);
  if (!team) return;
  const reason = String(req.body.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "Please enter a reason for removing this team" });
  const event = db.events.find((e) => e.id === team.eventId);
  const tn = findTournament(db, team.eventId);
  if (tournamentIsGenerated(tn) && !team.waitlisted) {
    return res.status(400).json({ error: "This event's tournament has already been generated - the team can't be removed safely now." });
  }
  const regs = teamRegistrations(db, team.id);
  const regIds = new Set(regs.map((r) => r.id));
  db.registrations = db.registrations.filter((r) => !regIds.has(r.id));
  db.eventTeams = db.eventTeams.filter((t) => t.id !== team.id);
  let promoted = null;
  if (!team.waitlisted && event && event.teamRegistration) {
    const max = event.teamRegistration.maxTeams;
    if (max === null || max === undefined || confirmedTeamCount(db, event.id) < max) {
      const next = eventTeamsOf(db, event.id).filter((t) => t.waitlisted).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
      if (next) { promoteTeam(db, next); promoted = next; }
    }
  }
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "team_removed", details: `${team.name} (${regs.length} players) - ${event ? event.nameEn : "Event"} - reason: ${reason}${promoted ? ` - waiting-list team ${promoted.name} promoted` : ""}` });
  writeDb(db);
  res.json({ ok: true, removedPlayers: regs.length, promotedTeam: promoted ? promoted.name : null });
});

// Fills a team-mode tournament's teams from the event's confirmed registered
// teams. Teams below the minimum squad size are left out unless asked for.
app.post("/api/admin/tournaments/:eventId/import-teams", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const ev = db.events.find((e) => e.id === eventId);
  const t = findTournament(db, eventId);
  if (!ev || !t) return res.status(404).json({ error: "No tournament for this event" });
  if (t.mode !== "team") return res.status(400).json({ error: "This tournament is not in team mode" });
  if (!ev.teamRegistration) return res.status(400).json({ error: "This event doesn't use team registration" });
  if (tournamentIsGenerated(t)) return res.status(400).json({ error: "The tournament is already generated - teams are locked" });
  const include = String(req.body.includeIncomplete) === "true";
  const teams = [];
  const skipped = [];
  for (const et of eventTeamsOf(db, eventId).filter((x) => !x.waitlisted).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
    const regs = teamRegistrations(db, et.id).filter((r) => !r.waitlisted);
    if (regs.length < ev.teamRegistration.minPlayers && !include) { skipped.push({ name: et.name, players: regs.length, minPlayers: ev.teamRegistration.minPlayers }); continue; }
    if (!regs.length) continue;
    teams.push({ id: "team" + (teams.length + 1), name: et.name, memberIds: regs.map((r) => r.id), eventTeamId: et.id });
  }
  if (teams.length < 2) return res.status(400).json({ error: "At least 2 complete teams are needed to continue", skipped });
  t.teams = teams;
  t.status = t.format === "casual" ? "casual" : "seeding";
  reconcileSeedOrder(db, t);
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t), skipped });
});

// ---- Swiss endpoints -----------------------------------------------------
function swissFor(db, req, res) {
  const t = findTournament(db, Number(req.params.eventId));
  if (!t) {
    res.status(404).json({ error: "No tournament for this event" });
    return null;
  }
  if (t.format !== "swiss" || !t.swiss) {
    res.status(400).json({ error: "This isn't a Swiss tournament" });
    return null;
  }
  return t;
}

// Draws round 2..N (round 1 comes from the normal "generate" step).
app.post("/api/admin/tournaments/:eventId/swiss/next-round", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = swissFor(db, req, res);
  if (!t) return;
  if (!t.swiss.rounds.length) return res.status(400).json({ error: "Draw round 1 first (Generate)" });
  const made = generateSwissRound(db, t);
  if (made.error) return res.status(400).json({ error: made.error });
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t), warnings: made.warnings });
});

// Removes the newest round, only while none of its games has a result - so a
// draw made before everyone arrived can be redone.
app.post("/api/admin/tournaments/:eventId/swiss/undo-round", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = swissFor(db, req, res);
  if (!t) return;
  const sw = t.swiss;
  const last = sw.rounds[sw.rounds.length - 1];
  if (!last) return res.status(400).json({ error: "No round has been drawn yet" });
  if (last.pairings.some((p) => p.b != null && p.result != null)) {
    return res.status(400).json({ error: `Round ${last.number} already has results - clear them before undoing the draw` });
  }
  sw.rounds.pop();
  refreshSwissStatus(db, t);
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Records (or corrects, or clears) one game's result.
app.put("/api/admin/tournaments/:eventId/swiss/result", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = swissFor(db, req, res);
  if (!t) return;
  const sw = t.swiss;
  const round = sw.rounds.find((r) => r.number === Number(req.body.roundNumber));
  if (!round) return res.status(404).json({ error: "No such round" });
  const pairing = round.pairings.find((p) => p.id === Number(req.body.pairingId));
  if (!pairing) return res.status(404).json({ error: "No such game" });
  if (pairing.b == null) return res.status(400).json({ error: "That's a bye - it scores automatically" });
  const result = req.body.result;
  if (result === null) {
    if (round !== sw.rounds[sw.rounds.length - 1]) {
      return res.status(400).json({ error: "Results can only be cleared in the latest round - correct them instead" });
    }
    pairing.result = null;
  } else {
    if (typeof result !== "string" || !Swiss.ALL_RESULTS.has(result)) {
      return res.status(400).json({ error: "result must be 1-0, 0-1, 1/2-1/2, 1-0f, 0-1f, 0-0f or null" });
    }
    pairing.result = result;
  }
  delete pairing.report; // a manager's result replaces any player report
  refreshSwissStatus(db, t);
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Arbiter override on the newest round: swap two players' places (or, naming
// the two players of one board, flip their colours). Only boards with no
// result yet can change. Rematches it creates are reported, not blocked.
app.put("/api/admin/tournaments/:eventId/swiss/swap", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = swissFor(db, req, res);
  if (!t) return;
  const sw = t.swiss;
  const round = sw.rounds[sw.rounds.length - 1];
  if (!round) return res.status(400).json({ error: "No round has been drawn yet" });
  const { a, b } = req.body;
  if (typeof a !== "string" || typeof b !== "string" || a === b) return res.status(400).json({ error: "Pick two different players" });
  const locate = (id) => {
    for (const p of round.pairings) {
      if (p.a === id) return { p, slot: "a" };
      if (p.b === id) return { p, slot: "b" };
    }
    return null;
  };
  const la = locate(a);
  const lb = locate(b);
  if (!la || !lb) return res.status(400).json({ error: "Both players must be in the latest round" });
  for (const l of [la, lb]) {
    if (l.p.b != null && l.p.result != null) return res.status(400).json({ error: "A game with a result can't be changed" });
  }
  if (la.p === lb.p) {
    if (la.p.b == null) return res.status(400).json({ error: "That's a bye" });
    const x = la.p.a;
    la.p.a = la.p.b;
    la.p.b = x;
  } else {
    la.p[la.slot] = b;
    lb.p[lb.slot] = a;
  }
  // A "bye" pairing keeps b === null; anything else needs both players.
  const hist = Swiss.historyOf(sw.rounds.slice(0, -1));
  const warnings = [];
  for (const p of round.pairings) {
    if (p.b != null && (hist.met.get(p.a) || new Set()).has(p.b)) warnings.push({ a: p.a, b: p.b });
  }
  round.warnings = warnings;
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t), warnings });
});

// A player leaving the event: stays in the standings with the points they
// scored but is not drawn into further rounds. Reversible.
app.put("/api/admin/tournaments/:eventId/swiss/withdraw", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = swissFor(db, req, res);
  if (!t) return;
  const entrants = tournamentEntrants(db, t);
  const entrant = entrants.find((e) => e.id === req.body.entrantId);
  if (!entrant) return res.status(400).json({ error: "That player isn't in this tournament" });
  if (typeof req.body.withdrawn !== "boolean") return res.status(400).json({ error: "withdrawn must be true or false" });
  const set = new Set(t.swiss.withdrawn);
  if (req.body.withdrawn) set.add(entrant.id);
  else set.delete(entrant.id);
  t.swiss.withdrawn = [...set];
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Venue / organizer / time-control text used by the printable regulation sheet.
app.put("/api/admin/tournaments/:eventId/swiss/info", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = swissFor(db, req, res);
  if (!t) return;
  const info = {};
  for (const key of ["venueAr", "venueEn", "organizerAr", "organizerEn", "timeControlAr", "timeControlEn", "prizeNoteAr", "prizeNoteEn"]) {
    const v = req.body[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.length > 120) return res.status(400).json({ error: `${key} must be text of at most 120 characters` });
    info[key] = v.trim();
  }
  if (req.body.ceremonyTime !== undefined) {
    const v = req.body.ceremonyTime;
    if (v !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) return res.status(400).json({ error: "Ceremony time must be HH:MM (24-hour) or empty" });
    info.ceremonyTime = v;
  }
  t.swiss.info = { ...(t.swiss.info || {}), ...info };
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Admin-editable settings: how many rounds the event plays and the (optional)
// prize amounts per ranking. Rounds can be raised or lowered any time as long
// as it isn't below the rounds already drawn and points haven't been awarded.
app.put("/api/admin/tournaments/:eventId/swiss/settings", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const t = swissFor(db, req, res);
  if (!t) return;
  const sw = t.swiss;
  let newRounds = null;
  if (req.body.totalRounds !== undefined) {
    const n = Number(req.body.totalRounds);
    if (req.body.totalRounds === "" || req.body.totalRounds === null || !Number.isInteger(n) || n < 1 || n > SWISS_MAX_ROUNDS) {
      return res.status(400).json({ error: `Number of rounds must be a whole number from 1 to ${SWISS_MAX_ROUNDS}` });
    }
    if (n < sw.rounds.length) {
      return res.status(400).json({ error: `${sw.rounds.length} round${sw.rounds.length === 1 ? " has" : "s have"} already been drawn - undo the latest draw first to go lower` });
    }
    if (n !== sw.totalRounds && t.pointsAwardedAt) {
      return res.status(400).json({ error: "Points were already awarded for this tournament - the number of rounds can't change" });
    }
    newRounds = n;
  }
  let newPrizes = null;
  if (req.body.prizes !== undefined) {
    const p = req.body.prizes;
    if (!p || typeof p !== "object" || Array.isArray(p)) return res.status(400).json({ error: "prizes must be an object with open, women and junior lists" });
    newPrizes = {};
    for (const k of SWISS_PRIZE_KEYS) {
      const list = p[k] === undefined || p[k] === null ? [] : p[k];
      if (!Array.isArray(list) || list.length > SWISS_MAX_PRIZE_PLACES) {
        return res.status(400).json({ error: `${k}: at most ${SWISS_MAX_PRIZE_PLACES} prize places` });
      }
      newPrizes[k] = [];
      for (const v of list) {
        const n = typeof v === "string" ? Number(v.trim()) : v;
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 10000000) {
          return res.status(400).json({ error: `${k}: every prize must be a number from 0 to 10,000,000` });
        }
        newPrizes[k].push(Math.round(n * 100) / 100);
      }
    }
  }
  if (newRounds !== null) sw.totalRounds = newRounds;
  if (newPrizes) sw.prizes = newPrizes;
  refreshSwissStatus(db, t);
  writeDb(db);
  res.json({ tournament: serializeTournament(db, t) });
});

// Printable A4 sheets (regulation poster / round pairings / standings &
// prizes) for staff to print or save as PDF. Plain HTML page, not JSON.
app.get("/admin/print/tournament/:eventId", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  let db = req.db;
  const eventId = Number(req.params.eventId);
  // ?sim=ID prints a practice run's private copy instead of the real tournament.
  if (req.query.sim) {
    const found = simAccess(db, req.staff, Number(req.query.sim), eventId);
    if (found.error) return res.status(404).type("text/plain").send("No such simulation");
    db = buildSimDb(db, found.sim);
  }
  const event = db.events.find((e) => e.id === eventId);
  const t = findTournament(db, eventId);
  // Match schedule sheets (by court / by time) for knockout and group tournaments.
  if (["courts", "time"].includes(req.query.view)) {
    if (!event || !t || t.format === "swiss" || !tournamentIsGenerated(t)) return res.status(404).type("text/plain").send("No generated schedule for this event");
    const lang = req.query.lang === "en" ? "en" : "ar";
    const court = Number.isInteger(Number(req.query.court)) && Number(req.query.court) > 0 ? Number(req.query.court) : null;
    res.set("Cache-Control", "no-store");
    return res.type("html").send(renderSchedulePrint({ event, tn: serializeTournament(db, t), view: req.query.view, lang, courtFilter: court }));
  }
  if (!event || !t || t.format !== "swiss" || !t.swiss) return res.status(404).type("text/plain").send("No Swiss tournament for this event");
  const view = ["regulation", "pairings", "standings"].includes(req.query.view) ? req.query.view : "regulation";
  const lang = req.query.lang === "en" ? "en" : "ar";
  const roundNumber = Number.isInteger(Number(req.query.round)) ? Number(req.query.round) : null;
  const tn = serializeTournament(db, t);
  res.set("Cache-Control", "no-store");
  res.type("html").send(renderSwissPrint({ event, tn, view, roundNumber, lang }));
});

// ----------------------------------------------- admin: Reports tab ------
// One list of every event (past and upcoming) with the numbers and tournament
// state the Reports tab needs to offer the right print buttons per event.
app.get("/api/admin/reports/events", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const rows = db.events
    .filter((ev) => eventAccessCheck(db, req.staff, ev.id).ok)
    .slice()
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .map((ev) => {
      const regs = db.registrations.filter((r) => r.eventId === ev.id);
      const confirmed = regs.filter((r) => !r.waitlisted);
      const t = findTournament(db, ev.id);
      const swiss = t && t.format === "swiss" && t.swiss ? t.swiss : null;
      return {
        eventId: ev.id,
        nameEn: ev.nameEn,
        nameAr: ev.nameAr,
        date: ev.date,
        endDate: ev.endDate || null,
        maxCapacity: ev.maxCapacity || null,
        confirmedCount: confirmed.length,
        waitlistCount: regs.length - confirmed.length,
        checkedInCount: confirmed.filter((r) => r.checkedIn).length,
        tournament: t ? { format: t.format, status: t.status, generated: tournamentIsGenerated(t) } : null,
        swiss: swiss ? { totalRounds: swiss.totalRounds, generatedRounds: swiss.rounds.length } : null,
      };
    });
  res.json(rows);
});

// Printable event sheets: registrations list, attendance / check-in sheet
// (signature column) and points sheet. Plain HTML page, not JSON.
app.get("/admin/print/event/:eventId", requireStaffRole(["tournament"]), requireEventAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const event = db.events.find((e) => e.id === eventId);
  if (!event) return res.status(404).type("text/plain").send("No such event");
  const view = ["registrations", "attendance", "points"].includes(req.query.view) ? req.query.view : "registrations";
  // Tournament Manager restrictions: no Points sheet and no mobile numbers
  // on the printed sheets. Admin sees everything.
  const isAdminViewer = req.staff.role === "admin";
  if (view === "points" && !isAdminViewer) {
    return res.status(403).type("text/plain").send("The Points sheet is available to the admin only");
  }
  const lang = req.query.lang === "en" ? "en" : "ar";
  const rows = db.registrations
    .filter((r) => r.eventId === eventId)
    .map((r) => {
      const m = db.members[r.membershipNumber];
      // A dependent's registration uses that family member's own details
      // (each dependent has them); otherwise the account holder's. With a
      // date of birth on file, age and age group are worked out as of the
      // event's start date.
      const person = m ? (r.dependentName ? (m.dependents || []).find((d) => d.id === r.dependentId) || null : m) : null;
      const ai = AgeUtils.ageInfo(person || {}, String(event.date || ""));
      return {
        name: r.dependentName || (m ? m.name : "Member"),
        membershipNumber: r.membershipNumber,
        phone: isAdminViewer && m ? m.phone || "" : "",
        ageGroup: ai.ageGroup,
        birthDate: ai.birthDate || "",
        birthYear: ai.birthYear,
        age: ai.age,
        registeredAt: r.registeredAt,
        waitlisted: !!r.waitlisted,
        checkedIn: !!r.checkedIn,
        earlyRegistration: !!r.earlyRegistration,
        position: r.position || null,
        points: registrationPoints(db, r),
      };
    });
  res.set("Cache-Control", "no-store");
  res.type("html").send(renderEventSheet({ event, rows, view, lang, showPhone: isAdminViewer, generatedAt: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC" }));
});

// Age-group report across events: registered / checked-in people split by
// age group, optionally per event and with names. Customisable through the
// query string: lang, detail (summary | events | names), events (all | 1,2,3),
// from / to (event start date, YYYY-MM-DD), ages (comma list of under12,
// 12to17, 18to45, 46plus, none). A Tournament Manager only ever sees the
// events they are allowed to manage and never gets phone numbers.
app.get("/admin/print/age-report", requireStaffRole(["tournament"]), (req, res) => {
  const db = req.db;
  const isAdminViewer = req.staff.role === "admin";
  const lang = req.query.lang === "en" ? "en" : "ar";
  const detail = ["summary", "events", "names"].includes(req.query.detail) ? req.query.detail : "summary";
  const dateOk = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
  const from = dateOk(req.query.from);
  const to = dateOk(req.query.to);
  let ages = String(req.query.ages || "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => REPORT_AGE_KEYS.includes(x));
  if (!ages.length) ages = REPORT_AGE_KEYS.slice();
  const evParam = String(req.query.events || "all");
  const wanted = evParam === "all" ? null : new Set(evParam.split(",").map((x) => Number(x)).filter((n) => Number.isInteger(n)).slice(0, 1000));
  const events = db.events
    .filter((ev) => eventAccessCheck(db, req.staff, ev.id).ok)
    .filter((ev) => !wanted || wanted.has(ev.id))
    .filter((ev) => (!from || String(ev.date) >= from) && (!to || String(ev.date) <= to))
    .slice()
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id);
  const ids = new Set(events.map((e) => e.id));
  const eventDateById = new Map(events.map((ev) => [ev.id, String(ev.date || "")]));
  const rows = db.registrations
    .filter((r) => ids.has(r.eventId) && !r.waitlisted)
    .map((r) => {
      const m = db.members[r.membershipNumber];
      let ageKey = "none";
      let ai = { birthYear: null, age: null };
      if (m) {
        const person = r.dependentName ? (m.dependents || []).find((d) => d.id === r.dependentId) || {} : m;
        // Age and age group as of the event's start date.
        ai = AgeUtils.ageInfo(person, eventDateById.get(r.eventId));
        const raw = ai.ageGroup;
        if (REPORT_AGE_KEYS.includes(raw) && raw !== "none") ageKey = raw;
      }
      return {
        eventDate: eventDateById.get(r.eventId) || "",
        birthDate: ai.birthDate || "",
        birthYear: ai.birthYear,
        age: ai.age,
        eventId: r.eventId,
        personKey: `${r.membershipNumber}#${r.dependentName ? r.dependentId || r.dependentName : 0}`,
        name: r.dependentName || (m ? m.name : "Member"),
        membershipNumber: r.membershipNumber,
        phone: isAdminViewer && m ? m.phone || "" : "",
        ageKey,
        checkedIn: !!r.checkedIn,
      };
    });
  res.set("Cache-Control", "no-store");
  res.type("html").send(
    renderAgeReport({
      events, rows, ages, detail, lang, from, to,
      allEvents: !wanted,
      showPhone: isAdminViewer,
      generatedAt: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
    })
  );
});

// ------------------------------------------------- custom report builder --
// Admin-only. The browser sends a "spec" (source, columns, filters, sort,
// group-by); custom_report.js whitelists it and runs it against the live
// data. Used by the on-screen preview, the Excel download, the A4 print
// page and the saved (re-usable) reports.
function customReportEnv(db) {
  const poolCache = new Map();
  return {
    db,
    // Points balance is pooled per family; cache by pool so a big list
    // does not recompute the same family balance for every person.
    balanceOf(mn) {
      let key;
      try { key = poolingKey(db, mn); } catch (e) { key = mn; }
      if (poolCache.has(key)) return poolCache.get(key);
      const snap = balanceSnapshot(db, mn);
      const v = snap ? Number(snap.balance) || 0 : 0;
      poolCache.set(key, v);
      return v;
    },
    pointsOf: (reg) => registrationPoints(db, reg),
  };
}
// The report name the admin types at the top of the report builder. It is
// shown as the title on screen, in the Excel file and on the printout, so it
// is trimmed, stripped of control characters and capped before use anywhere.
function cleanReportTitle(v) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}
// Excel sheet names: max 31 chars and none of  [ ] : * ? / \
function excelSheetName(title, fallback) {
  const n = String(title || "").replace(/[\[\]:*?\/\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 31);
  return n || fallback;
}
const CUSTOM_REPORT_PREVIEW_LIMIT = 1000;
const CUSTOM_REPORT_EXPORT_LIMIT = 20000;
const SAVED_REPORTS_MAX = 100;
const customReportLang = (v) => (v === "en" ? "en" : "ar");
const eventNameMap = (db, lang) => new Map(db.events.map((e) => [e.id, (lang === "ar" ? e.nameAr || e.nameEn : e.nameEn || e.nameAr) || `#${e.id}`]));

app.get("/api/admin/report-builder/meta", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const lang = customReportLang(req.query.lang);
  res.json({
    meta: CustomReport.meta(lang),
    events: db.events
      .slice()
      .sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id)
      .map((e) => ({ id: e.id, name: (lang === "ar" ? e.nameAr || e.nameEn : e.nameEn || e.nameAr) || `#${e.id}`, date: String(e.date || "") })),
    saved: db.savedReports.map((r) => ({ id: r.id, name: r.name, spec: r.spec, updatedAt: r.updatedAt })).sort((a, b) => a.name.localeCompare(b.name)),
  });
});

app.post("/api/admin/report-builder/run", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const lang = customReportLang(req.body && req.body.lang);
  const out = CustomReport.runReport(customReportEnv(db), req.body && req.body.spec, lang, { limit: CUSTOM_REPORT_PREVIEW_LIMIT });
  res.set("Cache-Control", "no-store");
  res.json({ ...out, title: cleanReportTitle(req.body && req.body.title), filters: CustomReport.describeSpec(out.spec, lang, eventNameMap(db, lang)) });
});

app.post("/api/admin/report-builder/export", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const lang = customReportLang(req.body && req.body.lang);
  const out = CustomReport.runReport(customReportEnv(db), req.body && req.body.spec, lang, { limit: CUSTOM_REPORT_EXPORT_LIMIT });
  const title = cleanReportTitle(req.body && req.body.title);
  const wb = XLSX.utils.book_new();
  const safe = (v) => (typeof v === "string" && /^[=+\-@]/.test(v) && !/^[+-]?\d[\d\s().+-]*$/.test(v) ? "'" + v : v);
  // When the admin typed a report name it becomes the first row of every
  // data sheet (then a blank row, then the headers) and the name of the
  // report sheet, so the file identifies itself when opened or printed.
  const titleRows = title ? [[safe(title)], []] : [];
  if (out.spec.layout !== "summary") {
    const aoa = [...titleRows, out.columns.map((c) => c.label), ...out.rows.map((r) => r.map(safe))];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = out.columns.map((c, i) => ({ wch: Math.min(40, Math.max(String(c.label).length + 2, ...out.rows.slice(0, 200).map((r) => String(r[i] == null ? "" : r[i]).length + 2))) }));
    XLSX.utils.book_append_sheet(wb, ws, excelSheetName(title, lang === "ar" ? "التقرير" : "Report"));
  }
  if (out.summary) {
    const ws = XLSX.utils.aoa_to_sheet([...titleRows, out.summary.head, ...out.summary.rows, out.summary.total].map((r) => r.map(safe)));
    ws["!cols"] = out.summary.head.map(() => ({ wch: 22 }));
    XLSX.utils.book_append_sheet(wb, ws, lang === "ar" ? "الملخص" : "Summary");
  }
  const filters = CustomReport.describeSpec(out.spec, lang, eventNameMap(db, lang));
  if (title) filters.unshift((lang === "ar" ? "اسم التقرير: " : "Report name: ") + title);
  filters.push((lang === "ar" ? "عدد النتائج: " : "Results: ") + out.total + (out.truncated ? (lang === "ar" ? ` (المعروض أول ${out.rows.length})` : ` (first ${out.rows.length} exported)`) : ""));
  filters.push((lang === "ar" ? "تاريخ الإنشاء: " : "Generated: ") + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[lang === "ar" ? "المرشحات" : "Filters"], ...filters.map((f) => [safe(f)])]), lang === "ar" ? "المرشحات" : "Filters");
  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const fileBase = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  res.setHeader("Content-Disposition", `attachment; filename="ahlawy-custom-report.xlsx"; filename*=UTF-8''${encodeURIComponent((fileBase || "ahlawy-custom-report") + ".xlsx")}`);
  res.send(buffer);
});

// A4 print page. The spec travels in the URL as base64url JSON (?spec=) or
// a saved report is opened by id (?id=). It is whitelisted like any other.
app.get("/admin/print/custom-report", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const lang = customReportLang(req.query.lang);
  let rawSpec = null;
  if (req.query.id) {
    const saved = db.savedReports.find((r) => r.id === Number(req.query.id));
    if (!saved) return res.status(404).type("text/plain").send("No such saved report");
    rawSpec = saved.spec;
  } else {
    const enc = String(req.query.spec || "");
    if (!enc || enc.length > 8000 || !/^[A-Za-z0-9_-]+$/.test(enc)) return res.status(400).type("text/plain").send("Bad report definition");
    try { rawSpec = JSON.parse(Buffer.from(enc, "base64url").toString("utf8")); } catch (e) { return res.status(400).type("text/plain").send("Bad report definition"); }
  }
  const out = CustomReport.runReport(customReportEnv(db), rawSpec, lang, { limit: 5000 });
  const saved = req.query.id ? db.savedReports.find((r) => r.id === Number(req.query.id)) : null;
  res.set("Cache-Control", "no-store");
  res.type("html").send(
    renderCustomReport({
      result: out,
      lang,
      title: cleanReportTitle(req.query.title) || (saved ? saved.name : ""),
      filtersText: CustomReport.describeSpec(out.spec, lang, eventNameMap(db, lang)),
      generatedAt: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
    })
  );
});

function savedReportInput(body) {
  const name = String((body && body.name) || "").trim().slice(0, 80);
  if (!name) return { error: "Please give the report a name" };
  return { name, spec: CustomReport.normalizeSpec(body && body.spec) };
}
app.get("/api/admin/saved-reports", requireStaffRole("admin"), (req, res) => {
  res.json(req.db.savedReports);
});
app.post("/api/admin/saved-reports", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const inp = savedReportInput(req.body);
  if (inp.error) return res.status(400).json({ error: inp.error });
  if (db.savedReports.length >= SAVED_REPORTS_MAX) return res.status(400).json({ error: `You can keep at most ${SAVED_REPORTS_MAX} saved reports` });
  if (db.savedReports.some((r) => r.name.toLowerCase() === inp.name.toLowerCase())) return res.status(409).json({ error: "A saved report with this name already exists" });
  const now = new Date().toISOString();
  const rec = { id: db.nextIds.savedReport++, name: inp.name, spec: inp.spec, createdAt: now, createdBy: req.staff.username, updatedAt: now };
  db.savedReports.push(rec);
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "saved_report_create", details: inp.name });
  writeDb(db);
  res.status(201).json(rec);
});
app.put("/api/admin/saved-reports/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const rec = db.savedReports.find((r) => r.id === Number(req.params.id));
  if (!rec) return res.status(404).json({ error: "No such saved report" });
  const inp = savedReportInput({ name: req.body && req.body.name != null ? req.body.name : rec.name, spec: req.body && req.body.spec });
  if (inp.error) return res.status(400).json({ error: inp.error });
  if (db.savedReports.some((r) => r.id !== rec.id && r.name.toLowerCase() === inp.name.toLowerCase())) return res.status(409).json({ error: "A saved report with this name already exists" });
  rec.name = inp.name;
  rec.spec = inp.spec;
  rec.updatedAt = new Date().toISOString();
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "saved_report_update", details: inp.name });
  writeDb(db);
  res.json(rec);
});
app.delete("/api/admin/saved-reports/:id", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const rec = db.savedReports.find((r) => r.id === Number(req.params.id));
  if (!rec) return res.status(404).json({ error: "No such saved report" });
  db.savedReports = db.savedReports.filter((r) => r !== rec);
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "saved_report_delete", details: rec.name });
  writeDb(db);
  res.json({ ok: true });
});

// ---------------------------------------------------------- birthday cards --
// Admin-only list of upcoming birthdays (members and, optionally, family
// members) for the Birthday cards tool. The card itself is drawn in the
// browser; the admin sends it through WhatsApp click-to-chat, one chat at a
// time, and each send is recorded here so the list shows who already got
// this year's card.
const isLeapYear = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
function birthdayInfo(birthISO, todayISO) {
  const [by, bm, bdy] = birthISO.split("-").map(Number);
  const [ty, tm, td] = todayISO.split("-").map(Number);
  const occurrence = (y) => Date.UTC(y, bm - 1, bm === 2 && bdy === 29 && !isLeapYear(y) ? 28 : bdy);
  const t0 = Date.UTC(ty, tm - 1, td);
  let y = ty;
  let n = occurrence(y);
  if (n < t0) { y++; n = occurrence(y); }
  return { daysUntil: Math.round((n - t0) / 86400000), year: y, month: bm, day: bdy, turning: y - by, nextDate: new Date(n).toISOString().slice(0, 10) };
}
app.get("/api/admin/birthdays", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const today = AgeUtils.todayCairoISO();
  const scope = ["today", "week", "month", "all"].includes(req.query.scope) ? req.query.scope : "week";
  const month = Number(req.query.month) >= 1 && Number(req.query.month) <= 12 ? Number(req.query.month) : Number(today.slice(5, 7));
  const family = req.query.family !== "0";
  const all = [];
  for (const m of Object.values(db.members)) {
    if (m.archivedAt) continue;
    const mk = (kind, p, dep) => {
      const bd = AgeUtils.parseBirthDate(p.birthDate, today);
      if (!bd) return;
      const info = birthdayInfo(bd, today);
      all.push({
        membershipNumber: m.membershipNumber,
        dependentId: dep ? dep.id : null,
        kind,
        name: p.name || "",
        parentName: dep ? m.name : "",
        phone: ((p.phone || (dep ? m.phone : "") || "") + "").trim(),
        birthDate: bd,
        month: info.month,
        day: info.day,
        turning: info.turning,
        daysUntil: info.daysUntil,
        nextDate: info.nextDate,
        year: info.year,
        sentAt: p.birthdayCardYear === info.year ? p.birthdayCardAt || "" : "",
      });
    };
    mk("member", m, null);
    if (family) for (const d of m.dependents || []) mk("dependent", d, d);
  }
  const counts = { today: all.filter((x) => x.daysUntil === 0).length, week: all.filter((x) => x.daysUntil <= 7).length, total: all.length };
  let items = all;
  if (scope === "today") items = all.filter((x) => x.daysUntil === 0);
  else if (scope === "week") items = all.filter((x) => x.daysUntil <= 7);
  else if (scope === "month") items = all.filter((x) => x.month === month);
  const collator = new Intl.Collator("ar", { sensitivity: "base", numeric: true });
  items.sort((a, b) => (scope === "month" ? a.day - b.day : a.daysUntil - b.daysUntil) || collator.compare(a.name, b.name));
  res.set("Cache-Control", "no-store");
  res.json({ today, scope, month, counts, items: items.slice(0, 5000) });
});
app.post("/api/admin/birthdays/sent", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const m = db.members[String((req.body && req.body.membershipNumber) || "")];
  if (!m) return res.status(404).json({ error: "No such member" });
  const depId = req.body.dependentId == null || req.body.dependentId === "" ? null : Number(req.body.dependentId);
  const person = depId == null ? m : (m.dependents || []).find((d) => d.id === depId);
  if (!person) return res.status(404).json({ error: "No such family member" });
  const bd = AgeUtils.parseBirthDate(person.birthDate);
  if (!bd) return res.status(400).json({ error: "No date of birth on file" });
  const info = birthdayInfo(bd, AgeUtils.todayCairoISO());
  person.birthdayCardYear = info.year;
  person.birthdayCardAt = new Date().toISOString();
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "birthday_card_sent", details: `${person.name} (${m.membershipNumber})` });
  writeDb(db);
  res.json({
    ok: true,
    sentAt: person.birthdayCardAt,
    phone: ((person.phone || (depId != null ? m.phone : "") || "") + "").trim(),
    url: `${req.protocol}://${req.get("host")}/birthday/${birthdayToken(m.membershipNumber, depId)}`,
  });
});

// ---- the birthday video: public greeting on the landing page + a personal link --
// Shown to everyone from the day BEFORE the birthday until the end of the
// birthday itself (Cairo time). Only a display name leaves the server: first +
// last name for adults, the first name alone for anyone under 18 - never the
// age, the date of birth or the membership number.
function birthdayDisplayName(rawName, turning) {
  const parts = String(rawName || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  if (turning < 18 || parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1]}`;
}
app.get("/api/public/birthdays/active", (req, res) => {
  const db = readDb();
  const today = AgeUtils.todayCairoISO();
  const seen = new Set();
  const items = [];
  for (const m of Object.values(db.members)) {
    if (m.archivedAt) continue;
    const consider = (p, key) => {
      const bd = AgeUtils.parseBirthDate(p.birthDate, today);
      if (!bd) return;
      const info = birthdayInfo(bd, today);
      if (info.daysUntil > 1) return;
      const name = birthdayDisplayName(p.name, info.turning);
      if (!name) return;
      const id = `${key}|${info.daysUntil}`;
      if (seen.has(id)) return;
      seen.add(id);
      items.push({ name, when: info.daysUntil });
    };
    consider(m, `m${m.membershipNumber}`);
    for (const d of m.dependents || []) consider(d, `d${m.membershipNumber}.${d.id}`);
  }
  // Today's birthdays first, then tomorrow's; alphabetical inside each group.
  const collator = new Intl.Collator("ar", { sensitivity: "base", numeric: true });
  items.sort((a, b) => a.when - b.when || collator.compare(a.name, b.name));
  res.set("Cache-Control", "no-cache");
  res.json({ items: items.slice(0, 60) });
});
// Personal link (sent over WhatsApp): signed, so nobody can make the page say
// an arbitrary name. Token = base64url("<membershipNumber>~<dependentId|0>") + "." + HMAC.
function birthdayTokenSig(payload) {
  return crypto.createHmac("sha256", QR_SECRET).update(`birthday:${payload}`).digest("hex").slice(0, 20);
}
function birthdayToken(membershipNumber, dependentId) {
  const payload = Buffer.from(`${membershipNumber}~${dependentId == null ? 0 : dependentId}`).toString("base64url");
  return `${payload}.${birthdayTokenSig(payload)}`;
}
function birthdayFromToken(db, token) {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig) return null;
  const want = Buffer.from(birthdayTokenSig(payload));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  const [num, depRaw] = Buffer.from(payload, "base64url").toString().split("~");
  const m = db.members[num];
  if (!m || m.archivedAt) return null;
  const depId = Number(depRaw);
  const person = depId ? (m.dependents || []).find((d) => d.id === depId) : m;
  if (!person) return null;
  const bd = AgeUtils.parseBirthDate(person.birthDate);
  const turning = bd ? birthdayInfo(bd, AgeUtils.todayCairoISO()).turning : 99;
  const name = birthdayDisplayName(person.name, turning);
  return name ? { name } : null;
}
app.post("/api/admin/birthdays/link", requireStaffRole("admin"), (req, res) => {
  const m = req.db.members[String((req.body && req.body.membershipNumber) || "")];
  if (!m) return res.status(404).json({ error: "No such member" });
  const depId = req.body.dependentId == null || req.body.dependentId === "" ? null : Number(req.body.dependentId);
  if (depId != null && !(m.dependents || []).some((d) => d.id === depId)) return res.status(404).json({ error: "No such family member" });
  res.json({ url: `${req.protocol}://${req.get("host")}/birthday/${birthdayToken(m.membershipNumber, depId)}` });
});
app.get("/api/public/birthday/:token", (req, res) => {
  const who = birthdayFromToken(readDb(), req.params.token);
  if (!who) return res.status(404).json({ error: "This birthday link is not valid" });
  res.set("Cache-Control", "no-store");
  res.json(who);
});
const htmlEsc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// The page itself is rendered here (not just served as a file) so that the
// WhatsApp link preview carries the person's name.
app.get("/birthday/:token", (req, res) => {
  const who = birthdayFromToken(readDb(), req.params.token);
  let html;
  try { html = fs.readFileSync(path.join(__dirname, "public", "birthday.html"), "utf8"); } catch (e) { return res.status(404).end(); }
  const origin = `${req.protocol}://${req.get("host")}`;
  html = html
    .replace(/__OG_TITLE__/g, htmlEsc(who ? `Happy Birthday ${who.name} — كل عام وأنت بخير` : "Happy Birthday — كل عام وأنت بخير"))
    .replace(/__OG_IMAGE__/g, htmlEsc(`${origin}/videos/happy-birthday-poster.jpg`));
  res.set("Cache-Control", "no-store");
  res.status(who ? 200 : 404).type("html").send(html);
});

// Staff correction of a player's Women / Juniors ranking categories (e.g.
// after checking age or ID at the door). Allowed at any time.
app.put("/api/admin/tournaments/:eventId/categories", requireStaffRole(["tournament"]), requireTournamentDayAccess, (req, res) => {
  const db = req.db;
  const eventId = Number(req.params.eventId);
  const reg = db.registrations.find((r) => r.id === Number(req.body.registrationId) && r.eventId === eventId);
  if (!reg) return res.status(404).json({ error: "No such registration for this event" });
  if (typeof req.body.women !== "boolean" || typeof req.body.junior !== "boolean") {
    return res.status(400).json({ error: "women and junior must be true or false" });
  }
  reg.catWomen = req.body.women;
  reg.catJunior = req.body.junior;
  const t = findTournament(db, eventId);
  if (t && t.format === "swiss" && t.status === "completed") refreshSwissStatus(db, t);
  writeDb(db);
  res.json({ ok: true, tournament: t ? serializeTournament(db, t) : null });
});

// ---------------------------------------------- management dashboard/report --
// Cross-event aggregate dashboard and per-event auto-generated reports, for
// the restricted "management" staff role (and, as with every other narrow
// role, Admin too - see requireStaffRole()). Everything here is computed
// live from existing data (members/events/registrations/redemptions/
// tournaments) - nothing new is stored except the member createdAt/
// accountCreatedAt timestamps added above, which only exist going forward.

function monthKeyOf(iso) {
  return iso ? String(iso).slice(0, 7) : null; // "YYYY-MM"
}

function computeClubGrowth(db) {
  const members = Object.values(db.members);
  const totalMembers = members.length;
  const membersWithAccount = members.filter((m) => m.passwordHash).length;
  const registeredMemberNumbers = new Set(db.registrations.map((r) => r.membershipNumber));
  const activeCount = members.filter((m) => registeredMemberNumbers.has(m.membershipNumber)).length;
  const neverRegisteredCount = totalMembers - activeCount;

  // Total-members-over-time: a cumulative line, bucketed by the month each
  // member's record was first created. Members from before this field
  // existed (createdAt missing) are folded into one "before" starting point
  // instead of being dropped or given a fabricated date.
  const withCreatedAt = members.filter((m) => m.createdAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const legacyMemberCount = totalMembers - withCreatedAt.length;
  const memberMonthCounts = new Map();
  for (const m of withCreatedAt) {
    const key = monthKeyOf(m.createdAt);
    memberMonthCounts.set(key, (memberMonthCounts.get(key) || 0) + 1);
  }
  let running = legacyMemberCount;
  const totalMembersOverTime = [{ month: "before", cumulative: running }];
  for (const key of [...memberMonthCounts.keys()].sort()) {
    running += memberMonthCounts.get(key);
    totalMembersOverTime.push({ month: key, cumulative: running });
  }

  // New sign-ups (accounts actually created, not just roster entries) by
  // month - same "before tracking" bucket for accounts created before this
  // field existed.
  const withAccountCreatedAt = members.filter((m) => m.passwordHash && m.accountCreatedAt);
  const legacyAccountCount = membersWithAccount - withAccountCreatedAt.length;
  const signupMonthCounts = new Map();
  for (const m of withAccountCreatedAt) {
    const key = monthKeyOf(m.accountCreatedAt);
    signupMonthCounts.set(key, (signupMonthCounts.get(key) || 0) + 1);
  }
  const newSignupsByMonth = [
    { month: "before", count: legacyAccountCount },
    ...[...signupMonthCounts.keys()].sort().map((key) => ({ month: key, count: signupMonthCounts.get(key) })),
  ];

  return { totalMembers, membersWithAccount, activeCount, neverRegisteredCount, totalMembersOverTime, newSignupsByMonth };
}

function computeEventTrends(db) {
  return db.events
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((ev) => {
      const regs = db.registrations.filter((r) => r.eventId === ev.id);
      const confirmed = regs.filter((r) => !r.waitlisted);
      const waitlist = regs.filter((r) => r.waitlisted);
      const checkedIn = confirmed.filter((r) => r.checkedIn);
      return {
        eventId: ev.id,
        nameEn: ev.nameEn,
        nameAr: ev.nameAr,
        date: ev.date,
        confirmedCount: confirmed.length,
        waitlistCount: waitlist.length,
        checkedInCount: checkedIn.length,
        attendanceRate: confirmed.length ? Math.round((checkedIn.length / confirmed.length) * 100) : null,
      };
    });
}

function computePointsActivity(db) {
  const totalPointsAwarded = db.registrations.reduce((sum, r) => sum + registrationPoints(db, r), 0);
  const redemptions = {
    total: db.redemptions.length,
    pending: db.redemptions.filter((r) => r.status === "Pending").length,
    approved: db.redemptions.filter((r) => r.status === "Approved").length,
    fulfilled: db.redemptions.filter((r) => r.status === "Fulfilled").length,
    rejected: db.redemptions.filter((r) => r.status === "Rejected").length,
  };
  const leaderboard = Object.keys(db.members)
    .map((membershipNumber) => balanceSnapshot(db, membershipNumber))
    .filter(Boolean)
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 10)
    .map((s) => ({ membershipNumber: s.membershipNumber, name: s.member.name, balance: s.balance }));
  return { totalPointsAwarded, redemptions, leaderboard };
}

function computeTournamentActivity(db) {
  const tournaments = db.tournaments || [];
  const rows = tournaments
    .map((t) => {
      const ev = db.events.find((e) => e.id === t.eventId);
      if (!ev) return null;
      return {
        eventId: t.eventId,
        nameEn: ev.nameEn,
        nameAr: ev.nameAr,
        date: ev.date,
        mode: t.mode,
        format: t.format,
        status: t.status,
        participantCount: tournamentEntrants(db, t).length,
      };
    })
    .filter(Boolean)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const completedCount = tournaments.filter((t) => t.status === "completed").length;
  return {
    totalTournaments: tournaments.length,
    completedCount,
    completionRate: tournaments.length ? Math.round((completedCount / tournaments.length) * 100) : null,
    totalParticipants: rows.reduce((sum, r) => sum + r.participantCount, 0),
    rows,
  };
}

app.get("/api/admin/management/dashboard", requireStaffRole(["management"]), (req, res) => {
  const db = req.db;
  res.json({
    clubGrowth: computeClubGrowth(db),
    eventTrends: computeEventTrends(db),
    pointsActivity: computePointsActivity(db),
    tournamentActivity: computeTournamentActivity(db),
  });
});

// -------------------------------------------------------------------------
// CLICKABLE DASHBOARD CARDS: the list behind a number
// -------------------------------------------------------------------------
// Every dashboard tile (Admin > Overview, Management dashboard) opens a table
// of exactly the records that number counts, so the figure on the tile and the
// rows in the table can never disagree. Admin and Management roles only.
const STAT_DETAIL_KINDS = [
  "members", "withAccount", "active", "neverRegistered", "events", "registrations", "checkedIn",
  "redemptions_pending", "redemptions_all", "redemptions_fulfilled", "points", "tournaments", "tournaments_done",
];
function buildStatDetails(db, kind, lang) {
  const ar = lang === "ar";
  const L = (a, e) => (ar ? a : e);
  const names = eventNameMap(db, lang);
  const evName = (id) => names.get(id) || `#${id}`;
  const eventById = new Map(db.events.map((e) => [e.id, e]));
  const today = todayStr();
  const dateOnly = (iso) => String(iso || "").slice(0, 10);
  const memberRow = (m, extra) => {
    const regs = db.registrations.filter((r) => r.membershipNumber === m.membershipNumber);
    const snap = balanceSnapshot(db, m.membershipNumber);
    return [
      m.membershipNumber,
      m.name,
      m.phone || "",
      m.passwordHash ? L("نعم", "Yes") : L("لا", "No"),
      regs.filter((r) => !r.waitlisted).length,
      snap ? snap.balance : 0,
      m.archivedAt ? L("مؤرشف", "Archived") : L("نشط", "Active"),
      ...(extra || []),
    ];
  };
  const memberHead = [L("رقم العضوية", "Membership no."), L("الاسم", "Name"), L("الهاتف", "Phone"), L("لديه حساب", "Has login"), L("عدد التسجيلات", "Registrations"), L("رصيد النقاط", "Points balance"), L("الحالة", "Status")];
  const membersOf = (filter) => Object.values(db.members).filter(filter).sort((a, b) => String(a.name).localeCompare(String(b.name), ar ? "ar" : "en"));
  const registeredNumbers = new Set(db.registrations.map((r) => r.membershipNumber));
  const regRow = (r, withCheckIn) => {
    const m = db.members[r.membershipNumber];
    const status = r.waitlisted ? L("قائمة الانتظار", "Waiting list") : r.checkedIn ? L("حضر", "Checked in") : L("مؤكد", "Confirmed");
    return [
      evName(r.eventId),
      r.dependentName || (m ? m.name : r.membershipNumber),
      r.membershipNumber,
      status,
      dateOnly(r.registeredAt),
      ...(withCheckIn ? [String(r.checkInAt || "").replace("T", " ").slice(0, 16)] : []),
    ];
  };
  const regHead = [L("الفعالية", "Event"), L("الاسم", "Name"), L("رقم العضوية", "Membership no."), L("الحالة", "Status"), L("تاريخ التسجيل", "Registered on")];
  const redRow = (r) => {
    const m = db.members[r.membershipNumber];
    return [m ? m.name : r.membershipNumber, r.membershipNumber, r.tier, r.pointsCost, r.status, dateOnly(r.requestedAt)];
  };
  const redHead = [L("العضو", "Member"), L("رقم العضوية", "Membership no."), L("المستوى", "Tier"), L("النقاط", "Points"), L("الحالة", "Status"), L("تاريخ الطلب", "Requested on")];
  const tournRow = (t) => {
    const ev = eventById.get(t.eventId);
    const fmtLabel = t.format === "groups" ? L("مجموعات ثم إقصاء", "Groups + knockout") : t.format === "casual" ? L("جلسة ترفيهية", "Fun session") : t.format === "swiss" ? L("سويسري", "Swiss") : L("خروج المغلوب", "Knockout");
    const stLabel = t.status === "completed" ? L("مكتملة", "Completed") : L("جارية", "In progress");
    return [ev ? evName(ev.id) : `#${t.eventId}`, ev ? ev.date : "", t.mode === "team" ? L("فرق", "Teams") : L("أفراد", "Individuals"), fmtLabel, stLabel, tournamentEntrants(db, t).length];
  };
  const tournHead = [L("الفعالية", "Event"), L("التاريخ", "Date"), L("النمط", "Mode"), L("الصيغة", "Format"), L("الحالة", "Status"), L("المشاركون", "Participants")];
  const tournaments = (db.tournaments || []).filter((t) => eventById.has(t.eventId)).sort((a, b) => String((eventById.get(b.eventId) || {}).date || "").localeCompare(String((eventById.get(a.eventId) || {}).date || "")));

  switch (kind) {
    case "members": return { title: L("جميع الأعضاء", "All members"), head: memberHead, rows: membersOf(() => true).map((m) => memberRow(m)), goto: "members" };
    case "withAccount": return { title: L("الأعضاء الذين لديهم حساب", "Members with a login"), head: memberHead, rows: membersOf((m) => m.passwordHash).map((m) => memberRow(m)), goto: "members" };
    case "active": return { title: L("الأعضاء النشطون (سجّلوا مرة واحدة على الأقل)", "Active members (registered at least once)"), head: memberHead, rows: membersOf((m) => registeredNumbers.has(m.membershipNumber)).map((m) => memberRow(m)), goto: "members" };
    case "neverRegistered": return { title: L("أعضاء لم يسجّلوا في أي فعالية", "Members who never registered"), head: memberHead, rows: membersOf((m) => !registeredNumbers.has(m.membershipNumber)).map((m) => memberRow(m)), goto: "members" };
    case "events": {
      const rows = db.events.slice().sort((a, b) => String(b.date).localeCompare(String(a.date))).map((ev) => {
        const regs = db.registrations.filter((r) => r.eventId === ev.id);
        const confirmed = regs.filter((r) => !r.waitlisted);
        return [evName(ev.id), ev.date, eventEndDate(ev) < today ? L("منتهية", "Ended") : L("قادمة", "Upcoming"), confirmed.length, regs.length - confirmed.length, confirmed.filter((r) => r.checkedIn).length];
      });
      return { title: L("جميع الفعاليات", "All events"), head: [L("الفعالية", "Event"), L("التاريخ", "Date"), L("الحالة", "Status"), L("المسجلون", "Registered"), L("قائمة الانتظار", "Waiting list"), L("الحضور", "Checked in")], rows, goto: "events" };
    }
    case "registrations": return { title: L("جميع التسجيلات", "All registrations"), head: regHead, rows: db.registrations.slice().sort((a, b) => String(b.registeredAt).localeCompare(String(a.registeredAt))).map((r) => regRow(r, false)), goto: "reports" };
    case "checkedIn": return { title: L("الحاضرون (تم تسجيل دخولهم)", "Checked-in attendees"), head: [...regHead, L("وقت الدخول", "Checked in at")], rows: db.registrations.filter((r) => r.checkedIn).sort((a, b) => String(b.checkInAt || "").localeCompare(String(a.checkInAt || ""))).map((r) => regRow(r, true)), goto: "reports" };
    case "redemptions_pending": return { title: L("طلبات استبدال معلّقة", "Pending redemption requests"), head: redHead, rows: db.redemptions.filter((r) => r.status === "Pending").sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt))).map(redRow), goto: "points" };
    case "redemptions_all": return { title: L("جميع طلبات الاستبدال", "All redemption requests"), head: redHead, rows: db.redemptions.slice().sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt))).map(redRow), goto: "points" };
    case "redemptions_fulfilled": return { title: L("طلبات استبدال تم تسليمها", "Fulfilled redemption requests"), head: redHead, rows: db.redemptions.filter((r) => r.status === "Fulfilled").sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt))).map(redRow), goto: "points" };
    case "points": {
      const earned = new Map();
      for (const r of db.registrations) {
        const pts = registrationPoints(db, r);
        if (!pts) continue;
        earned.set(r.membershipNumber, (earned.get(r.membershipNumber) || 0) + pts);
      }
      const rows = [...earned.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([mn, pts]) => {
          const m = db.members[mn];
          const snap = balanceSnapshot(db, mn);
          return [mn, m ? m.name : mn, pts, snap ? snap.balance : 0];
        });
      return { title: L("النقاط الممنوحة لكل عضو", "Points awarded per member"), head: [L("رقم العضوية", "Membership no."), L("الاسم", "Name"), L("نقاط ممنوحة", "Points awarded"), L("الرصيد الحالي", "Current balance")], rows, goto: "points" };
    }
    case "tournaments": return { title: L("جميع البطولات", "All tournaments"), head: tournHead, rows: tournaments.map(tournRow), goto: "events" };
    case "tournaments_done": return { title: L("البطولات المكتملة", "Completed tournaments"), head: tournHead, rows: tournaments.filter((t) => t.status === "completed").map(tournRow), goto: "events" };
    default: return null;
  }
}
app.get("/api/admin/stat-details", requireStaffRole(["management"]), (req, res) => {
  const kind = String(req.query.kind || "");
  if (!STAT_DETAIL_KINDS.includes(kind)) return res.status(400).json({ error: "Unknown dashboard card" });
  const out = buildStatDetails(req.db, kind, customReportLang(req.query.lang));
  res.set("Cache-Control", "no-store");
  res.json(out);
});

// Excel download for whatever table a dashboard-card window is showing
// (including the rows the staff member filtered down to). The browser sends the
// visible table; formula-looking text is neutralised exactly like the report
// builder's export. Staff roles that can see dashboards only.
app.post("/api/admin/export-table", requireStaffRole(["tournament", "management"]), (req, res) => {
  const body = req.body || {};
  const head = Array.isArray(body.head) ? body.head.slice(0, 60).map((v) => String(v == null ? "" : v).slice(0, 200)) : [];
  const rowsIn = Array.isArray(body.rows) ? body.rows.slice(0, CUSTOM_REPORT_EXPORT_LIMIT) : [];
  if (!head.length) return res.status(400).json({ error: "Nothing to export" });
  const title = cleanReportTitle(body.title);
  const safe = (v) => {
    if (typeof v === "number") return v;
    const t = String(v == null ? "" : v).slice(0, 500);
    return /^[=+\-@]/.test(t) && !/^[+-]?\d[\d\s().+-]*$/.test(t) ? "'" + t : t;
  };
  const rows = rowsIn.filter(Array.isArray).map((r) => head.map((_, i) => safe(r[i])));
  const aoa = [...(title ? [[safe(title)], []] : []), head, ...rows];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = head.map((h, i) => ({ wch: Math.min(40, Math.max(h.length + 2, ...rows.slice(0, 200).map((r) => String(r[i] == null ? "" : r[i]).length + 2))) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, excelSheetName(title, "Details"));
  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const fileBase = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="ahlawy-details.xlsx"; filename*=UTF-8''${encodeURIComponent((fileBase || "ahlawy-details") + ".xlsx")}`);
  res.send(buffer);
});

// Auto-generated per-event report: attendance, registration timing, points
// awarded, and tournament results (if the event had one) - all computed
// live from existing data, nothing stored. Shared by the in-app report view
// and the downloadable .docx below, so both always agree.
function buildEventReport(db, eventId) {
  const event = db.events.find((e) => e.id === eventId);
  if (!event) return null;
  const regs = db.registrations.filter((r) => r.eventId === eventId);
  const confirmed = regs.filter((r) => !r.waitlisted);
  const waitlisted = regs.filter((r) => r.waitlisted);
  const checkedIn = confirmed.filter((r) => r.checkedIn);
  const over = eventEndDate(event) < todayStr();
  const noShow = over ? confirmed.filter((r) => !r.checkedIn) : [];
  const early = confirmed.filter((r) => r.earlyRegistration);

  // Capacity fill timeline: cumulative confirmed registrations by day, in
  // registration order - shows how quickly the event filled up.
  const byDay = new Map();
  confirmed
    .slice()
    .sort((a, b) => a.registeredAt.localeCompare(b.registeredAt))
    .forEach((r) => {
      const day = r.registeredAt.slice(0, 10);
      byDay.set(day, (byDay.get(day) || 0) + 1);
    });
  let cumulative = 0;
  const fillTimeline = [...byDay.keys()].sort().map((day) => {
    cumulative += byDay.get(day);
    return { date: day, cumulativeConfirmed: cumulative };
  });
  const msPerDay = 24 * 60 * 60 * 1000;
  const daysBefore = confirmed
    .map((r) => (new Date(event.date) - new Date(r.registeredAt.slice(0, 10))) / msPerDay)
    .filter((d) => Number.isFinite(d));
  const avgDaysBeforeEvent = daysBefore.length
    ? Math.round((daysBefore.reduce((a, b) => a + b, 0) / daysBefore.length) * 10) / 10
    : null;

  const participationTotal = checkedIn.length * db.rules.participation;
  const earlyBonusTotal = checkedIn.filter((r) => r.earlyRegistration).reduce((sum) => sum + db.rules.earlyBonus, 0);
  const positionBonusTotal = checkedIn.reduce(
    (sum, r) => sum + (r.position ? db.rules.positionBonus[String(r.position)] || 0 : 0),
    0
  );

  const t = findTournament(db, eventId);
  let tournament = null;
  if (t) {
    const serialized = serializeTournament(db, t);
    tournament = {
      mode: t.mode,
      format: t.format,
      status: t.status,
      participantCount: serialized.entrants.length,
      standings: serialized.standings || null,
      winnerLabel: serialized.standings && serialized.standings.length ? serialized.standings[0].label : null,
    };
  }

  return {
    event: {
      id: event.id,
      nameEn: event.nameEn,
      nameAr: event.nameAr,
      date: event.date,
      endDate: event.endDate || null,
      minCapacity: event.minCapacity,
      maxCapacity: event.maxCapacity,
    },
    attendance: {
      registeredTotal: regs.length,
      confirmed: confirmed.length,
      waitlisted: waitlisted.length,
      checkedIn: checkedIn.length,
      noShow: noShow.length,
      eventOver: over,
      checkedInRate: confirmed.length ? Math.round((checkedIn.length / confirmed.length) * 100) : null,
    },
    timing: {
      earlyRegistrationsCount: early.length,
      earlyRegistrationsRate: confirmed.length ? Math.round((early.length / confirmed.length) * 100) : null,
      fillTimeline,
      avgDaysBeforeEvent,
      maxCapacity: event.maxCapacity,
      filledPercent: event.maxCapacity ? Math.round((confirmed.length / event.maxCapacity) * 100) : null,
    },
    points: {
      totalAwarded: participationTotal + earlyBonusTotal + positionBonusTotal,
      participationTotal,
      earlyBonusTotal,
      positionBonusTotal,
    },
    tournament,
  };
}

app.get("/api/admin/management/events/:eventId/report", requireStaffRole(["management"]), (req, res) => {
  const report = buildEventReport(req.db, Number(req.params.eventId));
  if (!report) return res.status(404).json({ error: "Event not found" });
  res.json(report);
});

// ------------------------------------------- downloadable .docx report ----
function reportDocLabels(lang) {
  const ar = lang === "ar";
  const L = (en, arText) => (ar ? arText : en);
  const statusLabel = (status) => {
    const map = {
      "team-setup": L("Setting up teams", "إعداد الفرق"),
      seeding: L("Seeding", "الترتيب التصنيفي"),
      groups: L("Group stage", "دور المجموعات"),
      knockout: L("Knockout", "خروج المغلوب"),
      casual: L("In progress (fun session)", "جارية (جلسة ترفيهية)"),
      completed: L("Completed", "اكتملت"),
    };
    return map[status] || status;
  };
  return { ar, L, statusLabel };
}

async function buildEventReportDocx(report, lang) {
  const { ar, L, statusLabel } = reportDocLabels(lang);
  const name = ar ? report.event.nameAr || report.event.nameEn : report.event.nameEn || report.event.nameAr;
  const alignment = ar ? AlignmentType.RIGHT : AlignmentType.LEFT;

  const heading = (text) =>
    new Paragraph({ text, heading: HeadingLevel.HEADING_2, bidirectional: ar, alignment, spacing: { before: 240, after: 120 } });
  const para = (text) =>
    new Paragraph({ children: [new TextRun({ text, rightToLeft: ar })], bidirectional: ar, alignment, spacing: { after: 80 } });
  const cellPara = (text, bold) =>
    new Paragraph({ children: [new TextRun({ text: String(text), bold: !!bold, rightToLeft: ar })], bidirectional: ar, alignment });
  const statTable = (rows) =>
    new Table({
      width: { size: 9000, type: WidthType.DXA },
      columnWidths: [4500, 4500],
      rows: rows.map(
        ([label, value]) =>
          new TableRow({
            children: [
              new TableCell({
                width: { size: 4500, type: WidthType.DXA },
                shading: { type: ShadingType.CLEAR, fill: "F2F2F2" },
                children: [cellPara(label, true)],
              }),
              new TableCell({ width: { size: 4500, type: WidthType.DXA }, children: [cellPara(value, false)] }),
            ],
          })
      ),
    });

  const children = [
    new Paragraph({ text: L("Event Report", "تقرير الفعالية"), heading: HeadingLevel.HEADING_1, bidirectional: ar, alignment }),
    para(name || ""),
    para(`${L("Date", "التاريخ")}: ${report.event.date}${report.event.endDate ? " - " + report.event.endDate : ""}`),
    heading(L("Attendance Summary", "ملخص الحضور")),
    statTable([
      [L("Registered (total)", "إجمالي التسجيلات"), report.attendance.registeredTotal],
      [L("Confirmed", "مؤكد"), report.attendance.confirmed],
      [L("Waitlisted", "قائمة الانتظار"), report.attendance.waitlisted],
      [L("Checked in", "تم تسجيل الحضور"), report.attendance.checkedIn],
      [
        L("No-shows", "لم يحضروا"),
        report.attendance.eventOver
          ? report.attendance.noShow
          : L("Not yet determined (event hasn't ended)", "لم يتحدد بعد (الفعالية لم تنتهِ)"),
      ],
      [
        L("Check-in rate", "نسبة الحضور"),
        report.attendance.checkedInRate !== null ? report.attendance.checkedInRate + "%" : L("N/A", "غير متاح"),
      ],
    ]),
    heading(L("Timing Details", "تفاصيل التوقيت")),
    statTable([
      [L("Early-registration sign-ups", "التسجيلات المبكرة"), report.timing.earlyRegistrationsCount],
      [
        L("Early-registration rate", "نسبة التسجيل المبكر"),
        report.timing.earlyRegistrationsRate !== null ? report.timing.earlyRegistrationsRate + "%" : L("N/A", "غير متاح"),
      ],
      [
        L("Average days before event", "متوسط عدد الأيام قبل الفعالية"),
        report.timing.avgDaysBeforeEvent !== null ? report.timing.avgDaysBeforeEvent : L("N/A", "غير متاح"),
      ],
      [
        L("Capacity filled", "نسبة امتلاء السعة"),
        report.timing.filledPercent !== null ? report.timing.filledPercent + "%" : L("No capacity limit set", "لا يوجد حد للسعة"),
      ],
    ]),
  ];
  if (report.timing.fillTimeline.length) {
    children.push(
      para(
        L(
          "Capacity fill timeline (cumulative confirmed registrations by day):",
          "مخطط امتلاء السعة (عدد التسجيلات المؤكدة التراكمي حسب اليوم):"
        )
      )
    );
    children.push(statTable(report.timing.fillTimeline.map((r) => [r.date, r.cumulativeConfirmed])));
  }

  children.push(
    heading(L("Points Awarded", "النقاط الممنوحة")),
    statTable([
      [L("Total points awarded", "إجمالي النقاط الممنوحة"), report.points.totalAwarded],
      [L("Participation points", "نقاط المشاركة"), report.points.participationTotal],
      [L("Early-registration bonus", "مكافأة التسجيل المبكر"), report.points.earlyBonusTotal],
      [L("Position bonus", "مكافأة الترتيب"), report.points.positionBonusTotal],
    ])
  );

  children.push(heading(L("Tournament Results", "نتائج البطولة")));
  if (report.tournament) {
    children.push(
      statTable([
        [L("Mode", "النوع"), report.tournament.mode === "team" ? L("Team", "فرق") : L("Individual", "فردي")],
        [
          L("Format", "النظام"),
          report.tournament.format === "groups"
            ? L("Groups", "مجموعات")
            : report.tournament.format === "casual"
            ? L("Fun session (no results tracked)", "جلسة ترفيهية (بدون نتائج)")
            : L("Knockout", "خروج المغلوب"),
        ],
        [L("Status", "الحالة"), statusLabel(report.tournament.status)],
        [L("Participants", "عدد المشاركين"), report.tournament.participantCount],
        [
          L("Winner", "الفائز"),
          report.tournament.format === "casual"
            ? L("N/A (fun session)", "غير متاح (جلسة ترفيهية)")
            : report.tournament.winnerLabel || L("Not decided yet", "لم يتحدد بعد"),
        ],
      ])
    );
    if (report.tournament.standings && report.tournament.standings.length) {
      children.push(para(L("Final standings:", "الترتيب النهائي:")));
      children.push(statTable(report.tournament.standings.map((s) => [L("Rank", "المركز") + " " + s.rank, s.label])));
    }
  } else {
    children.push(para(L("This event did not run a tournament.", "لم تُقم بطولة في هذه الفعالية.")));
  }

  const doc = new Document({
    sections: [{ properties: { page: { size: { width: 12240, height: 15840 } } }, children }],
  });
  return Packer.toBuffer(doc);
}

app.get("/api/admin/management/events/:eventId/report.docx", requireStaffRole(["management"]), async (req, res) => {
  const report = buildEventReport(req.db, Number(req.params.eventId));
  if (!report) return res.status(404).json({ error: "Event not found" });
  const lang = req.query.lang === "ar" ? "ar" : "en";
  const buffer = await buildEventReportDocx(report, lang);
  const safeName = (report.event.nameEn || "event").replace(/[^a-z0-9]+/gi, "-").toLowerCase().replace(/(^-|-$)/g, "").slice(0, 60);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  res.setHeader("Content-Disposition", `attachment; filename="${safeName || "event"}-report.docx"`);
  res.send(buffer);
});


// ---------------------------------------------------- full backup & restore ---
// Admin only. One .zip holds the whole database, every uploaded photo/video and readable CSV tables
// (see backup.js). Restore verifies the file first, saves a safety copy of the current data, then
// swaps the data in with atomic renames. Everything here is synchronous file work on purpose: no
// other request can run halfway through a restore.
const BACKUP_UPLOADS_DIR = path.join(__dirname, "data", "uploads");
const qrFingerprint = () => crypto.createHash("sha256").update("fp:" + QR_SECRET).digest("hex").slice(0, 12);
const pendingRestores = new Map(); // token -> { file, inspected, staffId, expires }
let backupBusy = false;
function purgePendingRestores() {
  const now = Date.now();
  for (const [tok, p] of pendingRestores) if (p.expires < now) { try { fs.unlinkSync(p.file); } catch (e) { /* gone */ } pendingRestores.delete(tok); }
}
const uploadBackupFile = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, os.tmpdir()),
    filename: (req, file, cb) => cb(null, `ahlawy-restore-${crypto.randomBytes(8).toString("hex")}.upload`),
  }),
  limits: { fileSize: 1024 * 1024 * 1024, files: 1 },
});
function dbBackupListing() {
  try {
    return fs.readdirSync(DB_BACKUP_DIR)
      .filter((f) => /^(db-[0-9TZ-]+\.json|pre-restore-[0-9TZ-]+\.zip)$/.test(f))
      .map((f) => { const st = fs.statSync(path.join(DB_BACKUP_DIR, f)); return { name: f, bytes: st.size, at: st.mtime.toISOString(), kind: f.startsWith("pre-restore") ? "pre-restore" : "auto" }; })
      .sort((a, b) => b.at.localeCompare(a.at));
  } catch (e) { return []; }
}
app.get("/api/admin/backup/info", requireStaffRole("admin"), (req, res) => {
  const db = req.db;
  const files = backupLib.walk(BACKUP_UPLOADS_DIR).map((f) => ({ ...f, size: fs.statSync(f.full).size }));
  let freeBytes = null;
  try { const st = fs.statfsSync(path.join(__dirname, "data")); freeBytes = st.bavail * st.bsize; } catch (e) { /* unsupported */ }
  res.set("Cache-Control", "no-store");
  res.json({
    last: (db.settings && db.settings.lastBackup) || null,
    counts: backupLib.countsOf(db),
    uploads: backupLib.uploadsSummary(files),
    dbBytes: fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0,
    snapshots: dbBackupListing(),
    qrFingerprint: qrFingerprint(),
    freeBytes,
  });
});
app.get("/api/admin/backup/download", requireStaffRole("admin"), (req, res) => {
  if (backupBusy) return res.status(409).json({ error: "A backup or restore is already running - try again in a moment" });
  backupBusy = true;
  const stamp = new Date().toLocaleString("sv-SE", { timeZone: "Africa/Cairo" }).slice(0, 16).replace(" ", "_").replace(":", "");
  const out = path.join(os.tmpdir(), `ahlawy-backup-${crypto.randomBytes(6).toString("hex")}.zip`);
  let manifest;
  try {
    manifest = backupLib.buildBackup({ dbPath: DB_PATH, uploadsDir: BACKUP_UPLOADS_DIR, outPath: out, createdBy: req.staff.name || req.staff.username, qrSecretFingerprint: qrFingerprint(), appVersion: "1" });
  } catch (e) {
    backupBusy = false;
    console.error("Backup failed:", e);
    return res.status(500).json({ error: "The backup could not be created: " + e.message });
  }
  const bytes = fs.statSync(out).size;
  const db = readDb();
  db.settings = db.settings || {};
  db.settings.lastBackup = { at: manifest.createdAt, by: req.staff.name || req.staff.username, bytes, files: manifest.files.length, counts: manifest.counts };
  logActivity(db, { actorType: "staff", actorId: req.staff.username, actorName: req.staff.name, action: "backup_download", details: `Full backup downloaded (${manifest.files.length} files, ${Math.round(bytes / 1024)} KB)` });
  writeDb(db);
  res.set("Cache-Control", "no-store");
  res.download(out, `MyAhlawy-backup-${stamp}.zip`, () => { backupBusy = false; try { fs.unlinkSync(out); } catch (e) { /* gone */ } });
});
app.get("/api/admin/backup/snapshot/:name", requireStaffRole("admin"), (req, res) => {
  const name = String(req.params.name);
  if (!/^(db-[0-9TZ-]+\.json|pre-restore-[0-9TZ-]+\.zip)$/.test(name)) return res.status(400).json({ error: "Bad file name" });
  const full = path.join(DB_BACKUP_DIR, name);
  if (!fs.existsSync(full)) return res.status(404).json({ error: "No such file" });
  res.set("Cache-Control", "no-store");
  res.download(full, name);
});
app.post("/api/admin/backup/inspect", requireStaffRole("admin"), uploadBackupFile.single("backup"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a backup file first" });
  purgePendingRestores();
  let inspected;
  try {
    inspected = backupLib.inspectBackup(req.file.path, { knownDbKeys: Object.keys(readDb()), currentQrFingerprint: qrFingerprint() });
  } catch (e) {
    try { fs.unlinkSync(req.file.path); } catch (x) { /* gone */ }
    return res.status(400).json({ error: "The file could not be read: " + e.message });
  }
  const summary = { ok: inspected.ok, kind: inspected.kind, problems: inspected.problems, warnings: inspected.warnings, manifest: inspected.manifest ? { createdAt: inspected.manifest.createdAt, createdBy: inspected.manifest.createdBy, counts: inspected.manifest.counts, uploads: inspected.manifest.uploads, fileCount: (inspected.manifest.files || []).length } : null, current: backupLib.countsOf(readDb()) };
  if (!inspected.ok) {
    try { fs.unlinkSync(req.file.path); } catch (x) { /* gone */ }
    return res.json(summary);
  }
  const token = crypto.randomBytes(16).toString("hex");
  pendingRestores.set(token, { file: req.file.path, inspected, staffId: req.staff.username, expires: Date.now() + 30 * 60 * 1000 });
  res.json({ ...summary, token });
});
app.post("/api/admin/backup/restore", requireStaffRole("admin"), (req, res) => {
  const { token, confirm } = req.body || {};
  purgePendingRestores();
  const pending = pendingRestores.get(String(token || ""));
  if (!pending || pending.staffId !== req.staff.username) return res.status(400).json({ error: "Check the backup file first (the check expires after 30 minutes)" });
  if (String(confirm || "").trim() !== "RESTORE") return res.status(400).json({ error: "Type RESTORE to confirm" });
  if (backupBusy) return res.status(409).json({ error: "A backup or restore is already running - try again in a moment" });
  backupBusy = true;
  const myToken = req.cookies && req.cookies[SESSION_COOKIE];
  const mySession = myToken ? sessions.get(myToken) : null;
  let result;
  try {
    result = backupLib.restoreBackup({
      filePath: pending.file, inspected: pending.inspected,
      dataDir: path.join(__dirname, "data"), dbPath: DB_PATH, uploadsDir: BACKUP_UPLOADS_DIR, backupsDir: DB_BACKUP_DIR,
      ensureDirs: [EVENT_UPLOADS_DIR, HERO_VIDEO_UPLOADS_DIR, BRANDING_UPLOADS_DIR],
      createdBy: req.staff.name || req.staff.username, qrSecretFingerprint: qrFingerprint(), appVersion: "1",
    });
  } catch (e) {
    backupBusy = false;
    console.error("Restore failed (rolled back):", e);
    return res.status(500).json({ error: "The restore failed and the current data was left as it was: " + e.message });
  }
  // The in-memory sign-ins must match the restored data: reload them from it, and keep the admin
  // who is restoring signed in (if the restored data has their account).
  try {
    sessions.clear();
    const restoredDb = readDb();
    const now = Date.now();
    for (const [tok, sess] of Object.entries(restoredDb.sessions || {})) if (sess && sess.expiresAt > now) sessions.set(tok, sess);
    if (myToken && mySession) sessions.set(myToken, mySession);
    restoredDb.settings = restoredDb.settings || {};
    const staffNow = restoredDb.staffAccounts[req.staff.username];
    logActivity(restoredDb, { actorType: "staff", actorId: req.staff.username, actorName: (staffNow || req.staff).name, action: "backup_restore", details: `Platform restored from a ${pending.inspected.kind === "zip" ? "full backup" : "database snapshot"} made ${pending.inspected.manifest && pending.inspected.manifest.createdAt ? pending.inspected.manifest.createdAt : "earlier"}; safety copy ${result.safetyCopy}` });
    writeDb(restoredDb);
    persistSessions();
  } catch (e) { console.error("Post-restore refresh failed:", e); }
  pendingRestores.delete(String(token));
  try { fs.unlinkSync(pending.file); } catch (e) { /* gone */ }
  backupBusy = false;
  res.json({ ok: true, ...result, counts: backupLib.countsOf(readDb()), staffStillExists: !!readDb().staffAccounts[req.staff.username] });
});

// ---- Automatic nightly backup to Cloudflare R2 (or any S3-compatible bucket) -------------------------------
// The keys live ONLY in Railway environment variables (R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY) - never in db.json, never in a backup, never sent to the browser.
const cloudCtx = {
  config: () => cloudBackup.readConfig(),
  dbPath: DB_PATH, uploadsDir: BACKUP_UPLOADS_DIR,
  qrFingerprint,
  isBusy: () => backupBusy,
  setBusy: (v) => { backupBusy = v; },
};
let cloudRunning = false;
async function runAndRecordCloudBackup(trigger, staff) {
  if (cloudRunning) return { ok: false, busy: true, error: "A cloud backup is already running" };
  cloudRunning = true;
  try {
    const result = await cloudBackup.runCloudBackup(cloudCtx, { trigger, by: staff ? (staff.name || staff.username) : "" });
    if (result.busy) return result;
    const db = readDb();
    db.settings = db.settings || {};
    db.settings.autoBackup = cloudBackup.applyResult(db.settings.autoBackup, result);
    logActivity(db, {
      actorType: staff ? "staff" : "system", actorId: staff ? staff.username : "system", actorName: staff ? staff.name : "Automatic backup",
      action: result.ok ? "cloud_backup" : "cloud_backup_failed",
      details: result.ok
        ? `Backup saved to the cloud bucket (${Math.round(result.bytes / 1024)} KB, ${result.prune.pruned} old copies removed, ${result.prune.kept} kept)${trigger === "auto" ? "" : " - started by an admin"}`
        : `Cloud backup failed: ${String(result.error).slice(0, 300)}`,
    });
    writeDb(db);
    if (!result.ok) console.error("Cloud backup failed:", result.error);
    return result;
  } catch (e) {
    console.error("Cloud backup crashed:", e);
    return { ok: false, error: e.message };
  } finally {
    cloudRunning = false;
  }
}
function cloudStatusPayload(db) {
  const cfg = cloudBackup.readConfig();
  return { config: cloudBackup.publicConfig(cfg), status: (db.settings && db.settings.autoBackup) || null, running: cloudRunning };
}
app.get("/api/admin/backup/cloud", requireStaffRole("admin"), (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(cloudStatusPayload(req.db));
});
app.get("/api/admin/backup/cloud/list", requireStaffRole("admin"), async (req, res) => {
  const cfg = cloudBackup.readConfig();
  res.set("Cache-Control", "no-store");
  if (!cfg.configured) return res.json({ ok: false, error: "Not set up yet", items: [] });
  try { res.json({ ok: true, items: await cloudBackup.listRemote(cfg) }); }
  catch (e) { res.json({ ok: false, error: cloudBackup.friendlyError(e), items: [] }); }
});
app.post("/api/admin/backup/cloud/test", requireStaffRole("admin"), async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await cloudBackup.testConnection(cloudBackup.readConfig()));
});
app.post("/api/admin/backup/cloud/run", requireStaffRole("admin"), async (req, res) => {
  res.set("Cache-Control", "no-store");
  const cfg = cloudBackup.readConfig();
  if (!cfg.configured) return res.status(400).json({ error: "Cloud backup is not set up yet - add the R2 settings in Railway first" });
  const result = await runAndRecordCloudBackup("manual", req.staff);
  if (result.busy) return res.status(409).json({ error: result.error });
  const { counts, ...rest } = result;
  res.json({ ...rest, status: cloudStatusPayload(readDb()).status });
});
app.get("/api/admin/backup/cloud/download/:name", requireStaffRole("admin"), async (req, res) => {
  const name = String(req.params.name);
  if (!cloudBackup.NAME_RE.test(name)) return res.status(400).json({ error: "Bad file name" });
  const cfg = cloudBackup.readConfig();
  if (!cfg.configured) return res.status(400).json({ error: "Cloud backup is not set up yet" });
  try {
    const { body, size } = await cloudBackup.clientFor(cfg).stream(cfg.prefix + name);
    res.set({ "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" });
    if (size) res.set("Content-Length", String(size));
    body.on("error", () => res.destroy());
    body.pipe(res);
  } catch (e) {
    res.status(e.status === 404 ? 404 : 502).json({ error: cloudBackup.friendlyError(e) });
  }
});
// Checks every minute whether tonight's backup is due (after BACKUP_HOUR, Cairo time, none saved today).
function startCloudBackupScheduler() {
  const tick = () => {
    try {
      const cfg = cloudBackup.readConfig();
      const db = readDb();
      if (cloudRunning || backupBusy) return;
      if (!cloudBackup.isDue(db.settings && db.settings.autoBackup, cfg)) return;
      runAndRecordCloudBackup("auto", null).catch((e) => console.error("Cloud backup tick failed:", e.message));
    } catch (e) { console.error("Cloud backup scheduler error:", e.message); }
  };
  const timer = setInterval(tick, 60 * 1000);
  if (timer.unref) timer.unref();
  setTimeout(tick, 20 * 1000).unref();
  const cfg = cloudBackup.readConfig();
  console.log(cfg.configured ? `Nightly cloud backup is ON (after ${String(cfg.hour).padStart(2, "0")}:00 Cairo time, keeping ${cfg.keep}).` : "Nightly cloud backup is OFF (R2 settings not added yet).");
}

// Turns multer upload errors (file too big, wrong type, etc.) into a JSON
// error response instead of an HTML stack trace. Must have 4 args to be
// recognized by Express as an error-handling middleware.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const messages = {
      LIMIT_FILE_SIZE: "File is too large.",
      LIMIT_FILE_COUNT: "Too many files at once.",
      LIMIT_UNEXPECTED_FILE: "Unexpected file field.",
    };
    return res.status(400).json({ error: messages[err.code] || err.message });
  }
  if (err && (/only image files/i.test(err.message || "") || /\.xlsx file/i.test(err.message || "") || /only video files/i.test(err.message || ""))) {
    return res.status(400).json({ error: err.message });
  }
  next(err);
});

bootstrapAdmin();
SECURITY_CFG = normalizeSecurity(readDb().security);
try { const bootDb = readDb(); if (assignMissingIds(bootDb)) { writeDb(bootDb); console.log("Assigned member IDs and event numbers to existing records."); } } catch (e) { console.error("ID backfill failed:", e.message); }
app.listen(PORT, () => {
  console.log(`MyAhlawy points system running at http://localhost:${PORT}`);
  scheduleAlerts();
  startMemberNotifyJobs();
  startCloudBackupScheduler();
});
