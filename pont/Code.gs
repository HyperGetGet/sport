/**
 * Mon Sport : pont avec Google Sheets.
 *  - GET  ?k=CLE  -> planning de l'onglet « Garde de Léo » (Gestion des congés), au format de l'appli
 *  - POST ?k=CLE  -> copie du journal (séances, séries, poids) dans le classeur « Mon Sport - Journal »
 *                     + onglets « Données » (chaque séance complète, en JSON) et « Programme » (0.20.0),
 *                     pour que Claude et ChatGPT puissent lire les entraînements sans le PC.
 * La clé secrète est dans les propriétés du script (CLE), jamais dans le code public.
 */
const CONGES_ID = 'ID_DU_CLASSEUR_GESTION_DES_CONGES'; // le vrai identifiant est dans les propriétés (CONGES_ID)
function congesId_() { return PropertiesService.getScriptProperties().getProperty('CONGES_ID') || CONGES_ID; }
const ONGLET = 'Garde de Léo';
const JOURNAL_NOM = 'Mon Sport - Journal';

/** À lancer une fois à la main : crée la clé et le classeur du journal, et demande les autorisations. */
function installer() {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('CLE')) p.setProperty('CLE', Utilities.getUuid().replace(/-/g, ''));
  journal_();
  Logger.log('Classeur prêt. Consulte CLE et JOURNAL_ID dans les propriétés du script.');
}

function cleOk_(e) {
  const k = PropertiesService.getScriptProperties().getProperty('CLE');
  return k && e && e.parameter && e.parameter.k === k;
}
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  if (!cleOk_(e)) return json_({ error: 'cle' });
  return json_({ rows: planning_(), at: new Date().toISOString() });
}

function doPost(e) {
  if (!cleOk_(e)) return json_({ error: 'cle' });
  let d;
  try { d = JSON.parse(e.postData.contents); }
  catch (err) { return json_({error:'format'}); }
  const valide = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  if (!d || d.type !== 'journal' || !Array.isArray(d.logs) || !Array.isArray(d.weights) ||
      !d.logs.every(l => l && typeof l.name === 'string' && typeof l.date === 'string' && Array.isArray(l.sets) &&
        l.sets.every(x => x && typeof x.ex === 'string' && valide(x.load) && valide(x.val))) ||
      !d.weights.every(w => Array.isArray(w) && typeof w[0] === 'string' && valide(w[1]))) {
    return json_({error:'journal'});
  }
  const verrou = LockService.getScriptLock();
  if (!verrou.tryLock(5000)) return json_({error:'occupe'});
  try {
    ecrireJournal_(d);
    SpreadsheetApp.flush();
    return json_({ok:true});
  } catch (err) {
    return json_({error:['version','volume','incomplet'].includes(err.message) ? err.message : 'ecriture'});
  } finally { verrou.releaseLock(); }
}

/* ---------- Planning ---------- */
function planning_() {
  const sh = SpreadsheetApp.openById(congesId_()).getSheetByName(ONGLET);
  const v = sh.getRange(5, 1, Math.max(1, sh.getLastRow() - 4), 7).getDisplayValues();
  const rows = {};
  v.forEach(r => {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(r[0]).trim());
    if (!m) return;
    const date = m[3] + '-' + m[2] + '-' + m[1];
    const ma = /^travail/i.test(r[2]) ? 'T' : 'R';
    const g = String(r[3]).toLowerCase();
    const ga = g.indexOf('travail') === 0 ? 'T' : g.indexOf('cong') === 0 ? 'C' : g.indexOf('féri') === 0 || g.indexOf('feri') === 0 ? 'F' : 'R';
    const q = String(r[6]).toLowerCase();
    const qa = q.indexOf('nounou') === 0 ? 'N' : q.indexOf('mathilde') === 0 ? 'M' : q.indexOf('gaétan') === 0 || q.indexOf('gaetan') === 0 ? 'G'
      : q.indexOf('vous deux') === 0 ? 'D' : 'A';
    rows[date] = ma + ga + qa;
  });
  return rows;
}

