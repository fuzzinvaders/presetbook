/**
 * Le lien public : créer, lire sans compte, mettre à jour, retirer, et la page
 * qui l'ouvre en lecture seule.
 *   node test/lien.test.js
 */
"use strict";
const { spawn } = require("node:child_process");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { run } = require("./sandbox.js");

let failed = 0;
function check(label, ok, detail) {
  if (ok) console.log("  ok    " + label);
  else { failed++; console.log("  ÉCHEC " + label + (detail ? " — " + detail : "")); }
}

const PORT = 8500 + (process.pid % 200);
const BASE = "http://127.0.0.1:" + PORT;
const RACINE = path.join(__dirname, "..");
const PAGE = path.join(RACINE, "public", "index.html");
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
const tic = () => new Promise((r) => setImmediate(r));
let dossier = null, serveur = null;

async function appel(chemin, opts = {}) {
  const r = await fetch(BASE + chemin, {
    method: opts.method || "GET",
    headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}),
               ...(opts.cookie ? { Cookie: opts.cookie } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let corps = null;
  try { corps = await r.json(); } catch { corps = null; }
  return { code: r.status, corps, entetes: r.headers,
           cookie: (r.headers.get("set-cookie") || "").split(";")[0] || null };
}

/** Un fetch de bac à sable qui passe par le vrai serveur, avec un cookie donné. */
function fetchVers(cookie) {
  return (url, opts = {}) => fetch(BASE + "/" + String(url).replace(/^\.?\//, ""), {
    method: opts.method || "GET", body: opts.body,
    headers: { ...(opts.headers || {}), ...(cookie ? { Cookie: cookie } : {}) },
  });
}

(async function () {
  console.log("Lien public");
  dossier = await fsp.mkdtemp(path.join(os.tmpdir(), "presetbook-lien-"));
  try {
    serveur = spawn(process.execPath, [path.join(RACINE, "server.js")], {
      env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", DATA_DIR: dossier,
             DEMO_LOGIN: "demo:demo" },
      stdio: "ignore",
    });
    for (let i = 0; i < 60; i++) {
      try { await fetch(BASE + "/healthz"); break; } catch { await attendre(100); }
    }

    const chef = await appel("/api/register", {
      method: "POST", body: { name: "chef", password: "mot-de-passe-du-chef" } });
    const cChef = chef.cookie;
    const jeton = (await appel("/api/invites", { method: "POST", cookie: cChef })).corps.token;
    const ami = await appel("/api/register", {
      method: "POST", body: { name: "ami", password: "mot-de-passe-de-l-ami", invite: jeton } });
    const cAmi = ami.cookie;
    check("deux comptes en place", chef.code === 201 && ami.code === 201);

    /* Une pédale dessinée à la main : sans sa façade, la fiche serait illisible
       chez qui ouvre le lien. */
    const facade = { kind: "pedal", model: "Ma pédale", color: "#3355aa",
                     controls: [{ k: "gain", t: "scale", l: "Gain", min: 0, max: 10, step: 0.5, d: 5 }] };
    const fiche = { id: "u-mienne", kind: "pedal", gear: "g-perso", name: "Mon réglage", gain: 7,
                    tags: ["rock"], notes: "Ce que j'utilise en répétition." };

    /* --- créer --- */
    const anonyme = await appel("/api/links", { method: "POST", body: { preset: fiche } });
    check("un anonyme ne crée pas de lien", anonyme.code === 401, String(anonyme.code));
    const demo = (await appel("/api/demo", { method: "POST" })).cookie;
    const parDemo = await appel("/api/links", { method: "POST", cookie: demo, body: { preset: fiche } });
    check("la démonstration ne crée pas de lien", parDemo.code === 403, String(parDemo.code));
    const vide = await appel("/api/links", { method: "POST", cookie: cChef, body: { preset: { id: "x" } } });
    check("une fiche incomplète est refusée", vide.code === 422, String(vide.code));
    const enorme = await appel("/api/links", { method: "POST", cookie: cChef,
      body: { preset: { ...fiche, notes: "x".repeat(600 * 1024) } } });
    check("une fiche démesurée est refusée", enorme.code === 413, String(enorme.code));

    const cree = await appel("/api/links", {
      method: "POST", cookie: cChef, body: { preset: fiche, gear: { "g-perso": facade } } });
    const t1 = cree.corps && cree.corps.token;
    check("le lien est créé", cree.code === 201 && !!t1, JSON.stringify(cree.corps));
    check("son jeton ne se devine pas : 128 bits", /^[A-Za-z0-9_-]{22}$/.test(t1 || ""), t1);

    /* --- le lire sans compte --- */
    const pub = await appel("/api/public?t=" + t1);
    check("n'importe qui le lit, sans session", pub.code === 200 && pub.corps.preset.name === "Mon réglage");
    check("avec la façade personnelle", !!pub.corps.gear["g-perso"]);
    check("dans l'enveloppe d'une fiche exportée", pub.corps.presetbook === "preset" && pub.corps.v === 1);
    check("sans rien dire de l'auteur", JSON.stringify(pub.corps).indexOf("chef") < 0 && !("by" in pub.corps));
    check("et sans se laisser indexer", /noindex/.test(pub.entetes.get("x-robots-tag") || ""));
    const page = await fetch(BASE + "/?fiche=" + t1);
    check("la page ouverte sur le lien ne s'indexe pas non plus", /noindex/.test(page.headers.get("x-robots-tag") || ""));
    const accueil = await fetch(BASE + "/");
    check("l'accueil, lui, reste indexable", !accueil.headers.get("x-robots-tag"));
    check("un jeton inconnu ne mène à rien", (await appel("/api/public?t=AAAAAAAAAAAAAAAAAAAAAA")).code === 404);
    check("un jeton mal formé non plus", (await appel("/api/public?t=../users")).code === 404);

    /* --- ses liens --- */
    const mesLiens = await appel("/api/links", { cookie: cChef });
    check("l'auteur retrouve son lien", mesLiens.corps.items.length === 1 &&
      mesLiens.corps.items[0].presetId === "u-mienne" && mesLiens.corps.items[0].token === t1);
    check("l'autre compte ne voit pas les liens d'autrui", (await appel("/api/links", { cookie: cAmi })).corps.items.length === 0);

    /* --- mettre à jour : même adresse, nouvelle copie --- */
    const maj = await appel("/api/links", { method: "POST", cookie: cChef,
      body: { preset: { ...fiche, name: "Mon réglage v2" }, gear: { "g-perso": facade } } });
    check("mettre à jour garde la même adresse", maj.code === 200 && maj.corps.token === t1 && maj.corps.replaced === true);
    check("et le lien montre la nouvelle version", (await appel("/api/public?t=" + t1)).corps.preset.name === "Mon réglage v2");
    check("toujours un seul lien pour cette fiche", (await appel("/api/links", { cookie: cChef })).corps.items.length === 1);

    /* --- la page, en lecture seule, sur le vrai serveur --- */
    const w = run(PAGE, { search: "?fiche=" + t1, fetch: fetchVers(null),
                          location: { origin: BASE, pathname: "/" } });
    for (let i = 0; i < 20 && !(w.__pb.vuePub() && w.__pb.vuePub().ok !== null); i++) await attendre(20);
    const vue = w.__nodes.get("list").innerHTML;
    check("la page montre la fiche du lien", w.__pb.vuePub().ok === true && vue.indexOf("Mon réglage v2") >= 0);
    check("seule : pas le catalogue livré", w.__pb.library().length === 1, String(w.__pb.library().length));
    check("dessinée sur sa façade personnelle", vue.indexOf("Ma pédale") >= 0);
    check("un bandeau dit que c'est une copie en lecture seule", /class="pub-band"/.test(vue) && vue.indexOf("Lecture seule") >= 0);
    check("ni Modifier, ni Supprimer, ni Partager",
      !/data-act="(edit|del|share|dup|var|cmp)"/.test(vue));
    check("mais Exporter, Imprimer, et l'ajout à sa bibliothèque",
      /data-act="exp"/.test(vue) && /data-act="print"/.test(vue) && vue.indexOf(BASE + "/?prendre=" + t1) >= 0);
    let ecrit = false;
    const w2 = run(PAGE, { search: "?fiche=" + t1, location: { origin: BASE, pathname: "/" },
      fetch: (u, o) => { if (o && o.method === "PUT") ecrit = true; return fetchVers(null)(u, o); } });
    for (let i = 0; i < 20 && !(w2.__pb.vuePub() && w2.__pb.vuePub().ok); i++) await attendre(20);
    const sauve = await w2.__pb.save();
    check("rien ne s'enregistre depuis la page d'un lien", sauve === false && !ecrit);
    check("la page ne demande pas de connexion", !/class="gate[^"]*open/.test(w2.__nodes.get("gate").className || ""));

    const wx = run(PAGE, { search: "?fiche=inconnu-inconnu-inconnu", fetch: fetchVers(null),
                           location: { origin: BASE, pathname: "/" } });
    for (let i = 0; i < 20 && !(wx.__pb.vuePub() && wx.__pb.vuePub().ok === false); i++) await attendre(20);
    check("un lien retiré le dit, et renvoie vers l'accueil",
      wx.__nodes.get("list").innerHTML.indexOf("ne mène à aucune fiche") >= 0 &&
      wx.__nodes.get("list").innerHTML.indexOf('href="' + BASE + '/"') >= 0);

    /* --- l'ajouter à sa bibliothèque : ?prendre= après connexion --- */
    const wa = run(PAGE, { search: "?prendre=" + t1, fetch: fetchVers(cAmi),
                           location: { origin: BASE, pathname: "/" } });
    wa.__pb.readAPrendre();
    const avant = wa.__pb.library().length;
    await wa.__pb.prendreLien();
    await tic();
    const prise = wa.__pb.library().filter((x) => x.name === "Mon réglage v2");
    check("la fiche du lien entre dans la bibliothèque de qui la prend",
      wa.__pb.library().length === avant + 1 && prise.length === 1, String(wa.__pb.library().length - avant));
    check("avec sa façade", !!wa.__pb.allGear()["g-perso"]);
    check("une seule fois : le jeton ne resservira pas", wa.__pb.prendreLien() === null);

    /* --- le panneau Partager, dans la page de l'auteur --- */
    const wp = run(PAGE, { search: "", fetch: fetchVers(cChef), location: { origin: BASE, pathname: "/" } });
    wp.__pb.getState().custom.push({ ...fiche, name: "Mon réglage v3" });
    wp.__pb.getState().gear["g-perso"] = facade;
    await wp.__pb.openPartage("u-mienne");
    const panneau = () => wp.__nodes.get("lien-pub").innerHTML;
    check("le panneau propose le lien et l'étagère",
      /<legend>Lien public<\/legend>/.test(wp.__nodes.get("veil").innerHTML) &&
      /data-shelf="u-mienne"/.test(wp.__nodes.get("veil").innerHTML));
    check("il retrouve le lien existant", /data-lien="copier"/.test(panneau()) &&
      wp.__nodes.get("lien-url").value === BASE + "/?fiche=" + t1, wp.__nodes.get("lien-url").value);
    const bouton = { disabled: false, getAttribute: () => null, setAttribute() {}, removeAttribute() {} };
    await wp.__pb.actionLien("maj", bouton);
    check("« Mettre à jour » envoie la fiche telle qu'elle est",
      (await appel("/api/public?t=" + t1)).corps.preset.name === "Mon réglage v3");

    /* --- retirer --- */
    const parAutre = await appel("/api/links/delete", { method: "POST", cookie: cAmi, body: { token: t1 } });
    check("un tiers ne retire pas le lien d'autrui", parAutre.code === 403, String(parAutre.code));
    const arme = { attrs: {}, textContent: "Retirer le lien", getAttribute(k) { return this.attrs[k] || null; },
                   setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
    wp.__pb.actionLien("retirer", arme);
    check("retirer demande un second clic", (await appel("/api/public?t=" + t1)).code === 200 && arme.attrs["data-armed"] === "1");
    await wp.__pb.actionLien("retirer", arme);
    check("puis le lien ne montre plus rien", (await appel("/api/public?t=" + t1)).code === 404);
    check("et le panneau repropose d'en créer un", /data-lien="creer"/.test(panneau()));

    /* --- un compte supprimé emporte ses liens --- */
    const tAmi = (await appel("/api/links", { method: "POST", cookie: cAmi,
      body: { preset: { ...fiche, id: "u-ami" } } })).corps.token;
    check("l'ami crée un lien à son tour", (await appel("/api/public?t=" + tAmi)).code === 200);
    await appel("/api/account/delete", { method: "POST", cookie: cAmi, body: { password: "mot-de-passe-de-l-ami" } });
    check("son compte supprimé, son lien ne montre plus rien", (await appel("/api/public?t=" + tAmi)).code === 404);
  } catch (e) {
    failed++;
    console.log("  ÉCHEC exception — " + (e && e.stack || e));
  } finally {
    if (serveur) serveur.kill();
    await attendre(100);
    if (dossier) await fsp.rm(dossier, { recursive: true, force: true }).catch(() => {});
  }
  console.log(failed ? "\n" + failed + " échec(s)" : "\ntout est vert");
  process.exit(failed ? 1 : 0);
})();
