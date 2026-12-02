#!/usr/bin/env node
"use strict";

/**
 * Presetbook — serveur minimal, sans dépendance.
 * Copyright (C) 2026 fuzzinvaders
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Statique      : public/
 * Session       : GET /api/session, POST /api/register, /api/login, /api/logout, /api/password
 * Comptes       : GET /api/users, POST /api/account/delete — réservés ou restreints à l'admin
 * Invitations   : GET/POST /api/invites, POST /api/invites/revoke — réservés à l'admin
 * Presets       : GET/PUT /api/presets — propres à l'utilisateur connecté
 * Versions      : GET /api/presets/versions, POST /api/presets/restore
 * Partage       : GET/POST /api/shared, POST /api/shared/delete — l'étagère commune
 * Liens publics : GET/POST /api/links, POST /api/links/delete — ceux du compte connecté ;
 *                 GET /api/public?t=… — une fiche, sans compte, pour qui a le lien
 * Santé         : GET /healthz — jamais protégé
 *
 * Demandes      : POST /api/requests — public, GET et /delete réservés à l'admin
 *
 * Environnement : PORT, HOST, DATA_DIR, BASIC_AUTH, ALLOW_REGISTER, SESSION_DAYS, SECURE_COOKIES,
 *                 DEMO_LOGIN, ALLOW_REQUESTS
 *
 * Les mots de passe ne sont jamais stockés : seule une dérivation scrypt l'est,
 * avec un sel propre à chaque compte. Les jetons de session ne sont pas stockés
 * non plus, seulement leur empreinte SHA-256.
 */

const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const INVITES_FILE = path.join(DATA_DIR, "invites.json");
const REQUESTS_FILE = path.join(DATA_DIR, "requests.json");
const SHARED_FILE = path.join(DATA_DIR, "shared.json");
const LINKS_FILE = path.join(DATA_DIR, "links.json");
const PRESETS_DIR = path.join(DATA_DIR, "presets");
const LEGACY_PRESETS = path.join(DATA_DIR, "presets.json");

const BASIC_AUTH = process.env.BASIC_AUTH || "";
/**
 * Un interrupteur d'environnement, lu sans se laisser prendre aux blancs.
 *
 * La comparaison était stricte : un .env enregistré avec des fins de ligne
 * Windows donne « 1\r », et « 1\r » ne vaut pas « 1 ». Le réglage restait donc
 * sans effet, sans un mot — on croit avoir ouvert une porte qui ne bouge pas.
 * Une valeur présente mais incomprise est désormais signalée au démarrage :
 * mieux vaut une ligne dans le journal qu'une demi-heure à chercher.
 */
const drapeauxDouteux = [];
function drapeau(nom) {
  const brut = process.env[nom];
  if (brut === undefined || brut === null) return false;
  const propre = String(brut).trim();
  if (propre === "") return false;
  if (/^(1|true|oui|yes|on)$/i.test(propre)) return true;
  if (!/^(0|false|non|no|off)$/i.test(propre)) drapeauxDouteux.push(`${nom}="${brut}"`);
  return false;
}

const ALLOW_REGISTER = drapeau("ALLOW_REGISTER");

/* Le formulaire public de demande de compte. Fermé par défaut : une instance
   privée n'a aucune raison d'exposer un point d'écriture non authentifié, et
   celui qui l'ouvre doit le vouloir. */
const ALLOW_REQUESTS = drapeau("ALLOW_REQUESTS");
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 30);
const SECURE_COOKIES = drapeau("SECURE_COOKIES");

/* Compte de démonstration, « identifiant:motdepasse », vide pour le désactiver.
   Ses identifiants sont publics par construction, donc il est tenu à l'écart :
   il ne peut pas créer de compte, et ses fiches repartent de zéro à chaque
   démarrage. Il ne compte dans aucune règle de comptes non plus — sans quoi sa
   simple existence ferait croire au serveur qu'il a déjà un propriétaire. */
const DEMO_LOGIN = process.env.DEMO_LOGIN || "";
const DEMO_NAME = DEMO_LOGIN.split(":")[0] || "";
const DEMO_PASSWORD = DEMO_LOGIN.slice(DEMO_NAME.length + 1);
const DEMO_MAX_GRANTS = 20;

const MAX_BODY = 4 * 1024 * 1024;
const MAX_PRESETS = 5000;
const MAX_GEAR = 500;
const COOKIE = "pb_session";
const SESSION_MS = SESSION_DAYS * 86400000;
const PW_MIN = 10;
const PW_MAX = 200;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,39}$/u;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const LOGIN_MAX_FAILS = 10;
const INVITE_DAYS = 7;
const INVITE_MAX = 50;

/* Une file de demandes qui déborde ne se lit plus : passé ce nombre, le
   formulaire refuse poliment plutôt que d'enfler sans fin. */
const REQUEST_MAX = 50;
const REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;
const REQUEST_MAX_PER_IP = 3;
/* Une adresse est une donnée personnelle qui ne nous appartient pas : elle ne
   sert qu'à envoyer l'invitation, et part avec la demande une fois traitée. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EMAIL_MAX = 120;
const NOTE_MAX = 300;
const SHARED_MAX = 500;         /* l'étagère entière */
const SHARED_MAX_BY_USER = 50;  /* et par personne, pour qu'aucune ne la remplisse */
const LINKS_MAX = 1000;         /* liens publics, toute l'instance */
const LINKS_MAX_BY_USER = 100;  /* et par compte */
const LINK_MAX_BYTES = 512 * 1024; /* une fiche, façades comprises : une chaîne Reaper tient large */
const TRASH_MAX = 50;           /* fiches supprimées gardées de côté */
const SNAP_KEEP = 7;            /* jours d'instantanés conservés */
/* La démo ne se remet à zéro à l'entrée que si personne n'y a touché depuis ce
   délai : sinon un nouveau venu effacerait l'écran de celui qui explore. */
const DEMO_IDLE_MS = 30 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/* Empreinte de la page servie : permet de vérifier d un coup d oeil quelle
   version tourne, sans avoir a fouiller le conteneur. */
const APP_FILE = path.join(PUBLIC_DIR, "index.html");
let appFingerprint = { sha: "?", bytes: 0, mtime: null };
try {
  const buf = fs.readFileSync(APP_FILE);
  appFingerprint = {
    sha: crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12),
    bytes: buf.length,
    mtime: fs.statSync(APP_FILE).mtime.toISOString(),
  };
} catch {
  /* la page manque : /healthz le dira */
}

const EMPTY_STATE = { v: 1, custom: [], overrides: {}, gear: {}, hidden: [], trash: [], sets: [], updated: null };

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

/* ------------------------------------------------------------- compression */

/* Seuls les formats qui y gagnent. Un PNG ou un woff2 sont déjà compressés :
   les repasser en gzip coûte du temps pour grossir de quelques octets. */
const COMPRESSIBLE = /^(text\/|application\/(json|manifest\+json|javascript)|image\/svg)/;
const GZIP_MIN = 1400;          /* en dessous, l'en-tête coûte plus que le gain */
const GZIP_MAX_CACHE = 24;

/* Les fichiers statiques sont servis en boucle : on garde leur version
   compressée, indexée par leur ETag, pour ne pas refaire le travail à chaque
   requête — un Raspberry Pi n'a pas de souffle à perdre là-dessus. */
const gzipCache = new Map();

function acceptsGzip(req) {
  return /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
}

function gzip(buf) {
  return new Promise((resolve, reject) =>
    zlib.gzip(buf, { level: zlib.constants.Z_DEFAULT_COMPRESSION }, (err, out) =>
      err ? reject(err) : resolve(out)
    )
  );
}

/** La version compressée d'un fichier, mémorisée tant que son ETag ne change pas. */
async function gzipCached(cle, buf) {
  const hit = gzipCache.get(cle);
  if (hit) return hit;
  const out = await gzip(buf);
  if (gzipCache.size >= GZIP_MAX_CACHE) gzipCache.delete(gzipCache.keys().next().value);
  gzipCache.set(cle, out);
  return out;
}

/* ---------------------------------------------------------------- réponses */

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(code, { "Content-Length": buf.length, "X-Content-Type-Options": "nosniff", ...headers });
  res.end(buf);
}

/**
 * Comme send(), mais en gzip si le client l'accepte et si le type y gagne.
 *
 * « Vary: Accept-Encoding » n'est pas décoratif : sans lui, un intermédiaire
 * peut servir la réponse compressée à un client qui ne sait pas la lire.
 */
