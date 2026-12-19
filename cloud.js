/* Mon Sport : sauvegarde et synchronisation dans Firebase (projet mon-sport).
   Le téléphone reste la source immédiate : tout est d'abord enregistré sur l'appareil,
   puis envoyé dans le cloud dès que le réseau est là. */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult,
  onAuthStateChanged, signOut as fbSignOut,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  initializeFirestore, runTransaction, getDocsFromServer, doc, getDoc, getDocs, collection, onSnapshot, writeBatch, setDoc, serverTimestamp, getDocFromServer,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const CFG = {
  apiKey: 'AIzaSyCkx5YqjIT20WfPnxLxkQX3M2gxnBOv3FE',
  authDomain: 'mon-sport-b0896.firebaseapp.com',
  projectId: 'mon-sport-b0896',
  storageBucket: 'mon-sport-b0896.firebasestorage.app',
  messagingSenderId: '688909704958',
  appId: '1:688909704958:web:9dc438f42bbc287e478faf',
};
const MAX_DOC = 900 * 1024; // un document Firestore ne peut pas dépasser 1 Mio

let A = null; // passerelle vers l'appli (fonctions fournies par index.html)
let auth, db, uid = null, email = '', timer = null, busy = false, unsubs = [];

const DEV = (() => {
  try {
    let d = localStorage.getItem('sport.device');
    if (!d) { d = Math.random().toString(36).slice(2, 10); localStorage.setItem('sport.device', d); }
    return d;
  } catch (e) { return 'x'; }
})();

const P = {
  state: () => doc(db, 'users', uid, 'meta', 'state'),
  logs: () => collection(db, 'users', uid, 'logs'),
  log: (id) => doc(db, 'users', uid, 'logs', id),
  ideas: () => collection(db, 'users', uid, 'ideas'),
  idea: (id) => doc(db, 'users', uid, 'ideas', id),
  backup: (k) => doc(db, 'users', uid, 'backups', k),
  backups: () => collection(db, 'users', uid, 'backups'),
  live: () => doc(db, 'users', uid, 'meta', 'live'),
  ping: () => doc(db, 'users', uid, 'meta', 'ping_' + DEV),
};

function status(st, extra) { A.status(Object.assign({ state: st, email }, extra || {})); }
function errText(e) {
  const c = (e && e.code) || '';
  if (c.indexOf('popup-closed') >= 0 || c.indexOf('cancelled-popup') >= 0) return 'Connexion annulée';
  if (c.indexOf('unauthorized-domain') >= 0) return 'Adresse de l\'appli non autorisée dans Firebase';
  if (c.indexOf('network') >= 0 || c === 'unavailable') return 'Pas de réseau';
  if (c === 'permission-denied') return 'Accès refusé par la base';
  return (e && e.message) || String(e);
}

let generation=0, premiere=true, relireLogs=true, aRelancer=false, ecoute=false;
// 0.20.1 : un envoi qui ne répond plus depuis 2 min (réseau mobile coupé en plein échange) ne bloque plus
// la synchronisation jusqu'au redémarrage de l'appli. Les écritures restent des transactions conditionnelles.
let busyDepuis=0, tour=0, echeance=null, relances=0, pauseJusqua=0;
const RELANCES_MAX=12, PAUSE_MS=30000;
const BLOQUE_MS=120000;
let arbitrage=null, origineLocale=null;
function sessionValide(g) {
  // Les écouteurs suivent le compte. Une opération asynchrone suit aussi
  // le numéro de sa tentative, pour ignorer les retours devenus obsolètes.
  const courant=typeof g==='number'?g===generation:g.connexion===generation&&g.tour===tour;
  return !!uid && courant && !A.bloque() && (!A.get().cloudOwner || A.get().cloudOwner===uid);
}
function verifierSession(g) {
  if(!sessionValide(g)) throw new Error('Synchronisation interrompue');
}
function relire() { relireLogs=true; schedule(200); }
function changerCompte(u) {
  const g=++generation;
  relances=0;pauseJusqua=0;
  clearTimeout(echeance);echeance=null;tour++;busy=false;aRelancer=false;
  clearTimeout(timer);clearTimeout(liveTimer);liveLast='';
  unsubs.forEach(f=>f());unsubs=[];
  ecoute=false;premiere=true;relireLogs=true;arbitrage=null;A.etatConflit(null);
  uid=u?.uid || null;email=u?.email || '';
  if(!uid){status('off');return}
  if(A.get().cloudOwner && A.get().cloudOwner!==uid){
    status('err',{msg:'Cet appareil est lié à un autre compte. Déconnecte-toi puis utilise le compte initial.'});
    return;
  }
  if(!A.ecran()&&!A.get().cloudOwner){
    A.get().cloudOwner=uid;
    if(!A.saveLocal())return;
  }
  origineLocale=!A.get().dirty?copier(A.partage(A.get())):null;
  status('sync');
  A.ready?.();
  push(g);
}