/* ---------- Journal ---------- */
function journal_() {
  const p = PropertiesService.getScriptProperties();
  let id = p.getProperty('JOURNAL_ID'), ss = null;
  if (id) ss = SpreadsheetApp.openById(id);
  if (!ss) {
    ss = SpreadsheetApp.create(JOURNAL_NOM);
    p.setProperty('JOURNAL_ID', ss.getId());
    ss.getSheets()[0].setName('Séances');
    ss.insertSheet('Séries');
    ss.insertSheet('Poids');
  }
  ['Données','Programme'].forEach(n => { if (!ss.getSheetByName(n)) ss.insertSheet(n); });
  return ss;
}

function ecrire_(sh, entete, lignes, colonneDuree) {
  const propre = x => typeof x === 'string' && /^\s*[=+@-]/.test(x) ? "'" + x : (x == null ? '' : x);
  const valeurs = [entete].concat(lignes.map(l => l.map(propre)));
  const avant = sh.getLastRow(), n = valeurs.length;
  if (sh.getMaxRows() < n) sh.insertRowsAfter(sh.getMaxRows(), n-sh.getMaxRows());
  sh.getRange(1, 1, n, entete.length).setValues(valeurs);
  // Uniquement les cellules de durée. En-têtes et heures de la journée inchangés.
  if (colonneDuree && lignes.length) sh.getRange(2, colonneDuree, lignes.length, 1).setNumberFormat('[mm]:ss');
  // Attendre la réussite de la nouvelle écriture avant de nettoyer les anciennes lignes.
  SpreadsheetApp.flush();
  if (avant > n) sh.getRange(n+1, 1, avant-n, entete.length).clearContent();
  sh.getRange(1, 1, 1, entete.length).setFontWeight('bold');
  sh.setFrozenRows(1);
}

function hm_(ms) {
  return ms ? Utilities.formatDate(new Date(ms), 'Europe/Paris', 'HH:mm:ss') : '';
}
// Sheets mesure les durées en jours. Ne jamais lui donner une chaîne ambiguë "mm:ss".
// Une valeur vide signifie que l'intervalle est inconnu, 0 est une durée mesurée.
function dureeJours_(secondes) {
  return Number.isFinite(secondes) && secondes >= 0 ? Math.round(secondes) / 86400 : '';
}