async function sendMaybeGzip(req, res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  const type = String(headers["Content-Type"] || "");
  if (!COMPRESSIBLE.test(type) || buf.length < GZIP_MIN || !acceptsGzip(req)) {
    return send(res, code, buf, { ...headers, Vary: "Accept-Encoding" });
  }
  let out;
  try { out = await gzip(buf); }
  catch { return send(res, code, buf, { ...headers, Vary: "Accept-Encoding" }); }
  return send(res, code, out, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
}

function sendJson(res, code, obj, headers = {}) {
  send(res, code, JSON.stringify(obj), {
    "Content-Type": MIME[".json"],
    "Cache-Control": "no-store",
    ...headers,
  });
}

/** Une bibliothèque de presets pèse vite : elle voyage compressée. */
function sendJsonGz(req, res, code, obj, headers = {}) {
  return sendMaybeGzip(req, res, code, JSON.stringify(obj), {
    "Content-Type": MIME[".json"],
    "Cache-Control": "no-store",
    ...headers,
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { tooLarge: true }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError("objet attendu");
  return parsed;
}

/* -------------------------------------------------------- lecture/écriture */

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    if (err instanceof SyntaxError) {
      const bak = file.replace(/\.json$/, ".bak.json");
      console.error(`[presetbook] ${file} illisible, reprise de ${bak}`);
      try {
        return JSON.parse(await fsp.readFile(bak, "utf8"));
      } catch {
        return fallback;
      }
    }
    throw err;
  }
}

/**
 * Écriture atomique, avec une génération de secours.
 *
 * Le fichier en place est copié en .bak.json avant d'être remplacé — sauf s'il
 * est illisible. C'est le point délicat : recopier un fichier corrompu
 * par-dessus la sauvegarde détruirait la dernière copie valable, et en silence.
 * Un fichier illisible est donc mis de côté, la sauvegarde reste intacte, et le
 * journal le dit assez fort pour qu'on aille voir.
 */
async function writeJsonFile(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const bak = file.replace(/\.json$/, ".bak.json");

  let enPlace = null;
  try {
    enPlace = await fsp.readFile(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  if (enPlace !== null) {
    let lisible = true;
    try { JSON.parse(enPlace); } catch { lisible = false; }
    if (lisible) {
      await fsp.copyFile(file, bak);
    } else {
      const aPart = file.replace(/\.json$/, `.corrompu-${Date.now()}.json`);
      await fsp.rename(file, aPart).catch(() => {});
      console.error(
        `[presetbook] ${file} était illisible : mis de côté dans ${aPart}. ` +
        `La sauvegarde ${bak} n'a pas été touchée. Ce qui avait été écrit à la ` +
        `main dans ce fichier est perdu — aller voir avant de recommencer.`
      );
    }
  }

  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 1), "utf8");
  await fsp.rename(tmp, file);
}

/* --------------------------------------------------------------- comptes */

function scrypt(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

async function readUsers() {
  const db = await readJsonFile(USERS_FILE, { v: 1, users: [] });
  return Array.isArray(db.users) ? db : { v: 1, users: [] };
}

/** Le compte de démonstration, reconnu par son nom. */
function isDemo(user) {
  return !!DEMO_NAME && !!user && String(user.name).toLowerCase() === DEMO_NAME.toLowerCase();
}

/** Les vrais comptes : ceux qui décident si le serveur a un propriétaire. */
function realUsers(db) {
  return db.users.filter((u) => !isDemo(u));
}

/**
 * L'administrateur est le premier compte créé sur l'instance, et le drapeau est
 * écrit dans le fichier plutôt que déduit à chaque lecture : déduire de l'ordre
 * du tableau rendrait le droit dépendant d'un détail de stockage, et une
 * suppression pourrait le déplacer sans qu'on l'ait voulu.
 */
function isAdmin(user) {
  return !!user && user.admin === true;
}

/**
 * Le premier des vrais comptes.
 *
 * L'ordre du tableau fait foi : les comptes y sont ajoutés à leur création,
 * donc il porte exactement l'information cherchée. Trier sur la date paraissait
 * plus robuste, mais un compte sans champ « created » passait alors devant tous
 * les autres — une chaîne vide précède n'importe quelle date. C'est le genre de
 * détail qui donne le rôle au mauvais compte sans rien signaler.
 */
function premierCompte(db) {
  const vrais = realUsers(db);
  return vrais.length ? vrais[0] : null;
}

/**
 * Les instances existantes n'ont pas de drapeau : on le pose une fois, sur le
 * plus ancien compte. Sans cette reprise, une mise à jour laisserait un serveur
 * déjà peuplé sans aucun administrateur — donc sans personne pour ouvrir un
 * compte.
 */
async function ensureAdmin() {
  const db = await readUsers();
  if (!db.users.length) return null;
  const dejaLa = db.users.find((u) => u.admin === true && !isDemo(u));
  if (dejaLa) return dejaLa;
  const premier = premierCompte(db);
  if (!premier) return null;
  premier.admin = true;
  await writeJsonFile(USERS_FILE, db);
  console.log(`[presetbook] administrateur : « ${premier.name} » (premier compte créé)`);
  return premier;
}

function findUser(db, name) {
  const wanted = String(name).trim().toLowerCase();
  return db.users.find((u) => u.name.toLowerCase() === wanted) || null;
}

async function createUser(db, name, password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  const user = {
    id: crypto.randomUUID(),
    name: String(name).trim(),
    kdf: "scrypt",
    params: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen },
    salt: salt.toString("hex"),
    hash: key.toString("hex"),
    created: new Date().toISOString(),
  };
  db.users.push(user);
  await writeJsonFile(USERS_FILE, db);
  return user;
}

/**
 * Changer son propre mot de passe, et seulement le sien.
 *
 * Personne ne peut changer celui d'un autre, même en étant connecté : ce
 * serveur n'a pas d'administrateur, et n'importe quel utilisateur pouvant
 * ouvrir un compte, ce droit-là reviendrait à pouvoir prendre le compte de
 * n'importe qui. Un mot de passe oublié se répare depuis la machine, avec
 * « npm run motdepasse ».
 */
async function handlePassword(req, res) {
  if (throttled(req)) {
    return sendJson(res, 429, { error: "Trop de tentatives. Réessaie dans un quart d'heure." });
  }
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });
  if (isDemo(user)) {
    /* Ses identifiants sont publics et affichés : les changer fermerait la
       porte à tout le monde jusqu'au prochain redémarrage. */
    return sendJson(res, 403, { error: "Le compte de démonstration garde son mot de passe." });
  }

  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  const actuel = String(body.current || "");
  const neuf = String(body.password || "");

  if (!(await passwordMatches(user, actuel))) {
    noteFailure(req);
    console.warn(`[presetbook] mot de passe actuel refusé pour « ${user.name} »`);
    return sendJson(res, 401, { error: "Mot de passe actuel incorrect." });
  }
  if (neuf.length < PW_MIN || neuf.length > PW_MAX) {
    return sendJson(res, 422, { error: `Mot de passe : au moins ${PW_MIN} caractères.` });
  }
  if (neuf === actuel) {
    return sendJson(res, 422, { error: "Le nouveau mot de passe est identique à l'ancien." });
  }

  const db = await readUsers();
  const cible = db.users.find((u) => u.id === user.id);
  if (!cible) return sendJson(res, 401, { error: "Connexion requise." });
  await setPassword(db, cible, neuf);
  fails.delete(clientIp(req));

  /* Les autres sessions tombent : un mot de passe qu'on change est souvent un
     mot de passe qu'on ne veut plus voir servir ailleurs. Celle-ci survit. */
  const fermees = dropSessions(user.id, tokenHash(cookieValue(req, COOKIE) || ""));
  console.log(`[presetbook] mot de passe changé : ${user.name}` +
              (fermees ? ` (${fermees} autre(s) session(s) fermée(s))` : ""));
  return sendJson(res, 200, { ok: true, closed: fermees });
}

/** Remplace la dérivation d'un compte. Le sel est refait : deux mots de passe
    successifs ne doivent pas partager le leur. */
async function setPassword(db, user, password) {
  const salt = crypto.randomBytes(16);
  user.salt = salt.toString("hex");
  user.hash = (await scrypt(password, salt)).toString("hex");
  user.params = { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen };
  user.passwordChanged = new Date().toISOString();
  await writeJsonFile(USERS_FILE, db);
}