// Secours au démarrage : lecture seule, sans lancer les écouteurs ni la synchronisation.
let secours=null;
export async function copiesSecours(){
  if(!secours){
    const app=initializeApp(CFG),a=getAuth(app);
    a.languageCode='fr';
    secours={a,base:initializeFirestore(app,{})};
  }
  const {a,base}=secours;
  await a.authStateReady();
  const u=a.currentUser;
  if(!u)return {connecter:()=>signInWithPopup(a,new GoogleAuthProvider())};
  const liste=await getDocsFromServer(collection(base,'users',u.uid,'backups')),copies=[];
  if(a.currentUser?.uid!==u.uid)throw Error('Compte modifié');
  liste.forEach(d=>copies.push(d.data()));
  return {uid:u.uid,email:u.email||'Google',copies};
}

export function start(api) {
  A=api;
  const app=initializeApp(CFG);
  auth=getAuth(app);auth.languageCode='fr';
  db=initializeFirestore(app,{});
  getRedirectResult(auth).catch(e=>status('err',{msg:errText(e)}));
  onAuthStateChanged(auth,changerCompte);
  window.addEventListener('online',relire);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')relire()});
}

export function signIn() {
  const pr = new GoogleAuthProvider();
  pr.setCustomParameters({ prompt: 'select_account' });
  return signInWithPopup(auth, pr).catch((e) => {
    const c = (e && e.code) || '';
    if (c.indexOf('popup-blocked') >= 0 || c.indexOf('operation-not-supported') >= 0) return signInWithRedirect(auth, pr);
    status('off', { msg: errText(e) });
    throw e;
  });
}
export function signOut() { return fbSignOut(auth); }
export function schedule(ms=1500) {
  if(!sessionValide(generation))return;
  clearTimeout(timer);
  const g=generation;
  timer=setTimeout(()=>push(g),Math.max(ms,pauseJusqua-Date.now()));
}
export function syncNow() {
  clearTimeout(timer);relireLogs=true;
  return push(generation);
}
export function choisir(cote) {
  if(!arbitrage)return;
  const valide=v=>v==='ici'||v==='distant';
  if(Array.isArray(cote)){
    if(cote.length!==arbitrage.nombre||!Array.from(cote).every(valide))return;
    arbitrage.choix=cote.slice();
  }else if(valide(cote))arbitrage.choix=cote;
  else return;
  return syncNow();
}
const copier = o => JSON.parse(JSON.stringify(o));
const attendre = () => Object.assign(new Error('Des modifications sont arrivées. Nouvelle lecture en cours.'),{nouvelleLecture:true});

