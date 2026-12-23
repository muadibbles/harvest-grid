import { initializeApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut
} from "firebase/auth";
import {
  deleteDoc,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  serverTimestamp,
  setDoc
} from "firebase/firestore";
import firebaseConfig from "../firebase-applet-config.json";

const app = initializeApp(firebaseConfig);
const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
const auth = getAuth(app);

export const OperationType = {
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  LIST: "list",
  GET: "get",
  WRITE: "write"
};

export function handleFirestoreError(error, operationType, path) {
  const u = auth.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u ? u.uid : null,
      email: u ? u.email : null,
      emailVerified: u ? u.emailVerified : null,
      isAnonymous: u ? u.isAnonymous : null,
      tenantId: u ? u.tenantId : null,
      providerInfo: u && u.providerData
        ? u.providerData.map((p) => ({ providerId: p.providerId, email: p.email }))
        : []
    }
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function clampInt(val, min, max, fallback) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanStr(val, maxLen, fallback) {
  const s = typeof val === "string" ? val.trim() : "";
  return (s || fallback).slice(0, maxLen);
}

function buildFarmPayload(uid, stateObj, existingCreatedAt) {
  const farmer = stateObj && stateObj.farmer ? stateObj.farmer : {};
  const farm = stateObj && stateObj.farm ? stateObj.farm : {};
  const saveData = JSON.stringify(stateObj);
  if (saveData.length > 50000) {
    throw new Error("Save payload exceeds maximum allowed size.");
  }
  return {
    ownerId: uid,
    farmerName: cleanStr(farmer.name, 24, "Rowan"),
    farmName: cleanStr(farmer.farmName, 28, "Clover"),
    favThing: cleanStr(farmer.favThing, 32, "Warm Bread"),
    gold: clampInt(farm.gold, 0, 9999999, 100),
    seasonIdx: clampInt(farm.seasonIdx, 0, 3, 0),
    day: clampInt(farm.day, 1, 4, 1),
    year: clampInt(farm.year, 1, 9999, 1),
    solved: clampInt(farm.solved, 0, 999999, 0),
    harvested: clampInt(farm.harvested, 0, 999999, 0),
    streak: clampInt(farm.streak, 0, 999999, 0),
    saveData,
    createdAt: existingCreatedAt || serverTimestamp(),
    updatedAt: serverTimestamp()
  };
}

let activeUnsub = null;
let cachedCreatedAt = null;
let lastWrittenJson = "";
let pendingTimer = null;
let onAuthCb = null;
let onRemoteStateCb = null;
let onSyncStatusCb = null;

function notifySyncStatus(status, detail) {
  if (typeof onSyncStatusCb === "function") {
    onSyncStatusCb(status, detail || "");
  }
}

function getStandaloneUrl() {
  const u = new URL(window.location.href);
  if (u.hostname === "127.0.0.1") {
    u.hostname = "localhost";
  }
  return u.toString();
}

