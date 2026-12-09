// Cross-device sync for Jeremy's trackers (Firebase Auth + Firestore).
// The page keeps working on its own with localStorage; this module only adds sign-in and cloud sync.
// Each page sets window.trackerStore = { docName, get(), set(state) } before loading this file.
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, browserPopupRedirectResolver,
  GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache,
  doc, onSnapshot, setDoc, deleteField, serverTimestamp
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyAWdAIOHZ0rnXyQdqfyRn-CEWyF8DjZX7E",
  authDomain: "workout-tracker-js-14dd2.firebaseapp.com",
  projectId: "workout-tracker-js-14dd2",
  storageBucket: "workout-tracker-js-14dd2.firebasestorage.app",
  messagingSenderId: "93791520259",
  appId: "1:93791520259:web:e558eff0e4a6c8b7b6f036"
};

// ---------- pure helpers (also used by the local tests) ----------
export function normalize(state) {
  return {
    items: (state.items || []).filter(it => it && it.id != null),
    deleted: [...new Set((state.deleted || []).map(String))]
  };
}
// Union of both sides; deleted ids win; same id on both sides keeps the newer updatedAt.
export function merge(a, b) {
  a = normalize(a); b = normalize(b);
  const del = new Set([...a.deleted, ...b.deleted]);
  const m = new Map();
  for (const it of [...a.items, ...b.items]) {
    const k = String(it.id);
    if (del.has(k)) continue;
    const cur = m.get(k);
    if (!cur || (it.updatedAt || 0) > (cur.updatedAt || 0)) m.set(k, it);
  }
  return { items: [...m.values()], deleted: [...del] };
}
export function fingerprint(state) {
  const s = normalize(state);
  const items = s.items.map(it => [String(it.id), JSON.stringify(it)]).sort((x, y) => x[0].localeCompare(y[0]));
  return JSON.stringify([items, [...s.deleted].sort()]);
}
// Firestore doc shape: { items: { "<id>": "<session JSON>" }, deleted: { "<id>": true }, updatedAt, schema }
export function fromDoc(data) {
  const items = [];
  for (const v of Object.values((data && data.items) || {})) {
    try { const it = typeof v === "string" ? JSON.parse(v) : v; if (it && it.id != null) items.push(it); } catch (e) { /* skip bad entry */ }
  }
  return normalize({ items, deleted: Object.keys((data && data.deleted) || {}) });
}

// ---------- UI ----------
const store = window.trackerStore;
const bar = document.getElementById("syncBar");
const statusEl = document.getElementById("syncStatus");
const btn = document.getElementById("syncBtn");
const setStatus = (t, cls) => { if (statusEl) { statusEl.textContent = t; statusEl.className = cls || ""; } };

if (store && bar) start();

function start() {
  const app = initializeApp(firebaseConfig);
  const auth = initializeAuth(app, {
    persistence: [indexedDBLocalPersistence, browserLocalPersistence],
    popupRedirectResolver: browserPopupRedirectResolver
  });
  // Long-polling auto-detect helps iOS Safari / proxies where WebChannel streaming silently fails.
  const baseOpts = { experimentalAutoDetectLongPolling: true };
  let db;
  try {
    db = initializeFirestore(app, { ...baseOpts, localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  } catch (e) {
    try { db = initializeFirestore(app, { ...baseOpts, localCache: memoryLocalCache() }); }
    catch (e2) { db = initializeFirestore(app, { ...baseOpts, localCache: memoryLocalCache() }); }
  }
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  let user = null, ref = null, unsub = null, ready = false, lastCloud = null, slowTimer = null;

  // Popup first: it works in Safari on a tap. If the popup can't open (blocked / Home Screen app), fall back to redirect.
  const signIn = () => {
    setStatus("Signing in…");
    signInWithPopup(auth, provider).catch(err => {
      const code = err && err.code;
      if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment", "auth/web-storage-unsupported"].includes(code)) {
        return signInWithRedirect(auth, provider);
      }
      if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") { setStatus("Sign-in cancelled. Saving on this device only."); return; }
      showError(err);
    });
  };
  const showError = err => {
    const code = (err && err.code) || "";
    let t = "Sync problem: " + (code || "error") + (err && err.message ? " - " + String(err.message).slice(0, 140) : "");
    if (code === "auth/unauthorized-domain") t = "Sign-in blocked: add " + location.hostname + " to Firebase Authorized domains.";
    if (code === "auth/configuration-not-found" || code === "auth/operation-not-allowed") t = "Google sign-in isn't turned on yet in Firebase (Authentication > Sign-in method > Google).";
    if (code === "permission-denied") t = "Cloud said no access. Publish the Firestore rules in the Firebase console.";
    setStatus(t, "warn");
  };

  btn.onclick = () => { if (user) signOut(auth); else signIn(); };
  getRedirectResult(auth).catch(showError);

  const push = state => {
    if (!ref || !ready) return Promise.resolve();
    const s = normalize(state), items = {}, deleted = {};
    s.items.forEach(it => { items[String(it.id)] = JSON.stringify(it); });
    s.deleted.forEach(id => { deleted[id] = true; items[id] = deleteField(); });
    // merge:true means the server unions fields, so one device can never wipe another device's sessions.
    return setDoc(ref, { items, deleted, updatedAt: serverTimestamp(), schema: 1 }, { merge: true }).catch(showError);
  };
  // Called by the page after every local save.
  window.cloudPush = () => {
    if (!ready) return;
    const merged = lastCloud ? merge(store.get(), lastCloud) : normalize(store.get());
    push(merged);
  };

  onAuthStateChanged(auth, u => {
    if (unsub) { unsub(); unsub = null; }
    clearTimeout(slowTimer);
    user = u; ready = false; lastCloud = null; ref = null;
    if (!u) {
      btn.textContent = "Sign in with Google";
      setStatus("Saving on this device only. Sign in to sync across devices.");
      return;
    }
    btn.textContent = "Sign out";
    setStatus("Signed in as " + (u.email || "you") + " · connecting…");
    ref = doc(db, "users", u.uid, "trackers", store.docName);
    // includeMetadataChanges:true is essential: with the local cache the first snapshot is fromCache=true,
    // and without it the later "confirmed by server" update is never delivered (status stuck on offline).
    unsub = onSnapshot(ref, { includeMetadataChanges: true }, snap => {
      clearTimeout(slowTimer);
      const cloud = snap.exists() ? fromDoc(snap.data()) : { items: [], deleted: [] };
      lastCloud = cloud;
      const local = normalize(store.get());
      const merged = merge(local, cloud);
      if (fingerprint(merged) !== fingerprint(local)) store.set(merged);
      ready = true;
      // Upload anything the cloud is missing (first-time migration, or sessions logged while signed out/offline).
      if (fingerprint(merged) !== fingerprint(cloud)) push(merged);
      const offline = snap.metadata.fromCache;
      setStatus("Signed in as " + (u.email || "you") + (offline ? " · connecting to cloud…" : " · synced"), offline ? "warn" : "ok");
      if (offline) {
        slowTimer = setTimeout(() => setStatus("Signed in as " + (u.email || "you") + " · can't reach the cloud yet" + (navigator.onLine === false ? " (device is offline)" : "") + ", will keep trying. Saved on this device.", "warn"), 12000);
      }
    }, showError);
  });
}