// Le champ json est une chaîne dans Firestore. Seul son contenu structuré
// entre dans la comparaison. Les métadonnées restent toutes significatives.
function etatComparable(r) {
  return r==null?null:{...r,json:JSON.parse(r.json)};
}
function lireLog(d) {
  const l=A.verifierLog(JSON.parse(d.data().json));
  if(l.id!==d.id)throw new Error('Identifiant de séance incohérent');
  return A.sansSync(l);
}
function preparerFusion(s,r,distants,choix) {
  const ici=A.partage(s), base=s.syncBase || origineLocale;
  let part=ici, conflits=[];
  if(!r && (s.syncBase||s.syncedAt))throw new Error('État distant absent. Copie locale conservée.');
  if(r) {
    const autre=A.partage(A.verifierEtat(JSON.parse(r.json)));
    if(!s.dirty) part=s.syncBase&&A.meme(s.syncBase,autre)?ici:autre;
    else if(base) {
      const o=A.fusionTrois(base,ici,autre,choix);
      part=o.valeur;conflits=o.conflits;
    } else if(!A.meme(ici,autre)) {
      conflits.push({champ:'Première synchronisation du programme et des réglages',ici,distant:autre});
      part=(Array.isArray(choix)?choix[0]:choix)==='ici'?ici:autre;
    }
    // Une sauvegarde ancienne ne peut pas annuler un retrait déjà confirmé.
    part={...part,removedLogs:{...ici.removedLogs,...autre.removedLogs}};
  }
  const o=A.reunir(part,s);
  const locaux=new Map(s.logs.map(l=>[l.id,l]));
  const retraits=new Set(s.delLogs||[]);
  const avant=s.logBefore||{};
  const journal=[],ecritures=[];
  for(const id of new Set([...locaux.keys(),...distants.keys(),...retraits])) {
    if(!A.idValide(id))throw new Error('Identifiant de séance non reconnu');
    const l=locaux.get(id), autre=distants.get(id), local=l&&A.sansSync(l);
    const retire=!!o.removedLogs?.[id] && !autre;
    const effacer=retraits.has(id);
    const collision=effacer ? autre&&!A.meme(avant[id],autre) :
      l&&!l.sync&&(retire || (autre&&!A.meme(local,autre)&&!A.meme(avant[id],autre)));
    if(collision){
      const decision=Array.isArray(choix)?choix[conflits.length]:choix;
      conflits.push({champ:'Journal',avant:avant[id],ici:local,distant:autre});
      if(decision!=='ici'){
        if(autre){journal.push({...autre,sync:1});delete o.removedLogs[id]}
        continue;
      }
    }
    if(effacer){
      if(autre)ecritures.push({id,avant:autre});
      continue;
    }
    if(l&&!l.sync){
      if(retire)delete o.removedLogs[id];
      if(!A.meme(local,autre))ecritures.push({id,avant:autre,log:local});
      journal.push({...l,sync:1});
    }else if(autre)journal.push({...autre,sync:1});
    else if(l&&!retire)journal.push(l); // L'absence seule ne prouve aucune suppression.
  }
  o.logs=journal.sort((a,b)=>a.date.localeCompare(b.date));
  o.delLogs=[];o.logBefore={};
  if(conflits.length&&!choix)return {conflits};
  const pret=A.preparerEtat(o);
  return {conflits,pret,ecritures};
}