/** Ferme toutes les sessions d'un compte, sauf éventuellement celle en cours. */
function dropSessions(userId, sauf) {
  let n = 0;
  for (const [h, s] of sessions) {
    if (s.userId === userId && h !== sauf) { sessions.delete(h); n++; }
  }
  if (n) flushSessions();
  return n;
}

async function passwordMatches(user, password) {
  const p = user.params || SCRYPT;
  const key = await new Promise((resolve, reject) => {
    crypto.scrypt(password, Buffer.from(user.salt, "hex"), p.keylen || 64, { N: p.N, r: p.r, p: p.p }, (err, k) =>
      err ? reject(err) : resolve(k)
    );
  });
  const stored = Buffer.from(user.hash, "hex");
  return key.length === stored.length && crypto.timingSafeEqual(key, stored);
}

/* -------------------------------------------------------------- sessions */

const sessions = new Map(); // sha256(token) -> {userId, created, seen}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function loadSessions() {
  const db = await readJsonFile(SESSIONS_FILE, {});
  const now = Date.now();
  for (const [h, s] of Object.entries(db)) {
    if (s && typeof s.userId === "string" && now - (s.created || 0) < SESSION_MS) sessions.set(h, s);
  }
}

let sessionSaveTimer = null;
function saveSessionsSoon() {
  if (sessionSaveTimer) return;
  sessionSaveTimer = setTimeout(() => {
    sessionSaveTimer = null;
    flushSessions();
  }, 1000);
  /* Le minuteur ne retient pas le processus : c'est voulu, mais cela veut dire
     qu'une écriture en attente se perd si le serveur s'arrête avant l'échéance.
     L'arrêt appelle donc flushSessions() — sans quoi un redémarrage déconnecte
     ceux qui venaient de se connecter. */
  sessionSaveTimer.unref();
}

function flushSessions() {
  if (sessionSaveTimer) {
    clearTimeout(sessionSaveTimer);
    sessionSaveTimer = null;
  }
  return writeJsonFile(SESSIONS_FILE, Object.fromEntries(sessions)).catch((err) =>
    console.error("[presetbook] sessions non enregistrées", err.message)
  );
}

function newSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  sessions.set(tokenHash(token), { userId, created: Date.now(), seen: Date.now() });
  saveSessionsSoon();
  return token;
}

function cookieValue(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

function sessionCookie(token, req) {
  const secure = SECURE_COOKIES || (req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  const bits = [
    `${COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    token ? `Max-Age=${Math.floor(SESSION_MS / 1000)}` : "Max-Age=0",
  ];
  if (secure) bits.push("Secure");
  return bits.join("; ");
}

async function currentUser(req) {
  const token = cookieValue(req, COOKIE);
  if (!token) return null;
  const h = tokenHash(token);
  const s = sessions.get(h);
  if (!s) return null;
  if (Date.now() - s.created > SESSION_MS) {
    sessions.delete(h);
    saveSessionsSoon();
    return null;
  }
  const db = await readUsers();
  const user = db.users.find((u) => u.id === s.userId);
  if (!user) {
    sessions.delete(h);
    saveSessionsSoon();
    return null;
  }
  s.seen = Date.now();
  return user;
}

/* --------------------------------------------- limitation des tentatives */

const fails = new Map(); // ip -> {n, first}

function clientIp(req) {
  const fwd = (req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "?";
}

function throttled(req) {
  const rec = fails.get(clientIp(req));
  if (!rec) return false;
  if (Date.now() - rec.first > LOGIN_WINDOW_MS) {
    fails.delete(clientIp(req));
    return false;
  }
  return rec.n >= LOGIN_MAX_FAILS;
}

function noteFailure(req) {
  const ip = clientIp(req);
  const rec = fails.get(ip);
  if (!rec || Date.now() - rec.first > LOGIN_WINDOW_MS) fails.set(ip, { n: 1, first: Date.now() });
  else rec.n += 1;
}

/* Les demandes de compte ont leur propre compteur, sur une fenêtre bien plus
   large : un compte se demande une fois, pas dix. Compter avec les échecs de
   connexion aurait fait qu'un formulaire rempli trois fois ferme la porte à
   celui qui essaie ensuite de se connecter. */
const demandes = new Map(); // ip -> {n, first}

function requestThrottled(req) {
  const rec = demandes.get(clientIp(req));
  if (!rec) return false;
  if (Date.now() - rec.first > REQUEST_WINDOW_MS) { demandes.delete(clientIp(req)); return false; }
  return rec.n >= REQUEST_MAX_PER_IP;
}

function noteRequest(req) {
  const ip = clientIp(req);
  const rec = demandes.get(ip);
  if (!rec || Date.now() - rec.first > REQUEST_WINDOW_MS) demandes.set(ip, { n: 1, first: Date.now() });
  else rec.n += 1;
}

/* --------------------------------------------------------------- partage */

/**
 * L'étagère commune : des fiches qu'un compte publie pour les autres.
 *
 * Ce qui est publié est une **copie figée**, pas un lien vers la fiche : ce que
 * les autres voient ne change pas dans leur dos quand l'auteur retouche la
 * sienne. Republier remplace la copie, la retirer la fait disparaître.
 *
 * L'enveloppe est celle de l'export d'une fiche — elle emporte donc déjà les
 * façades personnelles dont la fiche dépend, sans quoi elle serait illisible
 * chez qui la reprend.
 */
async function readShared() {
  const db = await readJsonFile(SHARED_FILE, { v: 1, items: [] });
  return Array.isArray(db.items) ? db : { v: 1, items: [] };
}

function sharedSummary(it) {
  return {
    id: it.id, by: it.by, at: it.at,
    name: it.preset && it.preset.name, kind: it.preset && it.preset.kind,
    preset: it.preset, gear: it.gear || {},
  };
}

async function handleShared(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });

  if (req.method === "GET") {
    const db = await readShared();
    return await sendJsonGz(req, res, 200, { items: db.items.map(sharedSummary) });
  }

  /* Le compte de démonstration est ouvert à tous : le laisser publier
     reviendrait à laisser tout Internet écrire sur l'étagère. */
  if (isDemo(user)) {
    return sendJson(res, 403, { error: "Le compte de démonstration ne publie pas." });
  }

  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  const preset = body.preset;
  if (!preset || typeof preset !== "object" || !preset.id || !preset.kind || !preset.name) {
    return sendJson(res, 422, { error: "Cette fiche est incomplète." });
  }

  const db = await readShared();
  const aMoi = db.items.filter((i) => i.by === user.name);
  const dejaLa = db.items.find((i) => i.by === user.name && i.preset && i.preset.id === preset.id);

  if (!dejaLa && aMoi.length >= SHARED_MAX_BY_USER) {
    return sendJson(res, 429, { error: "Tu as déjà publié beaucoup de fiches." });
  }
  if (!dejaLa && db.items.length >= SHARED_MAX) {
    return sendJson(res, 429, { error: "L'étagère partagée est pleine." });
  }

  const item = {
    id: dejaLa ? dejaLa.id : crypto.randomUUID(),
    by: user.name,
    at: new Date().toISOString(),
    preset: preset,
    gear: body.gear && typeof body.gear === "object" ? body.gear : {},
  };
  if (dejaLa) db.items[db.items.indexOf(dejaLa)] = item;
  else db.items.push(item);
  await writeJsonFile(SHARED_FILE, db);
  console.log(`[presetbook] ${dejaLa ? "republiée" : "publiée"} par ${user.name} : ${preset.name}`);
  return sendJson(res, dejaLa ? 200 : 201, { id: item.id, replaced: !!dejaLa });
}

/** Retirer de l'étagère : la sienne, ou n'importe laquelle si l'on modère. */
async function handleUnshare(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });
  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  const db = await readShared();
  const it = db.items.find((i) => i.id === String(body.id || ""));
  if (!it) return sendJson(res, 404, { error: "Fiche introuvable sur l'étagère." });
  if (it.by !== user.name && !isAdmin(user)) {
    return sendJson(res, 403, { error: "Seul l'auteur ou l'administrateur peut retirer une fiche." });
  }
  db.items = db.items.filter((i) => i !== it);
  await writeJsonFile(SHARED_FILE, db);
  console.log(`[presetbook] retirée de l'étagère par ${user.name} : ${it.preset && it.preset.name}`);
  return sendJson(res, 200, { ok: true });
}

/* --------------------------------------------------------- liens publics */

/**
 * Un lien public montre une fiche à qui l'a, sans compte.
 *
 * Comme sur l'étagère, c'est une **copie figée** : retoucher sa fiche ne
 * change pas ce que le lien montre tant qu'on ne le met pas à jour. Une fiche
 * n'a qu'un lien par compte ; le mettre à jour garde la même adresse, le
 * retirer la rend muette pour de bon.
 *
 * Le jeton fait 128 bits tirés au hasard : l'adresse ne se devine pas, elle
 * se transmet. La réponse publique ne dit rien de l'auteur — ni nom ni
 * identifiant — et demande à ne pas être indexée.
 */
async function readLinks() {
  const db = await readJsonFile(LINKS_FILE, { v: 1, items: [] });
  return Array.isArray(db.items) ? db : { v: 1, items: [] };
}

function linkSummary(it) {
  return { token: it.token, presetId: it.presetId, at: it.at,
           name: it.preset && it.preset.name, kind: it.preset && it.preset.kind };
}

async function handleLinks(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });

  if (req.method === "GET") {
    const db = await readLinks();
    return sendJson(res, 200, { items: db.items.filter((i) => i.by === user.id).map(linkSummary) });
  }

  /* Ses identifiants sont publics : la démonstration servirait à héberger
     n'importe quoi derrière une adresse de ce serveur. */
  if (isDemo(user)) {
    return sendJson(res, 403, { error: "Le compte de démonstration ne crée pas de lien public." });
  }

  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  const preset = body.preset;
  if (!preset || typeof preset !== "object" || Array.isArray(preset) ||
      !preset.id || !preset.kind || !preset.name) {
    return sendJson(res, 422, { error: "Cette fiche est incomplète." });
  }
  const gear = body.gear && typeof body.gear === "object" && !Array.isArray(body.gear) ? body.gear : {};
  if (Buffer.byteLength(JSON.stringify({ preset, gear })) > LINK_MAX_BYTES) {
    return sendJson(res, 413, { error: "Cette fiche est trop volumineuse pour un lien public." });
  }

  const db = await readLinks();
  const presetId = String(preset.id);
  const dejaLa = db.items.find((i) => i.by === user.id && i.presetId === presetId);
  if (!dejaLa && db.items.filter((i) => i.by === user.id).length >= LINKS_MAX_BY_USER) {
    return sendJson(res, 429, { error: "Tu as déjà beaucoup de liens publics : retires-en un." });
  }
  if (!dejaLa && db.items.length >= LINKS_MAX) {
    return sendJson(res, 429, { error: "Ce serveur a atteint son nombre de liens publics." });
  }

  const item = {
    token: dejaLa ? dejaLa.token : crypto.randomBytes(16).toString("base64url"),
    by: user.id, presetId, at: new Date().toISOString(), preset, gear,
  };
  if (dejaLa) db.items[db.items.indexOf(dejaLa)] = item;
  else db.items.push(item);
  await writeJsonFile(LINKS_FILE, db);
  console.log(`[presetbook] lien public ${dejaLa ? "mis à jour" : "créé"} par ${user.name} : ${preset.name}`);
  return sendJson(res, dejaLa ? 200 : 201, { ...linkSummary(item), replaced: !!dejaLa });
}

/** Retirer un lien : le sien, ou n'importe lequel si l'on administre. */
async function handleUnlink(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });
  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  const db = await readLinks();
  const it = db.items.find((i) => i.token === String(body.token || ""));
  if (!it) return sendJson(res, 404, { error: "Ce lien n'existe plus." });
  if (it.by !== user.id && !isAdmin(user)) {
    return sendJson(res, 403, { error: "Seul l'auteur ou l'administrateur peut retirer ce lien." });
  }
  db.items = db.items.filter((i) => i !== it);
  await writeJsonFile(LINKS_FILE, db);
  console.log(`[presetbook] lien public retiré par ${user.name} : ${it.preset && it.preset.name}`);
  return sendJson(res, 200, { ok: true });
}