function ecrireJournal_(d) {
  // Valider l'intégralité des blocs avant la première opération sur le classeur.
  for (const texte of [d.prog, ...d.logs.map(l => l.brut)]) {
    if (typeof texte !== 'string' || !texte) throw new Error('version');
    if (texte.length > 4 * 40000) throw new Error('volume');
    try {
      const o = JSON.parse(texte);
      if (!o || Array.isArray(o) || typeof o !== 'object') throw new Error();
    } catch (e) { throw new Error('incomplet'); }
  }
  const mesure = (x, champ, defaut) => {
    if (!Object.prototype.hasOwnProperty.call(x, champ)) return defaut;
    return Number.isFinite(x[champ]) && x[champ] >= 0 ? Math.round(x[champ]) : '';
  };
  const ss = journal_();
  if (!['Séances','Séries','Poids','Données','Programme'].every(n => ss.getSheetByName(n))) throw new Error('Onglet absent');
  const logs = (d.logs || []).slice().sort((a, b) => a.date.localeCompare(b.date));
  const seances = [], series = [];
  logs.forEach(l => {
    let vol = 0, prev = null;
    l.sets.forEach((x, i) => {
      if (x.load > 0 && x.u !== 's') vol += x.val * x.load;
      const effort = mesure(x, 'effortMesure', x.ts && x.t && x.t >= x.ts ? Math.round((x.t - x.ts) / 1000) : '');
      const nx = l.sets[i + 1], finR = x.fr || (nx && nx.ts) || null;
      const repos = mesure(x, 'reposMesure', finR && x.t && finR >= x.t ? Math.round((finR - x.t) / 1000) : '');
      const ecart = mesure(x, 'ecartMesure', prev && x.t && prev.t ? (x.t - prev.t) / 1000 : '');
      series.push([l.date, l.name, i + 1, x.ex, x.set, x.val, x.u, x.load, x.target, hm_(x.t),
        ecart === '' ? '' : dureeJours_(ecart), x.note || '',
        hm_(x.ts), effort, repos, x.r || '', x.saute ? 'oui' : '', x.rs || '']);
      prev = x;
    });
    const exos = {}; l.sets.forEach(x => (exos[x.ex] = 1));
    seances.push([l.date, l.name, l.libre ? 'Libre' : 'Programme', dureeJours_(l.dur), l.sets.length, Object.keys(exos).length,
      Math.round(vol), l.pain ? l.pain.g + '/' + l.pain.d : '']);
  });
  ecrire_(ss.getSheetByName('Séances'), ['Date', 'Séance', 'Type', 'Durée', 'Séries', 'Exercices', 'Volume (kg)', 'Genoux G/D'], seances, 4);
  ecrire_(ss.getSheetByName('Séries'), ['Date', 'Séance', 'Ordre', 'Exercice', 'N° série', 'Réalisé', 'Unité', 'Charge (kg)', 'Objectif', 'Heure', 'Écart avec la série précédente', 'Note',
    'Début', 'Effort (s)', 'Repos pris (s)', 'Repos prévu (s)', 'Repos passé', 'Ressenti /10'], series, 11);
  // Copie complète, en texte : une ligne par séance (coupée en morceaux de 40 000 caractères si besoin).
  const morceaux = t => { const o = []; t = String(t || ''); for (let i = 0; i < t.length; i += 40000) o.push(t.slice(i, i + 40000)); return o.length ? o : [''] };
  const donnees = logs.map(l => { const m = morceaux(l.brut); return [l.date, l.name, l.id || '', m.length].concat(m).concat(Array(4 - m.length).fill('')) });
  ecrire_(ss.getSheetByName('Données'), ['Date', 'Séance', 'Identifiant', 'Morceaux', 'JSON 1', 'JSON 2', 'JSON 3', 'JSON 4'], donnees);
  const pm = morceaux(d.prog);
  ecrire_(ss.getSheetByName('Programme'), ['Version', 'Morceaux', 'JSON 1', 'JSON 2', 'JSON 3', 'JSON 4'], [[d.v, pm.length].concat(pm).concat(Array(4 - pm.length).fill(''))]);
  ecrire_(ss.getSheetByName('Poids'), ['Date', 'Poids (kg)'], (d.weights || []).map(w => [w[0], w[1]]));
  const inf = ss.getSheetByName('Séances');
  inf.getRange(1, 10).setValue('Mis à jour le ' + Utilities.formatDate(new Date(), 'Europe/Paris', 'dd/MM/yyyy HH:mm') + ' (appli v' + d.v + ')');
}

/* ---------- Mise à jour automatique du pont (Mon Sport 0.21.3) ----------
 * Toutes les heures, le script lit pont/version.txt dans le dépôt public HyperGetGet/sport.
 * Si Claude y a publié une version plus récente (toujours après l'accord de Gaétan), il remplace son propre code
 * par pont/Code.gs et pont/appsscript.json, crée une version et met à jour le déploiement existant :
 * même adresse, même clé, aucun PC. Aucun secret n'est stocké hors de Google.
 * L'état est écrit dans l'onglet « Pont » du classeur du journal, lisible par Claude et ChatGPT.
 * Si une nouvelle version demande de nouvelles autorisations, elle n'est pas appliquée : il faudra un passage manuel. */
const PONT_VERSION = 1;
const PONT_SOURCE = 'https://raw.githubusercontent.com/HyperGetGet/sport/main/pont/';
const PONT_PORTEES = ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/script.external_request',
  'https://www.googleapis.com/auth/script.projects', 'https://www.googleapis.com/auth/script.deployments',
  'https://www.googleapis.com/auth/script.scriptapp'];

/** À lancer une fois à la main dans l'éditeur (Gaétan clique lui-même « Autoriser »). */
function installerMajAuto() {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('CONGES_ID') && CONGES_ID.indexOf('ID_') !== 0) p.setProperty('CONGES_ID', CONGES_ID);
  if (!p.getProperty('CONGES_ID')) throw new Error('CONGES_ID manquant dans les propriétés du script');
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'verifierMaj').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('verifierMaj').timeBased().everyHours(1).create();
  const r = publierVersion_('Pont v' + PONT_VERSION + ' (installation de la mise à jour automatique)');
  noterEtat_('installé', r);
  Logger.log(r);
  return r;
}