// Lecture puis écriture conditionnelle. Si un autre appareil gagne entre les deux,
// on recommence la fusion complète, sans réutiliser une décision devenue ancienne.
async function synchroniser(g) {
  const s=copier(A.get()), initial=A.canonique(s), ref=P.state();
  const ids=s.logs.filter(x=>!x.sync).map(x=>x.id).concat(s.delLogs||[]);
  const tout=premiere||relireLogs||!!arbitrage;
  relireLogs=false;
  const snap=await getDocFromServer(ref);
  verifierSession(g);
  const r=snap.exists()?snap.data():null, comparable=etatComparable(r);
  const distants=new Map();
  if(tout || (r&&!A.meme(comparable.json.removedLogs,s.syncBase?.removedLogs))){
    const liste=await getDocsFromServer(P.logs());
    liste.forEach(d=>distants.set(d.id,lireLog(d)));
  }else{
    for(const id of new Set(ids)){
      verifierSession(g);
      const d=await getDocFromServer(P.log(id));
      if(d.exists())distants.set(id,lireLog(d));
    }
  }
  const intact=()=>{
    verifierSession(g);
    if(A.occupe() || initial!==A.canonique(A.get()))throw attendre();
  };
  intact();
  // Trier le résultat de la requête par identifiant, jamais les séries d'une séance.
  const empreinte=()=>A.canonique([initial,comparable,Object.fromEntries(distants)]);
  const choix=arbitrage&&arbitrage.empreinte===empreinte()?arbitrage.choix:null;
  const {pret,ecritures,conflits}=preparerFusion(s,r,distants,choix);
  if(conflits.length&&!choix){
    arbitrage={empreinte:empreinte(),nombre:conflits.length};A.etatConflit(conflits);
    status('conflit');return false;
  }
  const part=A.partage(pret);
  // Un appareil sans modification ne republie jamais un état reçu, même après migration.
  const ecrire=!r||!!s.dirty;
  const json=JSON.stringify(part);
  if(ecrire&&A.octets(json)>MAX_DOC)throw new Error('Programme trop volumineux. Exporte tes données.');
  const changements=!A.meme(part,A.partage(s)) || !A.meme(pret.logs.map(A.sansSync),s.logs.map(A.sansSync));
  if(changements || choix){
    await A.snap('avant synchronisation');
    intact();
  }
  if((choix==='ici'||(Array.isArray(choix)&&choix.includes('ici')))&&r) {
    // Conserver aussi la version qui va être remplacée sur le serveur.
    const copie={...A.partage(JSON.parse(r.json)),logs:[...distants.values()]};
    await A.snap('avant arbitrage · autre appareil',copie);
    intact();
  }
  const date=Math.max(Date.now(),(Number(r?.updatedAt)||0)+1);
  if(ecrire||ecritures.length){
    // Les très grands imports sont envoyés en plusieurs transactions idempotentes.
    // Les suppressions et leurs marqueurs ne sont validés que dans la dernière.
    const ajouts=ecritures.filter(x=>x.log), suppressions=ecritures.filter(x=>!x.log);
    if(suppressions.length>350)throw new Error('Trop de retraits simultanés. Exporte une copie.');
    const lots=[];
    while(ajouts.length)lots.push(ajouts.splice(0,80));
    if(!lots.length||suppressions.length)lots.push(suppressions);
    for(const [i,lot] of lots.entries()){
      intact();
      const lignes=lot.map(x=>({...x,ref:P.log(x.id)}));
      await runTransaction(db,async tx=>{
        const courant=await tx.get(ref);
        if(!A.meme(courant.exists()?etatComparable(courant.data()):null,comparable))throw attendre();
        const copies=await Promise.all(lignes.map(x=>tx.get(x.ref)));
        intact();
        lignes.forEach(({ref,log,avant},k)=>{
          if(!A.meme(copies[k].exists()?lireLog(copies[k]):undefined,avant))throw attendre();
          if(!log){tx.delete(ref);return}
          const texte=JSON.stringify(log);
          if(A.octets(texte)>MAX_DOC)throw new Error('Séance trop volumineuse. Exporte une copie.');
          tx.set(ref,{json:texte,date:log.date,name:log.name,updatedAt:date});
        });
        if(ecrire && i===lots.length-1)tx.set(ref,{json,updatedAt:date,device:DEV,v:A.version});
      });
    }
  }
  intact();
  pret.syncBase=ecrire?copier(part):A.partage(JSON.parse(r.json));
  pret.syncedAt=Date.now();pret.updatedAt=ecrire?date:r.updatedAt;
  pret.dirty=false;
  arbitrage=null;A.etatConflit(null);
  if(changements)A.replace(pret);
  else {
    // Garder les références et le focus des champs à l'écran.
    Object.assign(A.get(),{syncBase:pret.syncBase,updatedAt:pret.updatedAt,syncedAt:pret.syncedAt,
      dirty:false,logs:pret.logs,delLogs:[],logBefore:{}});
    if(!A.saveLocal())throw new Error('Stockage local indisponible');
  }
  return true;
}

async function copieQuotidienne(g) {
  const s=A.get(), cle=A.dayKey()+'_'+DEV;
  if(s.lastBackup===cle)return;
  const ref=P.backup(cle);
  const json=JSON.stringify({core:A.partage(s),logs:s.logs.map(A.sansSync)});
  if(A.octets(json)>MAX_DOC){
    s.backupWarning='Copie complète trop volumineuse pour le cloud. Exporte un fichier depuis tes réglages.';
    A.saveLocal();return;
  }
  const projet={json,at:Date.now(),v:A.version};
  const cree=await runTransaction(db,async tx=>{
    const d=await tx.get(ref);verifierSession(g);
    if(d.exists())return false;
    tx.set(ref,projet);return true;
  });
  verifierSession(g);
  A.get().lastBackup=cle;delete A.get().backupWarning;A.saveLocal();
  if(cree)pruneBackups(g).catch(()=>{});
}