/** La lecture publique : la fiche et ses façades, rien sur qui l'a publiée. */
async function handlePublic(req, res, url) {
  const token = String(url.searchParams.get("t") || "");
  const entetes = { "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-store" };
  const db = /^[A-Za-z0-9_-]{16,64}$/.test(token) ? await readLinks() : { items: [] };
  const it = db.items.find((i) => i.token === token);
  if (!it) return sendJson(res, 404, { error: "Ce lien ne mène à aucune fiche." }, entetes);
  return await sendJsonGz(req, res, 200, { v: 1, presetbook: "preset", at: it.at,
                                           preset: it.preset, gear: it.gear || {} }, entetes);
}

/* ------------------------------------------------------------ invitations */

/**
 * Une invitation est un jeton à usage unique qui autorise à ouvrir un compte.
 *
 * Elle remplace la transmission d'un mot de passe : la personne invitée choisit
 * elle-même son identifiant et son mot de passe, et rien de secret ne circule
 * par messagerie. Comme pour les sessions, seule l'empreinte du jeton est
 * enregistrée — le lien complet n'existe qu'une fois, à la création.
 */
async function readInvites() {
  const db = await readJsonFile(INVITES_FILE, { v: 1, invites: [] });
  return Array.isArray(db.invites) ? db : { v: 1, invites: [] };
}

function inviteExpired(inv) {
  return !inv.expires || Date.parse(inv.expires) < Date.now();
}

/** Retire les jetons périmés ou déjà servis : le fichier ne grossit pas sans fin. */
function pruneInvites(db) {
  const avant = db.invites.length;
  db.invites = db.invites.filter((i) => !i.used && !inviteExpired(i));
  return avant !== db.invites.length;
}

async function createInvite(user) {
  const db = await readInvites();
  pruneInvites(db);
  if (db.invites.length >= INVITE_MAX) {
    throw Object.assign(new Error("Trop d'invitations en attente."), { code: 429 });
  }
  const token = crypto.randomBytes(24).toString("base64url");
  db.invites.push({
    hash: tokenHash(token),
    by: user.name,
    created: new Date().toISOString(),
    expires: new Date(Date.now() + INVITE_DAYS * 86400000).toISOString(),
    used: false,
  });
  await writeJsonFile(INVITES_FILE, db);
  return token;
}

/** Consomme un jeton. Renvoie faux s'il est absent, périmé ou déjà servi. */
/**
 * Une invitation est-elle valable ? Sans la consommer.
 *
 * Séparé de useInvite pour que la validation du formulaire vienne d'abord : un
 * mot de passe trop court ne doit pas brûler un lien qui ne sert qu'une fois.
 *
 * Le jeton doit être une chaîne. Tout autre chose est traité comme « pas
 * d'invitation » plutôt que comme une invitation fausse : une page qui envoie
 * n'importe quoi ne doit pas fermer une porte ouverte par ailleurs.
 */
async function checkInvite(token) {
  if (typeof token !== "string" || !token) return false;
  const db = await readInvites();
  const inv = db.invites.find((i) => i.hash === tokenHash(token));
  return !!inv && !inv.used && !inviteExpired(inv);
}

async function useInvite(token) {
  if (typeof token !== "string" || !token) return false;
  const db = await readInvites();
  const h = tokenHash(token);
  const inv = db.invites.find((i) => i.hash === h);
  if (!inv || inv.used || inviteExpired(inv)) return false;
  inv.used = true;
  pruneInvites(db);
  await writeJsonFile(INVITES_FILE, db);
  return true;
}

/* ------------------------------------------------ demandes de compte ----
 *
 * La création de comptes est réservée à l'administrateur, ce qui laissait le
 * visiteur sans issue : il essayait la démonstration, y prenait goût, et
 * n'avait nulle part où demander la suite. Ce formulaire est cette issue.
 *
 * Rien n'est envoyé par l'application : elle n'a aucune dépendance, donc pas de
 * client de courrier. Elle range la demande, la montre à l'administrateur à sa
 * prochaine connexion, et lui prépare l'invitation à copier. L'envoi reste un
 * geste humain — c'est aussi ce qui évite qu'un serveur d'envoi soit détourné.
 */
async function readRequests() {
  const db = await readJsonFile(REQUESTS_FILE, { v: 1, requests: [] });
  return Array.isArray(db.requests) ? db : { v: 1, requests: [] };
}