function isEmbeddedFrame() {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

async function signInWithGoogle() {
  // Normalize 127.0.0.1 -> localhost before popup auth
  const standalone = new URL(window.location.href);
  if (standalone.hostname === "127.0.0.1") {
    standalone.hostname = "localhost";
    window.location.replace(standalone.toString());
    return { redirected: true, user: null };
  }

  if (isEmbeddedFrame()) {
    return {
      user: null,
      needsStandaloneBrowser: true,
      standaloneUrl: standalone.toString(),
      code: "embedded-frame"
    };
  }

  try {
    const provider = new GoogleAuthProvider();
    const res = await signInWithPopup(auth, provider);
    return { user: res.user, needsStandaloneBrowser: false };
  } catch (err) {
    const code = err && err.code ? err.code : "auth/unknown";
    const popupFallbackCodes = [
      "auth/popup-blocked",
      "auth/popup-closed-by-user",
      "auth/cancelled-popup-request",
      "auth/unauthorized-domain"
    ];
    return {
      user: null,
      error: err instanceof Error ? err.message : String(err),
      code,
      needsStandaloneBrowser: popupFallbackCodes.includes(code),
      standaloneUrl: standalone.toString()
    };
  }
}

async function writeFarmSave(stateObj, options = {}) {
  let user = auth.currentUser;
  if (!user && options.promptSignIn) {
    const res = await signInWithGoogle();
    if (!res.user) return { saved: false, ...res };
    user = res.user;
  }
  if (!user) return { saved: false, unauthenticated: true };

  const path = `farms/${user.uid}`;
  const ref = doc(db, "farms", user.uid);
  notifySyncStatus("saving");
  try {
    let createdAt = cachedCreatedAt;
    if (!createdAt) {
      const existing = await getDoc(ref);
      if (existing.exists() && existing.data().createdAt) {
        createdAt = existing.data().createdAt;
        cachedCreatedAt = createdAt;
      }
    }
    const payload = buildFarmPayload(user.uid, stateObj, createdAt);
    lastWrittenJson = payload.saveData;
    await setDoc(ref, payload);
    if (!cachedCreatedAt) {
      const fresh = await getDoc(ref);
      if (fresh.exists() && fresh.data().createdAt) {
        cachedCreatedAt = fresh.data().createdAt;
      }
    }
    notifySyncStatus("saved");
    return { saved: true, user };
  } catch (err) {
    notifySyncStatus("error", err instanceof Error ? err.message : String(err));
    handleFirestoreError(err, cachedCreatedAt ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

function scheduleSave(stateObj) {
  if (!auth.currentUser) return;
  clearTimeout(pendingTimer);
  notifySyncStatus("saving");
  pendingTimer = setTimeout(() => {
    writeFarmSave(stateObj).catch(() => {});
  }, 550);
}

async function deleteFarmSave() {
  const user = auth.currentUser;
  if (!user) return { deleted: false, unauthenticated: true };
  clearTimeout(pendingTimer);
  const path = `farms/${user.uid}`;
  try {
    await deleteDoc(doc(db, "farms", user.uid));
    cachedCreatedAt = null;
    lastWrittenJson = "";
    notifySyncStatus("saved");
    return { deleted: true };
  } catch (err) {
    notifySyncStatus("error", err instanceof Error ? err.message : String(err));
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

async function signOutUser() {
  clearTimeout(pendingTimer);
  if (activeUnsub) {
    activeUnsub();
    activeUnsub = null;
  }
  cachedCreatedAt = null;
  lastWrittenJson = "";
  await signOut(auth);
  notifySyncStatus("signed-out");
}

function init({ onAuth, onRemoteState, onSyncStatus }) {
  onAuthCb = onAuth;
  onRemoteStateCb = onRemoteState;
  onSyncStatusCb = onSyncStatus;

  onAuthStateChanged(auth, (user) => {
    if (activeUnsub) {
      activeUnsub();
      activeUnsub = null;
    }
    cachedCreatedAt = null;
    lastWrittenJson = "";

    if (typeof onAuthCb === "function") {
      onAuthCb(user);
    }

    if (!user) {
      notifySyncStatus("signed-out");
      return;
    }

    const path = `farms/${user.uid}`;
    const ref = doc(db, "farms", user.uid);
    notifySyncStatus("loading");

    activeUnsub = onSnapshot(
      ref,
      (snap) => {
        if (!snap.exists()) {
          cachedCreatedAt = null;
          notifySyncStatus("ready-new");
          if (typeof onRemoteStateCb === "function") {
            onRemoteStateCb(null, { isNew: true });
          }
          return;
        }
        const data = snap.data();
        if (data.createdAt) cachedCreatedAt = data.createdAt;
        notifySyncStatus("saved");
        if (typeof data.saveData === "string" && data.saveData !== lastWrittenJson) {
          lastWrittenJson = data.saveData;
          try {
            const parsed = JSON.parse(data.saveData);
            if (typeof onRemoteStateCb === "function") {
              onRemoteStateCb(parsed, { isNew: false, fromCache: snap.metadata.fromCache });
            }
          } catch (parseErr) {
            console.error("Failed to parse remote farm save:", parseErr);
          }
        }
      },
      (err) => {
        notifySyncStatus("error", err instanceof Error ? err.message : String(err));
        handleFirestoreError(err, OperationType.GET, path);
      }
    );
  });
}

window.HarvestCloud = {
  init,
  signInWithGoogle,
  signOutUser,
  writeFarmSave,
  scheduleSave,
  deleteFarmSave,
  getCurrentUser: () => auth.currentUser,
  getStandaloneUrl,
  isEmbeddedFrame
};