async function push(g) {
  if(!sessionValide(g))return;
  if(Date.now()<pauseJusqua){schedule(pauseJusqua-Date.now());return}
  if(busy&&Date.now()-busyDepuis<BLOQUE_MS){aRelancer=true;return}
  if(busy)relireLogs=true; // envoi précédent sans réponse : on repart d'une lecture complète
  if(!navigator.onLine){status('offline');return}
  if(!A.ecran()&&A.occupe()){
    status('attente');
    schedule(5000);return;
  }
  busy=true;busyDepuis=Date.now();
  const connexion=g,ceTour=++tour;
  g={connexion,tour:ceTour};
  // Une alarme distincte du délai des modifications locales. Elle reste armée
  // même si aucun clic, changement d'onglet ou retour du réseau ne survient.
  clearTimeout(echeance);
  echeance=setTimeout(()=>{
    if(ceTour!==tour||!busy||connexion!==generation)return;
    ++tour;busy=false;aRelancer=false;relireLogs=true;
    push(connexion);
  },BLOQUE_MS);
  status('sync');
  try{
    if(A.ecran()){
      const [d,q]=await Promise.all([getDocFromServer(P.state()),getDocsFromServer(P.logs())]);
      verifierSession(g);
      if(d.exists()){
        const part=A.partage(A.verifierEtat(JSON.parse(d.data().json))),logs=[];
        q.forEach(x=>logs.push(lireLog(x)));
        A.afficherEcran(part,logs.sort((a,b)=>a.date.localeCompare(b.date)));
      }
      if(premiere){premiere=false;listen(connexion)}
      status('ok',{at:Date.now()});return;
    }
    if(!await synchroniser(g)){if(sessionValide(g))relances=0;return}
    verifierSession(g);
    if(premiere){premiere=false;listen(connexion);await pullIdeas(g)}
    verifierSession(g);
    await copieQuotidienne(g);
    verifierSession(g);
    await pushIdeas(g);
    verifierSession(g);
    relances=0;pauseJusqua=0;
    status(A.get().dirty?'attente':'ok',{at:Date.now()});
  }catch(e){
    if(!sessionValide(g))return;
    relireLogs=true;
    if(e.nouvelleLecture&&++relances<=RELANCES_MAX)aRelancer=true;
    else {
      // Ne pas laisser un écouteur ou le finally raccourcir la pause.
      aRelancer=false;relances=0;
      if(e.nouvelleLecture)pauseJusqua=Date.now()+PAUSE_MS;
      status('err',{msg:e.nouvelleLecture?'Synchronisation retardée · nouvel essai dans 30 s':errText(e)});
      schedule(PAUSE_MS);
    }
  }finally{
    if(ceTour===tour){
      clearTimeout(echeance);echeance=null;busy=false;
      if(aRelancer){aRelancer=false;schedule(250)}
    }
  }
}
function listen(g) {
  if(ecoute||!sessionValide(g))return;
  ecoute=true;
  const erreur=e=>{if(sessionValide(g)){status('err',{msg:errText(e)});schedule(30000)}};
  unsubs.push(onSnapshot(P.state(),snap=>{
    if(!sessionValide(g)||!snap.exists()||snap.metadata.hasPendingWrites||snap.metadata.fromCache)return;
    const r=snap.data();
    if(A.ecran()||r.device!==DEV || r.updatedAt!==A.get().updatedAt)schedule(120);
  },erreur));
  unsubs.push(onSnapshot(P.logs(),qs=>{
    if(!sessionValide(g)||qs.metadata.hasPendingWrites||qs.metadata.fromCache)return;
    if(qs.docChanges().length)relire();
  },erreur));
}

async function pullIdeas(g) {
  try {
    const qs = await getDocs(P.ideas());
    const local = await A.ideas.all();
    const have = {}; local.forEach((x) => { have[x.id] = 1; });
    const adds = [];
    qs.forEach((d) => { const x=d.data();
      if (A.idValide(d.id) && !have[d.id] && ['text','ctx','ts'].every(k=>typeof x[k]==='string') && Array.isArray(x.imgs))
        adds.push({...x,id:d.id,cloud:true}); });
    for (const x of adds) { verifierSession(g);await A.ideas.put(x) }
    if (adds.length&&sessionValide(g)) A.ideas.reload();
  } catch (e) { /* les idées se rattraperont à la prochaine synchro */ }
}