async function handleRequestCreate(req, res) {
  /* Fermé : on répond comme si la route n'existait pas, plutôt que d'annoncer
     une porte close à qui n'avait pas à la connaître. */
  if (!ALLOW_REQUESTS) return sendJson(res, 404, { error: "Introuvable." });

  if (requestThrottled(req)) {
    return sendJson(res, 429, { error: "Trop de demandes depuis cette adresse. Réessaie demain." });
  }

  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  const name = String(body.name || "").trim();
  const email = String(body.email || "").trim();
  const note = String(body.note || "").trim().slice(0, NOTE_MAX);

  if (!NAME_RE.test(name)) {
    return sendJson(res, 422, { error: "Identifiant : 2 à 40 caractères, lettres, chiffres, espace, point, tiret." });
  }
  if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) {
    return sendJson(res, 422, { error: "Cette adresse ne ressemble pas à une adresse de courriel." });
  }

  noteRequest(req);

  const db = await readRequests();
  if (db.requests.length >= REQUEST_MAX) {
    return sendJson(res, 429, { error: "Trop de demandes en attente. Réessaie plus tard." });
  }

  /* Deux fois la même adresse : on accepte sans rien ajouter. Répondre « déjà
     demandé » dirait à un inconnu qui a écrit ici. */
  const dejaLa = db.requests.some((r) => r.email.toLowerCase() === email.toLowerCase());
  if (!dejaLa) {
    db.requests.push({
      id: crypto.randomUUID(), name, email, note,
      created: new Date().toISOString(),
    });
    await writeJsonFile(REQUESTS_FILE, db);
    console.log(`[presetbook] demande de compte : « ${name} »`);
  }
  return sendJson(res, 201, { ok: true });
}

async function handleRequestList(req, res) {
  const user = await currentUser(req);
  if (!isAdmin(user)) return sendJson(res, 403, { error: "Réservé à l'administrateur." });
  const db = await readRequests();
  return sendJson(res, 200, { requests: db.requests });
}

async function handleRequestDelete(req, res) {
  const user = await currentUser(req);
  if (!isAdmin(user)) return sendJson(res, 403, { error: "Réservé à l'administrateur." });
  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }
  const db = await readRequests();
  const avant = db.requests.length;
  db.requests = db.requests.filter((r) => r.id !== String(body.id || ""));
  if (db.requests.length === avant) return sendJson(res, 404, { error: "Cette demande n'existe plus." });
  await writeJsonFile(REQUESTS_FILE, db);
  return sendJson(res, 200, { ok: true });
}

/** Combien de demandes attendent ? Pour la pastille de l'administrateur. */
async function pendingRequests(user) {
  if (!ALLOW_REQUESTS || !isAdmin(user)) return 0;
  const db = await readRequests();
  return db.requests.length;
}

async function handleInvites(req, res) {
  const user = await currentUser(req);
  if (!isAdmin(user)) return sendJson(res, 403, { error: "Réservé à l'administrateur." });

  if (req.method === "GET") {
    const db = await readInvites();
    if (pruneInvites(db)) await writeJsonFile(INVITES_FILE, db);
    /* Le jeton n'est jamais renvoyé : il n'existe qu'au moment de la création. */
    return sendJson(res, 200, {
      invites: db.invites.map((i) => ({ id: i.hash.slice(0, 12), by: i.by,
                                        created: i.created, expires: i.expires })),
    });
  }

  try {
    const token = await createInvite(user);
    console.log("[presetbook] invitation créée par " + user.name);
    return sendJson(res, 201, { token: token, days: INVITE_DAYS });
  } catch (err) {
    return sendJson(res, err.code || 500, { error: err.message });
  }
}

async function handleRevokeInvite(req, res) {
  const user = await currentUser(req);
  if (!isAdmin(user)) return sendJson(res, 403, { error: "Réservé à l'administrateur." });
  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }
  const db = await readInvites();
  const avant = db.invites.length;
  db.invites = db.invites.filter((i) => i.hash.slice(0, 12) !== String(body.id || ""));
  if (db.invites.length === avant) return sendJson(res, 404, { error: "Invitation introuvable." });
  await writeJsonFile(INVITES_FILE, db);
  return sendJson(res, 200, { ok: true });
}

/* ---------------------------------------------------------------- presets */

function presetsFile(user) {
  return path.join(PRESETS_DIR, `${user.id}.json`);
}

function sanitizeState(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const custom = Array.isArray(input.custom) ? input.custom : [];
  const hidden = Array.isArray(input.hidden) ? input.hidden : [];
  const obj = (x) => (x && typeof x === "object" && !Array.isArray(x) ? x : {});
  const overrides = obj(input.overrides);
  const gear = obj(input.gear);
  if (custom.length > MAX_PRESETS || Object.keys(overrides).length > MAX_PRESETS) return null;
  if (Object.keys(gear).length > MAX_GEAR) return null;
  return {
    v: 1,
    custom,
    overrides,
    gear,
    hidden: hidden.filter((id) => typeof id === "string"),
    /* La corbeille voyage avec le reste : une fiche supprimée depuis le
       téléphone doit pouvoir être ramenée depuis l'ordinateur. Sans cette
       ligne elle serait jetée en silence au premier enregistrement. */
    trash: Array.isArray(input.trash) ? input.trash.slice(-TRASH_MAX) : [],
    /* Les setlists sont des données comme les autres : sans cette ligne elles
       seraient jetées en silence au premier enregistrement. */
    sets: Array.isArray(input.sets) ? input.sets.slice(0, MAX_PRESETS) : [],
    /* la langue choisie voyage avec les données, donc elle suit de poste en poste */
    lang: input.lang === "en" || input.lang === "fr" ? input.lang : undefined,
    updated: new Date().toISOString(),
  };
}

/**
 * Crée le compte de démonstration s'il manque, aligne son mot de passe sur la
 * configuration, et remet ses fiches à zéro. La remise à zéro à chaque
 * démarrage borne les dégâts : le compte est ouvert à tous, donc une démo
 * abîmée se répare en redémarrant.
 *
 * Le minimum de longueur ne s'applique pas : ce mot de passe n'est pas un
 * secret, il est affiché dans la documentation.
 */
async function ensureDemoUser() {
  if (!DEMO_NAME || !DEMO_PASSWORD) return null;
  const db = await readUsers();
  let user = findUser(db, DEMO_NAME);
  if (!user) {
    user = await createUser(db, DEMO_NAME, DEMO_PASSWORD);
  } else if (!(await passwordMatches(user, DEMO_PASSWORD))) {
    const salt = crypto.randomBytes(16);
    user.salt = salt.toString("hex");
    user.hash = (await scrypt(DEMO_PASSWORD, salt)).toString("hex");
    user.params = { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen };
    await writeJsonFile(USERS_FILE, db);
  }
  await writeJsonFile(presetsFile(user), { ...EMPTY_STATE, updated: new Date().toISOString() });
  return user;
}

/* ---------------------------------------------------------- instantanés */

/**
 * Un instantané par jour et par compte, sept conservés.
 *
 * L'écriture atomique garde déjà une génération précédente (.bak.json), mais
 * elle est écrasée à l'enregistrement suivant : elle ne protège que de la
 * dernière seconde. Ce qui manque, c'est de pouvoir revenir à hier — après une
 * restauration malheureuse, ou une suppression qu'on ne remarque que le
 * lendemain.
 *
 * Un seul instantané par jour suffit : les prendre à chaque enregistrement
 * remplirait le disque sans rien apporter, l'application enregistrant à chaque
 * modification.
 */