function verifierMaj() {
  const verrou = LockService.getScriptLock();
  if (!verrou.tryLock(10000)) return 'occupé';
  try {
    const v = parseInt(lirePont_('version.txt').trim(), 10);
    if (!(v > PONT_VERSION)) { noterEtat_('à jour', 'version ' + PONT_VERSION); return 'à jour'; }
    const code = lirePont_('Code.gs'), manifeste = lirePont_('appsscript.json');
    // Garde-fous : la nouvelle version doit annoncer son numéro, garder la mise à jour automatique
    // et ne demander aucune autorisation de plus que celles déjà accordées.
    if (code.indexOf('const PONT_VERSION = ' + v + ';') < 0 || code.indexOf('function verifierMaj(') < 0 ||
        code.indexOf('function publierVersion_(') < 0) throw new Error('code v' + v + ' incomplet');
    const m = JSON.parse(manifeste), portees = m.oauthScopes || [];
    if (portees.some(x => PONT_PORTEES.indexOf(x) < 0)) throw new Error('nouvelles autorisations demandées : passage manuel');
    if (!m.webapp || m.webapp.access !== 'ANYONE_ANONYMOUS') throw new Error('manifeste sans webapp');
    api_('/content', 'put', { files: [
      { name: 'appsscript', type: 'JSON', source: manifeste },
      { name: 'Code', type: 'SERVER_JS', source: code }] });
    const r = publierVersion_('Pont v' + v + ' (mise à jour automatique)');
    noterEtat_('mis à jour', 'v' + PONT_VERSION + ' → v' + v + ', ' + r);
    return r;
  } catch (err) {
    noterEtat_('erreur', String(err.message || err).slice(0, 300));
    throw err;
  } finally { verrou.releaseLock(); }
}

function lirePont_(nom) {
  const r = UrlFetchApp.fetch(PONT_SOURCE + nom + '?t=' + Date.now(), { muteHttpExceptions: true, followRedirects: true });
  if (r.getResponseCode() !== 200) throw new Error(nom + ' : ' + r.getResponseCode());
  return r.getContentText('UTF-8');
}

function api_(chemin, methode, corps) {
  const o = { method: methode || 'get', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } };
  if (corps) { o.contentType = 'application/json'; o.payload = JSON.stringify(corps); }
  const r = UrlFetchApp.fetch('https://script.googleapis.com/v1/projects/' + ScriptApp.getScriptId() + chemin, o);
  const t = r.getContentText();
  if (r.getResponseCode() >= 300) throw new Error('API ' + r.getResponseCode() + ' ' + t.slice(0, 200));
  return t ? JSON.parse(t) : {};
}

/** Nouvelle version du projet, puis le déploiement web existant passe dessus (même adresse). */
function publierVersion_(description) {
  const p = PropertiesService.getScriptProperties();
  let id = p.getProperty('DEPLOIEMENT');
  if (!id) {
    const web = (api_('/deployments').deployments || []).filter(d => (d.entryPoints || []).some(e => e.entryPointType === 'WEB_APP') &&
      d.deploymentConfig && d.deploymentConfig.versionNumber);
    if (web.length !== 1) throw new Error(web.length + ' déploiements web trouvés au lieu de 1');
    id = web[0].deploymentId;
    p.setProperty('DEPLOIEMENT', id);
  }
  const version = api_('/versions', 'post', { description: description });
  api_('/deployments/' + id, 'put', { deploymentConfig: { scriptId: ScriptApp.getScriptId(),
    versionNumber: version.versionNumber, manifestFileName: 'appsscript', description: description } });
  return 'version ' + version.versionNumber;
}

function noterEtat_(etat, detail) {
  try {
    const ss = journal_();
    const sh = ss.getSheetByName('Pont') || ss.insertSheet('Pont');
    sh.getRange(1, 1, 2, 4).setValues([['Pont', 'État', 'Détail', 'Vérifié le'], ['v' + PONT_VERSION, etat, detail, new Date()]]);
  } catch (err) { Logger.log('état non noté : ' + err); }
}