async function pushIdeas(g) {
  const all = await A.ideas.all();
  for (const x of all) {
    verifierSession(g);
    if (x.cloud) continue;
    const o = Object.assign({}, x);
    delete o.cloud;
    // Si les captures dépassent la taille d'un document, on retire les dernières.
    while (o.imgs && o.imgs.length && A.octets(JSON.stringify(o)) > MAX_DOC) o.imgs = o.imgs.slice(0, -1);
    await setDoc(P.idea(x.id), o);
    verifierSession(g);
    x.cloud = true;
    await A.ideas.put(x);
  }
}

/* Changements faits sur un autre appareil (téléphone, écran du sous-sol…). */
/* Séance en direct : le téléphone publie, l'écran de la salle écoute. */
let liveTimer = null, liveLast = '';
export function pushLive(sum) {
  if (!sessionValide(generation)) return;
  const g=generation; clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    if(!sessionValide(g)||A.ecran())return;
    const j = A.canonique(sum);
    if (j === liveLast) return;
    liveLast = j;
    setDoc(P.live(), { json: j, at: serverTimestamp(), dev: DEV }).catch(() => { liveLast = ''; });
  }, 150);
}
let offset = 0; // écart entre l'horloge de cet appareil et celle de Google
async function measureOffset() {
  try {
    const t0 = Date.now();
    await setDoc(P.ping(), { t: serverTimestamp() });
    const d = await getDocFromServer(P.ping());
    const t1 = Date.now();
    offset = d.data().t.toMillis() - (t0 + t1) / 2;
  } catch (e) { offset = 0; }
}
export function watchLive(cb) {
  if (!sessionValide(generation)) return () => {};
  measureOffset();
  const g=generation;
  const u = onSnapshot(P.live(), (snap) => {
    if (!sessionValide(g) || !snap.exists() || snap.metadata.hasPendingWrites) return;
    const d = snap.data();
    let o; try { o = JSON.parse(d.json); } catch (e) { return; }
    if (!o || typeof o !== 'object' || (o.left != null && !Number.isFinite(o.left))) return;
    const at = d.at && d.at.toMillis ? d.at.toMillis() - offset : Date.now();
    o.endLocal = o.left ? at + o.left : 0; // fin du repos, exprimée avec l'horloge de cet appareil
    o.fromDev = d.dev;
    cb(o);
  }, () => {});
  unsubs.push(u);
  return u;
}
export function isSignedIn() { return sessionValide(generation); }

export async function delIdea(id) {
  if (!sessionValide(generation)) return;
  const g=generation;
  const { deleteDoc } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js');
  verifierSession(g);
  await deleteDoc(P.idea(id));
}

/* Copies de sécurité : on garde 14 jours de copies quotidiennes, et celle du lundi pendant 6 mois. */
function bkDate(id) { return String(id).slice(0, 10); }
async function pruneBackups(g) {
  // Seule l'heure du serveur peut déclencher une purge.
  verifierSession(g);
  const ping=P.ping();
  await setDoc(ping,{t:serverTimestamp()});
  const heure=(await getDocFromServer(ping)).data()?.t?.toMillis();
  verifierSession(g);
  if(!Number.isFinite(heure))return;
  const qs = await getDocs(P.backups());
  const now = heure, del = [];
  qs.forEach((d) => {
    const t = Date.parse(bkDate(d.id) + 'T12:00:00');
    if (isNaN(t)) return;
    const age = (now - t) / 864e5, monday = new Date(t).getDay() === 1;
    if (age > 180 || (age > 14 && !monday)) del.push(d.id);
  });
  for (let i = 0; i < del.length; i += 400) {
    verifierSession(g);
    const b = writeBatch(db);
    del.slice(i, i + 400).forEach((id) => b.delete(P.backup(id)));
    await b.commit();
  }
}
export async function listBackups() {
  if (!sessionValide(generation)) return [];
  const g=generation,qs = await getDocs(P.backups()), out = [];
  verifierSession(g);
  qs.forEach((d) => { const x = d.data(); out.push({ id: d.id, date: bkDate(d.id), at: x.at || 0, v: x.v || '', size: A.octets(x.json || ''), here: String(d.id).slice(11) === DEV }); });
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
}
export async function getBackup(id) {
  if (!sessionValide(generation)) return null;
  const g=generation,d = await getDoc(P.backup(id));
  verifierSession(g);
  return d.exists() ? JSON.parse(d.data().json) : null;
}