function snapFile(user, jour) {
  return path.join(PRESETS_DIR, `${user.id}.snap-${jour}.json`);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function listSnapshots(user) {
  try {
    const noms = await fsp.readdir(PRESETS_DIR);
    const prefixe = `${user.id}.snap-`;
    return noms
      .filter((f) => f.startsWith(prefixe) && f.endsWith(".json"))
      .map((f) => f.slice(prefixe.length, -5))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Copie l'état du jour avant de l'écraser, et fait le ménage des plus vieux. */
async function snapshotIfNeeded(user) {
  const cible = snapFile(user, today());
  try {
    await fsp.access(cible);
    return false;                       /* déjà pris aujourd'hui */
  } catch { /* pas encore : on le prend */ }
  try {
    await fsp.copyFile(presetsFile(user), cible);
  } catch {
    return false;                       /* rien à copier : premier enregistrement */
  }
  const jours = await listSnapshots(user);
  for (const vieux of jours.slice(SNAP_KEEP)) {
    await fsp.unlink(snapFile(user, vieux)).catch(() => {});
  }
  return true;
}

async function handleVersions(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });
  const jours = await listSnapshots(user);
  const out = [];
  for (const j of jours) {
    try {
      const st = await fsp.stat(snapFile(user, j));
      const etat = await readJsonFile(snapFile(user, j), null);
      out.push({ date: j, bytes: st.size,
                 presets: etat ? (etat.custom || []).length : 0 });
    } catch { /* instantané illisible : on l'ignore plutôt que de tout refuser */ }
  }
  return sendJson(res, 200, { versions: out });
}

/**
 * Revenir à un instantané. L'état actuel est photographié d'abord, sinon
 * restaurer serait à son tour irréversible.
 */
async function handleRestoreVersion(req, res) {
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });
  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  const jour = String(body.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(jour)) {
    return sendJson(res, 422, { error: "Date d'instantané inattendue." });
  }
  const etat = await readJsonFile(snapFile(user, jour), null);
  if (!etat) return sendJson(res, 404, { error: "Cette version n'existe plus." });

  /* Photographier l'état courant avant de l'écraser : on doit pouvoir revenir. */
  const secours = snapFile(user, today() + "-avant-restauration");
  await fsp.copyFile(presetsFile(user), secours).catch(() => {});

  const propre = sanitizeState(etat);
  if (!propre) return sendJson(res, 422, { error: "Cette version est illisible." });
  await writeJsonFile(presetsFile(user), propre);
  console.log(`[presetbook] ${user.name} revient à la version du ${jour}`);
  return sendJson(res, 200, { ok: true, date: jour });
}

/** Le fichier unique d'avant les comptes revient au premier compte créé. */
async function adoptLegacyPresets(user) {
  try {
    await fsp.access(LEGACY_PRESETS);
  } catch {
    return;
  }
  const target = presetsFile(user);
  try {
    await fsp.access(target);
    return; // le compte a déjà ses données
  } catch {
    /* la cible n'existe pas : on reprend l'ancien fichier */
  }
  await fsp.mkdir(PRESETS_DIR, { recursive: true });
  await fsp.rename(LEGACY_PRESETS, target);
  console.log(`[presetbook] presets d'avant les comptes attribués à ${user.name}`);
}

/* ---------------------------------------------------------- authent. basique */

function basicOk(req) {
  if (!BASIC_AUTH) return true;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;
  let got;
  try {
    got = Buffer.from(header.slice(6), "base64").toString("utf8");
  } catch {
    return false;
  }
  const a = Buffer.from(got, "utf8");
  const b = Buffer.from(BASIC_AUTH, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------------------------------------------------------------- statique */

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return send(res, 400, "Requête invalide", { "Content-Type": MIME[".txt"] });
  }
  if (rel.endsWith("/")) rel += "index.html";

  const full = path.resolve(PUBLIC_DIR, "." + path.posix.normalize(rel));
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) {
    return send(res, 403, "Interdit", { "Content-Type": MIME[".txt"] });
  }

  let stat;
  try {
    stat = await fsp.stat(full);
  } catch {
    return send(res, 404, "Introuvable", { "Content-Type": MIME[".txt"] });
  }
  if (stat.isDirectory()) return serveStatic(req, res, rel.replace(/\/?$/, "/"));

  const type = MIME[path.extname(full).toLowerCase()] || "application/octet-stream";
  const etag = `W/"${stat.size}-${Number(stat.mtimeMs).toString(36)}"`;
  const recu = req.headers["if-none-match"];
  if (recu === etag || recu === etag.replace(/"$/, '-gz"')) {
    return send(res, 304, "", { ETag: recu, Vary: "Accept-Encoding" });
  }

  const headers = {
    "Content-Type": type,
    "Content-Length": stat.size,
    ETag: etag,
    /* La page et ses scripts vont ensemble : un script gardé une heure après
       une mise à jour ferait tourner la nouvelle page avec l'ancien lecteur de
       chaînes. Les deux se revalident donc à chaque ouverture — l'ETag rend
       cela gratuit : un 304 sans contenu quand rien n'a changé. */
    "Cache-Control": type.startsWith("text/html") || type.includes("javascript")
      ? "no-cache" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    Vary: "Accept-Encoding",
  };
  if (/[?&]fiche=/.test(req.url || "")) headers["X-Robots-Tag"] = "noindex, nofollow";

  /* La page fait près de 200 Ko et part à chaque ouverture : compressée, elle
     en fait moins de 60. Sur un téléphone en 4G, c'est la différence qui se
     voit. L'ETag change avec l'encodage, sinon un cache pourrait rendre une
     réponse gzip à qui a demandé du clair. */
  if (COMPRESSIBLE.test(type) && stat.size >= GZIP_MIN && acceptsGzip(req)) {
    try {
      const brut = await fsp.readFile(full);
      const out = await gzipCached(full + "|" + etag, brut);
      const h = { ...headers, "Content-Length": out.length,
                  "Content-Encoding": "gzip", ETag: etag.replace(/"$/, '-gz"') };
      if (req.method === "HEAD") return send(res, 200, "", h);
      return send(res, 200, out, h);
    } catch {
      /* illisible ou incompressible : on retombe sur l'envoi tel quel */
    }
  }

  if (req.method === "HEAD") return send(res, 200, "", headers);

  res.writeHead(200, headers);
  fs.createReadStream(full)
    .on("error", () => res.destroy())
    .pipe(res);
}

/* ----------------------------------------------------------------- routage */

async function handleSession(req, res) {
  const db = await readUsers();
  const user = await currentUser(req);
  const vrais = realUsers(db);
  return sendJson(res, 200, {
    user: user ? { id: user.id, name: user.name } : null,
    /* La démo ne compte pas : sinon, sur une installation neuve, sa présence
       fermerait la création de comptes avant que le propriétaire ait le sien. */
    /* Jamais pour la démo : le serveur refuserait, l'interface ne doit pas
       proposer ce qu'elle n'obtiendra pas. */
    canRegister: isDemo(user) ? false : (vrais.length === 0 || ALLOW_REGISTER || isAdmin(user)),
    isAdmin: isAdmin(user),
    firstRun: vrais.length === 0,
    demo: DEMO_NAME ? { name: DEMO_NAME } : null,
    isDemo: isDemo(user),
    /* Demander un compte n'a de sens que si personne ne peut s'en créer un. */
    canRequest: ALLOW_REQUESTS && !user && vrais.length > 0 && !ALLOW_REGISTER,
    requests: await pendingRequests(user),
  });
}

async function handleRegister(req, res) {
  const db = await readUsers();
  const asUser = await currentUser(req);
  if (isDemo(asUser)) {
    /* Les identifiants de la démo sont publics : lui laisser ce droit
       ouvrirait la création de comptes à tout Internet. */
    return sendJson(res, 403, { error: "Le compte de démonstration ne peut pas créer de compte." });
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: "Requête invalide." });
  }

  /* Quatre portes : personne n'est encore inscrit, le serveur est ouvert, c'est
     l'administrateur, ou une invitation valable. La dernière est celle qu'on
     tend à quelqu'un — elle se consomme, donc elle ne sert qu'une fois.

     Les trois premières se testent d'abord : sur une instance neuve, un jeton
     douteux ne doit pas fermer la porte que l'absence de compte laisse
     ouverte. */
  const sansInvite = realUsers(db).length === 0 || ALLOW_REGISTER || isAdmin(asUser);
  const inviteValide = sansInvite ? false : await checkInvite(body.invite);
  if (!sansInvite && !inviteValide) {
    if (body.invite) {
      noteFailure(req);
      return sendJson(res, 410, { error: "Cette invitation n'est plus valable." });
    }
    return sendJson(res, 403, asUser
      ? { error: "Seul l'administrateur peut ouvrir un compte." }
      : { error: "La création de comptes est fermée sur ce serveur." });
  }
  const name = String(body.name || "").trim();
  const password = String(body.password || "");

  if (!NAME_RE.test(name)) {
    return sendJson(res, 422, { error: "Identifiant : 2 à 40 caractères, lettres, chiffres, espace, point, tiret." });
  }
  if (password.length < PW_MIN || password.length > PW_MAX) {
    return sendJson(res, 422, { error: `Mot de passe : au moins ${PW_MIN} caractères.` });
  }
  if (findUser(db, name)) return sendJson(res, 409, { error: "Cet identifiant est déjà pris." });

  /* Le formulaire est accepté : c'est seulement maintenant que l'invitation se
     consomme. Avant, un mot de passe trop court la brûlait, et la personne se
     retrouvait devant un lien mort sans avoir jamais eu de compte. */
  if (inviteValide && !(await useInvite(body.invite))) {
    noteFailure(req);
    return sendJson(res, 410, { error: "Cette invitation n'est plus valable." });
  }

  /* Le premier vrai compte de l'instance est l'administrateur. */
  const premier = realUsers(db).length === 0;
  const user = await createUser(db, name, password);
  if (premier) {
    user.admin = true;
    await writeJsonFile(USERS_FILE, db);
    await adoptLegacyPresets(user);
  }
  console.log(`[presetbook] compte créé : ${user.name}`);

  // Un compte créé par un utilisateur déjà connecté ne change pas sa session.
  if (asUser) return sendJson(res, 201, { user: { id: user.id, name: user.name }, switched: false });
  const token = newSession(user.id);
  return sendJson(res, 201, { user: { id: user.id, name: user.name }, switched: true }, {
    "Set-Cookie": sessionCookie(token, req),
  });
}

/* Entrer en démo en un clic. Le mot de passe reste sur le serveur : la page ne
   l'affiche pas et ne le transmet pas. Compté par adresse, pour qu'un robot ne
   fabrique pas des sessions à l'infini. */
const demoGrants = new Map(); // ip -> {n, first}

/**
 * Remet les fiches de la démo à zéro si personne n'y a touché depuis un moment.
 *
 * Réinitialiser à chaque entrée serait plus simple, mais effacerait l'écran de
 * quelqu'un en train d'explorer si deux visiteurs arrivent à quelques minutes
 * d'écart. Le délai d'inactivité donne une démo propre au nouveau venu sans
 * tirer le tapis sous les pieds du précédent.
 */
async function resetDemoIfIdle(user) {
  try {
    const etat = await readJsonFile(presetsFile(user), null);
    const vide = !etat || (!(etat.custom || []).length &&
                           !Object.keys(etat.overrides || {}).length &&
                           !Object.keys(etat.gear || {}).length &&
                           !(etat.hidden || []).length);
    if (vide) return false;
    const touche = etat.updated ? Date.parse(etat.updated) : 0;
    if (Date.now() - touche < DEMO_IDLE_MS) return false;      /* quelqu'un y est */
    await writeJsonFile(presetsFile(user), { ...EMPTY_STATE, updated: new Date().toISOString() });
    console.log("[presetbook] démonstration remise à zéro (inactive)");
    return true;
  } catch {
    return false;
  }
}

async function handleDemo(req, res) {
  if (!DEMO_NAME) return sendJson(res, 404, { error: "Aucun compte de démonstration ici." });
  const ip = clientIp(req);
  const rec = demoGrants.get(ip);
  if (rec && Date.now() - rec.first < LOGIN_WINDOW_MS) {
    if (rec.n >= DEMO_MAX_GRANTS) {
      return sendJson(res, 429, { error: "Trop d'entrées en démo. Réessaie dans un quart d'heure." });
    }
    rec.n++;
  } else {
    demoGrants.set(ip, { n: 1, first: Date.now() });
  }

  const db = await readUsers();
  const user = findUser(db, DEMO_NAME);
  if (!user) return sendJson(res, 503, { error: "Le compte de démonstration n'est pas prêt." });

  /* Un nouveau venu trouve une démo propre, si le précédent l'a laissée. */
  await resetDemoIfIdle(user);

  const token = newSession(user.id);
  return sendJson(res, 200, { user: { id: user.id, name: user.name } },
    { "Set-Cookie": sessionCookie(token, req) });
}

/** La liste des comptes. Réservée à l'administrateur : savoir qui existe sur
    un serveur n'a pas à être public, ni même partagé entre utilisateurs. */
async function handleUsers(req, res) {
  const user = await currentUser(req);
  if (!isAdmin(user)) return sendJson(res, 403, { error: "Réservé à l'administrateur." });
  const db = await readUsers();
  return sendJson(res, 200, {
    users: db.users.map((u) => ({
      id: u.id, name: u.name, created: u.created || null,
      admin: u.admin === true, demo: isDemo(u),
    })),
  });
}

/**
 * Supprimer un compte : le sien, ou celui d'un autre si l'on est administrateur.
 *
 * Le mot de passe de qui demande est exigé dans les deux cas : c'est
 * irréversible, et les fiches partent avec.
 */
async function handleDeleteAccount(req, res) {
  if (throttled(req)) {
    return sendJson(res, 429, { error: "Trop de tentatives. Réessaie dans un quart d'heure." });
  }
  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Connexion requise." });
  if (isDemo(user)) {
    return sendJson(res, 403, { error: "Le compte de démonstration ne se supprime pas." });
  }

  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { error: "Requête invalide." }); }

  if (!(await passwordMatches(user, String(body.password || "")))) {
    noteFailure(req);
    return sendJson(res, 401, { error: "Mot de passe incorrect." });
  }
  fails.delete(clientIp(req));

  const db = await readUsers();
  const cibleId = body.id ? String(body.id) : user.id;
  const soi = cibleId === user.id;
  if (!soi && !isAdmin(user)) {
    return sendJson(res, 403, { error: "Seul l'administrateur peut supprimer un autre compte." });
  }

  const cible = db.users.find((u) => u.id === cibleId);
  if (!cible) return sendJson(res, 404, { error: "Compte introuvable." });
  if (isDemo(cible)) {
    return sendJson(res, 403, { error: "Le compte de démonstration ne se supprime pas." });
  }
  if (cible.admin === true) {
    /* Sinon l'instance se retrouverait sans personne pour ouvrir un compte, et
       la seule issue serait d'éditer users.json à la main. */
    return sendJson(res, 409, {
      error: "Le compte administrateur ne se supprime pas depuis l'application.",
    });
  }

  db.users = db.users.filter((u) => u.id !== cibleId);
  await writeJsonFile(USERS_FILE, db);
  dropSessions(cibleId);

  /* Ses publications partent avec lui : laisser des fiches signées d'un compte
     qui n'existe plus laisserait un nom sans personne derrière. */
  try {
    const etagere = await readShared();
    const avant = etagere.items.length;
    etagere.items = etagere.items.filter((i) => i.by !== cible.name);
    if (etagere.items.length !== avant) await writeJsonFile(SHARED_FILE, etagere);
  } catch { /* étagère absente : rien à retirer */ }
  /* Ses liens publics aussi : une adresse qui montrerait encore ses fiches
     après son départ ne serait plus à personne. */
  try {
    const liens = await readLinks();
    const avant = liens.items.length;
    liens.items = liens.items.filter((i) => i.by !== cible.id);
    if (liens.items.length !== avant) await writeJsonFile(LINKS_FILE, liens);
  } catch { /* aucun lien : rien à retirer */ }
  /* Mises de côté plutôt qu'effacées : une suppression de compte est
     irréversible côté application, elle ne doit pas l'être côté disque. Le
     fichier reste lisible par qui administre la machine. */
  const misDeCote = path.join(PRESETS_DIR, `deleted-${cible.id}-${today()}.json`);
  try { await fsp.rename(presetsFile(cible), misDeCote); }
  catch { /* pas de fiches : rien à mettre de côté */ }
  try { await fsp.unlink(presetsFile(cible).replace(/\.json$/, ".bak.json")); } catch { /* idem */ }
  for (const j of await listSnapshots(cible)) {
    await fsp.unlink(snapFile(cible, j)).catch(() => {});
  }
  console.log(`[presetbook] compte supprimé : ${cible.name}` + (soi ? " (par lui-même)" : ` (par ${user.name})`));

  const entetes = soi ? { "Set-Cookie": sessionCookie("", req) } : {};
  return sendJson(res, 200, { ok: true, deleted: cible.name, self: soi }, entetes);
}

async function handleLogin(req, res) {
  if (throttled(req)) {
    return sendJson(res, 429, { error: "Trop de tentatives. Réessaie dans un quart d'heure." });
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: "Requête invalide." });
  }
  const db = await readUsers();
  const user = findUser(db, body.name || "");
  const password = String(body.password || "");
  const ok = user ? await passwordMatches(user, password) : false;

  if (!ok) {
    noteFailure(req);
    console.warn(`[presetbook] connexion refusée pour « ${String(body.name || "").slice(0, 40)} »`);
    return sendJson(res, 401, { error: "Identifiant ou mot de passe incorrect." });
  }
  fails.delete(clientIp(req));
  const token = newSession(user.id);
  return sendJson(res, 200, { user: { id: user.id, name: user.name } }, { "Set-Cookie": sessionCookie(token, req) });
}

function handleLogout(req, res) {
  const token = cookieValue(req, COOKIE);
  if (token) {
    sessions.delete(tokenHash(token));
    saveSessionsSoon();
  }
  return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", req) });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  try {
    if (pathname === "/healthz") {
      return sendJson(res, 200, {
        status: "ok",
        uptime: Math.round(process.uptime()),
        app: appFingerprint,
      });
    }

    if (!basicOk(req)) {
      return send(res, 401, "Authentification requise", {
        "WWW-Authenticate": 'Basic realm="Presetbook", charset="UTF-8"',
        "Content-Type": MIME[".txt"],
      });
    }

    if (pathname === "/api/session" && (req.method === "GET" || req.method === "HEAD")) {
      return await handleSession(req, res);
    }
    if (pathname === "/api/register" && req.method === "POST") return await handleRegister(req, res);
    if (pathname === "/api/login" && req.method === "POST") return await handleLogin(req, res);
    if (pathname === "/api/demo" && req.method === "POST") return await handleDemo(req, res);
    if (pathname === "/api/password" && req.method === "POST") return await handlePassword(req, res);
    if (pathname === "/api/users" && req.method === "GET") return await handleUsers(req, res);
    if (pathname === "/api/requests" && req.method === "POST") {
      return await handleRequestCreate(req, res);
    }
    if (pathname === "/api/requests" && req.method === "GET") {
      return await handleRequestList(req, res);
    }
    if (pathname === "/api/requests/delete" && req.method === "POST") {
      return await handleRequestDelete(req, res);
    }
    if (pathname === "/api/invites" && (req.method === "GET" || req.method === "POST")) {
      return await handleInvites(req, res);
    }
    if (pathname === "/api/invites/revoke" && req.method === "POST") {
      return await handleRevokeInvite(req, res);
    }
    if (pathname === "/api/shared" && (req.method === "GET" || req.method === "POST")) {
      return await handleShared(req, res);
    }
    if (pathname === "/api/shared/delete" && req.method === "POST") {
      return await handleUnshare(req, res);
    }
    if (pathname === "/api/links" && (req.method === "GET" || req.method === "POST")) {
      return await handleLinks(req, res);
    }
    if (pathname === "/api/links/delete" && req.method === "POST") {
      return await handleUnlink(req, res);
    }
    if (pathname === "/api/public" && (req.method === "GET" || req.method === "HEAD")) {
      return await handlePublic(req, res, url);
    }
    if (pathname === "/api/presets/versions" && req.method === "GET") {
      return await handleVersions(req, res);
    }
    if (pathname === "/api/presets/restore" && req.method === "POST") {
      return await handleRestoreVersion(req, res);
    }
    if (pathname === "/api/account/delete" && req.method === "POST") return await handleDeleteAccount(req, res);
    if (pathname === "/api/logout" && req.method === "POST") return handleLogout(req, res);

    if (pathname === "/api/presets") {
      const user = await currentUser(req);
      if (!user) return sendJson(res, 401, { error: "Connexion requise." });

      if (req.method === "GET" || req.method === "HEAD") {
        return await sendJsonGz(req, res, 200, await readJsonFile(presetsFile(user), EMPTY_STATE));
      }
      if (req.method === "PUT" || req.method === "POST") {
        let parsed;
        try {
          parsed = await readJsonBody(req);
        } catch (err) {
          if (err.tooLarge) return sendJson(res, 413, { error: "Sauvegarde trop volumineuse." });
          return sendJson(res, 400, { error: "JSON invalide." });
        }
        const state = sanitizeState(parsed);
        if (!state) return sendJson(res, 422, { error: "Structure inattendue." });
        await snapshotIfNeeded(user);
        await writeJsonFile(presetsFile(user), state);
        console.log(
          `[presetbook] ${user.name} : ${state.custom.length} presets propres, ` +
            `${Object.keys(state.overrides).length} modifiés, ${state.hidden.length} masqués, ` +
            `${Object.keys(state.gear).length} matériels`
        );
        return sendJson(res, 200, { ok: true, updated: state.updated });
      }
      return sendJson(res, 405, { error: "Méthode non autorisée." });
    }

    if (pathname.startsWith("/api/")) return sendJson(res, 404, { error: "Point d'entrée inconnu." });

    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, "Méthode non autorisée", { "Content-Type": MIME[".txt"] });
    }
    return await serveStatic(req, res, pathname);
  } catch (err) {
    console.error("[presetbook] erreur", err);
    if (!res.headersSent) sendJson(res, 500, { error: "Erreur interne." });
    else res.destroy();
  }
});

/**
 * Le port ne s'ouvre qu'une fois l'instance vraiment prête.
 *
 * L'administrateur et le compte de démonstration se fabriquent avec scrypt,
 * qui est lent exprès. Tant qu'ils n'existent pas, « /healthz » répondait déjà
 * « ok » alors que « /api/demo » renvoyait 503 et que la création de compte
 * voyait un serveur vide. Sur une machine rapide la fenêtre est invisible ;
 * sur une machine chargée elle dure assez pour qu'on y passe. Un serveur qui
 * se dit en bonne santé avant d'être prêt ment à son orchestrateur.
 */
loadSessions()
  .catch((err) => console.error("[presetbook] sessions illisibles", err.message))
  .then(async () => {
    await ensureAdmin().catch((err) =>
      console.error("[presetbook] administrateur indéterminé :", err.message)
    );
    await ensureDemoUser().catch((err) =>
      console.error("[presetbook] compte de démonstration indisponible :", err.message)
    );
    server.listen(PORT, HOST, async () => {
      const db = await readUsers().catch(() => ({ users: [] }));
      /* « 0.0.0.0 » ne se colle pas dans un navigateur : on affiche l'adresse
         qui marche, et on dit à part ce que le serveur écoute vraiment. */
      const ouvrir = HOST === "0.0.0.0" || HOST === "::" ? "localhost" : HOST;
      console.log(`[presetbook] ouvre http://${ouvrir}:${PORT}`);
      if (ouvrir === "localhost") {
        console.log("[presetbook] écoute sur toutes les interfaces — HOST=127.0.0.1 pour ce poste seul");
      }
      console.log(`[presetbook] données : ${DATA_DIR}`);
      console.log(`[presetbook] page servie : ${appFingerprint.sha} (${appFingerprint.bytes} octets, ${appFingerprint.mtime})`);
      const vrais = realUsers(db).length;
      console.log(`[presetbook] comptes : ${vrais}` + (vrais ? "" : " — le premier créé sera le tien"));
      console.log(
        `[presetbook] création de comptes : ${
          vrais === 0 ? "ouverte (aucun compte)" : ALLOW_REGISTER ? "ouverte" : "réservée à l'administrateur"
        }`
      );
      console.log(
        `[presetbook] demandes de compte : ${ALLOW_REQUESTS ? "ouvertes (formulaire public)" : "fermées"}`
      );
      if (DEMO_NAME) {
        console.log(`[presetbook] démonstration : « ${DEMO_NAME} », fiches remises à zéro à ce démarrage`);
      }
      /* Une valeur qu'on ne comprend pas est presque toujours une coquille, un
         blanc de fin, ou un retour chariot venu d'un .env Windows. */
      for (const d of drapeauxDouteux) {
        console.error(`[presetbook] réglage ignoré, valeur non reconnue : ${d} — attendu 1 ou vide`);
      }
      if (BASIC_AUTH) console.log("[presetbook] authentification basique activée en amont");
    });
  });

let arretDemande = false;
function partir() {
  if (arretDemande) return;
  arretDemande = true;
  flushSessions().finally(() => process.exit(0));
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.log(`[presetbook] ${sig} reçu, arrêt`);
    server.close(partir);                 /* les requêtes en cours finissent */
    setTimeout(partir, 5000).unref();     /* filet : on n'attend pas indéfiniment */
  });
}
